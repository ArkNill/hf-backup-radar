// hf-atrisk scanner: builds a read-only snapshot of Hugging Face model repos that a U.S. TRACE Act
// registration regime (introduced 2026-12-09, not passed) could put behind identity checks or push offline.
//
// No build step and no dependencies (fetch, node:fs, node:path, node:crypto only):
//   bun scan.ts --help
//   node --experimental-strip-types scan.ts --help
//
// Collection discipline (user rule, do not relax):
//   - one request at a time, at least --interval-ms (>= 1000) between requests
//   - the first 429 or 403 stops the whole scan (exit 3): no retry, no wait-and-resume, no workaround
//   - only network errors and 5xx are retried, at most twice (5 s, 15 s)
//   - when the `ratelimit` header reports r <= 5, wait t+1 seconds before the next request
//   - anonymous by default; HF_TOKEN is sent only with --use-token
//   - responses with status 200/404/401 are cached per URL, so a stopped scan resumes from the cache
//
// Only erasable TypeScript syntax is used (no enum, namespace, parameter properties, or access modifiers).

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type {
  AuthorType,
  FileEntry,
  Relation,
  Risk,
  Row,
  Seed,
  SeedResolved,
  SeedsFile,
  Signal,
  Snapshot,
  Tier,
} from './schema.ts';
import { riskOf, SCHEMA_ID, SEEDS_SCHEMA_ID, SIGNALS } from './schema.ts';

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------

const GENERATOR = 'hf-atrisk-scan/0.1';
const USER_AGENT = 'hf-atrisk-scan/0.1';
const HF = 'https://huggingface.co';
const MS = 'https://modelscope.cn';

// Fields requested on every list call. `usedStorage` and `childrenModelCount` return 400 on list endpoints.
const LIST_EXPAND = [
  'author', 'baseModels', 'cardData', 'createdAt', 'disabled', 'downloads', 'downloadsAllTime', 'gated',
  'gguf', 'lastModified', 'library_name', 'likes', 'pipeline_tag', 'private', 'safetensors', 'sha', 'tags',
];
const EXPAND_QS = LIST_EXPAND.map((e) => `expand[]=${e}`).join('&');

const WEIGHT_EXT = ['.gguf', '.safetensors', '.bin', '.pt', '.pth', '.ckpt', '.onnx', '.npz', '.tflite'];
const MAX_FILES = 60;
/** Parent hops followed when tracing a lineage (sweep rule: at most 4 steps). */
const MAX_HOPS = 4;
const RETRY_WAITS_MS = [5000, 15000];
const REQUEST_TIMEOUT_MS = 60000;
const PROGRESS_EVERY = 50;
const HTML_TAG = '<script src="snapshot.js"></script>';

const BILL: Snapshot['bill'] = {
  name: 'TRACE Act',
  status:
    'Introduced in the U.S. House on 2026-12-09 (Gottheimer, Moolenaar). Reported as H.R. 11301, ' +
    'referred to Energy and Commerce. Not passed.',
  textUrl: 'https://d12t4t5x3vyizu.cloudfront.net/gottheimer.house.gov/uploads/2026/12/TRACE_Act_xml.pdf',
  textDate: '2026-12-07',
  note:
    'Registration (identity) duty for uploads and downloads of covered models; not a deletion mandate. ' +
    'The parameter threshold is to be set by the Secretary of Commerce within one year of enactment.',
};

const SCRIPT_DIR: string =
  (import.meta as unknown as { dirname?: string }).dirname ??
  decodeURIComponent(new URL('.', import.meta.url).pathname);

const USAGE = `hf-atrisk-scan/0.1 - snapshot of Hugging Face repos linked to covered-nation publishers (read-only)

Usage:
  bun scan.ts [options]
  node --experimental-strip-types scan.ts [options]

Options:
  --seeds <file>          seeds file (default: seeds.json next to scan.ts)
  --only <h1,h2>          scan only these seed handles
  --out <dir>             output directory (default: ./dist)
  --cache <dir>           per-URL response cache (default: ./.cache)
  --refresh               ignore cached responses (still writes the cache)
  --interval-ms <n>       gap between requests, >= 1000 (default: 1100)
  --use-token             send env HF_TOKEN as Authorization (default: anonymous)
  --max-rows <n>          rows in the snapshot (default: 600)
  --bases-per-seed <n>    top repos listed per seed account (default: 15)
  --expand-bases <n>      origin repos whose direct children are listed (default: 120)
  --children <n>          children listed per expanded repo (default: 25)
  --expand-children <n>   finetune/merge children expanded at depth 2 (default: 60)
  --depth <1|2>           lineage expansion depth (default: 2)
  --sweep-limit <n>       results per keyword/pipeline sweep, 0 = no sweeps (default: 100)
  --max-walk <n>          single-repo lookups for sweep classification (default: 400);
                          selected rows get a separate max-rows x 2, seed-owned lookups are free
  --no-html               do not write hf-atrisk.html
  --modelscope            check same-name repos on ModelScope for origin rows
  --self-test             offline tests of lineage, signals, risk, HTTP rules (no network)
  --help                  this text

Outputs in --out: snapshot.json, snapshot.js, list.md, list.csv, hf-atrisk.html

Exit codes: 0 ok, 1 self-test failure or crash, 2 usage error, 3 stopped on HTTP 429/403

Examples:
  bun scan.ts --only Qwen,ai-sage --max-rows 30 --expand-bases 4 --children 5 --expand-children 3 --sweep-limit 10
  node --experimental-strip-types scan.ts --out ./dist --cache ./.cache
  bun scan.ts --self-test
`;

// ---------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------

interface Sibling {
  rfilename: string;
  size?: number;
  lfs?: { sha256?: string; size?: number };
}

/** Subset of a Hub model object (list item with expand[], or single-model response). */
interface HubItem {
  id: string;
  author?: string;
  baseModels?: { relation?: string; models?: { id?: string }[] };
  cardData?: { license?: unknown; base_model?: unknown; [k: string]: unknown };
  createdAt?: string;
  disabled?: boolean;
  downloads?: number;
  downloadsAllTime?: number;
  gated?: unknown;
  gguf?: { total?: number };
  lastModified?: string;
  library_name?: string;
  likes?: number;
  pipeline_tag?: string;
  private?: boolean;
  safetensors?: { total?: number };
  sha?: string;
  tags?: unknown[];
  siblings?: Sibling[];
}

interface Options {
  seeds: string;
  only: string[] | null;
  out: string;
  cache: string;
  refresh: boolean;
  intervalMs: number;
  useToken: boolean;
  maxRows: number;
  basesPerSeed: number;
  expandBases: number;
  children: number;
  expandChildren: number;
  depth: number;
  sweepLimit: number;
  maxWalk: number;
  html: boolean;
  modelscope: boolean;
  selfTest: boolean;
  help: boolean;
}

interface LineageNode {
  id: string;
  /** Declared parents in priority order (baseModels, then base_model tags, then cardData.base_model). */
  parents: string[];
  rawRelation: string | null;
}

interface WalkResult {
  reached: boolean;
  /** Top-most seed-owned repo found (the start repo itself for a seed-owned start without seed parents), or null. */
  root: string | null;
  /** Path from the parent up to root, nearest first, canonical ids. Empty when root is the start or not reached. */
  lineage: string[];
}

/** Single-repo lookup budget. Cache hits count too, so a cached rerun traces identically. */
interface Budget {
  max: number;
  used: number;
  /** Lookups refused because the budget was spent. */
  cut: number;
  /** Set when the current walk had a lookup refused. */
  cutInWalk: boolean;
}

interface Cand {
  id: string;
  key: string;
  item: HubItem;
  tier: Tier;
  via: string;
  /** Parent path known from the expansion that found this repo, nearest first. */
  hints: string[];
  /** Precomputed lineage for sweep finds. */
  walk: WalkResult | null;
  /** Seed handle whose keyword matched (name-match only). */
  nameSeed: string | null;
}

interface CacheEntry {
  url: string;
  status: number;
  fetchedAt: string;
  body: unknown;
  /** true when fetched with --use-token (absent for anonymous entries). */
  auth?: boolean;
}

/** Keyed by storeKey(url, authed): the URL itself for anonymous runs, a prefixed key for token runs. */
interface Store {
  read(key: string): CacheEntry | null;
  write(key: string, entry: CacheEntry): void;
}

interface HttpDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (line: string) => void;
}

interface HttpResult {
  status: number;
  body: unknown;
  fromCache: boolean;
}

interface Outputs {
  json: string;
  js: string;
  md: string;
  csv: string;
  html: string | null;
}

interface MainEnv {
  out: (s: string) => void;
  err: (s: string) => void;
  fetch: HttpDeps['fetch'];
  sleep: HttpDeps['sleep'];
  now: () => number;
  getEnv: (name: string) => string | undefined;
  readText: (path: string) => string | null;
  makeStore: (dir: string) => Store;
  writeOutputs: (dir: string, files: Record<string, string>) => void;
}

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

class UsageError extends Error {}

/** Raised on HTTP 429/403. The caller must stop the scan (or, for ModelScope, that stage). */
class StopError extends Error {
  url: string;
  status: number;
  snippet: string;
  constructor(url: string, status: number, snippet: string) {
    super(`HTTP ${status} from ${url}`);
    this.url = url;
    this.status = status;
    this.snippet = snippet;
  }
}

const lower = (s: string): string => s.toLowerCase();
const ownerOf = (id: string): string => id.split('/')[0];
const nameOf = (id: string): string => id.slice(id.indexOf('/') + 1);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function uniq(xs: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of xs) {
    const k = lower(x);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(x);
    }
  }
  return out;
}

/** Query-string encoding that keeps ':' and '/' readable, as in the documented Hub URLs. */
function enc(s: string): string {
  return encodeURIComponent(s).replace(/%3A/gi, ':').replace(/%2F/gi, '/');
}

function encId(id: string): string {
  return id.split('/').map(encodeURIComponent).join('/');
}

function listUrl(query: string, limit: number): string {
  return `${HF}/api/models?${query}&sort=downloads&direction=-1&limit=${limit}&${EXPAND_QS}`;
}
function modelUrl(id: string, blobs: boolean): string {
  return `${HF}/api/models/${encId(id)}${blobs ? '?blobs=true' : ''}`;
}
function orgUrl(handle: string): string {
  return `${HF}/api/organizations/${encodeURIComponent(handle)}/overview`;
}
function userUrl(handle: string): string {
  return `${HF}/api/users/${encodeURIComponent(handle)}/overview`;
}
function msUrl(id: string): string {
  return `${MS}/api/v1/models/${encId(id)}`;
}

function isItem(v: unknown): v is HubItem {
  return typeof v === 'object' && v !== null && typeof (v as { id?: unknown }).id === 'string';
}

/** Normalise a repo reference from metadata ("owner/name", optionally a hub URL) or return ''. */
function normRepoId(v: unknown): string {
  if (typeof v !== 'string') return '';
  let s = v.trim().replace(/^https?:\/\//i, '').replace(/^(www\.)?(huggingface\.co|hf\.co)\//i, '');
  s = s.replace(/\/+$/, '');
  return /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/.test(s) ? s : '';
}

function normRelation(raw: string | null): Relation {
  return raw === 'quantized' || raw === 'finetune' || raw === 'merge' || raw === 'adapter' ? raw : 'unknown';
}

function normGated(v: unknown): Row['gated'] {
  if (v === 'auto' || v === 'manual') return v;
  // Defensive: a bare `true` still means access is gated; report the stricter mode.
  if (v === true) return 'manual';
  return false;
}

function tagsOf(item: HubItem | undefined): string[] {
  return item && Array.isArray(item.tags) ? item.tags.filter((t): t is string => typeof t === 'string') : [];
}

/** Parents declared by the repo's own metadata: baseModels -> base_model tags -> cardData.base_model. */
function declaredParents(item: HubItem): { ids: string[]; rawRelation: string | null } {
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

function nodeFromItem(item: HubItem): LineageNode {
  const dp = declaredParents(item);
  return { id: item.id, parents: dp.ids, rawRelation: dp.rawRelation };
}

function licenseOf(item: HubItem | undefined): string | null {
  if (!item) return null;
  const l = item.cardData ? item.cardData.license : undefined;
  if (typeof l === 'string' && l.trim()) return l.trim();
  if (Array.isArray(l)) {
    const parts = l.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim());
    if (parts.length) return parts.join(', ');
  }
  const tag = tagsOf(item).find((t) => t.startsWith('license:'));
  return tag ? tag.slice('license:'.length) : null;
}

function inferFormats(names: string[], tags: string[], library: string | null): string[] {
  const n = names.map(lower);
  const t = new Set(tags.map(lower));
  const lib = library ? lower(library) : '';
  const out: string[] = [];
  if (n.some((x) => x.endsWith('.gguf')) || t.has('gguf') || lib === 'gguf') out.push('gguf');
  if (n.some((x) => x.endsWith('.safetensors')) || t.has('safetensors')) out.push('safetensors');
  if (t.has('mlx') || lib === 'mlx') out.push('mlx');
  if (n.some((x) => x.endsWith('.onnx')) || t.has('onnx') || lib === 'onnx') out.push('onnx');
  return out;
}

function weightFiles(siblings: Sibling[]): { files: FileEntry[]; truncated: boolean } {
  const all: FileEntry[] = [];
  for (const s of siblings) {
    if (!s || typeof s.rfilename !== 'string') continue;
    const name = lower(s.rfilename);
    if (!WEIGHT_EXT.some((e) => name.endsWith(e))) continue;
    const size = num(s.size) ?? num(s.lfs && s.lfs.size) ?? 0;
    const sha = s.lfs && typeof s.lfs.sha256 === 'string' ? s.lfs.sha256 : null;
    all.push({ path: s.rfilename, size, sha256: sha });
  }
  all.sort((a, b) => b.size - a.size || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files: all.slice(0, MAX_FILES), truncated: all.length > MAX_FILES };
}

/**
 * Parameter count. The repo's own safetensors total wins. Without it, GGUF metadata alone can describe an
 * auxiliary file (e.g. a vision projector), so the nearest ancestor whose safetensors total is known is
 * preferred: always for `quantized` (quantization keeps the parameter count), otherwise only when the own
 * GGUF value is missing or below half of the ancestor's. No ancestor value -> own GGUF total or null.
 * Ancestor values come only from data already fetched; this never triggers a request.
 */
function resolveParams(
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

function signalsFor(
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
async function walkLineage(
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

function humanBytes(n: number | null): string {
  if (n === null) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let v = n;
  let u = 0;
  while (v >= 1000 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  return u === 0 ? `${v} B` : `${v.toFixed(1)} ${units[u]}`;
}

function humanParams(n: number | null): string {
  if (n === null) return '';
  if (n >= 1e12) return `${(n / 1e12).toFixed(2)}T`;
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  return String(n);
}

function byDownloads(a: { id: string; item: HubItem }, b: { id: string; item: HubItem }): number {
  const d = (b.item.downloads ?? 0) - (a.item.downloads ?? 0);
  if (d) return d;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// ---------------------------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------------------------

function defaultOptions(): Options {
  return {
    seeds: join(SCRIPT_DIR, 'seeds.json'),
    only: null,
    out: './dist',
    cache: './.cache',
    refresh: false,
    intervalMs: 1100,
    useToken: false,
    maxRows: 600,
    basesPerSeed: 15,
    expandBases: 120,
    children: 25,
    expandChildren: 60,
    depth: 2,
    sweepLimit: 100,
    maxWalk: 400,
    html: true,
    modelscope: false,
    selfTest: false,
    help: false,
  };
}

function parseArgs(argv: string[]): Options {
  const o = defaultOptions();
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    let inline: string | undefined;
    const eq = a.indexOf('=');
    if (a.startsWith('--') && eq > 0) {
      inline = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    const value = (): string => {
      if (inline !== undefined) return inline;
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`);
      return v;
    };
    const int = (min: number): number => {
      const v = value();
      if (!/^\d+$/.test(v)) throw new UsageError(`${a} needs a non-negative integer, got "${v}"`);
      const n = Number(v);
      if (n < min) throw new UsageError(`${a} must be >= ${min}, got ${n}`);
      return n;
    };
    const flag = (): true => {
      if (inline !== undefined) throw new UsageError(`${a} takes no value`);
      return true;
    };
    switch (a) {
      case '--seeds': o.seeds = value(); break;
      case '--only': o.only = value().split(',').map((s) => s.trim()).filter((s) => s); break;
      case '--out': o.out = value(); break;
      case '--cache': o.cache = value(); break;
      case '--refresh': o.refresh = flag(); break;
      case '--interval-ms': o.intervalMs = int(1000); break;
      case '--use-token': o.useToken = flag(); break;
      case '--max-rows': o.maxRows = int(1); break;
      case '--bases-per-seed': o.basesPerSeed = int(1); break;
      case '--expand-bases': o.expandBases = int(0); break;
      case '--children': o.children = int(0); break;
      case '--expand-children': o.expandChildren = int(0); break;
      case '--depth': {
        o.depth = int(1);
        if (o.depth > 2) throw new UsageError('--depth must be 1 or 2');
        break;
      }
      case '--sweep-limit': o.sweepLimit = int(0); break;
      case '--max-walk': o.maxWalk = int(0); break;
      case '--no-html': flag(); o.html = false; break;
      case '--modelscope': o.modelscope = flag(); break;
      case '--self-test': o.selfTest = flag(); break;
      case '--help': case '-h': o.help = true; break;
      default: throw new UsageError(`unknown option ${a}`);
    }
  }
  if (o.only && o.only.length === 0) throw new UsageError('--only needs at least one handle');
  return o;
}

function loadSeeds(text: string): SeedsFile {
  const sf = JSON.parse(text) as SeedsFile;
  if (!sf || sf.schema !== SEEDS_SCHEMA_ID) throw new UsageError(`seeds file schema must be "${SEEDS_SCHEMA_ID}"`);
  for (const k of ['seeds', 'safeguardKeywords', 'cyberKeywords', 'sweepKeywords', 'pipelines', 'exclude'] as const) {
    if (!Array.isArray(sf[k])) throw new UsageError(`seeds file: "${k}" must be an array`);
  }
  // An empty or non-string keyword would match every repo name (or break a query), so reject it up front.
  const strings = (where: string, xs: unknown[]) => {
    xs.forEach((x, i) => {
      if (typeof x !== 'string' || x.trim() === '') {
        throw new UsageError(`seeds file: ${where}[${i}] must be a non-empty string`);
      }
    });
  };
  for (const k of ['safeguardKeywords', 'cyberKeywords', 'sweepKeywords', 'pipelines', 'exclude'] as const) {
    strings(k, sf[k]);
  }
  sf.seeds.forEach((s, i) => {
    if (s && s.keywords !== undefined) {
      if (!Array.isArray(s.keywords)) throw new UsageError(`seeds file: seeds[${i}].keywords must be an array`);
      strings(`seeds[${i}].keywords`, s.keywords);
    }
  });
  return sf;
}

// ---------------------------------------------------------------------------------------------
// HTTP client with pacing, stop rules, retries, and a per-URL cache
// ---------------------------------------------------------------------------------------------

function cacheKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/** Anonymous runs keep the plain URL as key (existing caches stay valid); token runs get a separate key space. */
function storeKey(url: string, authed: boolean): string {
  return authed ? `auth|${url}` : url;
}

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const REDIRECT_HOSTS = new Set(['huggingface.co', 'modelscope.cn']);
const MAX_REDIRECTS = 3;

function diskStore(dir: string): Store {
  mkdirSync(dir, { recursive: true });
  const file = (key: string) => join(dir, `${cacheKey(key)}.json`);
  return {
    read(key: string): CacheEntry | null {
      const f = file(key);
      if (!existsSync(f)) return null;
      try {
        const e = JSON.parse(readFileSync(f, 'utf8')) as CacheEntry;
        return e && typeof e.url === 'string' && typeof e.status === 'number' ? e : null;
      } catch {
        return null; // unreadable entry: fetch again and overwrite
      }
    },
    write(key: string, entry: CacheEntry): void {
      const f = file(key);
      // Write then rename so an interrupted run never leaves a half-written entry under the real name.
      writeFileSync(`${f}.tmp`, JSON.stringify(entry));
      renameSync(`${f}.tmp`, f);
    },
  };
}

function memStore(): Store & { map: Map<string, CacheEntry> } {
  const map = new Map<string, CacheEntry>();
  return {
    map,
    read: (key: string) => map.get(key) ?? null,
    write: (key: string, e: CacheEntry) => {
      map.set(key, JSON.parse(JSON.stringify(e)) as CacheEntry);
    },
  };
}

class HttpClient {
  deps: HttpDeps;
  store: Store | null;
  refresh: boolean;
  intervalMs: number;
  token: string | null;
  requests = 0;
  cacheHits = 0;
  failures = 0;
  lastEnd = Number.NEGATIVE_INFINITY;
  rateWaitMs = 0;
  stage = 'init';
  stageDone = 0;
  stageTotal = 0;

  constructor(deps: HttpDeps, store: Store | null, intervalMs: number, token: string | null, refresh: boolean) {
    this.deps = deps;
    this.store = store;
    this.intervalMs = intervalMs;
    this.token = token;
    this.refresh = refresh;
  }

  setStage(stage: string, total: number): void {
    this.stage = stage;
    this.stageDone = 0;
    this.stageTotal = total;
    this.deps.log(`[stage] ${stage}: ${total} item(s), requests so far ${this.requests}`);
  }

  tick(): void {
    this.stageDone++;
  }

  async pace(): Promise<void> {
    let wait = Math.max(0, this.lastEnd + this.intervalMs - this.deps.now());
    if (this.rateWaitMs > 0) {
      wait = Math.max(wait, this.rateWaitMs);
      this.rateWaitMs = 0;
    }
    if (wait > 0) await this.deps.sleep(wait);
  }

  readRateLimit(headers: Headers): void {
    const h = headers.get('ratelimit');
    if (!h) return;
    const r = /(?:^|[;,\s])r=(\d+)/.exec(h);
    if (!r || Number(r[1]) > 5) return;
    const t = /(?:^|[;,\s])t=(\d+)/.exec(h);
    // Without t, fall back to the documented 300 s window.
    const secs = (t ? Number(t[1]) : 300) + 1;
    this.rateWaitMs = secs * 1000;
    this.deps.log(`[ratelimit] r=${r[1]} left in window; waiting ${secs}s before the next request`);
  }

  fail(why: string): HttpResult {
    this.failures++;
    this.deps.log(`[fail] ${why}; skipped`);
    return { status: 0, body: null, fromCache: false };
  }

  async get(url: string): Promise<HttpResult> {
    const authed = this.token !== null;
    const key = storeKey(url, authed);
    if (this.store && !this.refresh) {
      const hit = this.store.read(key);
      if (hit && hit.url === url && (hit.auth === true) === authed) {
        this.cacheHits++;
        return { status: hit.status, body: hit.body, fromCache: true };
      }
    }
    const headers: Record<string, string> = { 'User-Agent': USER_AGENT, Accept: 'application/json' };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    // Redirects are followed by hand: same host only, at most MAX_REDIRECTS, each hop paced and counted.
    let target = url;
    let hops = 0;
    for (let attempt = 0; ; attempt++) {
      await this.pace();
      this.requests++;
      let res: Response | null = null;
      let text = '';
      let netErr: string | null = null;
      try {
        const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        res = await this.deps.fetch(target, { headers, redirect: 'manual', signal });
        text = await res.text();
      } catch (e) {
        netErr = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      }
      this.lastEnd = this.deps.now();
      if (this.requests % PROGRESS_EVERY === 0) {
        const total = this.stageTotal ? `/${this.stageTotal}` : '';
        const where = `stage=${this.stage} ${this.stageDone}${total}`;
        this.deps.log(`[progress] ${where} requests=${this.requests} cache-hits=${this.cacheHits}`);
      }
      if (res) this.readRateLimit(res.headers);
      if (res && (res.status === 429 || res.status === 403)) {
        throw new StopError(target, res.status, text.slice(0, 200).replace(/\s+/g, ' '));
      }
      if (netErr !== null || (res && res.status >= 500)) {
        const why = netErr ?? `HTTP ${res ? res.status : 0}`;
        if (attempt < RETRY_WAITS_MS.length) {
          const wait = RETRY_WAITS_MS[attempt];
          const n = `${attempt + 1}/${RETRY_WAITS_MS.length}`;
          this.deps.log(`[retry] ${why} for ${target}; retry ${n} in ${wait / 1000}s`);
          await this.deps.sleep(wait);
          continue;
        }
        return this.fail(`${why} for ${target} after ${RETRY_WAITS_MS.length} retries`);
      }
      const status = res ? res.status : 0;
      if (res && REDIRECT_STATUS.has(status)) {
        const loc = res.headers.get('location');
        let next: URL | null = null;
        try {
          next = loc ? new URL(loc, target) : null;
        } catch {
          next = null;
        }
        const from = new URL(target);
        if (!next || next.protocol !== 'https:' || next.host !== from.host || !REDIRECT_HOSTS.has(next.host)) {
          return this.fail(`HTTP ${status} from ${target} to a different host or no location (${loc ?? 'none'})`);
        }
        if (hops >= MAX_REDIRECTS) return this.fail(`more than ${MAX_REDIRECTS} redirects from ${url}`);
        hops++;
        this.deps.log(`[redirect] ${status} ${target} -> ${next.href}`);
        target = next.href;
        attempt = -1; // a new target gets its own retry allowance
        continue;
      }
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        // A 200 must be JSON; anything else (HTML error page, truncated body) is a failure and never cached.
        if (status === 200) return this.fail(`HTTP 200 with a non-JSON body from ${target}`);
      }
      if (this.store && (status === 200 || status === 404 || status === 401)) {
        // Stored under the first URL so a rerun hits the cache before following the redirect again.
        const entry: CacheEntry = { url, status, fetchedAt: new Date(this.deps.now()).toISOString(), body };
        if (authed) entry.auth = true;
        this.store.write(key, entry);
      }
      return { status, body, fromCache: false };
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------------------------

function selectSeeds(sf: SeedsFile, only: string[] | null): Seed[] {
  if (!only) return sf.seeds;
  const want = new Map(only.map((h) => [lower(h), h]));
  const picked = sf.seeds.filter((s) => want.has(lower(s.handle)));
  const known = new Set(picked.map((s) => lower(s.handle)));
  const missing = [...want.entries()].filter(([k]) => !known.has(k)).map(([, h]) => h);
  if (missing.length) throw new UsageError(`--only: not in seeds file: ${missing.join(', ')}`);
  return picked;
}

function requestUpperBound(o: Options, sf: SeedsFile, nSeeds: number): { total: number; parts: string } {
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

async function runScan(
  o: Options,
  sf: SeedsFile,
  http: HttpClient,
  log: (s: string) => void,
  warnings: string[] = [],
): Promise<Snapshot> {
  const seeds = selectSeeds(sf, o.only);
  const seedByKey = new Map(seeds.map((s) => [lower(s.handle), s]));
  const isSeedOwned = (id: string) => seedByKey.has(lower(ownerOf(id)));
  const excluded = new Set(sf.exclude.map(lower));
  const nodes = new Map<string, LineageNode | null>();
  const cands = new Map<string, Cand>();
  const walkState: Budget = { max: o.maxWalk, used: 0, cut: 0, cutInWalk: false };
  const lineageBudget: Budget = { max: o.maxRows * 2, used: 0, cut: 0, cutInWalk: false };
  /** safetensors totals seen in single-repo walk responses (for parameter fallback). */
  const walkSt = new Map<string, number>();

  const register = (item: HubItem) => {
    const k = lower(item.id);
    if (!nodes.has(k)) nodes.set(k, nodeFromItem(item));
  };

  const addCand = (
    item: HubItem,
    tier: Tier,
    via: string,
    hints: string[],
    walk: WalkResult | null,
    nameSeed: string | null,
  ) => {
    const key = lower(item.id);
    if (cands.has(key)) return;
    cands.set(key, { id: item.id, key, item, tier, via, hints, walk, nameSeed });
  };

  const listModels = async (query: string, limit: number): Promise<HubItem[]> => {
    if (limit <= 0) return [];
    const url = listUrl(query, limit);
    const r = await http.get(url);
    if (r.status !== 200 || !Array.isArray(r.body)) {
      if (r.status !== 0) log(`[warn] list HTTP ${r.status}: ${url}`);
      return [];
    }
    const items = (r.body as unknown[]).filter(isItem);
    items.forEach(register);
    return items;
  };

  type Account = { type: AuthorType; fullname: string | null; numModels: number | null };
  const accounts = new Map<string, Account>();
  const accountOf = async (handle: string): Promise<Account> => {
    const k = lower(handle);
    const known = accounts.get(k);
    if (known) return known;
    let acct: Account = { type: 'unknown', fullname: null, numModels: null };
    const read = (body: unknown, type: AuthorType): Account => {
      const b = (typeof body === 'object' && body !== null ? body : {}) as { fullname?: unknown; numModels?: unknown };
      return { type, fullname: typeof b.fullname === 'string' ? b.fullname : null, numModels: num(b.numModels) };
    };
    const org = await http.get(orgUrl(handle));
    if (org.status === 200) acct = read(org.body, 'org');
    else if (org.status === 404) {
      const user = await http.get(userUrl(handle));
      if (user.status === 200) acct = read(user.body, 'user');
    }
    accounts.set(k, acct);
    return acct;
  };

  // Lookup budgets: sweep classification uses --max-walk; lineage completion of selected rows (stage 8)
  // has its own maxRows x 2. Lookups of seed-owned repos (climbing to the top-most seed) are free.
  const getNode = (budget: Budget) => async (id: string): Promise<LineageNode | null> => {
    const k = lower(id);
    if (nodes.has(k)) return nodes.get(k) ?? null;
    if (!isSeedOwned(id)) {
      if (budget.used >= budget.max) {
        budget.cut++;
        budget.cutInWalk = true;
        return null;
      }
      // Every lookup that needs the cache or the network counts, so a cached rerun walks identically.
      budget.used++;
    }
    const r = await http.get(modelUrl(id, false));
    if (r.status === 200 && isItem(r.body)) {
      const n = nodeFromItem(r.body);
      const st = num(r.body.safetensors && r.body.safetensors.total);
      if (st !== null) {
        walkSt.set(k, st);
        walkSt.set(lower(n.id), st);
      }
      nodes.set(k, n); // keyed by the requested id too: a renamed repo resolves to its canonical node
      if (!nodes.has(lower(n.id))) nodes.set(lower(n.id), n);
      return n;
    }
    nodes.set(k, null); // 404/401 (or failure): the trace ends here
    return null;
  };

  const walk = async (node: LineageNode, hints: string[], budget: Budget) => {
    budget.cutInWalk = false;
    return walkLineage(node, hints, isSeedOwned, getNode(budget));
  };

  const nameSeedOf = (id: string): string | null => {
    const name = lower(nameOf(id));
    for (const s of seeds) if ((s.keywords ?? []).some((kw) => kw && name.includes(lower(kw)))) return s.handle;
    return null;
  };

  // 1. seeds -------------------------------------------------------------------------------------
  http.setStage('seeds', seeds.length);
  const resolved: SeedResolved[] = [];
  for (const s of seeds) {
    const acct = await accountOf(s.handle);
    resolved.push({ ...s, accountType: acct.type, hfFullname: acct.fullname, numModels: acct.numModels });
    for (const it of await listModels(`author=${enc(s.handle)}`, o.basesPerSeed)) {
      if (isSeedOwned(it.id)) addCand(it, 'origin', 'author', [], null, null);
    }
    http.tick();
  }

  // 2. depth 1 -----------------------------------------------------------------------------------
  const originsByDl = [...cands.values()].filter((c) => c.tier === 'origin').sort(byDownloads);
  const baseKeys = new Set(originsByDl.slice(0, o.expandBases).map((c) => c.key));
  for (const s of seeds) {
    originsByDl.filter((c) => lower(ownerOf(c.id)) === lower(s.handle)).slice(0, 2).forEach((c) => baseKeys.add(c.key));
  }
  const bases = originsByDl.filter((c) => baseKeys.has(c.key) && !excluded.has(c.key));
  const expand = async (parent: Cand, via: string) => {
    for (const k of await listModels(`filter=${enc(`base_model:${parent.id}`)}`, o.children)) {
      if (lower(k.id) === parent.key) continue;
      if (isSeedOwned(k.id)) addCand(k, 'origin', via, [], null, null);
      else addCand(k, 'derived', via, [parent.id, ...parent.hints], null, null);
    }
  };
  http.setStage('depth1', o.children > 0 ? bases.length : 0);
  if (o.children > 0) {
    for (const b of bases) {
      await expand(b, 'depth1');
      http.tick();
    }
  }

  // 3. depth 2 -----------------------------------------------------------------------------------
  if (o.depth >= 2 && o.children > 0) {
    const second = [...cands.values()]
      .filter((c) => c.tier === 'derived' && !excluded.has(c.key))
      .filter((c) => {
        const rel = normRelation(declaredParents(c.item).rawRelation);
        return rel === 'finetune' || rel === 'merge';
      })
      .sort(byDownloads)
      .slice(0, o.expandChildren);
    http.setStage('depth2', second.length);
    for (const c of second) {
      await expand(c, 'depth2');
      http.tick();
    }
  } else {
    log('[stage] depth2: skipped');
  }

  // 4. sweeps ------------------------------------------------------------------------------------
  const sweeps: [string, string][] = [
    ...sf.sweepKeywords.map((k): [string, string] => ['search', k]),
    ...sf.pipelines.map((p): [string, string] => ['pipeline_tag', p]),
  ];
  const sweepStats = { origin: 0, derived: 0, nameMatch: 0, dropped: 0 };
  // Collect every sweep list first, then classify unique results by downloads (desc): when the walk
  // budget runs out, the least-downloaded results are the ones left unclassified.
  const swept = new Map<string, HubItem>();
  http.setStage('sweeps', o.sweepLimit > 0 ? sweeps.length : 0);
  if (o.sweepLimit > 0) {
    for (const [param, value] of sweeps) {
      for (const it of await listModels(`${param}=${enc(value)}`, o.sweepLimit)) {
        const key = lower(it.id);
        if (!swept.has(key)) swept.set(key, it);
      }
      http.tick();
    }
  }
  const sweepQueue = [...swept.values()]
    .map((item) => ({ id: item.id, item }))
    .sort(byDownloads)
    .filter((x) => !cands.has(lower(x.id)));
  http.setStage('sweep-classify', sweepQueue.length);
  for (const { item: it } of sweepQueue) {
    if (isSeedOwned(it.id)) {
      addCand(it, 'origin', 'sweep', [], null, null);
      sweepStats.origin++;
    } else {
      const w = await walk(nodeFromItem(it), [], walkState);
      const ns = w.reached ? null : nameSeedOf(it.id);
      if (w.reached) {
        addCand(it, 'derived', 'sweep', [], w, null);
        sweepStats.derived++;
      } else if (ns) {
        addCand(it, 'name-match', 'sweep', [], null, ns);
        sweepStats.nameMatch++;
      } else sweepStats.dropped++;
    }
    http.tick();
  }
  log(`[sweeps] new origin ${sweepStats.origin}, derived ${sweepStats.derived}, name-match ${sweepStats.nameMatch}, ` +
    `dropped ${sweepStats.dropped}; walk lookups ${walkState.used}/${o.maxWalk}, cut by budget ${walkState.cut}`);

  // 5. selection ---------------------------------------------------------------------------------
  const removed = { exclude: 0, private: 0, disabled: 0 };
  const pool = [...cands.values()]
    .filter((c) => {
      if (excluded.has(c.key)) return (removed.exclude++, false);
      if (c.item.private === true) return (removed.private++, false);
      if (c.item.disabled === true) return (removed.disabled++, false);
      return true;
    })
    .sort(byDownloads);
  log(
    `[select] candidates ${cands.size}; ` +
      `removed exclude=${removed.exclude} private=${removed.private} disabled=${removed.disabled}`,
  );
  let selected: Cand[] = [];
  let chosen = new Set<string>();
  /** Seed-guaranteed picks (key -> seed key), so a dropped one is refilled from the same seed first. */
  const guaranteed = new Map<string, string>();
  const originOf = (seedKey: string) => (x: Cand) => x.tier === 'origin' && lower(ownerOf(x.id)) === seedKey;
  for (const s of seeds) {
    for (const c of pool.filter(originOf(lower(s.handle))).slice(0, 2)) {
      if (!chosen.has(c.key)) {
        chosen.add(c.key);
        selected.push(c);
        guaranteed.set(c.key, lower(s.handle));
      }
    }
  }
  if (selected.length > o.maxRows) {
    selected = selected.sort(byDownloads).slice(0, o.maxRows);
    chosen = new Set(selected.map((c) => c.key));
  }
  for (const c of pool) {
    if (selected.length >= o.maxRows) break;
    if (!chosen.has(c.key)) {
      chosen.add(c.key);
      selected.push(c);
    }
  }
  selected.sort(byDownloads);
  log(`[select] ${selected.length} row(s) selected (max ${o.maxRows})`);

  // 6. detail ------------------------------------------------------------------------------------
  http.setStage('detail', selected.length);
  const details = new Map<string, HubItem>();
  const kept: Cand[] = [];
  // A row whose detail answers 404/401 is replaced from the unselected pool (downloads order); a dropped
  // seed-guaranteed row is replaced by that seed's next origin repo first.
  const spare = pool.filter((c) => !chosen.has(c.key));
  const queue = [...selected];
  while (queue.length > 0) {
    const c = queue.shift() as Cand;
    const r = await http.get(modelUrl(c.id, true));
    http.tick();
    if (r.status === 200 && isItem(r.body)) {
      details.set(c.key, r.body);
      register(r.body);
      kept.push(c);
      continue;
    }
    log(`[drop] ${c.id}: detail HTTP ${r.status}`);
    if (r.status !== 404 && r.status !== 401) continue;
    const seedKey = guaranteed.get(c.key);
    let i = seedKey ? spare.findIndex(originOf(seedKey)) : -1;
    if (i < 0) i = spare.length ? 0 : -1;
    if (i < 0) continue;
    const repl = spare.splice(i, 1)[0];
    if (seedKey && originOf(seedKey)(repl)) guaranteed.set(repl.key, seedKey);
    log(`[refill] ${repl.id} replaces ${c.id}`);
    queue.push(repl);
  }

  // 7. account types ---------------------------------------------------------------------------
  const authorOf = (c: Cand) => (typeof c.item.author === 'string' && c.item.author ? c.item.author : ownerOf(c.id));
  const authorType = new Map<string, AuthorType>();
  for (const s of resolved) authorType.set(lower(s.handle), s.accountType);
  const toLookup = uniq(kept.map(authorOf).filter((a) => !seedByKey.has(lower(a))));
  http.setStage('authors', toLookup.length);
  for (const a of toLookup) {
    authorType.set(lower(a), (await accountOf(a)).type);
    http.tick();
  }

  // 8. lineage, signals, risk ------------------------------------------------------------------
  http.setStage('lineage', kept.length);
  const stTotal = (it: HubItem | undefined) => (it ? num(it.safetensors && it.safetensors.total) : null);
  const ggufTotal = (it: HubItem | undefined) => (it ? num(it.gguf && it.gguf.total) : null);
  // Ancestor safetensors totals from data already in hand: detail responses, candidate list items, walk responses.
  const stOf = (id: string): number | null => {
    const k = lower(id);
    const cand = cands.get(k);
    return stTotal(details.get(k)) ?? stTotal(cand ? cand.item : undefined) ?? walkSt.get(k) ?? null;
  };
  const rows: Row[] = [];
  const cutRows: string[] = [];
  for (const c of kept) {
    const item = c.item;
    const detail = details.get(c.key) as HubItem;
    let w: WalkResult;
    if (c.tier === 'name-match') w = { reached: false, root: null, lineage: [] };
    else if (c.walk) w = c.walk;
    else {
      w = await walk(nodeFromItem(item), c.hints, lineageBudget);
      if (lineageBudget.cutInWalk) cutRows.push(c.id);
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
    const seed = seedByKey.get(seedKey);
    if (!seed) {
      log(`[warn] ${c.id}: no seed for root; skipped`);
      http.tick();
      continue;
    }
    const own = declaredParents(item);
    const ownDetail = declaredParents(detail);
    const declared = own.ids.length > 0 || ownDetail.ids.length > 0;
    const rawRel = own.ids.length ? own.rawRelation : ownDetail.rawRelation;
    let relation: Relation;
    if (c.tier === 'origin') relation = declared ? normRelation(rawRel) : 'original';
    else relation = declared ? normRelation(rawRel) : 'unknown';
    const author = authorOf(c);
    const aType: AuthorType = authorType.get(lower(author)) ?? 'unknown';
    const tags = Array.isArray(detail.tags) ? tagsOf(detail) : tagsOf(item);
    const signals = signalsFor(
      { tier: c.tier, declared, lineage: w.lineage, authorType: aType, id: c.id, tags },
      sf,
    );
    const siblings = Array.isArray(detail.siblings) ? detail.siblings : null;
    const wf = siblings ? weightFiles(siblings) : { files: [], truncated: false };
    const library = item.library_name ?? detail.library_name ?? null;
    rows.push({
      id: c.id,
      author,
      authorType: aType,
      tier: c.tier,
      relation,
      country: seed.country,
      seed: seed.handle,
      root: w.root,
      lineage: w.lineage,
      signals,
      risk: riskOf(c.tier, signals),
      params: resolveParams(
        stTotal(detail) ?? stTotal(item),
        ggufTotal(detail) ?? ggufTotal(item),
        relation,
        w.lineage,
        stOf,
      ),
      sizeBytes: siblings
        ? siblings.reduce((a, s) => a + (num(s && s.size) ?? num(s && s.lfs && s.lfs.size) ?? 0), 0)
        : null,
      nFiles: siblings ? siblings.length : null,
      files: wf.files,
      filesTruncated: wf.truncated,
      downloads: num(item.downloads) ?? 0,
      downloadsAllTime: num(item.downloadsAllTime),
      likes: num(item.likes) ?? 0,
      license: licenseOf(detail) ?? licenseOf(item),
      gated: normGated(detail.gated !== undefined ? detail.gated : item.gated),
      pipeline: item.pipeline_tag ?? detail.pipeline_tag ?? null,
      library,
      formats: inferFormats(siblings ? siblings.map((s) => String(s && s.rfilename)) : [], tags, library),
      sha: detail.sha ?? item.sha ?? null,
      createdAt: item.createdAt ?? detail.createdAt ?? null,
      lastModified: detail.lastModified ?? item.lastModified ?? null,
      modelscope: null,
    });
    http.tick();
  }
  log(`[lineage] lookups ${lineageBudget.used}/${lineageBudget.max}, cut by budget ${lineageBudget.cut}`);
  if (cutRows.length) {
    warnings.push(
      `${cutRows.length} row(s) had lineage lookups cut by the stage-8 budget (${lineageBudget.max}); ` +
        `root/lineage may be incomplete: ${cutRows.join(', ')}`,
    );
  }

  // optional: ModelScope same-name check (origin rows only) ------------------------------------
  if (o.modelscope) {
    const origins = rows.filter((r) => r.tier === 'origin');
    http.setStage('modelscope', origins.length);
    let found = 0;
    for (const r of origins) {
      try {
        const res = await http.get(msUrl(r.id));
        const body = typeof res.body === 'object' && res.body !== null ? (res.body as { Code?: unknown }) : {};
        const code = body.Code;
        if (res.status === 200 && code === 200) {
          r.modelscope = `${MS}/models/${r.id}`;
          found++;
        }
      } catch (e) {
        if (!(e instanceof StopError)) throw e;
        // A block on ModelScope ends only this optional stage; Hugging Face results are unaffected.
        log(`[modelscope] stopped on HTTP ${e.status} from ${e.url}; body: ${e.snippet}`);
        log('[modelscope] remaining rows keep modelscope = null');
        break;
      }
      http.tick();
    }
    log(`[modelscope] ${found}/${origins.length} origin row(s) confirmed`);
  }

  // 9. snapshot ----------------------------------------------------------------------------------
  rows.sort((a, b) => b.downloads - a.downloads || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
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
    generatedAt: new Date().toISOString(),
    generator: GENERATOR,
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
    },
    seeds: resolved,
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

// ---------------------------------------------------------------------------------------------
// Output rendering
// ---------------------------------------------------------------------------------------------

/** Make JSON safe inside an inline <script>: no "</", no "<!--", no raw U+2028/U+2029. */
function scriptSafeJson(json: string): string {
  return json
    .replace(/<\//g, '<\\/')
    .replace(/<!--/g, '\\u003c!--')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function renderHtml(indexHtml: string, json: string): string | null {
  const i = indexHtml.indexOf(HTML_TAG);
  if (i < 0) return null;
  // Concatenate instead of String.replace so "$&"-style sequences in the data are never interpreted.
  const inline = `<script>window.HF_ATRISK_SNAPSHOT = ${scriptSafeJson(json)};</script>`;
  return indexHtml.slice(0, i) + inline + indexHtml.slice(i + HTML_TAG.length);
}

/** Markdown table cell text: escape link/table syntax ([ ] ( ) \ |) and flatten line breaks. */
function mdCell(s: string): string {
  return s.replace(/[[\]()\\|]/g, (ch) => `\\${ch}`).replace(/[\r\n]+/g, ' ');
}

/** Link target for a repo: each path segment percent-encoded; parentheses too, so the link cannot end early. */
function hubLink(id: string): string {
  return `https://huggingface.co/${encId(id).replace(/\(/g, '%28').replace(/\)/g, '%29')}`;
}

function renderMarkdown(s: Snapshot): string {
  const top = s.rows.slice(0, 100);
  const lines = [
    `# Hugging Face repos at risk under the ${s.bill.name} (snapshot)`,
    '',
    `- Generated: ${s.generatedAt} (${s.generator})`,
    `- Rows: ${s.stats.rows} (table shows the top ${top.length} by 30-day downloads)`,
    `- Total size: ${humanBytes(s.stats.totalBytes)} (${s.stats.totalBytes} bytes)`,
    `- Bill status: ${s.bill.status}`,
    '',
    '| # | Repo | Relation | Root | Params | Size | Downloads (30d) | Risk |',
    '|---:|---|---|---|---:|---:|---:|---|',
  ];
  top.forEach((r, i) => {
    const repo = `[${mdCell(r.id)}](${hubLink(r.id)})`;
    const root = r.root ? mdCell(r.root) : '-';
    lines.push(
      `| ${i + 1} | ${repo} | ${r.relation} | ${root} | ${humanParams(r.params)} | ${humanBytes(r.sizeBytes)} | ` +
        `${r.downloads} | ${r.risk} |`,
    );
  });
  return `${lines.join('\n')}\n`;
}

function csvField(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = String(v);
  // Spreadsheet formula guard: a leading = + - @ TAB or CR would be evaluated as a formula.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function renderCsv(rows: Row[]): string {
  const cols = [
    'id', 'tier', 'relation', 'root', 'seed', 'country', 'authorType', 'risk', 'signals', 'params', 'sizeBytes',
    'downloads', 'likes', 'license', 'gated', 'sha', 'lastModified', 'url',
  ];
  const out = [cols.join(',')];
  for (const r of rows) {
    const vals = [
      r.id, r.tier, r.relation, r.root, r.seed, r.country, r.authorType, r.risk, r.signals.join(';'), r.params,
      r.sizeBytes, r.downloads, r.likes, r.license, r.gated, r.sha, r.lastModified, `https://huggingface.co/${r.id}`,
    ];
    out.push(vals.map(csvField).join(','));
  }
  return `${out.join('\n')}\n`;
}

function renderOutputs(s: Snapshot, indexHtml: string | null): Outputs {
  const json = JSON.stringify(s, null, 2);
  return {
    json: `${json}\n`,
    js: `window.HF_ATRISK_SNAPSHOT = ${json};\n`,
    md: renderMarkdown(s),
    csv: renderCsv(s.rows),
    html: indexHtml === null ? null : renderHtml(indexHtml, json),
  };
}

// ---------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------

async function main(argv: string[], env: MainEnv): Promise<number> {
  let o: Options;
  try {
    o = parseArgs(argv);
  } catch (e) {
    if (e instanceof UsageError) {
      env.err(`error: ${e.message}\nrun with --help for usage`);
      return 2;
    }
    throw e;
  }
  if (o.help) {
    env.out(USAGE);
    return 0;
  }
  if (o.selfTest) return selfTest(env);

  let sf: SeedsFile;
  let nSeeds: number;
  try {
    const text = env.readText(o.seeds);
    if (text === null) throw new UsageError(`cannot read seeds file ${o.seeds}`);
    sf = loadSeeds(text);
    nSeeds = selectSeeds(sf, o.only).length;
  } catch (e) {
    if (e instanceof UsageError || e instanceof SyntaxError) {
      env.err(`error: ${e.message}`);
      return 2;
    }
    throw e;
  }
  let token: string | null = null;
  if (o.useToken) {
    token = env.getEnv('HF_TOKEN') || null;
    if (!token) {
      env.err('error: --use-token given but env HF_TOKEN is empty');
      return 2;
    }
  }
  const log = (s: string) => env.err(s);
  const started = env.now();
  const http = new HttpClient(
    { fetch: env.fetch, sleep: env.sleep, now: env.now, log },
    env.makeStore(o.cache),
    o.intervalMs,
    token,
    o.refresh,
  );
  const ub = requestUpperBound(o, sf, nSeeds);
  log(`[plan] ${nSeeds} seed(s), ${token ? 'token' : 'anonymous'}, cache ${o.cache}${o.refresh ? ' (refresh)' : ''}`);
  log(`[plan] upper bound ${ub.total} requests (${ub.parts}); retries, redirects, detail refills after 404/401 ` +
    'and lookups of seed-owned repos (deduplicated, unbudgeted) excluded; cache hits cost nothing');
  log(`[plan] estimated duration <= ${(ub.total * o.intervalMs / 60000).toFixed(1)} min ` +
    `(${ub.total} x ${o.intervalMs} ms, excluding rate-limit waits)`);

  let snap: Snapshot;
  const warnings: string[] = [];
  try {
    snap = await runScan(o, sf, http, log, warnings);
  } catch (e) {
    if (e instanceof StopError) {
      env.err(`STOP: HTTP ${e.status} from ${e.url}`);
      env.err(`body: ${e.snippet}`);
      env.err('The scan stopped with no retry. Cached responses are kept; rerun later to resume from the cache.');
      env.err(`requests made: ${http.requests}, cache hits: ${http.cacheHits}`);
      return 3;
    }
    if (e instanceof UsageError) {
      env.err(`error: ${e.message}`);
      return 2;
    }
    throw e;
  }

  let indexHtml: string | null = null;
  if (o.html) {
    indexHtml = env.readText(join(SCRIPT_DIR, 'index.html'));
    if (indexHtml === null) log('[html] index.html not found next to scan.ts; hf-atrisk.html skipped');
  }
  const outs = renderOutputs(snap, indexHtml);
  if (indexHtml !== null && outs.html === null) {
    log(`[html] tag ${HTML_TAG} not found in index.html; hf-atrisk.html skipped`);
  }
  const files: Record<string, string> = {
    'snapshot.json': outs.json,
    'snapshot.js': outs.js,
    'list.md': outs.md,
    'list.csv': outs.csv,
  };
  if (outs.html !== null) files['hf-atrisk.html'] = outs.html;
  env.writeOutputs(o.out, files);
  const secs = ((env.now() - started) / 1000).toFixed(0);
  log(`[done] ${snap.stats.rows} rows, ${humanBytes(snap.stats.totalBytes)}; requests ${http.requests}, ` +
    `cache hits ${http.cacheHits}, failed ${http.failures}, ${secs}s`);
  log(`[done] wrote ${Object.keys(files).join(', ')} to ${resolve(o.out)}`);
  if (http.failures > 0) {
    log(`[done] WARNING: ${http.failures} request(s) failed (retries, redirects, or non-JSON); the snapshot may be incomplete`);
  }
  for (const w of warnings) log(`[done] WARNING: ${w}`);
  return 0;
}

function realEnv(): MainEnv {
  return {
    out: (s) => process.stdout.write(s.endsWith('\n') ? s : `${s}\n`),
    err: (s) => process.stderr.write(`${s}\n`),
    fetch: (url, init) => fetch(url, init),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    getEnv: (name) => process.env[name],
    readText: (p) => (existsSync(p) ? readFileSync(p, 'utf8') : null),
    makeStore: (dir) => diskStore(dir),
    writeOutputs: (dir, files) => {
      mkdirSync(dir, { recursive: true });
      for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Self-test (offline: fake fetch, in-memory cache, simulated clock)
// ---------------------------------------------------------------------------------------------

interface FakeReply {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

function fakeHub(routes: Map<string, FakeReply | FakeReply[]>) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetchFn = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, headers: { ...(init.headers as Record<string, string>) } });
    let reply = routes.get(url);
    if (Array.isArray(reply)) reply = reply.length > 1 ? reply.shift() : reply[0];
    if (reply === undefined) {
      reply = url.startsWith(`${HF}/api/models?`) ? { status: 200, body: [] } : { status: 404, body: { error: 'not found' } };
    }
    if (reply.status === -1) throw new TypeError('fetch failed (simulated)');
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

async function selfTest(env: MainEnv): Promise<number> {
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

  // Guard: nothing in the self-test may reach the network.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('network disabled in --self-test');
  }) as typeof fetch;
  try {
    // --- parsing and metadata --------------------------------------------------------------------
    check('interval < 1000 rejected', (() => {
      try {
        parseArgs(['--interval-ms', '999']);
        return false;
      } catch (e) {
        return e instanceof UsageError;
      }
    })());
    eq('interval 1000 accepted', parseArgs(['--interval-ms=1000']).intervalMs, 1000);
    eq('anonymous by default', parseArgs([]).useToken, false);
    eq('normRepoId url', normRepoId(' https://huggingface.co/Qwen/Qwen3-8B/ '), 'Qwen/Qwen3-8B');
    eq('normRepoId junk', normRepoId('not a repo'), '');
    eq('parents from baseModels', declaredParents({ id: 'a/b', baseModels: { relation: 'quantized', models: [{ id: 'Qwen/Qwen3-8B' }] } }),
      { ids: ['Qwen/Qwen3-8B'], rawRelation: 'quantized' });
    eq('parents from tags', declaredParents({ id: 'a/b', tags: ['base_model:Qwen/Qwen3-8B', 'base_model:finetune:Qwen/Qwen3-8B'] }),
      { ids: ['Qwen/Qwen3-8B'], rawRelation: 'finetune' });
    eq('parents from cardData array', declaredParents({ id: 'a/b', cardData: { base_model: ['x/one', 'y/two'] } }),
      { ids: ['x/one', 'y/two'], rawRelation: null });
    eq('relation outside the four -> unknown', normRelation('distillation'), 'unknown');
    eq('license array joined', licenseOf({ id: 'a/b', cardData: { license: ['mit', 'apache-2.0'] } }), 'mit, apache-2.0');
    eq('license from tag', licenseOf({ id: 'a/b', tags: ['license:other'] }), 'other');
    eq('formats', inferFormats(['m.gguf', 'x.safetensors'], ['mlx'], null), ['gguf', 'safetensors', 'mlx']);
    eq('gated normalised', [normGated(false), normGated('auto'), normGated('manual'), normGated(undefined)], [false, 'auto', 'manual', false]);

    // --- signals and risk -------------------------------------------------------------------------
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
    // keyword scope: repo-name part, plain tags, lineage repo names; never account names or prefixed tags
    const base = { tier: 'derived' as Tier, declared: true, authorType: 'org' as AuthorType };
    eq('keyword: account name ignored',
      signalsFor({ ...base, lineage: ['Qwen/Q'], id: 'abliterated-lab/plain-model', tags: [] }, kw), ['derived_lineage', 'card_declares_base']);
    eq('keyword: prefixed tags ignored', signalsFor({ ...base, lineage: ['Qwen/Q'], id: 'o/plain',
      tags: ['base_model:finetune:x/y-abliterated', 'dataset:z/pentest-set', 'license:uncensored-l'] }, kw), ['derived_lineage', 'card_declares_base']);
    eq('keyword: quantization inherits abliterated ancestor', signalsFor({ ...base, lineage: ['huihui/Model-abliterated', 'Qwen/Q'],
      id: 'u/Plain-GGUF', tags: [] }, kw), ['derived_lineage', 'card_declares_base', 'safeguard_removed']);
    eq('keyword: ancestor account name ignored', signalsFor({ ...base, lineage: ['uncensored-org/clean', 'Qwen/Q'],
      id: 'u/Plain-GGUF', tags: [] }, kw), ['derived_lineage', 'card_declares_base']);

    // --- parameter count fallback -----------------------------------------------------------------
    const ancSt = (id: string) => (({ 'Qwen/Big': 35_000_000_000, 'Qwen/Small': 4_000_000_000 }) as Record<string, number>)[id] ?? null;
    eq('params: quantized row with aux-file gguf value takes ancestor',
      resolveParams(null, 26_817_024, 'quantized', ['u/mid-GGUF', 'Qwen/Big'], ancSt), 35_000_000_000);
    eq('params: ancestor unknown -> own gguf', resolveParams(null, 26_817_024, 'quantized', ['u/x', 'v/y'], ancSt), 26_817_024);
    eq('params: no lineage, no gguf -> null', resolveParams(null, null, 'unknown', [], ancSt), null);
    eq('params: own safetensors wins', resolveParams(7_000_000_000, 9, 'quantized', ['Qwen/Big'], ancSt), 7_000_000_000);
    eq('params: finetune keeps own gguf >= half', resolveParams(null, 20_000_000_000, 'finetune', ['Qwen/Big'], ancSt), 20_000_000_000);
    eq('params: finetune below half takes ancestor', resolveParams(null, 1_000_000, 'merge', ['Qwen/Big'], ancSt), 35_000_000_000);
    eq('params: nearest known ancestor', resolveParams(null, null, 'finetune', ['Qwen/Small', 'Qwen/Big'], ancSt), 4_000_000_000);

    // --- lineage walker ---------------------------------------------------------------------------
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
    // breadth-first: the seed two levels up via the second parent beats the first parent's longer path
    graph.set('a/x', { id: 'a/x', parents: ['c/z'], rawRelation: 'finetune' });
    graph.set('c/z', { id: 'c/z', parents: ['Qwen/Deep'], rawRelation: 'finetune' });
    graph.set('b/y', { id: 'b/y', parents: ['Qwen/Near'], rawRelation: 'finetune' });
    const wb = await walkLineage({ id: 's/0', parents: ['a/x', 'b/y'], rawRelation: 'merge' }, [], owned, lookup);
    eq('walk is breadth-first over all parents', wb.lineage, ['b/y', 'Qwen/Near']);
    lookups = 0;
    const ws = await walkLineage({ id: 's/1', parents: ['n/9', 'Qwen/S'], rawRelation: 'merge' }, [], owned, lookup);
    eq('same level: seed-owned parent first, no lookup of the other', [ws.lineage, lookups], [['Qwen/S'], 1]);
    // renamed parent: declared under an old non-seed name, the lookup answers with a seed-owned canonical id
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

    // --- HTTP rules -------------------------------------------------------------------------------
    const mkClient = (routes: Map<string, FakeReply | FakeReply[]>, token: string | null = null, store: Store | null = memStore()) => {
      const hub = fakeHub(routes);
      const clock = simClock();
      const logs: string[] = [];
      const client = new HttpClient({ fetch: hub.fetchFn, sleep: clock.sleep, now: clock.now, log: (l) => logs.push(l) },
        store, 1100, token, false);
      return { hub, clock, logs, client, store };
    };
    for (const code of [429, 403]) {
      const t = mkClient(new Map([['https://x/a', { status: code, body: 'x'.repeat(500) }]]));
      let caught: unknown = null;
      try {
        await t.client.get('https://x/a');
      } catch (e) {
        caught = e;
      }
      check(`${code} raises StopError`, caught instanceof StopError && (caught as StopError).status === code);
      check(`${code} snippet <= 200 chars`, caught instanceof StopError && (caught as StopError).snippet.length === 200);
      eq(`${code} single attempt, no wait`, [t.hub.calls.length, t.clock.c.sleeps], [1, []]);
      eq(`${code} not cached`, (t.store as ReturnType<typeof memStore>).map.size, 0);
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
      // token runs use their own cache keys; anonymous keys stay the plain URL (sha256(url) on disk)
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
      // redirects: same host followed by hand (paced, counted, cached under the first URL)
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

    // --- outputs and seeds validation -------------------------------------------------------------
    eq('csv formula guard', ['=SUM(A1)', '+1', '-x', '@cmd', '\tx', '\rx', '=a,b', 'plain', 5].map(csvField),
      ["'=SUM(A1)", "'+1", "'-x", "'@cmd", "'\tx", `"'\rx"`, `"'=a,b"`, 'plain', '5']);
    eq('markdown cell escape', mdCell('a|b[c](d)\\e'), 'a\\|b\\[c\\]\\(d\\)\\\\e');
    eq('markdown link encoded', hubLink('o/n (x)'), 'https://huggingface.co/o/n%20%28x%29');
    const seedsBase = { schema: SEEDS_SCHEMA_ID, seeds: [{ handle: 'Qwen', entity: 'e', country: 'CN', hq: 'h', keywords: ['qwen'] }],
      safeguardKeywords: ['abliterat'], cyberKeywords: ['pentest'], sweepKeywords: ['x'], pipelines: ['text-generation'], exclude: [] };
    const rejects = (patch: Record<string, unknown>) => {
      try {
        loadSeeds(JSON.stringify({ ...seedsBase, ...patch }));
        return false;
      } catch (e) {
        return e instanceof UsageError;
      }
    };
    check('seeds: valid file loads', !rejects({}));
    check('seeds: blank keyword rejected', rejects({ cyberKeywords: ['pentest', '  '] }));
    check('seeds: non-string exclude rejected', rejects({ exclude: [3] }));
    check('seeds: empty pipeline rejected', rejects({ pipelines: [''] }));
    check('seeds: blank seed keyword rejected',
      rejects({ seeds: [{ handle: 'Qwen', entity: 'e', country: 'CN', hq: 'h', keywords: ['qwen', ''] }] }));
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

    // --- end-to-end with a fake hub ---------------------------------------------------------------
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
    const runE2E = async (args: string[], store: Store, rts: Map<string, FakeReply | FakeReply[]>, seedsObj: SeedsFile = seedsFile) => {
      const hub = fakeHub(rts);
      const clock = simClock();
      const errs: string[] = [];
      const written: Record<string, Record<string, string>> = {};
      const code = await main(args, {
        out: () => {},
        err: (s) => errs.push(s),
        fetch: hub.fetchFn,
        sleep: clock.sleep,
        now: clock.now,
        getEnv: () => undefined,
        readText: (p) => (p === 'SEEDS' ? JSON.stringify(seedsObj) : p.endsWith('index.html') ? indexHtml : env.readText(p)),
        makeStore: () => store,
        writeOutputs: (dir, files) => {
          written[dir] = files;
        },
      });
      return { code, errs, written, hub, clock };
    };
    const args = ['--seeds', 'SEEDS', '--out', 'OUT', '--max-walk', '5', '--modelscope'];
    const store = memStore();
    const r1 = await runE2E(args, store, routes);
    eq('e2e exit code', r1.code, 0);
    if (r1.code !== 0) env.err(r1.errs.join('\n'));
    const files1 = r1.written.OUT ?? {};
    eq('e2e five outputs', Object.keys(files1).sort(), ['hf-atrisk.html', 'list.csv', 'list.md', 'snapshot.js', 'snapshot.json']);
    const snap1 = JSON.parse(files1['snapshot.json'] ?? '{}') as Snapshot;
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

    // contract: every row has exactly the Row keys of schema.ts; top level matches Snapshot
    const schemaText = env.readText(join(SCRIPT_DIR, 'schema.ts')) ?? '';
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

    // outputs
    const html = files1['hf-atrisk.html'] ?? '';
    check('html inlines snapshot', html.includes('<script>window.HF_ATRISK_SNAPSHOT = {') && !html.includes(HTML_TAG) &&
      html.includes('<script src="app.js"></script>'));
    eq('script-safe json', scriptSafeJson('{"a":"</script><!--\u2028\u2029"}'), '{"a":"<\\/script>\\u003c!--\\u2028\\u2029"}');
    eq('html skipped without tag', renderHtml('<html></html>', '{}'), null);
    check('snapshot.js shape', (files1['snapshot.js'] ?? '').startsWith('window.HF_ATRISK_SNAPSHOT = {') &&
      (files1['snapshot.js'] ?? '').trimEnd().endsWith('};'));
    const csvLines = (files1['list.csv'] ?? '').trimEnd().split('\n');
    eq('csv header', csvLines[0],
      'id,tier,relation,root,seed,country,authorType,risk,signals,params,sizeBytes,downloads,likes,license,gated,sha,lastModified,url');
    eq('csv rows', csvLines.length, 10);
    eq('csv quoting', csvField('a,"b"'), '"a,""b"""');
    check('markdown table', (files1['list.md'] ?? '').includes('| 1 | [Qwen/Qwen3-8B](https://huggingface.co/Qwen/Qwen3-8B) | finetune |'));

    // second run on the same cache: zero requests, same snapshot apart from generatedAt and scan.requests
    const r2 = await runE2E(args, store, routes);
    const snap2 = JSON.parse((r2.written.OUT ?? {})['snapshot.json'] ?? '{}') as Snapshot;
    const strip = (s: Snapshot) => JSON.stringify({ ...s, generatedAt: '', scan: { ...s.scan, requests: 0 } });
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

    // Sweep results are classified by downloads, not list order: with a budget of one lookup the
    // 90-download repo gets it even though a 5-download repo is listed first.
    const ordered = new Map(routes);
    const lowdl = li('lowdl/model-x', 5, { cardData: { base_model: 'user6/Mid2' } });
    ordered.set(listUrl('search=abliterated', 100), { status: 200, body: [lowdl, pentest, ablGguf, toy, llamaAbl] });
    ordered.set(modelUrl('user6/Mid2', false), { status: 200, body: { id: 'user6/Mid2', tags: ['base_model:finetune:Qwen/Qwen3-8B'] } });
    const r7 = await runE2E(['--seeds', 'SEEDS', '--out', 'OUT', '--max-walk', '1'], memStore(), ordered);
    const ids7 = (JSON.parse((r7.written.OUT ?? {})['snapshot.json'] ?? '{"rows":[]}') as Snapshot).rows.map((r) => r.id);
    const walked7 = r7.hub.calls.map((c) => c.url).filter((u) => u === modelUrl('user4/Mid-Model', false) || u === modelUrl('user6/Mid2', false));
    eq('sweep walk budget goes to higher downloads first',
      [r7.code, ids7.includes('user3/Llama-pentest-abliterated'), ids7.includes('lowdl/model-x'), walked7],
      [0, true, false, [modelUrl('user4/Mid-Model', false)]]);
    eq('default max-walk is 400', parseArgs([]).maxWalk, 400);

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
    const rowOf = (r: { written: Record<string, Record<string, string>> }, id: string) =>
      (JSON.parse((r.written.OUT ?? {})['snapshot.json'] ?? '{"rows":[]}') as Snapshot).rows.find((x) => x.id === id) ?? null;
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
    const ids11 = (JSON.parse((r11.written.OUT ?? {})['snapshot.json'] ?? '{"rows":[]}') as Snapshot).rows.map((r) => r.id);
    eq('refill keeps max-rows, seed share first', [r11.code, ids11], [0, ['Qwen/B', 'u/grand', 'Qwen/C']]);
    check('refill logged', r11.errs.includes('[refill] Qwen/C replaces Qwen/A') && r11.errs.includes('[refill] u/grand replaces u/child'));
  } catch (e) {
    fail++;
    env.err(`FAIL unexpected exception: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  } finally {
    globalThis.fetch = realFetch;
  }
  env.err(`self-test: ${pass} passed, ${fail} failed`);
  return fail === 0 ? 0 : 1;
}

process.exitCode = await main(process.argv.slice(2), realEnv());
