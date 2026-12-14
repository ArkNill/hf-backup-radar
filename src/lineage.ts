// Lineage rules: reading declared parents, tracing them up to a seed-owned repo, evidence signals, and the
// parameter-count fallback.

import type { AuthorType, Relation, SeedsFile, Signal, Tier } from '../schema.ts';
import { SIGNALS } from '../schema.ts';
import type { HubItem, LineageNode, WalkResult } from './common.ts';
import { lower, nameOf, tagsOf, uniq } from './common.ts';

/** Parent hops followed when tracing a lineage (sweep rule: at most 4 steps). */
export const MAX_HOPS = 4;

/** Normalise a repo reference from metadata ("owner/name", optionally a hub URL) or return ''. */
export function normRepoId(v: unknown): string {
  if (typeof v !== 'string') return '';
  let s = v.trim().replace(/^https?:\/\//i, '').replace(/^(www\.)?(huggingface\.co|hf\.co)\//i, '');
  s = s.replace(/\/+$/, '');
  return /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/.test(s) ? s : '';
}

export function normRelation(raw: string | null): Relation {
  return raw === 'quantized' || raw === 'finetune' || raw === 'merge' || raw === 'adapter' ? raw : 'unknown';
}

/** Parents declared by the repo's own metadata: baseModels -> base_model tags -> cardData.base_model. */
export function declaredParents(item: HubItem): { ids: string[]; rawRelation: string | null } {
  const bm = item.baseModels;
  if (bm && Array.isArray(bm.models) && bm.models.length) {
    const ids = uniq(bm.models.map((m) => normRepoId(m && m.id)).filter((x) => x));
    if (ids.length) return { ids, rawRelation: typeof bm.relation === 'string' ? bm.relation : null };
  }
  const tagIds: string[] = [];
  let tagRel: string | null = null;
  for (const t of tagsOf(item)) {
    if (!t.startsWith('base_model:')) continue;
    const rest = t.slice('base_model:'.length);
    const i = rest.indexOf(':'); // repo ids never contain ':', so a colon separates "<relation>:<id>"
    const id = normRepoId(i >= 0 ? rest.slice(i + 1) : rest);
    if (!id) continue;
    tagIds.push(id);
    if (i >= 0 && tagRel === null) tagRel = rest.slice(0, i);
  }
  if (tagIds.length) return { ids: uniq(tagIds), rawRelation: tagRel };
  const cb = item.cardData ? item.cardData.base_model : undefined;
  const raw = typeof cb === 'string' ? [cb] : Array.isArray(cb) ? cb : [];
  return { ids: uniq(raw.map(normRepoId).filter((x) => x)), rawRelation: null };
}

export function nodeFromItem(item: HubItem): LineageNode {
  const dp = declaredParents(item);
  return { id: item.id, parents: dp.ids, rawRelation: dp.rawRelation };
}

/**
 * Parameter count. The repo's own safetensors total wins. Without it, GGUF metadata alone can describe an
 * auxiliary file (e.g. a vision projector), so the nearest ancestor whose safetensors total is known is
 * preferred: always for `quantized` (quantization keeps the parameter count), otherwise only when the own
 * GGUF value is missing or below half of the ancestor's. No ancestor value -> own GGUF total or null.
 * Ancestor values come only from data already fetched; this never triggers a request.
 */
export function resolveParams(
  ownSt: number | null,
  ownGguf: number | null,
  relation: Relation,
  lineage: string[],
  stOf: (id: string) => number | null,
): number | null {
  if (ownSt !== null) return ownSt;
  for (const id of lineage) {
    const anc = stOf(id);
    if (anc === null) continue;
    if (relation === 'quantized' || ownGguf === null || ownGguf < anc / 2) return anc;
    return ownGguf;
  }
  return ownGguf;
}

export function signalsFor(
  x: { tier: Tier; declared: boolean; lineage: string[]; authorType: AuthorType; id: string; tags: string[] },
  sf: Pick<SeedsFile, 'safeguardKeywords' | 'cyberKeywords'>,
): Signal[] {
  const on = new Set<Signal>();
  if (x.tier === 'origin') on.add('origin_seed');
  if (x.tier === 'derived') on.add('derived_lineage');
  if (x.declared && x.lineage.length > 0) on.add('card_declares_base');
  if (x.authorType === 'user') on.add('user_account');
  // Keyword scope: the repo-name part of the id (never the account name), the repo's own plain tags
  // (prefixed tags such as base_model:, dataset:, license: are skipped), and the repo names of its
  // lineage ancestors -- a quantization of an abliterated model inherits the flag from that ancestor.
  const hay = [
    lower(nameOf(x.id)),
    ...x.tags.filter((t) => !t.includes(':')).map(lower),
    ...x.lineage.map((a) => lower(nameOf(a))),
  ];
  const hit = (kws: string[]) => kws.some((k) => hay.some((h) => h.includes(lower(k))));
  if (hit(sf.safeguardKeywords)) on.add('safeguard_removed');
  if (hit(sf.cyberKeywords)) on.add('cyber_keyword');
  if (x.tier === 'name-match') on.add('name_only');
  return SIGNALS.filter((s) => on.has(s));
}

/**
 * Trace declared parents upward (at most MAX_HOPS ancestors).
 *
 * Phase 1 (start not seed-owned): breadth-first over every declared parent, level by level. Within a level,
 * a seed-owned parent wins (first such in frontier order, the expansion hint first); otherwise each parent is
 * looked up via getNode to read its own parents. When a lookup answers with a different id (renamed or
 * moved repo), that response id is canonical for seed ownership and for the lineage. The last level is
 * only checked by declared id, never looked up.
 *
 * Phase 2: from the seed repo reached (or a seed-owned start), climb through seed-owned parents only, so
 * root is the top-most seed repo. The lineage is the path from the start's parent to root.
 */
export async function walkLineage(
  start: LineageNode,
  hints: string[],
  isSeedOwned: (id: string) => boolean,
  getNode: (id: string) => Promise<LineageNode | null>,
): Promise<WalkResult> {
  const visited = new Set<string>([lower(start.id)]);
  const samePath = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => lower(x) === lower(b[i]));
  let path: string[] = [];
  let reachedNode: LineageNode | null = null;
  let reached = false;
  if (isSeedOwned(start.id)) {
    reached = true;
    reachedNode = start;
  } else {
    let frontier: { node: LineageNode; path: string[] }[] = [{ node: start, path: [] }];
    bfs: for (let depth = 1; depth <= MAX_HOPS && frontier.length > 0; depth++) {
      const level: { id: string; path: string[] }[] = [];
      for (const f of frontier) {
        const hint = hints[depth - 1];
        const onHintPath = hint !== undefined && samePath(f.path, hints.slice(0, depth - 1));
        const ordered = onHintPath ? [hint, ...f.node.parents.filter((p) => lower(p) !== lower(hint))] : f.node.parents;
        for (const p of ordered) {
          if (visited.has(lower(p))) continue;
          visited.add(lower(p));
          level.push({ id: p, path: [...f.path, p] });
        }
      }
      const seedHit = level.find((x) => isSeedOwned(x.id));
      if (seedHit) {
        path = seedHit.path;
        reached = true;
        break;
      }
      if (depth === MAX_HOPS) break;
      const next: { node: LineageNode; path: string[] }[] = [];
      for (const x of level) {
        const n = await getNode(x.id);
        if (!n) continue;
        const p = lower(n.id) === lower(x.id) ? x.path : [...x.path.slice(0, -1), n.id];
        visited.add(lower(n.id));
        if (isSeedOwned(n.id)) {
          path = p;
          reached = true;
          reachedNode = n;
          break bfs;
        }
        next.push({ node: n, path: p });
      }
      frontier = next;
    }
  }
  if (!reached) return { reached: false, root: null, lineage: [] };
  // Phase 2: climb through seed-owned parents (lookups of seed-owned repos are not budgeted by callers).
  const lineage = [...path];
  let curId = lineage.length ? lineage[lineage.length - 1] : start.id;
  let cur: LineageNode | null = reachedNode;
  while (lineage.length < MAX_HOPS) {
    if (!cur) cur = await getNode(curId);
    if (!cur) break;
    if (lower(cur.id) !== lower(curId)) {
      if (!isSeedOwned(cur.id) || lineage.length === 0) break;
      lineage[lineage.length - 1] = cur.id; // renamed seed repo: keep the canonical id
      visited.add(lower(cur.id));
    }
    const up = cur.parents.find((p) => !visited.has(lower(p)) && isSeedOwned(p));
    if (!up) break;
    visited.add(lower(up));
    lineage.push(up);
    curId = up;
    cur = null;
  }
  return { reached: true, root: lineage.length ? lineage[lineage.length - 1] : start.id, lineage };
}
