// Scan stages. All shared state lives in one ScanContext; each stage reads and extends it in a fixed order.
// The order of requests is part of the contract: a 429 must stop at the same request, and a cached rerun
// must walk exactly the same URLs.

import type { AuthorType, Risk, Row, Seed, SeedResolved, SeedsFile, Snapshot, Tier } from '../schema.ts';
import { SCHEMA_ID } from '../schema.ts';
import type { Budget, Cand, HubItem, LineageNode, Options, WalkResult } from './common.ts';
import { BILL, byDownloads, cmpId, isItem, lower, MS, nameOf, num, ownerOf, StopError, stTotal, TOOL, uniq } from './common.ts';
import type { HttpClient } from './http.ts';
import { enc, listUrl, modelUrl, msUrl, orgUrl, userUrl } from './http.ts';
import { declaredParents, nodeFromItem, normRelation, walkLineage } from './lineage.ts';
import { authorOf, buildRow } from './rows.ts';
import { selectSeeds } from './seeds.ts';

interface Account {
  type: AuthorType;
  fullname: string | null;
  numModels: number | null;
}

export interface ScanContext {
  o: Options;
  sf: SeedsFile;
  http: HttpClient;
  log: (s: string) => void;
  warnings: string[];
  /** Wall clock for `generatedAt` (epoch ms). */
  clock: () => number;
  seeds: Seed[];
  seedByKey: Map<string, Seed>;
  excluded: Set<string>;
  /** Lineage nodes by lower-cased id (null = looked up and not found). */
  nodes: Map<string, LineageNode | null>;
  cands: Map<string, Cand>;
  /** Sweep classification budget (--max-walk). */
  walkBudget: Budget;
  /** Stage-8 lineage completion budget (max-rows x 2). */
  lineageBudget: Budget;
  /** safetensors totals seen in single-repo walk responses (for parameter fallback). */
  walkSt: Map<string, number>;
  accounts: Map<string, Account>;
  resolved: SeedResolved[];
  pool: Cand[];
  selected: Cand[];
  chosen: Set<string>;
  /** Seed-guaranteed picks (key -> seed key), so a dropped one is refilled from the same seed first. */
  guaranteed: Map<string, string>;
  details: Map<string, HubItem>;
  kept: Cand[];
  authorType: Map<string, AuthorType>;
  rows: Row[];
  cutRows: string[];
}

export function createContext(
  o: Options,
  sf: SeedsFile,
  http: HttpClient,
  log: (s: string) => void,
  warnings: string[],
  clock: () => number,
): ScanContext {
  const seeds = selectSeeds(sf, o.only);
  return {
    o, sf, http, log, warnings, clock, seeds,
    seedByKey: new Map(seeds.map((s) => [lower(s.handle), s])),
    excluded: new Set(sf.exclude.map(lower)),
    nodes: new Map(),
    cands: new Map(),
    walkBudget: { max: o.maxWalk, used: 0, cut: 0, cutInWalk: false },
    lineageBudget: { max: o.maxRows * 2, used: 0, cut: 0, cutInWalk: false },
    walkSt: new Map(),
    accounts: new Map(),
    resolved: [],
    pool: [],
    selected: [],
    chosen: new Set(),
    guaranteed: new Map(),
    details: new Map(),
    kept: [],
    authorType: new Map(),
    rows: [],
    cutRows: [],
  };
}

export function requestUpperBound(o: Options, sf: SeedsFile, nSeeds: number): { total: number; parts: string } {
  const p = {
    seeds: nSeeds * 3, // org overview, user overview, author list
    depth1: o.children > 0 ? Math.min(o.expandBases + 2 * nSeeds, nSeeds * o.basesPerSeed) : 0,
    depth2: o.depth >= 2 && o.children > 0 ? o.expandChildren : 0,
    sweeps: o.sweepLimit > 0 ? sf.sweepKeywords.length + sf.pipelines.length : 0,
    walk: o.maxWalk,
    lineage: o.maxRows * 2,
    detail: o.maxRows,
    authors: o.maxRows * 2,
    modelscope: o.modelscope ? o.maxRows : 0,
  };
  const total = Object.values(p).reduce((a, b) => a + b, 0);
  const parts = Object.entries(p).map(([k, v]) => `${k}<=${v}`).join(' ');
  return { total, parts };
}

// ---------------------------------------------------------------------------------------------
// Context helpers
// ---------------------------------------------------------------------------------------------

const isSeedOwned = (ctx: ScanContext, id: string): boolean => ctx.seedByKey.has(lower(ownerOf(id)));

function register(ctx: ScanContext, item: HubItem): void {
  const k = lower(item.id);
  if (!ctx.nodes.has(k)) ctx.nodes.set(k, nodeFromItem(item));
}

function addCand(
  ctx: ScanContext,
  item: HubItem,
  tier: Tier,
  via: string,
  hints: string[],
  walk: WalkResult | null,
  nameSeed: string | null,
): void {
  const key = lower(item.id);
  if (ctx.cands.has(key)) return;
  ctx.cands.set(key, { id: item.id, key, item, tier, via, hints, walk, nameSeed });
}

async function listModels(ctx: ScanContext, query: string, limit: number): Promise<HubItem[]> {
  if (limit <= 0) return [];
  const url = listUrl(query, limit);
  const r = await ctx.http.get(url);
  if (r.status !== 200 || !Array.isArray(r.body)) {
    if (r.status !== 0) ctx.log(`[warn] list HTTP ${r.status}: ${url}`);
    return [];
  }
  const items = (r.body as unknown[]).filter(isItem);
  for (const it of items) register(ctx, it);
  return items;
}

async function accountOf(ctx: ScanContext, handle: string): Promise<Account> {
  const k = lower(handle);
  const known = ctx.accounts.get(k);
  if (known) return known;
  let acct: Account = { type: 'unknown', fullname: null, numModels: null };
  const read = (body: unknown, type: AuthorType): Account => {
    const b = (typeof body === 'object' && body !== null ? body : {}) as { fullname?: unknown; numModels?: unknown };
    return { type, fullname: typeof b.fullname === 'string' ? b.fullname : null, numModels: num(b.numModels) };
  };
  const org = await ctx.http.get(orgUrl(handle));
  if (org.status === 200) acct = read(org.body, 'org');
  else if (org.status === 404) {
    const user = await ctx.http.get(userUrl(handle));
    if (user.status === 200) acct = read(user.body, 'user');
  }
  ctx.accounts.set(k, acct);
  return acct;
}

/**
 * Single-repo lookup for lineage tracing. Sweep classification spends --max-walk; lineage completion of
 * selected rows (stage 8) spends its own max-rows x 2. Lookups of seed-owned repos are free.
 */
function nodeGetter(ctx: ScanContext, budget: Budget) {
  return async (id: string): Promise<LineageNode | null> => {
    const k = lower(id);
    if (ctx.nodes.has(k)) return ctx.nodes.get(k) ?? null;
    if (!isSeedOwned(ctx, id)) {
      if (budget.used >= budget.max) {
        budget.cut++;
        budget.cutInWalk = true;
        return null;
      }
      // Every lookup that needs the cache or the network counts, so a cached rerun walks identically.
      budget.used++;
    }
    const r = await ctx.http.get(modelUrl(id, false));
    if (r.status === 200 && isItem(r.body)) {
      const n = nodeFromItem(r.body);
      const st = stTotal(r.body);
      if (st !== null) {
        ctx.walkSt.set(k, st);
        ctx.walkSt.set(lower(n.id), st);
      }
      ctx.nodes.set(k, n); // keyed by the requested id too: a renamed repo resolves to its canonical node
      if (!ctx.nodes.has(lower(n.id))) ctx.nodes.set(lower(n.id), n);
      return n;
    }
    ctx.nodes.set(k, null); // 404/401 (or failure): the trace ends here
    return null;
  };
}

function walk(ctx: ScanContext, node: LineageNode, hints: string[], budget: Budget): Promise<WalkResult> {
  budget.cutInWalk = false;
  return walkLineage(node, hints, (id) => isSeedOwned(ctx, id), nodeGetter(ctx, budget));
}

function nameSeedOf(ctx: ScanContext, id: string): string | null {
  const name = lower(nameOf(id));
  for (const s of ctx.seeds) if ((s.keywords ?? []).some((kw) => kw && name.includes(lower(kw)))) return s.handle;
  return null;
}

const originOf = (seedKey: string) => (x: Cand) => x.tier === 'origin' && lower(ownerOf(x.id)) === seedKey;

// ---------------------------------------------------------------------------------------------
// Stages (run in this order by runScan)
// ---------------------------------------------------------------------------------------------

/** 1. Seed accounts: account overview, then the top repos each seed published. */
export async function collectSeeds(ctx: ScanContext): Promise<void> {
  ctx.http.setStage('seeds', ctx.seeds.length);
  for (const s of ctx.seeds) {
    const acct = await accountOf(ctx, s.handle);
    ctx.resolved.push({ ...s, accountType: acct.type, hfFullname: acct.fullname, numModels: acct.numModels });
    for (const it of await listModels(ctx, `author=${enc(s.handle)}`, ctx.o.basesPerSeed)) {
      if (isSeedOwned(ctx, it.id)) addCand(ctx, it, 'origin', 'author', [], null, null);
    }
    ctx.http.tick();
  }
}

async function expandChildrenOf(ctx: ScanContext, parent: Cand, via: string): Promise<void> {
  for (const k of await listModels(ctx, `filter=${enc(`base_model:${parent.id}`)}`, ctx.o.children)) {
    if (lower(k.id) === parent.key) continue;
    if (isSeedOwned(ctx, k.id)) addCand(ctx, k, 'origin', via, [], null, null);
    else addCand(ctx, k, 'derived', via, [parent.id, ...parent.hints], null, null);
  }
}

/** 2-3. Direct children of the most-downloaded origin repos, then children of finetune/merge children. */
export async function expandDepth(ctx: ScanContext): Promise<void> {
  const { o, http, excluded } = ctx;
  const originsByDl = [...ctx.cands.values()].filter((c) => c.tier === 'origin').sort(byDownloads);
  const baseKeys = new Set(originsByDl.slice(0, o.expandBases).map((c) => c.key));
  for (const s of ctx.seeds) {
    originsByDl.filter((c) => lower(ownerOf(c.id)) === lower(s.handle)).slice(0, 2).forEach((c) => baseKeys.add(c.key));
  }
  const bases = originsByDl.filter((c) => baseKeys.has(c.key) && !excluded.has(c.key));
  http.setStage('depth1', o.children > 0 ? bases.length : 0);
  if (o.children > 0) {
    for (const b of bases) {
      await expandChildrenOf(ctx, b, 'depth1');
      http.tick();
    }
  }
  if (o.depth >= 2 && o.children > 0) {
    const second = [...ctx.cands.values()]
      .filter((c) => c.tier === 'derived' && !excluded.has(c.key))
      .filter((c) => {
        const rel = normRelation(declaredParents(c.item).rawRelation);
        return rel === 'finetune' || rel === 'merge';
      })
      .sort(byDownloads)
      .slice(0, o.expandChildren);
    http.setStage('depth2', second.length);
    for (const c of second) {
      await expandChildrenOf(ctx, c, 'depth2');
      http.tick();
    }
  } else {
    ctx.log('[stage] depth2: skipped');
  }
}

/**
 * 4. Keyword and pipeline sweeps. Every sweep list is collected first, then unique results are classified
 * by downloads (desc): when the walk budget runs out, the least-downloaded results are left unclassified.
 */
export async function sweep(ctx: ScanContext): Promise<void> {
  const { o, sf, http } = ctx;
  const sweeps: [string, string][] = [
    ...sf.sweepKeywords.map((k): [string, string] => ['search', k]),
    ...sf.pipelines.map((p): [string, string] => ['pipeline_tag', p]),
  ];
  const stats = { origin: 0, derived: 0, nameMatch: 0, dropped: 0 };
  const swept = new Map<string, HubItem>();
  http.setStage('sweeps', o.sweepLimit > 0 ? sweeps.length : 0);
  if (o.sweepLimit > 0) {
    for (const [param, value] of sweeps) {
      for (const it of await listModels(ctx, `${param}=${enc(value)}`, o.sweepLimit)) {
        const key = lower(it.id);
        if (!swept.has(key)) swept.set(key, it);
      }
      http.tick();
    }
  }
  const queue = [...swept.values()]
    .map((item) => ({ id: item.id, item }))
    .sort(byDownloads)
    .filter((x) => !ctx.cands.has(lower(x.id)));
  http.setStage('sweep-classify', queue.length);
  for (const { item: it } of queue) {
    if (isSeedOwned(ctx, it.id)) {
      addCand(ctx, it, 'origin', 'sweep', [], null, null);
      stats.origin++;
    } else {
      const w = await walk(ctx, nodeFromItem(it), [], ctx.walkBudget);
      const ns = w.reached ? null : nameSeedOf(ctx, it.id);
      if (w.reached) {
        addCand(ctx, it, 'derived', 'sweep', [], w, null);
        stats.derived++;
      } else if (ns) {
        addCand(ctx, it, 'name-match', 'sweep', [], null, ns);
        stats.nameMatch++;
      } else stats.dropped++;
    }
    http.tick();
  }
  ctx.log(`[sweeps] new origin ${stats.origin}, derived ${stats.derived}, name-match ${stats.nameMatch}, ` +
    `dropped ${stats.dropped}; walk lookups ${ctx.walkBudget.used}/${o.maxWalk}, cut by budget ${ctx.walkBudget.cut}`);
}

/** 5. Selection: two guaranteed origin repos per seed, then the rest of the pool by downloads. No requests. */
export function selectRows(ctx: ScanContext): void {
  const { o } = ctx;
  const removed = { exclude: 0, private: 0, disabled: 0 };
  ctx.pool = [...ctx.cands.values()]
    .filter((c) => {
      if (ctx.excluded.has(c.key)) return (removed.exclude++, false);
      if (c.item.private === true) return (removed.private++, false);
      if (c.item.disabled === true) return (removed.disabled++, false);
      return true;
    })
    .sort(byDownloads);
  ctx.log(
    `[select] candidates ${ctx.cands.size}; ` +
      `removed exclude=${removed.exclude} private=${removed.private} disabled=${removed.disabled}`,
  );
  let selected: Cand[] = [];
  let chosen = new Set<string>();
  for (const s of ctx.seeds) {
    for (const c of ctx.pool.filter(originOf(lower(s.handle))).slice(0, 2)) {
      if (!chosen.has(c.key)) {
        chosen.add(c.key);
        selected.push(c);
        ctx.guaranteed.set(c.key, lower(s.handle));
      }
    }
  }
  if (selected.length > o.maxRows) {
    selected = selected.sort(byDownloads).slice(0, o.maxRows);
    chosen = new Set(selected.map((c) => c.key));
  }
  for (const c of ctx.pool) {
    if (selected.length >= o.maxRows) break;
    if (!chosen.has(c.key)) {
      chosen.add(c.key);
      selected.push(c);
    }
  }
  selected.sort(byDownloads);
  ctx.selected = selected;
  ctx.chosen = chosen;
  ctx.log(`[select] ${selected.length} row(s) selected (max ${o.maxRows})`);
}

/**
 * 6. Single-repo detail (with file list) for each selected row. A row whose detail answers 404/401 is
 * replaced from the unselected pool (downloads order); a dropped seed-guaranteed row is replaced by that
 * seed's next origin repo first.
 */
export async function fetchDetails(ctx: ScanContext): Promise<void> {
  const { http, log } = ctx;
  http.setStage('detail', ctx.selected.length);
  const spare = ctx.pool.filter((c) => !ctx.chosen.has(c.key));
  const queue = [...ctx.selected];
  while (queue.length > 0) {
    const c = queue.shift() as Cand;
    const r = await http.get(modelUrl(c.id, true));
    http.tick();
    if (r.status === 200 && isItem(r.body)) {
      ctx.details.set(c.key, r.body);
      register(ctx, r.body);
      ctx.kept.push(c);
      continue;
    }
    log(`[drop] ${c.id}: detail HTTP ${r.status}`);
    if (r.status !== 404 && r.status !== 401) continue;
    const seedKey = ctx.guaranteed.get(c.key);
    let i = seedKey ? spare.findIndex(originOf(seedKey)) : -1;
    if (i < 0) i = spare.length ? 0 : -1;
    if (i < 0) continue;
    const repl = spare.splice(i, 1)[0];
    if (seedKey && originOf(seedKey)(repl)) ctx.guaranteed.set(repl.key, seedKey);
    log(`[refill] ${repl.id} replaces ${c.id}`);
    queue.push(repl);
  }
}

/** 7. Account type (org/user) of every non-seed uploader among the kept rows. */
export async function resolveAuthors(ctx: ScanContext): Promise<void> {
  for (const s of ctx.resolved) ctx.authorType.set(lower(s.handle), s.accountType);
  const toLookup = uniq(ctx.kept.map(authorOf).filter((a) => !ctx.seedByKey.has(lower(a))));
  ctx.http.setStage('authors', toLookup.length);
  for (const a of toLookup) {
    ctx.authorType.set(lower(a), (await accountOf(ctx, a)).type);
    ctx.http.tick();
  }
}

/** 8. Lineage completion (may look up parents), then one pure buildRow per kept candidate. */
export async function buildRows(ctx: ScanContext): Promise<void> {
  const { http, log } = ctx;
  http.setStage('lineage', ctx.kept.length);
  // Ancestor safetensors totals from data already in hand: detail responses, candidate list items, walk responses.
  const stOf = (id: string): number | null => {
    const k = lower(id);
    const cand = ctx.cands.get(k);
    return stTotal(ctx.details.get(k)) ?? stTotal(cand ? cand.item : undefined) ?? ctx.walkSt.get(k) ?? null;
  };
  for (const c of ctx.kept) {
    let w: WalkResult;
    if (c.tier === 'name-match') w = { reached: false, root: null, lineage: [] };
    else if (c.walk) w = c.walk;
    else {
      w = await walk(ctx, nodeFromItem(c.item), c.hints, ctx.lineageBudget);
      if (ctx.lineageBudget.cutInWalk) ctx.cutRows.push(c.id);
    }
    if (c.tier !== 'name-match' && !w.reached) {
      // Cannot happen for expansion finds (their hint parent is seed-owned); keep the row honest if it does.
      log(`[warn] ${c.id}: ${c.tier} candidate without a seed in its traced lineage; skipped`);
      http.tick();
      continue;
    }
    // origin: the uploading seed account itself (its root may still be another seed's repo);
    // derived: the seed owning the root; name-match: the seed whose keyword matched.
    const seedKey =
      c.tier === 'origin' ? lower(ownerOf(c.id)) : w.root ? lower(ownerOf(w.root)) : lower(c.nameSeed ?? '');
    const seed = ctx.seedByKey.get(seedKey);
    if (!seed) {
      log(`[warn] ${c.id}: no seed for root; skipped`);
      http.tick();
      continue;
    }
    ctx.rows.push(buildRow({
      cand: c,
      detail: ctx.details.get(c.key) as HubItem,
      walk: w,
      seed,
      authorType: ctx.authorType.get(lower(authorOf(c))) ?? 'unknown',
      keywords: ctx.sf,
      stOf,
    }));
    http.tick();
  }
  const lb = ctx.lineageBudget;
  log(`[lineage] lookups ${lb.used}/${lb.max}, cut by budget ${lb.cut}`);
  if (ctx.cutRows.length) {
    ctx.warnings.push(
      `${ctx.cutRows.length} row(s) had lineage lookups cut by the stage-8 budget (${lb.max}); ` +
        `root/lineage may be incomplete: ${ctx.cutRows.join(', ')}`,
    );
  }
}

/** Optional: same-name repo check on ModelScope (origin rows only). A block there ends only this stage. */
export async function checkModelScope(ctx: ScanContext): Promise<void> {
  if (!ctx.o.modelscope) return;
  const { http, log } = ctx;
  const origins = ctx.rows.filter((r) => r.tier === 'origin');
  http.setStage('modelscope', origins.length);
  let found = 0;
  for (const r of origins) {
    try {
      const res = await http.get(msUrl(r.id));
      const body = typeof res.body === 'object' && res.body !== null ? (res.body as { Code?: unknown }) : {};
      if (res.status === 200 && body.Code === 200) {
        r.modelscope = `${MS}/models/${r.id}`;
        found++;
      }
    } catch (e) {
      if (!(e instanceof StopError)) throw e;
      // Hugging Face results are unaffected.
      log(`[modelscope] stopped on HTTP ${e.status} from ${e.url}; body: ${e.snippet}`);
      log('[modelscope] remaining rows keep modelscope = null');
      break;
    }
    http.tick();
  }
  log(`[modelscope] ${found}/${origins.length} origin row(s) confirmed`);
}

/** 9. Final ordering, statistics, and the snapshot object. No requests. */
export function summarize(ctx: ScanContext): Snapshot {
  const { o, rows, http } = ctx;
  rows.sort((a, b) => b.downloads - a.downloads || cmpId(a.id, b.id));
  const byTier: Record<Tier, number> = { origin: 0, derived: 0, 'name-match': 0 };
  const byRisk: Record<Risk, number> = { high: 0, elevated: 0, moderate: 0 };
  const byCountry: Snapshot['stats']['byCountry'] = {};
  let totalBytes = 0;
  for (const r of rows) {
    byTier[r.tier]++;
    byRisk[r.risk]++;
    byCountry[r.country] = (byCountry[r.country] ?? 0) + 1;
    totalBytes += r.sizeBytes ?? 0;
  }
  return {
    schema: SCHEMA_ID,
    generatedAt: new Date(ctx.clock()).toISOString(),
    generator: TOOL,
    bill: { ...BILL },
    scan: {
      maxRows: o.maxRows,
      basesPerSeed: o.basesPerSeed,
      expandBases: o.expandBases,
      childrenPerBase: o.children,
      depth: o.depth,
      intervalMs: o.intervalMs,
      requests: http.requests,
      anonymous: http.token === null,
      expandChildren: o.expandChildren,
      sweepLimit: o.sweepLimit,
      maxWalk: o.maxWalk,
      modelscope: o.modelscope,
    },
    seeds: ctx.resolved,
    stats: {
      rows: rows.length,
      byTier,
      byRisk,
      byCountry,
      totalBytes,
      uniqueAuthors: new Set(rows.map((r) => lower(r.author))).size,
    },
    rows,
  };
}

export async function runScan(
  o: Options,
  sf: SeedsFile,
  http: HttpClient,
  log: (s: string) => void,
  warnings: string[] = [],
  clock: () => number = Date.now,
): Promise<Snapshot> {
  const ctx = createContext(o, sf, http, log, warnings, clock);
  await collectSeeds(ctx);
  await expandDepth(ctx);
  await sweep(ctx);
  selectRows(ctx);
  await fetchDetails(ctx);
  await resolveAuthors(ctx);
  await buildRows(ctx);
  await checkModelScope(ctx);
  return summarize(ctx);
}
