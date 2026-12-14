// File-system helpers: atomic writes with lock-tolerant retries, the per-URL cache store, text reading,
// and path rules (scanner folder, temporary file names).
//
// Windows note: antivirus scanners, the search indexer, OneDrive, and spreadsheet programs hold files open
// for a moment (or until closed). A write or rename then fails with EPERM, EACCES, or EBUSY. Those codes
// are retried with a short backoff; anything else fails at once.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CacheEntry, Store } from './common.ts';
import { OutputWriteError } from './common.ts';

type PathMod = Pick<typeof nodePath, 'join' | 'dirname' | 'basename' | 'resolve'>;

/** Injectable file operations, so the self-test can simulate locked files without touching the disk. */
export interface FsOps {
  writeFile(path: string, data: string): void;
  rename(from: string, to: string): void;
  unlink(path: string): void;
  mkdir(dir: string): void;
  sleep(ms: number): Promise<void>;
}

export const nodeFs: FsOps = {
  writeFile: (p, d) => writeFileSync(p, d),
  rename: (a, b) => renameSync(a, b),
  unlink: (p) => unlinkSync(p),
  mkdir: (d) => {
    mkdirSync(d, { recursive: true });
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/** Backoff between attempts when a file is held by another program (five attempts, about 1.6 s in total). */
export const LOCK_RETRY_MS = [50, 150, 400, 1000];
const LOCK_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

export function errCode(e: unknown): string {
  const c = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof c === 'string' ? c : '';
}

// Temporary files that exist right now, so an interrupt (Ctrl+C) can remove them before exiting.
const pendingTemps = new Set<string>();
let tempSeq = 0;

/** Temporary sibling of `target`: same folder (so rename never crosses volumes), unique per process and call. */
export function tempPathFor(target: string, tag: string, p: PathMod = nodePath): string {
  return p.join(p.dirname(target), `${p.basename(target)}.${tag}.tmp`);
}

function nextTemp(target: string): string {
  tempSeq++;
  return tempPathFor(target, `${process.pid}-${tempSeq}`);
}

/** Remove every temporary file still registered (used on Ctrl+C). Returns how many were removed. */
export function removePendingTemps(fs: Pick<FsOps, 'unlink'> = nodeFs): number {
  let n = 0;
  for (const t of [...pendingTemps]) {
    try {
      fs.unlink(t);
      n++;
    } catch {
      // already gone or still locked; nothing else to do on the way out
    }
    pendingTemps.delete(t);
  }
  return n;
}

export function registerTemp(t: string): void {
  pendingTemps.add(t);
}

export function pendingTempCount(): number {
  return pendingTemps.size;
}

/** Run `op`, retrying lock-type failures with LOCK_RETRY_MS backoff; the last error is rethrown. */
async function withLockRetry(op: () => void, fs: FsOps): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      op();
      return;
    } catch (e) {
      if (!LOCK_CODES.has(errCode(e)) || attempt >= LOCK_RETRY_MS.length) throw e;
      await fs.sleep(LOCK_RETRY_MS[attempt]);
    }
  }
}

function dropTemp(t: string, fs: FsOps): void {
  try {
    fs.unlink(t);
  } catch {
    // best effort: the temp may never have been created
  }
  pendingTemps.delete(t);
}

/**
 * Write `data` to `path` through a temporary file in the same folder and a rename, so a reader never sees a
 * half-written file under the real name. Lock-type failures are retried; on final failure the temporary
 * file is removed and the error is rethrown.
 */
export async function atomicWrite(path: string, data: string, fs: FsOps = nodeFs): Promise<void> {
  const tmp = nextTemp(path);
  pendingTemps.add(tmp);
  try {
    await withLockRetry(() => fs.writeFile(tmp, data), fs);
    await withLockRetry(() => fs.rename(tmp, path), fs);
    pendingTemps.delete(tmp);
  } catch (e) {
    dropTemp(tmp, fs);
    throw e;
  }
}

/**
 * Put every output file in place: all of them are written to temporary files first, then renamed one by
 * one. The files most likely to be open in a spreadsheet or editor (list.csv, list.md) are renamed first,
 * so a lock is usually found before any file has been replaced. When a rename keeps failing, the remaining
 * temporary files are removed and an OutputWriteError names the file.
 */
export async function writeOutputsAtomic(dir: string, files: Record<string, string>, fs: FsOps = nodeFs): Promise<void> {
  fs.mkdir(dir);
  const order = ['list.csv', 'list.md'];
  const names = Object.keys(files).sort((a, b) => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    return (ia < 0 ? order.length : ia) - (ib < 0 ? order.length : ib);
  });
  const staged: { name: string; tmp: string; dest: string }[] = [];
  try {
    for (const name of names) {
      const dest = nodePath.join(dir, name);
      const tmp = nextTemp(dest);
      pendingTemps.add(tmp);
      staged.push({ name, tmp, dest });
      await withLockRetry(() => fs.writeFile(tmp, files[name]), fs);
    }
  } catch (e) {
    for (const s of staged) dropTemp(s.tmp, fs);
    const last = staged[staged.length - 1];
    throw new OutputWriteError(last ? last.dest : dir, errCode(e), `cannot write ${last ? last.dest : dir}: ${String(e)}`);
  }
  for (let i = 0; i < staged.length; i++) {
    const s = staged[i];
    try {
      await withLockRetry(() => fs.rename(s.tmp, s.dest), fs);
      pendingTemps.delete(s.tmp);
    } catch (e) {
      for (const r of staged.slice(i)) dropTemp(r.tmp, fs);
      const done = staged.slice(0, i).map((x) => x.name);
      throw new OutputWriteError(
        s.dest,
        errCode(e),
        `cannot replace ${s.dest} (${errCode(e) || String(e)})` + (done.length ? `; already replaced: ${done.join(', ')}` : ''),
      );
    }
  }
}

/** Read a text file; null when it is missing, a directory, or unreadable. */
export function readTextFile(p: string): string | null {
  try {
    if (!statSync(p).isFile()) return null;
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

/** Remove a leading UTF-8 byte order mark (Notepad and Windows PowerShell 5.1 add one). */
export function stripBom(s: string): string {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

/**
 * Folder that holds the running script. `import.meta.dirname` when the runtime provides it; otherwise the
 * file URL is converted with fileURLToPath (URL.pathname would give "/C:/..." on Windows).
 */
export function scriptDir(
  meta: { dirname?: string; url: string },
  toPath: (u: URL) => string = fileURLToPath,
  p: PathMod = nodePath,
): string {
  return p.resolve(meta.dirname ?? toPath(new URL('.', meta.url)));
}

/** Default --seeds/--out/--cache: next to scan.ts, whatever the current folder is. */
export function defaultPaths(appDir: string, p: PathMod = nodePath): { seeds: string; out: string; cache: string } {
  return { seeds: p.join(appDir, 'seeds.json'), out: p.join(appDir, 'dist'), cache: p.join(appDir, '.cache') };
}

// ---------------------------------------------------------------------------------------------
// Response cache
// ---------------------------------------------------------------------------------------------

export function cacheKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export function diskStore(dir: string, fs: FsOps = nodeFs): Store {
  fs.mkdir(dir);
  const file = (key: string) => nodePath.join(dir, `${cacheKey(key)}.json`);
  return {
    read(key: string): CacheEntry | null {
      const text = readTextFile(file(key));
      if (text === null) return null;
      try {
        const e = JSON.parse(text) as CacheEntry;
        return e && typeof e.url === 'string' && typeof e.status === 'number' ? e : null;
      } catch {
        return null; // unreadable entry: fetch again and overwrite
      }
    },
    write(key: string, entry: CacheEntry): Promise<void> {
      return atomicWrite(file(key), JSON.stringify(entry), fs);
    },
  };
}

export function memStore(): Store & { map: Map<string, CacheEntry> } {
  const map = new Map<string, CacheEntry>();
  return {
    map,
    read: (key: string) => map.get(key) ?? null,
    write: (key: string, e: CacheEntry) => {
      map.set(key, JSON.parse(JSON.stringify(e)) as CacheEntry);
    },
  };
}
