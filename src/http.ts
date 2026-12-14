// HTTP client with pacing, stop rules, retries, manual redirects, and a per-URL cache, plus Hub URL builders.
//
// Collection discipline (user rule, do not relax):
//   - one request at a time, at least --interval-ms (>= 1000) between requests
//   - the first 429 or 403 stops the whole scan (exit 3): no retry, no wait-and-resume, no workaround
//   - only network errors and 5xx are retried, at most twice (5 s, 15 s)
//   - when the `ratelimit` header reports r <= 5, wait t+1 seconds before the next request
//   - anonymous by default; HF_TOKEN is sent only with --use-token
//   - responses with status 200/404/401 are cached per URL, so a stopped scan resumes from the cache

import type { CacheEntry, Store } from './common.ts';
import { HF, MS, StopError, TOOL } from './common.ts';

export const USER_AGENT = TOOL;

// Fields requested on every list call. `usedStorage` and `childrenModelCount` return 400 on list endpoints.
const LIST_EXPAND = [
  'author', 'baseModels', 'cardData', 'createdAt', 'disabled', 'downloads', 'downloadsAllTime', 'gated',
  'gguf', 'lastModified', 'library_name', 'likes', 'pipeline_tag', 'private', 'safetensors', 'sha', 'tags',
];
const EXPAND_QS = LIST_EXPAND.map((e) => `expand[]=${e}`).join('&');

export const RETRY_WAITS_MS = [5000, 15000];
const REQUEST_TIMEOUT_MS = 60000;
export const PROGRESS_EVERY = 50;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const REDIRECT_HOSTS = new Set(['huggingface.co', 'modelscope.cn']);
export const MAX_REDIRECTS = 3;

// ---------------------------------------------------------------------------------------------
// URLs
// ---------------------------------------------------------------------------------------------

/** Query-string encoding that keeps ':' and '/' readable, as in the documented Hub URLs. */
export function enc(s: string): string {
  return encodeURIComponent(s).replace(/%3A/gi, ':').replace(/%2F/gi, '/');
}

export function encId(id: string): string {
  return id.split('/').map(encodeURIComponent).join('/');
}

export function listUrl(query: string, limit: number): string {
  return `${HF}/api/models?${query}&sort=downloads&direction=-1&limit=${limit}&${EXPAND_QS}`;
}
export function modelUrl(id: string, blobs: boolean): string {
  return `${HF}/api/models/${encId(id)}${blobs ? '?blobs=true' : ''}`;
}
export function orgUrl(handle: string): string {
  return `${HF}/api/organizations/${encodeURIComponent(handle)}/overview`;
}
export function userUrl(handle: string): string {
  return `${HF}/api/users/${encodeURIComponent(handle)}/overview`;
}
export function msUrl(id: string): string {
  return `${MS}/api/v1/models/${encId(id)}`;
}

/** Anonymous runs keep the plain URL as key (existing caches stay valid); token runs get a separate key space. */
export function storeKey(url: string, authed: boolean): string {
  return authed ? `auth|${url}` : url;
}

// ---------------------------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------------------------

export interface HttpDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (line: string) => void;
}

export interface HttpResult {
  status: number;
  body: unknown;
  fromCache: boolean;
}

/** Outcome of a single request attempt (HttpClient.attempt); HttpClient.get loops on it. */
export type Verdict =
  | { kind: 'stop'; status: number; snippet: string }
  | { kind: 'retry'; why: string }
  | { kind: 'fail'; why: string }
  | { kind: 'redirect'; status: number; to: string }
  | { kind: 'done'; status: number; body: unknown };

/**
 * One-line description of a thrown error, including the underlying cause. Node's fetch reports only
 * "fetch failed" and keeps the reason (ENOTFOUND, UNABLE_TO_GET_ISSUER_CERT_LOCALLY, ...) in `cause`;
 * Bun puts a `code` on the error itself.
 */
export function describeError(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  let s = `${e.name}: ${e.message}`;
  const own = (e as { code?: unknown }).code;
  if (typeof own === 'string' && own && !e.message.includes(own)) s += ` [${own}]`;
  const c = (e as { cause?: unknown }).cause;
  if (c !== undefined && c !== null) {
    const code = typeof c === 'object' ? (c as { code?: unknown }).code : undefined;
    const msg = c instanceof Error ? c.message : typeof c === 'object' ? (c as { message?: unknown }).message : c;
    const parts = [typeof code === 'string' ? code : '', typeof msg === 'string' ? msg : ''].filter((x) => x);
    if (parts.length) s += ` (cause: ${parts[0] === parts[1] ? parts[0] : parts.join(': ')})`;
  }
  return s;
}

export class HttpClient {
  deps: HttpDeps;
  store: Store | null;
  refresh: boolean;
  intervalMs: number;
  token: string | null;
  requests = 0;
  cacheHits = 0;
  failures = 0;
  /** Network round trips that ended with a usable answer (any status that was not a failure). */
  answered = 0;
  /** Cache entries that could not be written; the responses were still used. */
  cacheWriteFailures = 0;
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

  async saveToCache(key: string, entry: CacheEntry): Promise<void> {
    if (!this.store) return;
    try {
      await this.store.write(key, entry);
    } catch (e) {
      // A cache that cannot be written (disk full, folder held by sync software) must not end the scan.
      this.cacheWriteFailures++;
      const code = (e as { code?: unknown }).code;
      this.deps.log(`[cache] could not save ${entry.url} (${typeof code === 'string' && code ? code : String(e)}); ` +
        'using the response without caching it');
    }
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
      const v = await this.attempt(target, headers);
      switch (v.kind) {
        case 'stop':
          throw new StopError(target, v.status, v.snippet);
        case 'retry': {
          if (attempt >= RETRY_WAITS_MS.length) return this.fail(`${v.why} for ${target} after ${RETRY_WAITS_MS.length} retries`);
          const wait = RETRY_WAITS_MS[attempt];
          this.deps.log(`[retry] ${v.why} for ${target}; retry ${attempt + 1}/${RETRY_WAITS_MS.length} in ${wait / 1000}s`);
          await this.deps.sleep(wait);
          continue;
        }
        case 'fail':
          return this.fail(v.why);
        case 'redirect':
          if (hops >= MAX_REDIRECTS) return this.fail(`more than ${MAX_REDIRECTS} redirects from ${url}`);
          hops++;
          this.deps.log(`[redirect] ${v.status} ${target} -> ${v.to}`);
          target = v.to;
          attempt = -1; // a new target gets its own retry allowance
          continue;
        case 'done': {
          this.answered++;
          if (v.status === 200 || v.status === 404 || v.status === 401) {
            // Stored under the first URL so a rerun hits the cache before following the redirect again.
            const entry: CacheEntry = { url, status: v.status, fetchedAt: new Date(this.deps.now()).toISOString(), body: v.body };
            if (authed) entry.auth = true;
            await this.saveToCache(key, entry);
          }
          return { status: v.status, body: v.body, fromCache: false };
        }
      }
    }
  }

  /**
   * One paced request to `target` and its verdict. Counts the request, logs progress, and reads the
   * ratelimit header; retry waits, redirect limits, and caching are left to the caller (get).
   */
  async attempt(target: string, headers: Record<string, string>): Promise<Verdict> {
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
      netErr = describeError(e);
    }
    this.lastEnd = this.deps.now();
    if (this.requests % PROGRESS_EVERY === 0) {
      const total = this.stageTotal ? `/${this.stageTotal}` : '';
      const where = `stage=${this.stage} ${this.stageDone}${total}`;
      this.deps.log(`[progress] ${where} requests=${this.requests} cache-hits=${this.cacheHits}`);
    }
    // A 429/403 stops even when reading its body failed afterwards, so the status is checked before netErr.
    if (res) this.readRateLimit(res.headers);
    if (res && (res.status === 429 || res.status === 403)) {
      return { kind: 'stop', status: res.status, snippet: text.slice(0, 200).replace(/\s+/g, ' ') };
    }
    if (netErr !== null || !res) return { kind: 'retry', why: netErr ?? 'no response' };
    const status = res.status;
    if (status >= 500) return { kind: 'retry', why: `HTTP ${status}` };
    if (REDIRECT_STATUS.has(status)) {
      const loc = res.headers.get('location');
      let next: URL | null = null;
      try {
        next = loc ? new URL(loc, target) : null;
      } catch {
        next = null;
      }
      const from = new URL(target);
      if (!next || next.protocol !== 'https:' || next.host !== from.host || !REDIRECT_HOSTS.has(next.host)) {
        return { kind: 'fail', why: `HTTP ${status} from ${target} to a different host or no location (${loc ?? 'none'})` };
      }
      return { kind: 'redirect', status, to: next.href };
    }
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // A 200 must be JSON; anything else (HTML error page, truncated body) is a failure and never cached.
      if (status === 200) return { kind: 'fail', why: `HTTP 200 with a non-JSON body from ${target}` };
    }
    return { kind: 'done', status, body };
  }
}
