// Command flow: options -> seeds -> scan -> outputs, mapped to exit codes. All I/O comes through MainEnv,
// so the self-test can drive the whole flow with a fake Hub, a simulated clock, and in-memory files.

import { join, resolve } from 'node:path';
import type { SeedsFile, Snapshot } from '../schema.ts';
import { SCHEMA_ID } from '../schema.ts';
import { parseArgs, usage } from './args.ts';
import type { Options, Store } from './common.ts';
import { EXIT, OutputWriteError, StopError, UsageError } from './common.ts';
import { diskStore, readTextFile, stripBom, writeOutputsAtomic } from './fsx.ts';
import type { HttpDeps } from './http.ts';
import { HttpClient } from './http.ts';
import { HTML_TAG, humanBytes, renderOutputs, renderPage } from './render.ts';
import { loadSeeds, selectSeeds } from './seeds.ts';
import { requestUpperBound, runScan } from './stages.ts';

export interface MainEnv {
  out: (s: string) => void;
  err: (s: string) => void;
  fetch: HttpDeps['fetch'];
  sleep: HttpDeps['sleep'];
  /** Clock for request pacing and durations (ms). */
  now: () => number;
  /** Wall clock for `generatedAt` (epoch ms). */
  clock: () => number;
  getEnv: (name: string) => string | undefined;
  /** File text, or null when missing, a directory, or unreadable. */
  readText: (path: string) => string | null;
  makeStore: (dir: string) => Store;
  /** Put all output files in place, or throw OutputWriteError (nothing half-written is left behind). */
  writeOutputs: (dir: string, files: Record<string, string>) => void | Promise<void>;
  /** Folder that holds scan.ts (defaults for --seeds/--out/--cache, index.html, schema.ts). */
  appDir: string;
}

export type SelfTestFn = (env: MainEnv) => Promise<number>;

const MESSAGE_EMPTY_NETWORK = [
  '  Every failed request is listed above with its cause (for example ENOTFOUND or',
  '  UNABLE_TO_GET_ISSUER_CERT_LOCALLY). Behind a corporate proxy or TLS inspection:',
  "  - Node's built-in fetch does not use the Windows/system proxy settings;",
  '  - a TLS-inspecting proxy needs its root certificate in NODE_EXTRA_CA_CERTS (path to a PEM file);',
  '  - after fixing the network, run the same command again (answers already cached are reused).',
];
const MESSAGE_EMPTY_ROWS = [
  '  The Hub answered, but no repo was selected: check --only and the seeds file, or add --refresh',
  '  if the cache holds old empty answers.',
];

/** Write output files through env.writeOutputs; a held file ends with exit 1 and the rerun advice. */
async function putOutputs(env: MainEnv, dir: string, files: Record<string, string>): Promise<boolean> {
  try {
    await env.writeOutputs(dir, files);
    return true;
  } catch (e) {
    if (!(e instanceof OutputWriteError)) throw e;
    env.err(`error: ${e.message}`);
    env.err('  Another program is probably holding that file (a spreadsheet such as Excel, an editor, or a sync');
    env.err('  client). Close it and run the same command again: cached responses make the rerun request-free.');
    env.err('  Temporary files were removed.');
    return false;
  }
}

/**
 * --html-only: rebuild snapshot.js and hf-atrisk.html from the snapshot.json already in --out, with the
 * current index.html. No HTTP client exists on this path, so it cannot make a request; snapshot.json,
 * list.md and list.csv are read-only here, and generatedAt stays the time the data was observed.
 */
async function rebuildPage(o: Options, env: MainEnv): Promise<number> {
  const usage = (msg: string) => {
    env.err(`error: ${msg}`);
    return EXIT.usage;
  };
  const snapPath = join(o.out, 'snapshot.json');
  const text = env.readText(snapPath);
  if (text === null) return usage(`--html-only needs an existing snapshot; not found or not a regular file: ${resolve(snapPath)}`);
  let snap: Snapshot;
  try {
    snap = JSON.parse(stripBom(text)) as Snapshot;
  } catch (e) {
    return usage(`${resolve(snapPath)}: not valid JSON (${e instanceof Error ? e.message : String(e)})`);
  }
  const schema = typeof snap === 'object' && snap !== null ? (snap as { schema?: unknown }).schema : undefined;
  if (schema !== SCHEMA_ID) {
    return usage(`${resolve(snapPath)}: "schema" is ${JSON.stringify(schema) ?? 'missing'}, expected "${SCHEMA_ID}"`);
  }
  const indexPath = join(env.appDir, 'index.html');
  const indexHtml = env.readText(indexPath);
  if (indexHtml === null) return usage(`index.html not found next to scan.ts: ${resolve(indexPath)}`);
  const page = renderPage(snap, indexHtml);
  if (page.html === null) return usage(`data tag ${HTML_TAG} not found in ${resolve(indexPath)}`);
  if (!(await putOutputs(env, o.out, { 'snapshot.js': page.js, 'hf-atrisk.html': page.html }))) return EXIT.fail;
  const rows = Array.isArray(snap.rows) ? snap.rows.length : 0;
  env.err(`[html-only] wrote snapshot.js, hf-atrisk.html to ${resolve(o.out)} from snapshot.json ` +
    `(generatedAt ${String(snap.generatedAt)}, ${rows} rows); no requests made`);
  return EXIT.ok;
}

function loadSeedsFile(o: Options, env: MainEnv): SeedsFile {
  const text = env.readText(o.seeds);
  if (text === null) throw new UsageError(`seeds file not found or not a regular file: ${resolve(o.seeds)}`);
  return loadSeeds(text, resolve(o.seeds));
}

export async function main(argv: string[], env: MainEnv, selfTest?: SelfTestFn): Promise<number> {
  let o: Options;
  try {
    o = parseArgs(argv, env.appDir);
  } catch (e) {
    if (e instanceof UsageError) {
      env.err(`error: ${e.message}\nrun with --help for usage`);
      return EXIT.usage;
    }
    throw e;
  }
  if (o.help) {
    env.out(usage());
    return EXIT.ok;
  }
  if (o.selfTest) {
    if (!selfTest) {
      env.err('error: --self-test is not available here');
      return EXIT.usage;
    }
    return selfTest(env);
  }
  if (o.htmlOnly) return rebuildPage(o, env);

  let sf: SeedsFile;
  let nSeeds: number;
  try {
    sf = loadSeedsFile(o, env);
    nSeeds = selectSeeds(sf, o.only).length;
  } catch (e) {
    if (e instanceof UsageError) {
      env.err(`error: ${e.message}`);
      return EXIT.usage;
    }
    throw e;
  }
  let token: string | null = null;
  if (o.useToken) {
    token = env.getEnv('HF_TOKEN') || null;
    if (!token) {
      env.err('error: --use-token given but env HF_TOKEN is empty');
      return EXIT.usage;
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
  log(`[plan] ${nSeeds} seed(s), ${token ? 'token' : 'anonymous'}${o.refresh ? ', refresh' : ''}`);
  log(`[plan] seeds ${resolve(o.seeds)}`);
  log(`[plan] out ${resolve(o.out)}`);
  log(`[plan] cache ${resolve(o.cache)}`);
  log(`[plan] upper bound ${ub.total} requests (${ub.parts}); retries, redirects, detail refills after 404/401 ` +
    'and lookups of seed-owned repos (deduplicated, unbudgeted) excluded; cache hits cost nothing');
  log(`[plan] estimated duration <= ${(ub.total * o.intervalMs / 60000).toFixed(1)} min ` +
    `(${ub.total} x ${o.intervalMs} ms, excluding rate-limit waits)`);

  let snap: Snapshot;
  const warnings: string[] = [];
  try {
    snap = await runScan(o, sf, http, log, warnings, env.clock);
  } catch (e) {
    if (e instanceof StopError) {
      env.err(`STOP: HTTP ${e.status} from ${e.url}`);
      env.err(`body: ${e.snippet}`);
      env.err('The scan stopped with no retry. Cached responses are kept; rerun later to resume from the cache.');
      env.err(`requests made: ${http.requests}, cache hits: ${http.cacheHits}`);
      return EXIT.stopped;
    }
    if (e instanceof UsageError) {
      env.err(`error: ${e.message}`);
      return EXIT.usage;
    }
    throw e;
  }

  const counts = `requests ${http.requests}, failed ${http.failures}, cache hits ${http.cacheHits}`;
  const allFailed = http.failures > 0 && http.answered === 0 && http.cacheHits === 0;
  if (snap.stats.rows === 0 || allFailed) {
    // Never replace a good snapshot with an empty one.
    env.err(`error: nothing to write (${snap.stats.rows} rows; ${allFailed ? 'every request failed; ' : ''}${counts})`);
    env.err(`  No output file was written; existing files in ${resolve(o.out)} are unchanged.`);
    for (const l of http.failures > 0 ? MESSAGE_EMPTY_NETWORK : MESSAGE_EMPTY_ROWS) env.err(l);
    return EXIT.empty;
  }

  let indexHtml: string | null = null;
  if (o.html) {
    indexHtml = env.readText(join(env.appDir, 'index.html'));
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
  if (!(await putOutputs(env, o.out, files))) return EXIT.fail;
  const secs = ((env.now() - started) / 1000).toFixed(0);
  log(`[done] ${snap.stats.rows} rows, ${humanBytes(snap.stats.totalBytes)}; requests ${http.requests}, ` +
    `cache hits ${http.cacheHits}, failed ${http.failures}, ${secs}s`);
  log(`[done] wrote ${Object.keys(files).join(', ')} to ${resolve(o.out)}`);
  if (http.failures > 0) {
    log(`[done] WARNING: ${http.failures} request(s) failed (retries, redirects, or non-JSON); the snapshot may be incomplete`);
  }
  if (http.cacheWriteFailures > 0) {
    log(`[done] WARNING: ${http.cacheWriteFailures} response(s) could not be saved to the cache ${resolve(o.cache)}; ` +
      'a rerun will request them again');
  }
  for (const w of warnings) log(`[done] WARNING: ${w}`);
  return EXIT.ok;
}

export function realEnv(appDir: string): MainEnv {
  return {
    out: (s) => process.stdout.write(s.endsWith('\n') ? s : `${s}\n`),
    err: (s) => process.stderr.write(`${s}\n`),
    fetch: (url, init) => fetch(url, init),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    clock: () => Date.now(),
    getEnv: (name) => process.env[name],
    readText: readTextFile,
    makeStore: (dir) => diskStore(dir),
    writeOutputs: (dir, files) => writeOutputsAtomic(dir, files),
    appDir,
  };
}
