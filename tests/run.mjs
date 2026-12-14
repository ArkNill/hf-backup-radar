// Runs every offline suite in order and prints one summary line per suite.
// usage: node tests/run.mjs [--require-all] [--only <name>[,<name>]] [--list]
//   --require-all  a SKIP (missing browser, shell, bun, Python, or a not-yet-implemented HFCore function) fails
//   --only         run just the named suites
// Live and end-to-end tests (gui-live, e2e-download) are never run from here: they contact huggingface.co.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { REPO_ROOT, ensureDir, findBrowser, killTree, which } from './lib.mjs';

const args = process.argv.slice(2);
const requireAll = args.includes('--require-all');
const onlyAt = args.indexOf('--only');
const only = onlyAt >= 0 ? (args[onlyAt + 1] || '').split(',').filter(Boolean) : null;
const scratch = ensureDir(join(REPO_ROOT, '.tmp', 'test'));
const node = process.execPath;

const STRIP_UNSUPPORTED = /ERR_UNKNOWN_FILE_EXTENSION|Unknown file extension "\.ts"|--experimental-strip-types/;

/** Each suite returns { argv } to run, or { skip: reason }. `retry` may ask for a second attempt. */
const SUITES = [
  {
    name: 'scan-node',
    plan: () => ({ argv: [node, 'scan.ts', '--self-test'] }),
    // Node before 22.18 needs the flag for .ts files; newer versions strip types by default.
    retry: (r) => (r.code !== 0 && STRIP_UNSUPPORTED.test(r.output) ? [node, '--experimental-strip-types', 'scan.ts', '--self-test'] : null),
  },
  {
    name: 'scan-bun',
    plan: () => {
      const bun = which('bun');
      return bun ? { argv: [bun, 'scan.ts', '--self-test'] } : { skip: 'bun not found' };
    },
  },
  {
    name: 'gui-logic',
    plan: () => ({ argv: [node, 'tests/gui-logic.mjs', 'index.html', 'fixtures/snapshot.sample.js', ensureDir(join(scratch, 'gui-logic')), 'tests/hf-resp'] }),
  },
  {
    name: 'gui-test',
    plan: () => {
      let browser;
      try {
        browser = findBrowser();
      } catch (e) {
        return { argv: null, error: e.message };
      }
      if (!browser) return { skip: 'no Chrome, Chromium or Edge (set CHROME_PATH)' };
      return { argv: [node, 'tests/gui-test.mjs', 'dist/hf-atrisk.html', join(scratch, 'gui-test')] };
    },
  },
  {
    name: 'shell-args',
    plan: () => ({ argv: [node, 'tests/shell-args.mjs', 'index.html', join(scratch, 'shell-args')] }),
  },
];

if (args.includes('--list')) {
  for (const s of SUITES) console.log(s.name);
  process.exit(0);
}
if (only) {
  const unknown = only.filter((n) => !SUITES.some((s) => s.name === n));
  if (unknown.length || !only.length) {
    console.error(`unknown suite: ${unknown.join(', ') || '(none given)'}; known: ${SUITES.map((s) => s.name).join(', ')}`);
    process.exit(2);
  }
}

/** Runs one child, streaming its output through and keeping it for the summary. */
function runChild(argv, timeoutMs = 15 * 60 * 1000) {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const chunks = [];
    const onData = (stream) => (d) => {
      chunks.push(d);
      stream.write(d);
    };
    child.stdout.on('data', onData(process.stdout));
    child.stderr.on('data', onData(process.stderr));
    let error = null;
    child.on('error', (e) => {
      error = e;
    });
    const timer = setTimeout(() => {
      error = new Error(`timed out after ${timeoutMs} ms`);
      killTree(child.pid);
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: error ? null : code, error, output: Buffer.concat(chunks).toString('utf8') });
    });
  });
}

/** Last "RESULT a passed, b failed[, c skipped]" or "self-test: a passed, b failed" line, as numbers. */
function parseCounts(output) {
  const lines = output.split(/\r?\n/).filter((l) => /^(RESULT|self-test:) \d+ passed, \d+ failed/.test(l));
  if (!lines.length) return null;
  const m = /(\d+) passed, (\d+) failed(?:, (\d+) skipped)?/.exec(lines[lines.length - 1]);
  return { line: lines[lines.length - 1], passed: +m[1], failed: +m[2], skipped: m[3] ? +m[3] : 0 };
}

const summary = [];
for (const suite of SUITES) {
  if (only && !only.includes(suite.name)) continue;
  console.log(`\n===== ${suite.name} =====`);
  const t0 = Date.now();
  const p = suite.plan();
  let status;
  let detail;
  if (p.skip) {
    status = 'SKIP';
    detail = p.skip;
  } else if (p.error) {
    status = 'FAIL';
    detail = p.error;
  } else {
    let r = await runChild(p.argv);
    const again = suite.retry && suite.retry(r);
    if (again) {
      console.log(`----- retrying: ${again.slice(1).join(' ')}`);
      r = await runChild(again);
    }
    const counts = parseCounts(r.output);
    if (r.error || r.code !== 0) {
      status = 'FAIL';
      detail = r.error ? r.error.message : `exit ${r.code}`;
    } else if (counts && counts.failed) {
      status = 'FAIL';
      detail = 'failures reported with exit 0';
    } else if (counts && counts.skipped) {
      status = 'PASS*';
      detail = `${counts.skipped} skipped inside`;
    } else {
      status = 'PASS';
      detail = '';
    }
    if (counts) detail = (detail ? detail + ' | ' : '') + counts.line;
    else if (status !== 'FAIL') detail = (detail ? detail + ' | ' : '') + 'no RESULT line';
  }
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  summary.push({ name: suite.name, status, detail, secs });
}

console.log('\n===== summary =====');
for (const s of summary) console.log(`${s.status.padEnd(5)} ${s.name.padEnd(10)} ${s.secs.padStart(6)}s  ${s.detail}`);
const failed = summary.filter((s) => s.status === 'FAIL').length;
const skipped = summary.filter((s) => s.status === 'SKIP' || s.status === 'PASS*').length;
const bad = failed + (requireAll ? skipped : 0);
console.log(`suites: ${summary.length}, failed: ${failed}, with skips: ${skipped}${requireAll ? ' (skips count as failures: --require-all)' : ''}`);
process.exitCode = bad ? 1 : 0;
