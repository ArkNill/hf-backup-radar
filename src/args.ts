// Command-line options: one table drives the defaults, the --help text, and the parser.

import { join } from 'node:path';
import type { Options } from './common.ts';
import { TOOL, UsageError } from './common.ts';

type PathMod = { join: (...parts: string[]) => string };

interface OptSpec {
  flag: string;
  aliases?: string[];
  key: keyof Options;
  /**
   * text  = non-empty string value          list = repeatable, comma-separated values (appended)
   * int   = non-negative integer >= min (<= max when given)
   * on    = flag that sets true             off  = flag that sets false
   * help  = sets help (any inline value is ignored)
   */
  kind: 'text' | 'list' | 'int' | 'on' | 'off' | 'help';
  arg?: string;
  min?: number;
  max?: number;
  /** Default value; a function receives the scanner folder (for paths next to scan.ts). */
  def: unknown | ((appDir: string, p: PathMod) => unknown);
  /** How the default reads in --help; omitted = no "(default: ...)" suffix unless `def` is a number. */
  defText?: string;
  help: string;
  /** Extra help line printed under the option. */
  more?: string;
  /** Allowed together with --html-only (every other option is a scan option and is refused there). */
  withHtmlOnly?: boolean;
}

export const OPTIONS: OptSpec[] = [
  { flag: '--seeds', key: 'seeds', kind: 'text', arg: '<file>', def: (d: string, p: PathMod) => p.join(d, 'seeds.json'),
    defText: 'seeds.json next to scan.ts', help: 'seeds file' },
  { flag: '--only', key: 'only', kind: 'list', arg: '<h1,h2>', def: null,
    help: 'scan only these seed handles (repeatable)' },
  { flag: '--out', key: 'out', kind: 'text', arg: '<dir>', def: (d: string, p: PathMod) => p.join(d, 'dist'),
    defText: 'dist next to scan.ts', help: 'output directory', withHtmlOnly: true },
  { flag: '--cache', key: 'cache', kind: 'text', arg: '<dir>', def: (d: string, p: PathMod) => p.join(d, '.cache'),
    defText: '.cache next to scan.ts', help: 'per-URL response cache' },
  { flag: '--refresh', key: 'refresh', kind: 'on', def: false, help: 'ignore cached responses (still writes the cache)' },
  { flag: '--interval-ms', key: 'intervalMs', kind: 'int', arg: '<n>', min: 1000, def: 1100,
    help: 'gap between requests, >= 1000' },
  { flag: '--use-token', key: 'useToken', kind: 'on', def: false, defText: 'anonymous',
    help: 'send env HF_TOKEN as Authorization' },
  { flag: '--max-rows', key: 'maxRows', kind: 'int', arg: '<n>', min: 1, def: 600, help: 'rows in the snapshot' },
  { flag: '--bases-per-seed', key: 'basesPerSeed', kind: 'int', arg: '<n>', min: 1, def: 15,
    help: 'top repos listed per seed account' },
  { flag: '--expand-bases', key: 'expandBases', kind: 'int', arg: '<n>', min: 0, def: 120,
    help: 'origin repos whose direct children are listed' },
  { flag: '--children', key: 'children', kind: 'int', arg: '<n>', min: 0, def: 25,
    help: 'children listed per expanded repo' },
  { flag: '--expand-children', key: 'expandChildren', kind: 'int', arg: '<n>', min: 0, def: 60,
    help: 'finetune/merge children expanded at depth 2' },
  { flag: '--depth', key: 'depth', kind: 'int', arg: '<1|2>', min: 1, max: 2, def: 2, help: 'lineage expansion depth' },
  { flag: '--sweep-limit', key: 'sweepLimit', kind: 'int', arg: '<n>', min: 0, def: 100,
    help: 'results per keyword/pipeline sweep, 0 = no sweeps' },
  { flag: '--max-walk', key: 'maxWalk', kind: 'int', arg: '<n>', min: 0, def: 400,
    help: 'single-repo lookups for sweep classification',
    more: 'selected rows get a separate max-rows x 2, seed-owned lookups are free' },
  { flag: '--no-html', key: 'html', kind: 'off', def: true, help: 'do not write hf-atrisk.html' },
  { flag: '--html-only', key: 'htmlOnly', kind: 'on', def: false, withHtmlOnly: true,
    help: 'no scan: rebuild hf-atrisk.html and snapshot.js from snapshot.json in --out',
    more: 'with the current index.html; snapshot.json, list.md, list.csv are only read (no requests)' },
  { flag: '--modelscope', key: 'modelscope', kind: 'on', def: false,
    help: 'check same-name repos on ModelScope for origin rows' },
  { flag: '--self-test', key: 'selfTest', kind: 'on', def: false,
    help: 'offline tests of lineage, signals, risk, HTTP rules, file writes (no network)' },
  { flag: '--help', aliases: ['-h'], key: 'help', kind: 'help', def: false, help: 'this text', withHtmlOnly: true },
];

export const QUOTE_HINT = 'If a value contains a comma or a space, wrap it in quotes, e.g. --only "Qwen,deepseek-ai".';

export function defaultOptions(appDir: string, p: PathMod = { join }): Options {
  const o: Record<string, unknown> = {};
  for (const s of OPTIONS) o[s.key] = typeof s.def === 'function' ? (s.def as (d: string, p: PathMod) => unknown)(appDir, p) : s.def;
  return o as unknown as Options;
}

function helpLine(s: OptSpec): string {
  const left = `  ${s.flag}${s.arg ? ` ${s.arg}` : ''}`;
  const def = s.defText ?? (typeof s.def === 'number' ? String(s.def) : undefined);
  const text = `${s.help}${def !== undefined ? ` (default: ${def})` : ''}${s.more ? ';' : ''}`;
  const pad = left.length < 26 ? left.padEnd(26) : `${left}  `;
  return `${pad}${text}${s.more ? `\n${' '.repeat(26)}${s.more}` : ''}`;
}

export function usage(): string {
  return `${TOOL} - snapshot of Hugging Face repos linked to covered-nation publishers (read-only)

Usage:
  bun scan.ts [options]
  node --experimental-strip-types scan.ts [options]

Options:
${OPTIONS.map(helpLine).join('\n')}

Relative --seeds, --out and --cache values are taken from the current folder.
Outputs in --out: snapshot.json, snapshot.js, list.md, list.csv, hf-atrisk.html

Exit codes: 0 ok, 1 self-test failure, crash, or an output file could not be replaced,
            2 usage error, 3 stopped on HTTP 429/403, 4 nothing to write (0 rows or every request failed;
            existing outputs are left as they were), 130 interrupted (Ctrl+C)

Examples:
  bun scan.ts --only Qwen,ai-sage --max-rows 30 --expand-bases 4 --children 5 --expand-children 3 --sweep-limit 10
  node --experimental-strip-types scan.ts --only Qwen --only deepseek-ai --out ./dist
  bun scan.ts --html-only --out ./dist      (after editing index.html: new page, same data and generatedAt)
  bun scan.ts --self-test
`;
}

export function parseArgs(argv: string[], appDir: string): Options {
  const o = defaultOptions(appDir);
  const rec = o as unknown as Record<string, unknown>;
  const byFlag = new Map<string, OptSpec>();
  for (const s of OPTIONS) for (const f of [s.flag, ...(s.aliases ?? [])]) byFlag.set(f, s);
  const given = new Set<OptSpec>();
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    let inline: string | undefined;
    const eq = a.indexOf('=');
    if (a.startsWith('--') && eq > 0) {
      inline = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    const s = byFlag.get(a);
    if (!s) throw new UsageError(`unknown option ${a}\n${QUOTE_HINT}`);
    given.add(s);
    const value = (): string => {
      let v = inline;
      if (v === undefined) {
        v = argv[++i];
        if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`);
      }
      // An empty value (--cache= or --out "") would silently mean the current folder; refuse it.
      if (v.trim() === '') throw new UsageError(`${a} needs a non-empty value`);
      return v;
    };
    switch (s.kind) {
      case 'text':
        rec[s.key] = value();
        break;
      case 'list': {
        const prev = (rec[s.key] as string[] | null) ?? [];
        rec[s.key] = [...prev, ...value().split(',').map((x) => x.trim()).filter((x) => x)];
        break;
      }
      case 'int': {
        const v = value();
        if (!/^\d+$/.test(v)) throw new UsageError(`${a} needs a non-negative integer, got "${v}"`);
        const n = Number(v);
        const min = s.min ?? 0;
        if (s.max !== undefined && (n < min || n > s.max)) {
          throw new UsageError(`${a} must be ${s.max === min + 1 ? `${min} or ${s.max}` : `${min}..${s.max}`}`);
        }
        if (n < min) throw new UsageError(`${a} must be >= ${min}, got ${n}`);
        rec[s.key] = n;
        break;
      }
      case 'on':
      case 'off':
        if (inline !== undefined) throw new UsageError(`${a} takes no value`);
        rec[s.key] = s.kind === 'on';
        break;
      case 'help':
        rec[s.key] = true;
        break;
    }
  }
  if (o.only && o.only.length === 0) throw new UsageError('--only needs at least one handle');
  if (o.htmlOnly) {
    const scanOpts = OPTIONS.filter((x) => given.has(x) && !x.withHtmlOnly).map((x) => x.flag);
    if (scanOpts.length) throw new UsageError(`--html-only does not scan; remove ${scanOpts.join(', ')} (only --out is allowed)`);
  }
  return o;
}
