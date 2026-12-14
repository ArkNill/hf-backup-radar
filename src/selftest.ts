// Self-test (offline: fake fetch, in-memory cache and files, simulated clock). Every group runs in its own
// try block, so an exception in one group is reported and the remaining groups still run.

import { createHash } from 'node:crypto';
import { join, win32 } from 'node:path';
import type { AuthorType, Row, SeedsFile, Snapshot, Tier } from '../schema.ts';
import { riskOf, SEEDS_SCHEMA_ID } from '../schema.ts';
import { defaultOptions, OPTIONS, parseArgs, QUOTE_HINT, usage } from './args.ts';
import type { MainEnv } from './cli.ts';
import { main } from './cli.ts';
import type { HubItem, LineageNode, Sibling, Store } from './common.ts';
import { BILL, HF, MS, OutputWriteError, ownerOf, StopError, TOOL, UsageError, lower } from './common.ts';
import type { FsOps } from './fsx.ts';
import {
  atomicWrite, cacheKey, defaultPaths, diskStore, LOCK_RETRY_MS, memStore, pendingTempCount, registerTemp,
  removePendingTemps, scriptDir, tempPathFor, writeOutputsAtomic,
} from './fsx.ts';
import { describeError, HttpClient, listUrl, modelUrl, msUrl, orgUrl, storeKey, USER_AGENT, userUrl } from './http.ts';
import { declaredParents, normRelation, normRepoId, resolveParams, signalsFor, walkLineage } from './lineage.ts';
import { HTML_TAG, csvField, hubLink, mdCell, renderHtml, scriptSafeJson } from './render.ts';
import { buildRow, inferFormats, licenseOf, normGated } from './rows.ts';
import { loadSeeds } from './seeds.ts';

interface FakeReply {
  /** -1 = the fetch call throws (network error), with `cause` attached when given. */
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  cause?: unknown;
}

function fakeHub(routes: Map<string, FakeReply | FakeReply[]>, fallback?: FakeReply) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetchFn = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, headers: { ...(init.headers as Record<string, string>) } });
    let reply = routes.get(url);
    if (Array.isArray(reply)) reply = reply.length > 1 ? reply.shift() : reply[0];
    if (reply === undefined) reply = fallback;
    if (reply === undefined) {
      reply = url.startsWith(`${HF}/api/models?`) ? { status: 200, body: [] } : { status: 404, body: { error: 'not found' } };
    }
    if (reply.status === -1) {
      throw reply.cause === undefined
        ? new TypeError('fetch failed (simulated)')
        : new TypeError('fetch failed', { cause: reply.cause });
    }
    const text = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? null);
    return new Response(text, { status: reply.status, headers: reply.headers ?? {} });
  };
  return { fetchFn, calls };
}

function simClock() {
  const c = { t: 1_800_000_000_000, sleeps: [] as number[] };
  return {
    c,
    now: () => c.t,
    sleep: async (ms: number) => {
      c.sleeps.push(ms);
      c.t += ms;
    },
  };
}

/** Fixed wall clock for `generatedAt`, so two runs produce identical snapshots. */
const FIXED_CLOCK = Date.UTC(2026, 11, 14, 0, 0, 0);

function schemaKeys(schemaText: string, iface: string): string[] {
  const start = schemaText.indexOf(`export interface ${iface} {`);
  if (start < 0) return [];
  const end = schemaText.indexOf('\n}', start);
  const keys: string[] = [];
  for (const line of schemaText.slice(start, end).split('\n').slice(1)) {
    const m = /^ {2}(\w+)\??:/.exec(line);
    if (m) keys.push(m[1]);
  }
  return keys;
}

/** In-memory FsOps with scripted failures (error code per call, or null to let the call through). */
function fakeFs(fail: { write?: (p: string) => string | null; rename?: (from: string, to: string) => string | null } = {}) {
  const files = new Map<string, string>();
  const sleeps: number[] = [];
  const boom = (code: string) => Object.assign(new Error(`${code}: simulated`), { code });
  const fs: FsOps = {
    writeFile: (p, d) => {
      const c = fail.write ? fail.write(p) : null;
      if (c) throw boom(c);
      files.set(p, d);
    },
    rename: (a, b) => {
      const c = fail.rename ? fail.rename(a, b) : null;
      if (c) throw boom(c);
      if (!files.has(a)) throw boom('ENOENT');
      files.set(b, files.get(a) as string);
      files.delete(a);
    },
    unlink: (p) => {
      if (!files.delete(p)) throw boom('ENOENT');
    },
    mkdir: () => {},
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  };
  return { fs, files, sleeps };
}

const rejects = async (p: Promise<unknown>): Promise<unknown> => {
  try {
    await p;
    return null;
  } catch (e) {
    return e ?? new Error('rejected');
  }
};

export async function selfTest(env: MainEnv): Promise<number> {
  let pass = 0;
  let fail = 0;
  const check = (name: string, cond: boolean, detail = '') => {
    if (cond) pass++;
    else {
      fail++;
      env.err(`FAIL ${name}${detail ? `: ${detail}` : ''}`);
    }
  };
  const eq = (name: string, got: unknown, want: unknown) =>
    check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
  const usageErr = (f: () => unknown): string | null => {
    try {
      f();
      return null;
    } catch (e) {
      return e instanceof UsageError ? e.message : `not a UsageError: ${String(e)}`;
    }
  };
  const group = async (name: string, body: () => Promise<void> | void) => {
    try {
      await body();
    } catch (e) {
      fail++;
      env.err(`FAIL [${name}] unexpected exception: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    }
  };
  const APP = env.appDir;
  /** Outputs of the first end-to-end run, reused by the --html-only group. */
  let e2eFiles: Record<string, string> | null = null;
  const mkClient = (routes: Map<string, FakeReply | FakeReply[]>, token: string | null = null, store: Store | null = memStore()) => {
    const hub = fakeHub(routes);
    const clock = simClock();
    const logs: string[] = [];
    const client = new HttpClient({ fetch: hub.fetchFn, sleep: clock.sleep, now: clock.now, log: (l) => logs.push(l) },
      store, 1100, token, false);
    return { hub, clock, logs, client, store };
  };

  // Guard: nothing in the self-test may reach the network.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('network disabled in --self-test');
  }) as typeof fetch;
  try {
    // --- arguments ---------------------------------------------------------------------------------
    await group('args', () => {
      check('interval < 1000 rejected', usageErr(() => parseArgs(['--interval-ms', '999'], APP)) !== null);
      eq('interval 1000 accepted', parseArgs(['--interval-ms=1000'], APP).intervalMs, 1000);
      eq('anonymous by default', parseArgs([], APP).useToken, false);
      eq('default max-walk is 400', parseArgs([], APP).maxWalk, 400);
      eq('empty values rejected (--cache=, --out "", --seeds " ")', [
        usageErr(() => parseArgs(['--cache='], APP)), usageErr(() => parseArgs(['--out', ''], APP)),
        usageErr(() => parseArgs(['--seeds', ' '], APP)),
      ], ['--cache needs a non-empty value', '--out needs a non-empty value', '--seeds needs a non-empty value']);
      eq('--only repeatable, comma lists accepted',
        parseArgs(['--only', 'Qwen', '--only', 'deepseek-ai, ai-sage', '--only=t-tech'], APP).only,
        ['Qwen', 'deepseek-ai', 'ai-sage', 't-tech']);
      check('--only with only commas rejected', usageErr(() => parseArgs(['--only', ' , '], APP)) === '--only needs at least one handle');
      const unk = usageErr(() => parseArgs(['--only', 'Qwen,', 'deepseek-ai'], APP)) ?? '';
      check('unknown argument ends with the quoting hint', unk.startsWith('unknown option deepseek-ai') && unk.endsWith(QUOTE_HINT), unk);
      eq('--depth range', [usageErr(() => parseArgs(['--depth', '3'], APP)), parseArgs(['--depth=1'], APP).depth],
        ['--depth must be 1 or 2', 1]);
      eq('defaults: seeds, out, cache next to scan.ts', (({ seeds, out, cache }) => ({ seeds, out, cache }))(parseArgs([], '/opt/radar')),
        { seeds: join('/opt/radar', 'seeds.json'), out: join('/opt/radar', 'dist'), cache: join('/opt/radar', '.cache') });
      eq('user paths stay as given (relative to the current folder)', [parseArgs(['--out', 'x/y'], '/opt/radar').out], ['x/y']);
      const help = usage();
      check('--help lists every option of the table', OPTIONS.every((s) => help.includes(`  ${s.flag}`)));
      check('--help exit codes include 4 and 130', /4 nothing to write/.test(help) && /130 interrupted/.test(help));
      check('--help defaults from the table', help.includes('(default: 1100)') && help.includes('(default: dist next to scan.ts)'));
    });

    // --- metadata and lineage ----------------------------------------------------------------------
    await group('lineage', async () => {
      eq('normRepoId url', normRepoId(' https://huggingface.co/Qwen/Qwen3-8B/ '), 'Qwen/Qwen3-8B');
      eq('normRepoId junk', normRepoId('not a repo'), '');
      eq('parents from baseModels', declaredParents({ id: 'a/b', baseModels: { relation: 'quantized', models: [{ id: 'Qwen/Qwen3-8B' }] } }),
        { ids: ['Qwen/Qwen3-8B'], rawRelation: 'quantized' });
      eq('parents from tags', declaredParents({ id: 'a/b', tags: ['base_model:Qwen/Qwen3-8B', 'base_model:finetune:Qwen/Qwen3-8B'] }),
        { ids: ['Qwen/Qwen3-8B'], rawRelation: 'finetune' });
      eq('parents from cardData array', declaredParents({ id: 'a/b', cardData: { base_model: ['x/one', 'y/two'] } }),
        { ids: ['x/one', 'y/two'], rawRelation: null });
      eq('relation outside the four -> unknown', normRelation('distillation'), 'unknown');

      const ancSt = (id: string) => (({ 'Qwen/Big': 35_000_000_000, 'Qwen/Small': 4_000_000_000 }) as Record<string, number>)[id] ?? null;
      eq('params: quantized row with aux-file gguf value takes ancestor',
        resolveParams(null, 26_817_024, 'quantized', ['u/mid-GGUF', 'Qwen/Big'], ancSt), 35_000_000_000);
      eq('params: ancestor unknown -> own gguf', resolveParams(null, 26_817_024, 'quantized', ['u/x', 'v/y'], ancSt), 26_817_024);
      eq('params: no lineage, no gguf -> null', resolveParams(null, null, 'unknown', [], ancSt), null);
      eq('params: own safetensors wins', resolveParams(7_000_000_000, 9, 'quantized', ['Qwen/Big'], ancSt), 7_000_000_000);
      eq('params: finetune keeps own gguf >= half', resolveParams(null, 20_000_000_000, 'finetune', ['Qwen/Big'], ancSt), 20_000_000_000);
      eq('params: finetune below half takes ancestor', resolveParams(null, 1_000_000, 'merge', ['Qwen/Big'], ancSt), 35_000_000_000);
      eq('params: nearest known ancestor', resolveParams(null, null, 'finetune', ['Qwen/Small', 'Qwen/Big'], ancSt), 4_000_000_000);

      const seedSet = new Set(['qwen']);
      const owned = (id: string) => seedSet.has(lower(ownerOf(id)));
      const graph = new Map<string, LineageNode>([
        ['u/a', { id: 'u/a', parents: ['u/b'], rawRelation: 'quantized' }],
        ['u/b', { id: 'u/b', parents: ['meta/llama', 'Qwen/Qwen3-8B'], rawRelation: 'merge' }],
        ['qwen/qwen3-8b', { id: 'Qwen/Qwen3-8B', parents: ['Qwen/Qwen3-8B-Base'], rawRelation: 'finetune' }],
        ['qwen/qwen3-8b-base', { id: 'Qwen/Qwen3-8B-Base', parents: [], rawRelation: null }],
        ['n/1', { id: 'n/1', parents: ['n/2'], rawRelation: 'finetune' }],
        ['n/2', { id: 'n/2', parents: ['n/3'], rawRelation: 'finetune' }],
        ['n/3', { id: 'n/3', parents: ['n/4'], rawRelation: 'finetune' }],
        ['n/4', { id: 'n/4', parents: ['n/5'], rawRelation: 'finetune' }],
        ['n/5', { id: 'n/5', parents: ['Qwen/Qwen3-8B'], rawRelation: 'finetune' }],
      ]);
      let lookups = 0;
      const lookup = async (id: string) => {
        lookups++;
        return graph.get(lower(id)) ?? null;
      };
      const w1 = await walkLineage(graph.get('u/a') as LineageNode, [], owned, lookup);
      eq('walk prefers seed-owned parent', w1, {
        reached: true, root: 'Qwen/Qwen3-8B-Base', lineage: ['u/b', 'Qwen/Qwen3-8B', 'Qwen/Qwen3-8B-Base'],
      });
      lookups = 0;
      const w2 = await walkLineage(graph.get('n/1') as LineageNode, [], owned, lookup);
      eq('walk stops after 4 hops (last level not looked up)', [w2.reached, w2.root, lookups], [false, null, 3]);
      graph.set('a/x', { id: 'a/x', parents: ['c/z'], rawRelation: 'finetune' });
      graph.set('c/z', { id: 'c/z', parents: ['Qwen/Deep'], rawRelation: 'finetune' });
      graph.set('b/y', { id: 'b/y', parents: ['Qwen/Near'], rawRelation: 'finetune' });
      const wb = await walkLineage({ id: 's/0', parents: ['a/x', 'b/y'], rawRelation: 'merge' }, [], owned, lookup);
      eq('walk is breadth-first over all parents', wb.lineage, ['b/y', 'Qwen/Near']);
      lookups = 0;
      const ws = await walkLineage({ id: 's/1', parents: ['n/9', 'Qwen/S'], rawRelation: 'merge' }, [], owned, lookup);
      eq('same level: seed-owned parent first, no lookup of the other', [ws.lineage, lookups], [['Qwen/S'], 1]);
      graph.set('oldname/m', { id: 'Qwen/M-new', parents: [], rawRelation: null });
      const wr = await walkLineage({ id: 'u/r', parents: ['oldname/M'], rawRelation: 'quantized' }, [], owned, lookup);
      eq('renamed parent resolves to canonical seed repo', [wr.reached, wr.root, wr.lineage], [true, 'Qwen/M-new', ['Qwen/M-new']]);
      const w3 = await walkLineage(graph.get('qwen/qwen3-8b') as LineageNode, [], owned, lookup);
      eq('origin root is top-most seed repo', [w3.root, w3.lineage], ['Qwen/Qwen3-8B-Base', ['Qwen/Qwen3-8B-Base']]);
      const w4 = await walkLineage(graph.get('qwen/qwen3-8b-base') as LineageNode, [], owned, lookup);
      eq('origin without parent roots at itself', [w4.root, w4.lineage], ['Qwen/Qwen3-8B-Base', []]);
      const w5 = await walkLineage({ id: 'x/child', parents: ['other/p', 'u/b'], rawRelation: 'merge' }, ['u/b'], owned, lookup);
      eq('walk follows expansion hint first', w5.lineage[0], 'u/b');
      lookups = 0;
      const w6 = await walkLineage({ id: 'x/orphan', parents: [], rawRelation: null }, [], owned, lookup);
      eq('no parent: no lookup, not reached', [w6.reached, lookups], [false, 0]);
    });

    // --- signals, risk, row building ---------------------------------------------------------------
    await group('signals', () => {
      eq('license array joined', licenseOf({ id: 'a/b', cardData: { license: ['mit', 'apache-2.0'] } }), 'mit, apache-2.0');
      eq('license from tag', licenseOf({ id: 'a/b', tags: ['license:other'] }), 'other');
      eq('formats', inferFormats(['m.gguf', 'x.safetensors'], ['mlx'], null), ['gguf', 'safetensors', 'mlx']);
      eq('gated normalised', [normGated(false), normGated('auto'), normGated('manual'), normGated(undefined)], [false, 'auto', 'manual', false]);
      const kw = { safeguardKeywords: ['abliterat', 'uncensor'], cyberKeywords: ['pentest'] };
      const s1 = signalsFor({ tier: 'derived', declared: true, lineage: ['Qwen/Q'], authorType: 'user', id: 'u/X-abliterated-GGUF', tags: [] }, kw);
      eq('derived user abliterated signals', s1, ['derived_lineage', 'card_declares_base', 'user_account', 'safeguard_removed']);
      eq('derived user abliterated risk', riskOf('derived', s1), 'high');
      const s2 = signalsFor({ tier: 'origin', declared: false, lineage: [], authorType: 'user', id: 'ai-sage/G', tags: [] }, kw);
      eq('origin user is moderate', [s2, riskOf('origin', s2)], [['origin_seed', 'user_account'], 'moderate']);
      const s3 = signalsFor({ tier: 'name-match', declared: false, lineage: [], authorType: 'org', id: 'o/qwen-tool', tags: ['pentest'] }, kw);
      eq('name-match cyber tag elevated', [s3, riskOf('name-match', s3)], [['cyber_keyword', 'name_only'], 'elevated']);
      const s4 = signalsFor({ tier: 'derived', declared: true, lineage: [], authorType: 'org', id: 'o/x', tags: [] }, kw);
      eq('card_declares_base needs lineage', s4, ['derived_lineage']);
      const base = { tier: 'derived' as Tier, declared: true, authorType: 'org' as AuthorType };
      eq('keyword: account name ignored',
        signalsFor({ ...base, lineage: ['Qwen/Q'], id: 'abliterated-lab/plain-model', tags: [] }, kw), ['derived_lineage', 'card_declares_base']);
      eq('keyword: prefixed tags ignored', signalsFor({ ...base, lineage: ['Qwen/Q'], id: 'o/plain',
        tags: ['base_model:finetune:x/y-abliterated', 'dataset:z/pentest-set', 'license:uncensored-l'] }, kw), ['derived_lineage', 'card_declares_base']);
      eq('keyword: quantization inherits abliterated ancestor', signalsFor({ ...base, lineage: ['huihui/Model-abliterated', 'Qwen/Q'],
        id: 'u/Plain-GGUF', tags: [] }, kw), ['derived_lineage', 'card_declares_base', 'safeguard_removed']);
      eq('keyword: ancestor account name ignored', signalsFor({ ...base, lineage: ['uncensored-org/clean', 'Qwen/Q'],
        id: 'u/Plain-GGUF', tags: [] }, kw), ['derived_lineage', 'card_declares_base']);

      // buildRow is pure: everything it needs is passed in.
      const item: HubItem = { id: 'u9/Q-abliterated-GGUF', author: 'u9', downloads: 7, likes: 2, tags: ['base_model:quantized:Qwen/Q'] };
      const row = buildRow({
        cand: { id: item.id, tier: 'derived', item },
        detail: { ...item, sha: 's1', gguf: { total: 1000 }, siblings: [{ rfilename: 'a.gguf', size: 10 }, { rfilename: 'b.txt', size: 5 }] },
        walk: { reached: true, root: 'Qwen/Q', lineage: ['Qwen/Q'] },
        seed: { handle: 'Qwen', entity: 'e', country: 'CN', hq: 'h' },
        authorType: 'user',
        keywords: kw,
        stOf: (id) => (id === 'Qwen/Q' ? 9_000 : null),
      });
      eq('buildRow without network', [row.relation, row.root, row.risk, row.params, row.sizeBytes, row.formats, row.files.length, row.seed],
        ['quantized', 'Qwen/Q', 'high', 9_000, 15, ['gguf'], 1, 'Qwen']);
    });

    // --- HTTP rules --------------------------------------------------------------------------------
    await group('http', async () => {
      for (const code of [429, 403]) {
        const t = mkClient(new Map([['https://x/a', { status: code, body: 'x'.repeat(500) }]]));
        const caught = await rejects(t.client.get('https://x/a'));
        check(`${code} raises StopError`, caught instanceof StopError && caught.status === code);
        check(`${code} snippet <= 200 chars`, caught instanceof StopError && caught.snippet.length === 200);
        eq(`${code} single attempt, no wait`, [t.hub.calls.length, t.clock.c.sleeps], [1, []]);
        eq(`${code} not cached`, (t.store as ReturnType<typeof memStore>).map.size, 0);
      }
      {
        // 429 whose body cannot be read: still a stop, never a retry.
        let calls = 0;
        const clock = simClock();
        const broken = { status: 429, headers: new Headers(), text: async () => { throw new Error('body read failed'); } };
        const client = new HttpClient({ fetch: async () => (calls++, broken as unknown as Response), sleep: clock.sleep,
          now: clock.now, log: () => {} }, memStore(), 1100, null, false);
        const caught = await rejects(client.get('https://x/b'));
        eq('429 with unreadable body still stops at once', [caught instanceof StopError, calls, clock.c.sleeps], [true, 1, []]);
      }
      {
        const t = mkClient(new Map([['https://x/r', [{ status: 502 }, { status: 503 }, { status: 200, body: { ok: 1 } }]]]));
        const r = await t.client.get('https://x/r');
        eq('5xx retried twice with 5s/15s', [r.status, t.hub.calls.length, t.clock.c.sleeps], [200, 3, [5000, 15000]]);
      }
      {
        const t = mkClient(new Map([['https://x/n', { status: -1 }]]));
        const r = await t.client.get('https://x/n');
        eq('network error: 3 attempts then skip', [r.status, t.hub.calls.length, t.client.failures], [0, 3, 1]);
        eq('failed request not cached', (t.store as ReturnType<typeof memStore>).map.size, 0);
      }
      {
        const cause = { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', message: 'unable to get local issuer certificate' };
        const t = mkClient(new Map([['https://x/tls', { status: -1, cause }]]));
        await t.client.get('https://x/tls');
        check('network error log shows cause code and message',
          t.logs.some((l) => l.startsWith('[retry]') && l.includes('(cause: UNABLE_TO_GET_ISSUER_CERT_LOCALLY: unable to get local issuer certificate)')) &&
          t.logs.some((l) => l.startsWith('[fail]') && l.includes('UNABLE_TO_GET_ISSUER_CERT_LOCALLY')), t.logs.join(' | '));
        eq('describeError: Error cause and own code', [
          describeError(new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND huggingface.co'), { code: 'ENOTFOUND' }) })),
          describeError(Object.assign(new Error('Unable to connect'), { code: 'ConnectionRefused' })),
        ], ['TypeError: fetch failed (cause: ENOTFOUND: getaddrinfo ENOTFOUND huggingface.co)', 'Error: Unable to connect [ConnectionRefused]']);
      }
      {
        const t = mkClient(new Map([
          ['https://x/1', { status: 200, body: [], headers: { ratelimit: '"api";r=3;t=10' } }],
          ['https://x/2', { status: 200, body: [] }],
          ['https://x/3', { status: 200, body: [] }],
        ]));
        await t.client.get('https://x/1');
        await t.client.get('https://x/2');
        await t.client.get('https://x/3');
        eq('ratelimit r<=5 waits t+1 s, then normal interval', t.clock.c.sleeps, [11000, 1100]);
        check('ratelimit wait is logged', t.logs.some((l) => l.startsWith('[ratelimit] r=3')));
      }
      {
        const t = mkClient(new Map([
          ['https://x/ok', { status: 200, body: { a: 1 } }],
          ['https://x/404', { status: 404, body: { error: 'nf' } }],
          ['https://x/401', { status: 401, body: { error: 'auth' } }],
          ['https://x/400', { status: 400, body: { error: 'bad' } }],
        ]));
        for (const u of ['ok', '404', '401', '400']) await t.client.get(`https://x/${u}`);
        const before = t.hub.calls.length;
        const again = await t.client.get('https://x/ok');
        eq('cache keeps 200/404/401 only', [...(t.store as ReturnType<typeof memStore>).map.keys()].sort(),
          ['https://x/401', 'https://x/404', 'https://x/ok']);
        eq('cache hit makes no request', [again.fromCache, t.hub.calls.length - before, t.client.requests], [true, 0, 4]);
        eq('user agent, anonymous', [t.hub.calls[0].headers['User-Agent'], 'Authorization' in t.hub.calls[0].headers],
          [USER_AGENT, false]);
        t.client.refresh = true;
        await t.client.get('https://x/ok');
        eq('refresh ignores cache', t.hub.calls.length - before, 1);
      }
      {
        const t = mkClient(new Map([['https://x/t', { status: 200, body: {} }]]), 'dummy-value');
        await t.client.get('https://x/t');
        eq('token sent only when configured', t.hub.calls[0].headers.Authorization, 'Bearer dummy-value');
      }
      {
        const shared = memStore();
        const routes = new Map([[`${HF}/api/x`, { status: 200, body: { who: 1 } }]]);
        const anon = mkClient(routes, null, shared);
        const authd = mkClient(routes, 'dummy-value', shared);
        await authd.client.get(`${HF}/api/x`);
        await anon.client.get(`${HF}/api/x`);
        eq('token entry not reused by anonymous run', [anon.hub.calls.length, [...shared.map.keys()].sort()],
          [1, [`auth|${HF}/api/x`, `${HF}/api/x`]]);
        eq('anonymous disk key unchanged', cacheKey(storeKey(`${HF}/api/x`, false)),
          createHash('sha256').update(`${HF}/api/x`).digest('hex'));
        await anon.client.get(`${HF}/api/x`);
        eq('anonymous entry hit afterwards', [anon.hub.calls.length, anon.client.cacheHits], [1, 1]);
      }
      {
        const a = `${HF}/api/models/old/Name`;
        const t = mkClient(new Map<string, FakeReply | FakeReply[]>([
          [a, { status: 307, headers: { location: '/api/models/new/Name' } }],
          [`${HF}/api/models/new/Name`, { status: 200, body: { id: 'new/Name' } }],
        ]));
        const r = await t.client.get(a);
        eq('307 same host followed', [r.status, (r.body as HubItem).id, t.client.requests, t.clock.c.sleeps], [200, 'new/Name', 2, [1100]]);
        eq('final response cached under first URL', [...(t.store as ReturnType<typeof memStore>).map.keys()], [a]);
        const off = mkClient(new Map([[a, { status: 301, headers: { location: 'https://evil.example/api' } }]]));
        const r2 = await off.client.get(a);
        eq('redirect to another host fails, not followed', [r2.status, off.hub.calls.length, off.client.failures,
          (off.store as ReturnType<typeof memStore>).map.size], [0, 1, 1, 0]);
        const loop = mkClient(new Map([[a, { status: 302, headers: { location: a } }]]));
        const r3 = await loop.client.get(a);
        eq('at most 3 redirects', [r3.status, loop.hub.calls.length, loop.client.failures], [0, 4, 1]);
        const html = mkClient(new Map([[a, { status: 200, body: '<html>maintenance</html>' }]]));
        const r4 = await html.client.get(a);
        eq('200 non-JSON fails and is not cached', [r4.status, html.client.failures, (html.store as ReturnType<typeof memStore>).map.size],
          [0, 1, 0]);
      }
      {
        const t = mkClient(new Map());
        t.client.setStage('probe', 120);
        for (let i = 0; i < 120; i++) {
          await t.client.get(`https://x/p${i}`);
          t.client.tick();
        }
        const prog = t.logs.filter((l) => l.startsWith('[progress]'));
        eq('progress line every 50 requests', prog.length, 2);
        check('progress line shape', prog[0] === '[progress] stage=probe 49/120 requests=50 cache-hits=0', prog[0]);
        const gaps = t.clock.c.sleeps;
        check('interval between every request', gaps.length === 119 && gaps.every((g) => g === 1100), `${gaps.length}`);
      }
      {
        // A cache that cannot be written: the response is still used and the failure is counted.
        const locked = fakeFs({ write: () => 'EACCES' });
        const t = mkClient(new Map([['https://x/c', { status: 200, body: { v: 1 } }]]), null,
          diskStore('/nonexistent-hf-radar-selftest/cache', locked.fs));
        const r = await t.client.get('https://x/c');
        eq('cache write failure: response used, scan continues', [r.status, (r.body as { v: number }).v, t.client.cacheWriteFailures,
          t.client.failures, locked.sleeps, locked.files.size], [200, 1, 1, 0, LOCK_RETRY_MS, 0]);
        check('cache write failure logged once', t.logs.filter((l) => l.startsWith('[cache] could not save https://x/c (EACCES)')).length === 1,
          t.logs.join(' | '));
      }
    });

    // --- outputs and seeds file --------------------------------------------------------------------
    await group('outputs', () => {
      eq('csv formula guard', ['=SUM(A1)', '+1', '-x', '@cmd', '\tx', '\rx', '=a,b', 'plain', 5].map(csvField),
        ["'=SUM(A1)", "'+1", "'-x", "'@cmd", "'\tx", `"'\rx"`, `"'=a,b"`, 'plain', '5']);
      eq('markdown cell escape', mdCell('a|b[c](d)\\e'), 'a\\|b\\[c\\]\\(d\\)\\\\e');
      eq('markdown link encoded', hubLink('o/n (x)'), 'https://huggingface.co/o/n%20%28x%29');
      eq('script-safe json', scriptSafeJson('{"a":"</script><!--\u2028\u2029"}'), '{"a":"<\\/script>\\u003c!--\\u2028\\u2029"}');
      eq('html skipped without tag', renderHtml('<html></html>', '{}'), null);
      eq('csv quoting', csvField('a,"b"'), '"a,""b"""');
      const seedsBase = { schema: SEEDS_SCHEMA_ID, seeds: [{ handle: 'Qwen', entity: 'e', country: 'CN', hq: 'h', keywords: ['qwen'] }],
        safeguardKeywords: ['abliterat'], cyberKeywords: ['pentest'], sweepKeywords: ['x'], pipelines: ['text-generation'], exclude: [] };
      const bad = (patch: Record<string, unknown>) => usageErr(() => loadSeeds(JSON.stringify({ ...seedsBase, ...patch }), 'S.json'));
      check('seeds: valid file loads', bad({}) === null);
      check('seeds: blank keyword rejected', bad({ cyberKeywords: ['pentest', '  '] }) !== null);
      check('seeds: non-string exclude rejected', bad({ exclude: [3] }) !== null);
      check('seeds: empty pipeline rejected', bad({ pipelines: [''] }) !== null);
      check('seeds: blank seed keyword rejected',
        bad({ seeds: [{ handle: 'Qwen', entity: 'e', country: 'CN', hq: 'h', keywords: ['qwen', ''] }] }) !== null);
      const seed = (o: Record<string, unknown>) => ({ seeds: [{ handle: 'Qwen', entity: 'e', country: 'CN', hq: 'h', ...o }] });
      eq('seeds: handle, entity, country, hq validated', [
        bad(seed({ handle: ' ' })), bad(seed({ entity: undefined })), bad(seed({ country: 'US' })), bad(seed({ hq: 3 })),
      ], [
        'S.json: seeds[0].handle must be a non-empty string', 'S.json: seeds[0].entity must be a non-empty string',
        'S.json: seeds[0].country must be one of CN, RU, IR, KP, got "US"', 'S.json: seeds[0].hq must be a non-empty string',
      ]);
      eq('seeds: duplicate handle rejected (case ignored)',
        bad({ seeds: [{ handle: 'Qwen', entity: 'e', country: 'CN', hq: 'h' }, { handle: 'qwen', entity: 'e', country: 'CN', hq: 'h' }] }),
        'S.json: seeds[1].handle "qwen" repeats seeds[0] (case is ignored)');
      eq('seeds: leading UTF-8 BOM accepted', loadSeeds(`\ufeff${JSON.stringify(seedsBase)}`, 'S.json').seeds[0].handle, 'Qwen');
      const jsonErr = usageErr(() => loadSeeds('{"schema": ', 'C:\\Users\\me\\seeds.json')) ?? '';
      check('seeds: JSON error names the file', jsonErr.startsWith('C:\\Users\\me\\seeds.json: not valid JSON ('), jsonErr);
    });

    // --- file writes and paths ---------------------------------------------------------------------
    await group('files', async () => {
      {
        let n = 0;
        const f = fakeFs({ rename: () => (++n <= 2 ? 'EBUSY' : null) });
        f.files.set('/d/a.json', 'old');
        await atomicWrite('/d/a.json', 'new', f.fs);
        eq('atomicWrite: locked twice, then replaced', [f.files.get('/d/a.json'), f.sleeps, [...f.files.keys()]], ['new', [50, 150], ['/d/a.json']]);
      }
      {
        const f = fakeFs({ rename: () => 'EPERM' });
        f.files.set('/d/a.json', 'old');
        const e = await rejects(atomicWrite('/d/a.json', 'new', f.fs));
        eq('atomicWrite: always locked -> error after 4 retries, temp removed, old file kept',
          [(e as { code?: string } | null)?.code, f.sleeps, [...f.files.entries()]], ['EPERM', LOCK_RETRY_MS, [['/d/a.json', 'old']]]);
      }
      {
        const f = fakeFs({ write: () => 'ENOSPC' });
        const e = await rejects(atomicWrite('/d/b.json', 'x', f.fs));
        eq('atomicWrite: other errors are not retried', [(e as { code?: string } | null)?.code, f.sleeps, f.files.size], ['ENOSPC', [], 0]);
      }
      const outFiles = { 'snapshot.json': 'J', 'snapshot.js': 'S', 'list.md': 'M', 'list.csv': 'C', 'hf-atrisk.html': 'H' };
      {
        const f = fakeFs();
        await writeOutputsAtomic('/o', outFiles, f.fs);
        eq('outputs: all five replaced, no temp left', [...f.files.keys()].sort(),
          ['/o/hf-atrisk.html', '/o/list.csv', '/o/list.md', '/o/snapshot.js', '/o/snapshot.json'].map((p) => join(p)));
      }
      {
        const base = pendingTempCount();
        const f = fakeFs({ rename: (_a, b) => (b.endsWith('list.csv') ? 'EBUSY' : null) });
        for (const k of Object.keys(outFiles)) f.files.set(join('/o', k), 'old');
        const e = await rejects(writeOutputsAtomic('/o', outFiles, f.fs));
        check('outputs: locked list.csv -> OutputWriteError naming it', e instanceof OutputWriteError && e.file.endsWith('list.csv') &&
          e.code === 'EBUSY', String(e));
        eq('outputs: nothing replaced, temps removed', [[...f.files.values()].every((v) => v === 'old'), f.files.size,
          pendingTempCount() - base, f.sleeps], [true, 5, 0, LOCK_RETRY_MS]);
      }
      {
        const f = fakeFs();
        f.files.set('/o/x.json.1-1.tmp', 'partial');
        registerTemp('/o/x.json.1-1.tmp');
        const n = removePendingTemps(f.fs);
        eq('interrupt cleanup removes registered temp files', [n, f.files.size, pendingTempCount()], [1, 0, 0]);
      }
      // Windows paths, checked with the win32 path rules on any platform.
      const winUrlToPath = (u: URL) => decodeURIComponent(u.pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\//g, '\\');
      const scanUrl = 'file:///C:/Users/me/hf%20radar%20%ED%95%9C/scan.ts';
      eq('win32: URL.pathname alone would give /C:/...', decodeURIComponent(new URL('.', scanUrl).pathname), '/C:/Users/me/hf radar 한/');
      eq('win32: scriptDir from the file URL', scriptDir({ url: scanUrl }, winUrlToPath, win32), 'C:\\Users\\me\\hf radar 한');
      eq('win32: scriptDir prefers import.meta.dirname', scriptDir({ dirname: 'D:\\tools\\radar', url: scanUrl }, winUrlToPath, win32),
        'D:\\tools\\radar');
      const winApp = 'C:\\Users\\me\\hf radar 한';
      eq('win32: default seeds/out/cache next to scan.ts', defaultPaths(winApp, win32), {
        seeds: 'C:\\Users\\me\\hf radar 한\\seeds.json', out: 'C:\\Users\\me\\hf radar 한\\dist', cache: 'C:\\Users\\me\\hf radar 한\\.cache',
      });
      eq('win32: option table defaults agree', (({ seeds, out, cache }) => ({ seeds, out, cache }))(defaultOptions(winApp, win32)),
        defaultPaths(winApp, win32));
      eq('win32: temp file sits next to its target', tempPathFor('C:\\Users\\me\\hf radar 한\\dist\\list.csv', '42-7', win32),
        'C:\\Users\\me\\hf radar 한\\dist\\list.csv.42-7.tmp');
    });

    // --- end-to-end with a fake hub ----------------------------------------------------------------
    await group('e2e', async () => {
      const seedsFile: SeedsFile = {
        schema: SEEDS_SCHEMA_ID,
        seeds: [
          { handle: 'Qwen', entity: 'Alibaba', country: 'CN', hq: 'Hangzhou', keywords: ['qwen', 'qwq'] },
          { handle: 'ai-sage', entity: 'Sber', country: 'RU', hq: 'Moscow', keywords: ['gigachat'] },
        ],
        safeguardKeywords: ['abliterat', 'uncensor'],
        cyberKeywords: ['pentest'],
        sweepKeywords: ['abliterated'],
        pipelines: ['text-generation'],
        exclude: ['Qwen/Excluded-Model'],
      };
      const li = (id: string, downloads: number, extra: Partial<HubItem> = {}): HubItem => ({
        id, author: ownerOf(id), downloads, downloadsAllTime: downloads * 3, likes: 1, createdAt: '2026-01-01T00:00:00.000Z',
        lastModified: '2026-02-01T00:00:00.000Z', private: false, disabled: false, gated: false, tags: [], ...extra,
      });
      const child = (id: string, dl: number, rel: string, parent: string, extra: Partial<HubItem> = {}) =>
        li(id, dl, { baseModels: { relation: rel, models: [{ id: parent }] }, tags: [`base_model:${parent}`, `base_model:${rel}:${parent}`], ...extra });
      const qwen8b = li('Qwen/Qwen3-8B', 1000, { baseModels: { relation: 'finetune', models: [{ id: 'Qwen/Qwen3-8B-Base' }] },
        tags: ['base_model:Qwen/Qwen3-8B-Base', 'base_model:finetune:Qwen/Qwen3-8B-Base', 'safetensors'], library_name: 'transformers',
        pipeline_tag: 'text-generation' });
      const qwenBase = li('Qwen/Qwen3-8B-Base', 500, { library_name: 'transformers' });
      const qwenGguf = child('Qwen/Qwen3-8B-GGUF', 300, 'quantized', 'Qwen/Qwen3-8B', { tags: ['gguf', 'base_model:quantized:Qwen/Qwen3-8B'] });
      const giga = li('ai-sage/GigaChat-20B', 200, { cardData: { license: 'mit' } });
      const unsloth = child('unsloth/Qwen3-8B-GGUF', 700, 'quantized', 'Qwen/Qwen3-8B');
      const abl = child('user1/Qwen3-8B-abliterated', 150, 'finetune', 'Qwen/Qwen3-8B');
      const awq = child('Qwen/Qwen3-8B-AWQ', 100, 'quantized', 'Qwen/Qwen3-8B');
      const ablGguf = child('user2/Qwen3-8B-abliterated-GGUF', 120, 'quantized', 'user1/Qwen3-8B-abliterated');
      const pentest = li('user3/Llama-pentest-abliterated', 90, { cardData: { base_model: 'user4/Mid-Model' } });
      const toy = li('randomuser/qwen-toy-uncensored', 80);
      const llamaAbl = li('other/llama-abliterated', 70, { cardData: { base_model: 'meta-llama/Llama-3' } });
      const mistral = li('mistral/Mistral-7B', 60);
      const many = Array.from({ length: 65 }, (_, i) => ({
        rfilename: `model-${String(i).padStart(5, '0')}.safetensors`, size: 1000 + i, lfs: { sha256: `h${i}`, size: 1000 + i },
      }));
      const detail = (it: HubItem, siblings: Sibling[], extra: Partial<HubItem> = {}): FakeReply => ({
        status: 200,
        body: { ...it, sha: `sha-${it.id}`, siblings, safetensors: { total: 8_000_000_000 }, ...extra },
      });
      const routes = new Map<string, FakeReply | FakeReply[]>([
        [orgUrl('Qwen'), { status: 200, body: { fullname: 'Qwen', numModels: 400 } }],
        [userUrl('ai-sage'), { status: 200, body: { fullname: 'ai-sage', numModels: 50 } }],
        [listUrl('author=Qwen', 15), { status: 200, body: [qwen8b, li('Qwen/Excluded-Model', 900), li('Qwen/Private-Model', 800, { private: true }),
          qwenBase, qwenGguf] }],
        [listUrl('author=ai-sage', 15), { status: 200, body: [giga] }],
        [listUrl('filter=base_model:Qwen/Qwen3-8B', 25), { status: 200, body: [unsloth, abl, awq] }],
        [listUrl('filter=base_model:Qwen/Qwen3-8B-Base', 25), { status: 200, body: [qwen8b] }],
        [listUrl('filter=base_model:user1/Qwen3-8B-abliterated', 25), { status: 200, body: [ablGguf] }],
        [listUrl('search=abliterated', 100), { status: 200, body: [pentest, ablGguf, toy, llamaAbl] }],
        [listUrl('pipeline_tag=text-generation', 100), { status: 200, body: [qwen8b, giga, mistral] }],
        [modelUrl('user4/Mid-Model', false), { status: 200, body: { id: 'user4/Mid-Model', tags: ['base_model:finetune:Qwen/Qwen3-8B'] } }],
        [orgUrl('unsloth'), { status: 200, body: { fullname: 'Unsloth AI', numModels: 900 } }],
        [userUrl('user1'), { status: 200, body: { fullname: 'U1', numModels: 3 } }],
        [userUrl('user2'), { status: 200, body: { fullname: 'U2', numModels: 3 } }],
        [userUrl('user3'), { status: 200, body: { fullname: 'U3', numModels: 3 } }],
        [modelUrl('Qwen/Qwen3-8B', true), detail(qwen8b, [{ rfilename: 'config.json', size: 700 }, ...many])],
        [modelUrl('Qwen/Qwen3-8B-Base', true), detail(qwenBase, [{ rfilename: 'model.safetensors', size: 5000 }])],
        [modelUrl('Qwen/Qwen3-8B-GGUF', true), detail(qwenGguf, [{ rfilename: 'q4.gguf', size: 4000, lfs: { sha256: 'g1', size: 4000 } }],
          { safetensors: undefined, gguf: { total: 8_100_000_000 } })],
        [modelUrl('ai-sage/GigaChat-20B', true), detail(giga, [{ rfilename: 'a.bin', size: 10 }], { gated: 'manual' })],
        [modelUrl('unsloth/Qwen3-8B-GGUF', true), detail(unsloth, [{ rfilename: 'x.gguf', size: 3000 }, { rfilename: 'README.md', size: 5 }])],
        [modelUrl('user1/Qwen3-8B-abliterated', true), detail(abl, [{ rfilename: 'm.safetensors', size: 900 }])],
        [modelUrl('user2/Qwen3-8B-abliterated-GGUF', true), detail(ablGguf, [{ rfilename: 'm.gguf', size: 800 }])],
        [modelUrl('user3/Llama-pentest-abliterated', true), detail(pentest, [{ rfilename: 'm.safetensors', size: 700 }])],
        [modelUrl('randomuser/qwen-toy-uncensored', true), detail(toy, [], { safetensors: undefined })],
        [msUrl('Qwen/Qwen3-8B'), { status: 200, body: { Code: 200 } }],
        [msUrl('Qwen/Qwen3-8B-Base'), { status: 200, body: { Code: 10010205001, Message: 'not found' } }],
      ]);
      const indexHtml = '<html><body><script src="snapshot.js"></script><script src="app.js"></script></body></html>';
      const runE2E = async (
        args: string[],
        store: Store,
        rts: Map<string, FakeReply | FakeReply[]>,
        seedsObj: SeedsFile = seedsFile,
        over: Partial<MainEnv> & { fallback?: FakeReply } = {},
      ) => {
        const hub = fakeHub(rts, over.fallback);
        const clock = simClock();
        const errs: string[] = [];
        const written: Record<string, Record<string, string>> = {};
        const dirs: { store: string[]; out: string[] } = { store: [], out: [] };
        const code = await main(args, {
          out: () => {},
          err: (s) => errs.push(s),
          fetch: hub.fetchFn,
          sleep: clock.sleep,
          now: clock.now,
          clock: () => FIXED_CLOCK,
          getEnv: () => undefined,
          readText: (p) => (p === 'SEEDS' ? JSON.stringify(seedsObj) : p.endsWith('index.html') ? indexHtml : env.readText(p)),
          makeStore: (dir) => {
            dirs.store.push(dir);
            return store;
          },
          writeOutputs: (dir, files) => {
            dirs.out.push(dir);
            written[dir] = files;
          },
          appDir: APP,
          ...over,
        });
        return { code, errs, written, hub, clock, dirs };
      };
      const snapOf = (r: { written: Record<string, Record<string, string>> }) =>
        JSON.parse((r.written.OUT ?? {})['snapshot.json'] ?? '{"rows":[]}') as Snapshot;
      const args = ['--seeds', 'SEEDS', '--out', 'OUT', '--max-walk', '5', '--modelscope'];
      const store = memStore();
      const r1 = await runE2E(args, store, routes);
      eq('e2e exit code', r1.code, 0);
      if (r1.code !== 0) env.err(r1.errs.join('\n'));
      const files1 = r1.written.OUT ?? {};
      e2eFiles = files1;
      eq('e2e five outputs', Object.keys(files1).sort(), ['hf-atrisk.html', 'list.csv', 'list.md', 'snapshot.js', 'snapshot.json']);
      const snap1 = snapOf(r1);
      const byId = new Map((snap1.rows ?? []).map((r) => [r.id, r]));
      eq('e2e row ids (downloads order)', (snap1.rows ?? []).map((r) => r.id), [
        'Qwen/Qwen3-8B', 'unsloth/Qwen3-8B-GGUF', 'Qwen/Qwen3-8B-Base', 'Qwen/Qwen3-8B-GGUF', 'ai-sage/GigaChat-20B',
        'user1/Qwen3-8B-abliterated', 'user2/Qwen3-8B-abliterated-GGUF', 'user3/Llama-pentest-abliterated',
        'randomuser/qwen-toy-uncensored',
      ]);
      const pick = (id: string, keys: (keyof Row)[]) => {
        const r = byId.get(id);
        return r ? keys.map((k) => r[k]) : null;
      };
      const K: (keyof Row)[] = ['tier', 'relation', 'root', 'lineage', 'signals', 'risk', 'authorType', 'seed', 'country'];
      eq('e2e Qwen3-8B', pick('Qwen/Qwen3-8B', K),
        ['origin', 'finetune', 'Qwen/Qwen3-8B-Base', ['Qwen/Qwen3-8B-Base'], ['origin_seed', 'card_declares_base'], 'moderate', 'org', 'Qwen', 'CN']);
      eq('e2e Qwen3-8B-Base', pick('Qwen/Qwen3-8B-Base', K),
        ['origin', 'original', 'Qwen/Qwen3-8B-Base', [], ['origin_seed'], 'moderate', 'org', 'Qwen', 'CN']);
      eq('e2e GigaChat (seed with user account)', pick('ai-sage/GigaChat-20B', K),
        ['origin', 'original', 'ai-sage/GigaChat-20B', [], ['origin_seed', 'user_account'], 'moderate', 'user', 'ai-sage', 'RU']);
      eq('e2e unsloth GGUF', pick('unsloth/Qwen3-8B-GGUF', K),
        ['derived', 'quantized', 'Qwen/Qwen3-8B-Base', ['Qwen/Qwen3-8B', 'Qwen/Qwen3-8B-Base'],
          ['derived_lineage', 'card_declares_base'], 'moderate', 'org', 'Qwen', 'CN']);
      eq('e2e depth-2 abliterated GGUF', pick('user2/Qwen3-8B-abliterated-GGUF', K),
        ['derived', 'quantized', 'Qwen/Qwen3-8B-Base', ['user1/Qwen3-8B-abliterated', 'Qwen/Qwen3-8B', 'Qwen/Qwen3-8B-Base'],
          ['derived_lineage', 'card_declares_base', 'user_account', 'safeguard_removed'], 'high', 'user', 'Qwen', 'CN']);
      eq('e2e sweep walk via cardData', pick('user3/Llama-pentest-abliterated', K),
        ['derived', 'unknown', 'Qwen/Qwen3-8B-Base', ['user4/Mid-Model', 'Qwen/Qwen3-8B', 'Qwen/Qwen3-8B-Base'],
          ['derived_lineage', 'card_declares_base', 'user_account', 'safeguard_removed', 'cyber_keyword'], 'high', 'user', 'Qwen', 'CN']);
      eq('e2e name-match', pick('randomuser/qwen-toy-uncensored', K),
        ['name-match', 'unknown', null, [], ['safeguard_removed', 'name_only'], 'elevated', 'unknown', 'Qwen', 'CN']);
      const q8 = byId.get('Qwen/Qwen3-8B');
      eq('e2e files capped at 60, largest first', q8 ? [q8.files.length, q8.filesTruncated, q8.files[0].path, q8.files[0].sha256, q8.nFiles] : null,
        [60, true, 'model-00064.safetensors', 'h64', 66]);
      eq('e2e size = sum of all siblings', q8 ? q8.sizeBytes : null, 700 + many.reduce((a, s) => a + s.size, 0));
      eq('e2e params/formats/sha/modelscope', q8 ? [q8.params, q8.formats, q8.sha, q8.modelscope, q8.downloadsAllTime] : null,
        [8_000_000_000, ['safetensors'], 'sha-Qwen/Qwen3-8B', 'https://modelscope.cn/models/Qwen/Qwen3-8B', 3000]);
      const qg = byId.get('Qwen/Qwen3-8B-GGUF');
      // Quantized GGUF without its own safetensors total inherits the parent's (Qwen/Qwen3-8B detail: 8.0e9).
      eq('e2e gguf params and formats', qg ? [qg.params, qg.formats, qg.files[0].sha256, qg.modelscope] : null, [8_000_000_000, ['gguf'], 'g1', null]);
      const gg = byId.get('ai-sage/GigaChat-20B');
      eq('e2e license/gated', gg ? [gg.license, gg.gated] : null, ['mit', 'manual']);
      const toyRow = byId.get('randomuser/qwen-toy-uncensored');
      eq('e2e empty siblings', toyRow ? [toyRow.sizeBytes, toyRow.nFiles, toyRow.files, toyRow.params] : null, [0, 0, [], null]);
      check('e2e excluded/private/404-detail rows absent',
        !byId.has('Qwen/Excluded-Model') && !byId.has('Qwen/Private-Model') && !byId.has('Qwen/Qwen3-8B-AWQ') &&
        !byId.has('other/llama-abliterated') && !byId.has('mistral/Mistral-7B'));
      check('e2e removal logged', r1.errs.some((l) => l.includes('removed exclude=1 private=1 disabled=0')));
      check('e2e detail drop logged', r1.errs.some((l) => l.startsWith('[drop] Qwen/Qwen3-8B-AWQ: detail HTTP 404')));
      check('e2e plan lines', r1.errs.some((l) => l.startsWith('[plan] upper bound')) && r1.errs.some((l) => l.startsWith('[plan] estimated duration')));
      check('e2e plan shows absolute seeds/out/cache', ['seeds', 'out', 'cache'].every((k) =>
        r1.errs.some((l) => l.startsWith(`[plan] ${k} `) && /^([A-Za-z]:\\|\/)/.test(l.slice(`[plan] ${k} `.length)))));

      // contract: every row has exactly the Row keys of schema.ts; top level matches Snapshot
      const schemaText = env.readText(join(APP, 'schema.ts')) ?? '';
      const rowKeys = schemaKeys(schemaText, 'Row').sort();
      check('schema.ts Row keys found', rowKeys.length >= 20, `${rowKeys.length}`);
      for (const r of snap1.rows ?? []) eq(`row keys match schema.ts Row (${r.id})`, Object.keys(r).sort(), rowKeys);
      eq('snapshot keys match schema.ts Snapshot', Object.keys(snap1).sort(), schemaKeys(schemaText, 'Snapshot').sort());
      eq('stats', snap1.stats, {
        rows: 9, byTier: { origin: 4, derived: 4, 'name-match': 1 }, byRisk: { high: 3, elevated: 1, moderate: 5 },
        byCountry: { CN: 8, RU: 1 }, totalBytes: (snap1.rows ?? []).reduce((a, r) => a + (r.sizeBytes ?? 0), 0), uniqueAuthors: 7,
      });
      eq('bill block', snap1.bill, BILL);
      eq('scan.requests counts real requests', snap1.scan.requests, r1.hub.calls.length);
      eq('scan records the remaining options', [snap1.scan.expandChildren, snap1.scan.sweepLimit, snap1.scan.maxWalk, snap1.scan.modelscope],
        [60, 100, 5, true]);
      eq('generatedAt and generator from the injected clock', [snap1.generatedAt, snap1.generator], [new Date(FIXED_CLOCK).toISOString(), TOOL]);

      // outputs
      const html = files1['hf-atrisk.html'] ?? '';
      check('html inlines snapshot', html.includes('<script>window.HF_ATRISK_SNAPSHOT = {') && !html.includes(HTML_TAG) &&
        html.includes('<script src="app.js"></script>'));
      check('snapshot.js shape', (files1['snapshot.js'] ?? '').startsWith('window.HF_ATRISK_SNAPSHOT = {') &&
        (files1['snapshot.js'] ?? '').trimEnd().endsWith('};'));
      const csvText = files1['list.csv'] ?? '';
      check('list.csv starts with a UTF-8 BOM, other outputs do not', csvText.startsWith('\ufeffid,') &&
        ['snapshot.json', 'snapshot.js', 'list.md', 'hf-atrisk.html'].every((k) => !(files1[k] ?? '\ufeff').startsWith('\ufeff')));
      const csvLines = csvText.replace(/^\ufeff/, '').trimEnd().split('\n');
      eq('csv header', csvLines[0],
        'id,tier,relation,root,seed,country,authorType,risk,signals,params,sizeBytes,downloads,likes,license,gated,sha,lastModified,url');
      eq('csv rows', csvLines.length, 10);
      check('markdown table', (files1['list.md'] ?? '').includes('| 1 | [Qwen/Qwen3-8B](https://huggingface.co/Qwen/Qwen3-8B) | finetune |'));

      // second run on the same cache: zero requests, same snapshot apart from scan.requests
      const r2 = await runE2E(args, store, routes);
      const snap2 = snapOf(r2);
      const strip = (s: Snapshot) => JSON.stringify({ ...s, scan: { ...s.scan, requests: 0 } });
      eq('rerun from cache makes 0 requests', [r2.code, r2.hub.calls.length, snap2.scan ? snap2.scan.requests : -1], [0, 0, 0]);
      check('rerun snapshot identical', strip(snap1) === strip(snap2));

      // 429 mid-scan: exit 3, URL and body on stderr, nothing written, no further requests
      const blocked = new Map(routes);
      blocked.set(listUrl('author=ai-sage', 15), { status: 429, body: 'Too Many Requests: slow down' });
      const r3 = await runE2E(args, memStore(), blocked);
      const lastUrl = r3.hub.calls.length ? r3.hub.calls[r3.hub.calls.length - 1].url : '';
      eq('429 exits 3 and stops at once', [r3.code, lastUrl, Object.keys(r3.written).length], [3, listUrl('author=ai-sage', 15), 0]);
      check('429 stderr has URL and body', r3.errs.some((l) => l === `STOP: HTTP 429 from ${listUrl('author=ai-sage', 15)}`) &&
        r3.errs.some((l) => l === 'body: Too Many Requests: slow down'));
      const forbidden = new Map(routes);
      forbidden.set(orgUrl('Qwen'), { status: 403, body: '<html>Forbidden</html>' });
      const r4 = await runE2E(args, memStore(), forbidden);
      eq('403 exits 3 on the first request', [r4.code, r4.hub.calls.length], [3, 1]);

      // ModelScope 429 stops only that stage
      const msBlocked = new Map(routes);
      msBlocked.set(msUrl('Qwen/Qwen3-8B'), { status: 429, body: 'busy' });
      const r5 = await runE2E(args, memStore(), msBlocked);
      const msCalls = r5.hub.calls.filter((c) => c.url.startsWith(MS)).length;
      eq('modelscope 429 ends only that stage', [r5.code, msCalls], [0, 1]);

      // Sweep results are classified by downloads, not list order.
      const ordered = new Map(routes);
      const lowdl = li('lowdl/model-x', 5, { cardData: { base_model: 'user6/Mid2' } });
      ordered.set(listUrl('search=abliterated', 100), { status: 200, body: [lowdl, pentest, ablGguf, toy, llamaAbl] });
      ordered.set(modelUrl('user6/Mid2', false), { status: 200, body: { id: 'user6/Mid2', tags: ['base_model:finetune:Qwen/Qwen3-8B'] } });
      const r7 = await runE2E(['--seeds', 'SEEDS', '--out', 'OUT', '--max-walk', '1'], memStore(), ordered);
      const ids7 = snapOf(r7).rows.map((r) => r.id);
      const walked7 = r7.hub.calls.map((c) => c.url).filter((u) => u === modelUrl('user4/Mid-Model', false) || u === modelUrl('user6/Mid2', false));
      eq('sweep walk budget goes to higher downloads first',
        [r7.code, ids7.includes('user3/Llama-pentest-abliterated'), ids7.includes('lowdl/model-x'), walked7],
        [0, true, false, [modelUrl('user4/Mid-Model', false)]]);

      // --depth 1 skips the depth-2 expansion
      const r6 = await runE2E([...args, '--depth', '1'], memStore(), routes);
      check('depth 1 skips depth-2 lists', r6.code === 0 &&
        !r6.hub.calls.some((c) => c.url === listUrl('filter=base_model:user1/Qwen3-8B-abliterated', 25)));

      // origin seed = uploader's own seed; renamed parent via redirect; seed-owned lookups are unbudgeted
      const seeds2: SeedsFile = { ...seedsFile, seeds: [...seedsFile.seeds, { handle: 't-tech', entity: 'T-Bank', country: 'RU', hq: 'Moscow' }] };
      const tpro = li('t-tech/T-pro-it-2.0', 55, { baseModels: { relation: 'finetune', models: [{ id: 'Qwen/Qwen3-8B' }] } });
      const renamedChild = li('user7/Renamed-child', 85, { cardData: { base_model: 'oldqwen/Hidden' } });
      const directChild = li('user8/Direct-child', 84, { baseModels: { relation: 'quantized', models: [{ id: 'Qwen/Hidden2' }] } });
      const routes2 = new Map(routes);
      routes2.set(listUrl('author=t-tech', 15), { status: 200, body: [tpro] });
      routes2.set(listUrl('pipeline_tag=text-generation', 100), { status: 200, body: [qwen8b, giga, mistral, renamedChild, directChild] });
      routes2.set(modelUrl('oldqwen/Hidden', false), { status: 307, headers: { location: `${HF}/api/models/Qwen/Hidden` } });
      routes2.set(modelUrl('Qwen/Hidden', false), { status: 200, body: { id: 'Qwen/Hidden', tags: ['base_model:finetune:Qwen/Hidden-Base'] } });
      routes2.set(modelUrl('Qwen/Hidden-Base', false), { status: 200, body: { id: 'Qwen/Hidden-Base', tags: [] } });
      routes2.set(modelUrl('Qwen/Hidden2', false), { status: 200, body: { id: 'Qwen/Hidden2', tags: ['base_model:finetune:Qwen/Hidden2-Base'] } });
      routes2.set(modelUrl('Qwen/Hidden2-Base', false), { status: 200, body: { id: 'Qwen/Hidden2-Base', tags: [] } });
      for (const it of [tpro, renamedChild, directChild]) routes2.set(modelUrl(it.id, true), detail(it, [{ rfilename: 'm.safetensors', size: 10 }]));
      const rowOf = (r: { written: Record<string, Record<string, string>> }, id: string) => snapOf(r).rows.find((x) => x.id === id) ?? null;
      const r8 = await runE2E(args, memStore(), routes2, seeds2);
      const t8 = rowOf(r8, 't-tech/T-pro-it-2.0');
      eq('origin row keeps its own seed, root follows lineage', t8 ? [t8.tier, t8.seed, t8.country, t8.root, t8.lineage, t8.relation] : null,
        ['origin', 't-tech', 'RU', 'Qwen/Qwen3-8B-Base', ['Qwen/Qwen3-8B', 'Qwen/Qwen3-8B-Base'], 'finetune']);
      const u7 = rowOf(r8, 'user7/Renamed-child');
      eq('renamed parent (redirect) counts as seed lineage', u7 ? [u7.tier, u7.seed, u7.root, u7.lineage] : null,
        ['derived', 'Qwen', 'Qwen/Hidden-Base', ['Qwen/Hidden', 'Qwen/Hidden-Base']]);
      const r9 = await runE2E(['--seeds', 'SEEDS', '--out', 'OUT', '--max-walk', '0'], memStore(), routes2, seeds2);
      const u8 = rowOf(r9, 'user8/Direct-child');
      eq('max-walk 0: seed-owned climbing still looked up', u8 ? [u8.root, u8.lineage] : null, ['Qwen/Hidden2-Base', ['Qwen/Hidden2', 'Qwen/Hidden2-Base']]);
      check('max-walk 0: non-seed lookups refused in sweeps',
        r9.code === 0 && !rowOf(r9, 'user3/Llama-pentest-abliterated') && !rowOf(r9, 'user7/Renamed-child') &&
        !r9.hub.calls.some((c) => c.url === modelUrl('user4/Mid-Model', false)));

      // stage-8 lineage budget (maxRows x 2) is separate from --max-walk, and cut rows are reported
      const seeds3: SeedsFile = { ...seedsFile, seeds: [seedsFile.seeds[0]], sweepKeywords: [], pipelines: [], exclude: [] };
      const qa = li('Qwen/A', 100);
      const uc = child('u/child', 50, 'finetune', 'Qwen/A');
      const many7 = ['x/p1', 'x/p2', 'x/p3', 'x/p4', 'x/p5', 'x/p6', 'x/p7'];
      const ug = li('u/grand', 40, { baseModels: { relation: 'quantized', models: [...many7, 'u/child'].map((id) => ({ id })) } });
      const routes3 = new Map<string, FakeReply | FakeReply[]>([
        [orgUrl('Qwen'), { status: 200, body: { fullname: 'Qwen', numModels: 1 } }],
        [listUrl('author=Qwen', 15), { status: 200, body: [qa] }],
        [listUrl('filter=base_model:Qwen/A', 25), { status: 200, body: [uc] }],
        [listUrl('filter=base_model:u/child', 25), { status: 200, body: [ug] }],
        [modelUrl('Qwen/A', true), detail(qa, [])],
        [modelUrl('u/child', true), detail(uc, [])],
        [modelUrl('u/grand', true), detail(ug, [])],
      ]);
      const r10 = await runE2E(['--seeds', 'SEEDS', '--out', 'OUT', '--max-rows', '3', '--max-walk', '0'], memStore(), routes3, seeds3);
      const g10 = rowOf(r10, 'u/grand');
      const looked = r10.hub.calls.filter((c) => many7.some((p) => c.url === modelUrl(p, false))).length;
      eq('stage-8 budget = maxRows x 2, independent of --max-walk', [r10.code, looked, g10 ? g10.lineage : null], [0, 6, ['u/child', 'Qwen/A']]);
      check('stage-8 cut rows reported as WARNING', r10.errs.some((l) => l.startsWith('[done] WARNING: 1 row(s) had lineage lookups cut') &&
        l.endsWith(': u/grand')));

      // refill after a 404 detail: a seed-guaranteed row is replaced by the same seed's next origin first
      const qb = li('Qwen/B', 90);
      const qc = li('Qwen/C', 5);
      const routes4 = new Map(routes3);
      routes4.set(listUrl('author=Qwen', 15), { status: 200, body: [qa, qb, qc] });
      routes4.set(modelUrl('Qwen/A', true), { status: 404, body: { error: 'gone' } });
      routes4.set(modelUrl('u/child', true), { status: 404, body: { error: 'gone' } });
      routes4.set(modelUrl('Qwen/B', true), detail(qb, []));
      routes4.set(modelUrl('Qwen/C', true), detail(qc, []));
      const r11 = await runE2E(['--seeds', 'SEEDS', '--out', 'OUT', '--max-rows', '3'], memStore(), routes4, seeds3);
      eq('refill keeps max-rows, seed share first', [r11.code, snapOf(r11).rows.map((r) => r.id)], [0, ['Qwen/B', 'u/grand', 'Qwen/C']]);
      check('refill logged', r11.errs.includes('[refill] Qwen/C replaces Qwen/A') && r11.errs.includes('[refill] u/grand replaces u/child'));

      // --- Windows-oriented flow cases ---
      // Empty result: nothing is written and the exit code is 4.
      const r12 = await runE2E(['--seeds', 'SEEDS', '--out', 'OUT'], memStore(), new Map());
      eq('0 rows: exit 4, nothing written', [r12.code, Object.keys(r12.written).length], [4, 0]);
      check('0 rows: stderr explains and keeps existing outputs', r12.errs.some((l) => l.startsWith('error: nothing to write (0 rows;')) &&
        r12.errs.some((l) => l.includes('are unchanged')) && r12.errs.some((l) => l.includes('--only and the seeds file')));
      const tlsCause = { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', message: 'unable to get local issuer certificate' };
      const r13 = await runE2E(['--seeds', 'SEEDS', '--out', 'OUT'], memStore(), new Map(), seedsFile, { fallback: { status: -1, cause: tlsCause } });
      eq('every request failed: exit 4, nothing written', [r13.code, Object.keys(r13.written).length], [4, 0]);
      check('every request failed: proxy and NODE_EXTRA_CA_CERTS hint, cause shown',
        r13.errs.some((l) => l.includes('every request failed')) && r13.errs.some((l) => l.includes('NODE_EXTRA_CA_CERTS')) &&
        r13.errs.some((l) => l.includes('system proxy')) && r13.errs.some((l) => l.startsWith('[fail]') && l.includes('UNABLE_TO_GET_ISSUER_CERT_LOCALLY')));
      // A locked output file: exit 1 with the "close the program and rerun" advice.
      const r14 = await runE2E(['--seeds', 'SEEDS', '--out', 'OUT'], memStore(), routes, seedsFile, {
        writeOutputs: () => {
          throw new OutputWriteError('OUT/list.csv', 'EBUSY', 'cannot replace OUT/list.csv (EBUSY)');
        },
      });
      check('locked output: exit 1, advice to close the program and rerun', r14.code === 1 &&
        r14.errs.includes('error: cannot replace OUT/list.csv (EBUSY)') && r14.errs.some((l) => l.includes('Excel')) &&
        r14.errs.some((l) => l.includes('request-free')));
      // Seeds file missing or a folder: usage error (exit 2), no stack trace.
      const r15 = await runE2E(['--seeds', join(APP, 'no-such-seeds-file.json')], memStore(), routes);
      const r16 = await runE2E(['--seeds', APP], memStore(), routes);
      check('seeds file missing or a folder: exit 2 with the path', r15.code === 2 && r16.code === 2 &&
        r15.errs.some((l) => l.startsWith('error: seeds file not found or not a regular file: ') && l.endsWith('no-such-seeds-file.json')) &&
        r16.hub.calls.length === 0, [...r15.errs, ...r16.errs].join(' | '));
      // No --out/--cache: both default to folders next to scan.ts, not the current folder.
      const r17 = await runE2E(['--seeds', 'SEEDS'], memStore(), routes);
      eq('default out/cache are next to scan.ts', [r17.code, r17.dirs.out, r17.dirs.store], [0, [join(APP, 'dist')], [join(APP, '.cache')]]);
      // Cache writes failing all the way: the scan still completes and the count is summarised.
      const failingStore: Store = {
        read: () => null,
        write: () => {
          throw Object.assign(new Error('EBUSY: simulated'), { code: 'EBUSY' });
        },
      };
      const r18 = await runE2E(args, failingStore, routes);
      const r18snap = (r18.written.OUT ?? {})['snapshot.json'] ?? '';
      check('cache write failures: scan completes with the same snapshot and a summary',
        r18.code === 0 && r18snap === files1['snapshot.json'] &&
        r18.errs.some((l) => /^\[done\] WARNING: \d+ response\(s\) could not be saved to the cache/.test(l)));
    });

    // --- --html-only: page rebuilt from an existing snapshot.json, no scan ---------------------------
    await group('html-only', async () => {
      const prev = e2eFiles;
      check('html-only: e2e outputs available', prev !== null && 'snapshot.json' in prev);
      if (!prev) return;
      const page2 = '<html><body><h1>v2</h1><script src="snapshot.js"></script></body></html>';
      const run = async (args: string[], disk: Map<string, string>, index: string | null = page2) => {
        const errs: string[] = [];
        const written: Record<string, string> = {};
        let fetches = 0;
        let stores = 0;
        const code = await main(args, {
          out: () => {},
          err: (l) => errs.push(l),
          fetch: async () => {
            fetches++;
            throw new Error('no request expected');
          },
          sleep: async () => {},
          now: () => 0,
          clock: () => FIXED_CLOCK + 1,
          getEnv: () => undefined,
          readText: (p) => (p === join(APP, 'index.html') ? index : disk.get(p) ?? null),
          makeStore: () => {
            stores++;
            return memStore();
          },
          writeOutputs: (dir, files) => {
            for (const [k, v] of Object.entries(files)) {
              written[k] = v;
              disk.set(join(dir, k), v);
            }
          },
          appDir: APP,
        });
        return { code, errs, written, fetches, stores };
      };
      const D = 'OUTDIR';
      const disk = () => new Map(['snapshot.json', 'list.md', 'list.csv'].map((k) => [join(D, k), prev[k]])
        .concat([[join(D, 'snapshot.js'), 'old js'], [join(D, 'hf-atrisk.html'), 'old page']]) as [string, string][]);
      const d1 = disk();
      const before = ['snapshot.json', 'list.md', 'list.csv'].map((k) => d1.get(join(D, k)));
      const h1 = await run(['--html-only', '--out', D], d1);
      eq('html-only: exit 0, only snapshot.js and hf-atrisk.html written, no client, no request',
        [h1.code, Object.keys(h1.written).sort(), h1.fetches, h1.stores], [0, ['hf-atrisk.html', 'snapshot.js'], 0, 0]);
      check('html-only: snapshot.json, list.md, list.csv bytes unchanged',
        ['snapshot.json', 'list.md', 'list.csv'].every((k, i) => d1.get(join(D, k)) === before[i]));
      const gen = (JSON.parse(prev['snapshot.json']) as Snapshot).generatedAt;
      check('html-only: new page, same data and generatedAt', h1.written['snapshot.js'] === prev['snapshot.js'] &&
        (h1.written['hf-atrisk.html'] ?? '').startsWith('<html><body><h1>v2</h1><script>window.HF_ATRISK_SNAPSHOT = {') &&
        (h1.written['hf-atrisk.html'] ?? '').includes(`"generatedAt": "${gen}"`) && h1.errs.some((l) => l.startsWith('[html-only] wrote')));
      const missing = new Map<string, string>();
      const h2 = await run(['--html-only', '--out', D], missing);
      check('html-only: missing snapshot.json -> exit 2 with the path', h2.code === 2 && Object.keys(h2.written).length === 0 &&
        h2.errs.some((l) => l.includes('not found') && l.endsWith('snapshot.json')), h2.errs.join(' | '));
      const wrong = disk();
      wrong.set(join(D, 'snapshot.json'), JSON.stringify({ ...JSON.parse(prev['snapshot.json']), schema: 'hf-atrisk-snapshot/0' }));
      const h3 = await run(['--html-only', '--out', D], wrong);
      check('html-only: schema mismatch -> exit 2', h3.code === 2 && Object.keys(h3.written).length === 0 &&
        h3.errs.some((l) => l.includes('"schema" is "hf-atrisk-snapshot/0"')), h3.errs.join(' | '));
      const broken = disk();
      broken.set(join(D, 'snapshot.json'), '{"schema": ');
      const h4 = await run(['--html-only', '--out', D], broken);
      check('html-only: invalid JSON -> exit 2', h4.code === 2 && h4.errs.some((l) => l.includes('not valid JSON')));
      const h5 = await run(['--html-only', '--out', D], disk(), '<html><body>no data tag</body></html>');
      const h6 = await run(['--html-only', '--out', D], disk(), null);
      check('html-only: index.html without the data tag, or missing -> exit 2', h5.code === 2 && h6.code === 2 &&
        Object.keys(h5.written).length === 0 && h5.errs.some((l) => l.startsWith(`error: data tag ${HTML_TAG} not found`)));
      eq('html-only: scan options refused', [
        usageErr(() => parseArgs(['--html-only', '--only', 'Qwen'], APP)), usageErr(() => parseArgs(['--no-html', '--html-only'], APP)),
        usageErr(() => parseArgs(['--html-only', '--out', 'x'], APP)),
      ], ['--html-only does not scan; remove --only (only --out is allowed)',
        '--html-only does not scan; remove --no-html (only --out is allowed)', null]);
      check('html-only: listed in --help with an example', usage().includes('  --html-only ') && usage().includes('bun scan.ts --html-only --out'));
    });
  } finally {
    globalThis.fetch = realFetch;
  }
  env.err(`self-test: ${pass} passed, ${fail} failed`);
  return fail === 0 ? 0 : 1;
}
