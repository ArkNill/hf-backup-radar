// Shared constants, types, errors, and small pure helpers used by every scanner module.
// Only erasable TypeScript syntax is used (no enum, namespace, parameter properties, or access modifiers).

import type { Snapshot, Tier } from '../schema.ts';

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------

/** Tool name and version: snapshot `generator`, HTTP User-Agent, and the first line of --help. */
export const TOOL = 'hf-atrisk-scan/0.1';
export const HF = 'https://huggingface.co';
export const MS = 'https://modelscope.cn';

export const BILL: Snapshot['bill'] = {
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

/** Exit codes, also listed in --help. */
export const EXIT = { ok: 0, fail: 1, usage: 2, stopped: 3, empty: 4, interrupted: 130 } as const;

// ---------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------

export interface Sibling {
  rfilename: string;
  size?: number;
  lfs?: { sha256?: string; size?: number };
}

/** Subset of a Hub model object (list item with expand[], or single-model response). */
export interface HubItem {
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

export interface Options {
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
  /** Rebuild hf-atrisk.html and snapshot.js from an existing snapshot.json; no scan, no requests. */
  htmlOnly: boolean;
  modelscope: boolean;
  selfTest: boolean;
  help: boolean;
}

export interface LineageNode {
  id: string;
  /** Declared parents in priority order (baseModels, then base_model tags, then cardData.base_model). */
  parents: string[];
  rawRelation: string | null;
}

export interface WalkResult {
  reached: boolean;
  /** Top-most seed-owned repo found (the start repo itself for a seed-owned start without seed parents), or null. */
  root: string | null;
  /** Path from the parent up to root, nearest first, canonical ids. Empty when root is the start or not reached. */
  lineage: string[];
}

/** Single-repo lookup budget. Cache hits count too, so a cached rerun traces identically. */
export interface Budget {
  max: number;
  used: number;
  /** Lookups refused because the budget was spent. */
  cut: number;
  /** Set when the current walk had a lookup refused. */
  cutInWalk: boolean;
}

export interface Cand {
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

export interface CacheEntry {
  url: string;
  status: number;
  fetchedAt: string;
  body: unknown;
  /** true when fetched with --use-token (absent for anonymous entries). */
  auth?: boolean;
}

/** Keyed by storeKey(url, authed): the URL itself for anonymous runs, a prefixed key for token runs. */
export interface Store {
  read(key: string): CacheEntry | null;
  /** May reject (disk full, file held by another program); the HTTP client then continues without caching. */
  write(key: string, entry: CacheEntry): void | Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

export class UsageError extends Error {}

/** Raised on HTTP 429/403. The caller must stop the scan (or, for ModelScope, that stage). */
export class StopError extends Error {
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

/** An output file could not be put in place (typically held open by a spreadsheet or editor on Windows). */
export class OutputWriteError extends Error {
  file: string;
  code: string;
  constructor(file: string, code: string, message: string) {
    super(message);
    this.file = file;
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

export const lower = (s: string): string => s.toLowerCase();
export const ownerOf = (id: string): string => id.split('/')[0];
export const nameOf = (id: string): string => id.slice(id.indexOf('/') + 1);
export const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Plain code-unit order (not locale-aware), so sorting is identical on every platform and runtime. */
export function cmpId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function byDownloads(a: { id: string; item: HubItem }, b: { id: string; item: HubItem }): number {
  const d = (b.item.downloads ?? 0) - (a.item.downloads ?? 0);
  return d || cmpId(a.id, b.id);
}

/** Case-insensitive de-duplication that keeps the first spelling. */
export function uniq(xs: string[]): string[] {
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

export function isItem(v: unknown): v is HubItem {
  return typeof v === 'object' && v !== null && typeof (v as { id?: unknown }).id === 'string';
}

export function tagsOf(item: HubItem | undefined): string[] {
  return item && Array.isArray(item.tags) ? item.tags.filter((t): t is string => typeof t === 'string') : [];
}

/** safetensors parameter total of a Hub item, or null. */
export function stTotal(item: HubItem | undefined): number | null {
  return item ? num(item.safetensors && item.safetensors.total) : null;
}

/** GGUF parameter total of a Hub item, or null. */
export function ggufTotal(item: HubItem | undefined): number | null {
  return item ? num(item.gguf && item.gguf.total) : null;
}
