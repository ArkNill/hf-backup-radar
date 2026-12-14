// hf-atrisk scanner: builds a read-only snapshot of Hugging Face model repos that a U.S. TRACE Act
// registration regime (introduced 2026-12-09, not passed) could put behind identity checks or push offline.
//
// No build step and no dependencies (fetch and node: built-ins only):
//   bun scan.ts --help
//   node --experimental-strip-types scan.ts --help
//
// This file is the entry point only. The code lives in src/:
//   args.ts (options, --help), seeds.ts (seeds file), http.ts (paced client, stop rules, cache use),
//   fsx.ts (atomic writes, cache store, paths), lineage.ts (parents, tracing, signals, params),
//   rows.ts (one row from fetched data), stages.ts (scan stages), render.ts (output files),
//   cli.ts (flow and exit codes), selftest.ts (offline tests).
// Collection discipline is documented at the top of src/http.ts.
//
// Only erasable TypeScript syntax is used (no enum, namespace, parameter properties, or access modifiers).

import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, realEnv } from './src/cli.ts';
import { EXIT } from './src/common.ts';
import { removePendingTemps, scriptDir } from './src/fsx.ts';
import { selfTest } from './src/selftest.ts';

export { main };

/** Folder of this file: defaults for --seeds/--out/--cache are taken from here, not from the current folder. */
export const SCRIPT_DIR = scriptDir(import.meta as unknown as { dirname?: string; url: string });

function isEntryPoint(): boolean {
  const flag = (import.meta as unknown as { main?: boolean }).main;
  if (typeof flag === 'boolean') return flag;
  // Runtimes without import.meta.main: compare the started file with this file.
  const started = process.argv[1];
  if (!started) return false;
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  const a = real(resolve(started));
  const b = real(fileURLToPath(import.meta.url));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isEntryPoint()) {
  process.on('SIGINT', () => {
    removePendingTemps();
    process.stderr.write('\ninterrupted (Ctrl+C). Cached responses are kept: run the same command again to continue ' +
      'from the cache. No half-written file was left behind.\n');
    process.exit(EXIT.interrupted);
  });
  process.exitCode = await main(process.argv.slice(2), realEnv(SCRIPT_DIR), selfTest);
}
