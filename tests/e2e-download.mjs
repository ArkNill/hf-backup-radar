// End-to-end download with the real `hf` CLI: the copied one-line commands are run in each shell and the file
// must arrive with the expected sha256. CONTACTS huggingface.co - run by hand (CI workflow_dispatch), never from
// tests/run.mjs. Requests are sequential with at least one second between hf calls.
// usage: node tests/e2e-download.mjs <html | index.html> <scratch dir> <repo id> <file path> <commit sha> <sha256>
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  IS_WIN, createResults, ensureDir, findShells, lineInvocation, loadCore, plain, requireArgs, run, runStamp,
  sha256File, sleep, toSlash,
} from './lib.mjs';

const [htmlArg, scratchArg, repoId, filePath, sha, wantSha256] = requireArgs(6,
  'node tests/e2e-download.mjs <html | index.html> <scratch dir> <repo id> <file path> <commit sha> <sha256>');
const R = createResults();
const { check } = R;
const C = loadCore(resolve(htmlArg));
const runDir = ensureDir(join(resolve(scratchArg), 'e2e-' + runStamp()));
// Less noise and no telemetry request; nothing else about hf is changed.
const env = { ...process.env, HF_HUB_DISABLE_TELEMETRY: '1', HF_HUB_DISABLE_PROGRESS_BARS: '1' };

const row0 = { id: repoId, sha, sizeBytes: null, files: [{ path: filePath, size: null, sha256: wantSha256 }] };
const row = typeof C.normalizeRow === 'function' ? C.normalizeRow(row0) : row0;
const picksOf = (id) => (id === repoId ? [filePath] : []);

const { shells } = findShells();
const wanted = IS_WIN ? ['powershell', 'pwsh', 'cmd'] : ['bash'];
let lastCall = 0;
async function hfLine(shell, line, cwd) {
  const gap = 1100 - (Date.now() - lastCall);
  if (gap > 0) await sleep(gap);
  const r = await run(lineInvocation(shell, line), { cwd, env, timeoutMs: 15 * 60 * 1000 });
  lastCall = Date.now();
  return r;
}
const brief = (r) => `code=${r.code}${r.timedOut ? ' (timeout)' : ''} ${(r.stdout + r.stderr).replace(/\s+/g, ' ').trim().slice(-400)}`;

for (const name of wanted) {
  const shell = shells.find((s) => s.name === name);
  if (!shell) {
    R.skip(`e2e ${name}`, 'shell not found');
    continue;
  }
  const cwd = ensureDir(join(runDir, name));
  const plan = C.planExport([row], picksOf, './hf backup e2e');
  if (!check(`${name}: plan has the item`, plan.items.length === 1, JSON.stringify(plain(plan.skipped || [])))) continue;
  const lines = C.commandsText(plan).split(/\r?\n/).filter((l) => l.trim());
  console.log(`${name} commands:\n  ${lines.join('\n  ')}`);
  let allOk = true;
  for (const line of lines) {
    const r = await hfLine(shell, line, cwd);
    allOk = check(`${name}: ${line.split(' ').slice(0, 3).join(' ')} exits 0`, r.code === 0, r.code === 0 ? '' : brief(r)) && allOk;
  }
  const got = resolve(cwd, plan.items[0].target, filePath);
  const present = existsSync(got);
  check(`${name}: file present`, present, got);
  if (present) {
    const h = sha256File(got);
    check(`${name}: sha256 matches`, h === wantSha256, h);
  }
  if (!allOk) console.log(`${name}: see the failed command output above`);
}

// Informational only: a destination whose full path is longer than 280 characters. Not counted in the result.
{
  const shell = shells.find((s) => s.name === wanted[0]);
  if (shell) {
    let deep = join(runDir, 'long');
    while (toSlash(join(deep, repoId, filePath)).length <= 280) deep = join(deep, 'segment-0123456789');
    ensureDir(deep);
    const dest = toSlash(deep);
    const plan = C.planExport([row], picksOf, dest);
    console.log(`[info] long path test: ${toSlash(join(deep, repoId, filePath)).length} chars via ${shell.name}`);
    if (plan.items.length !== 1) {
      console.log('[info] long path: planExport refused the destination: ' + JSON.stringify(plain(plan.skipped || [])));
    } else {
      const lines = C.commandsText(plan).split(/\r?\n/).filter((l) => l.trim());
      for (const line of lines) {
        const r = await hfLine(shell, line, runDir);
        console.log(`[info] long path: ${line.split(' ').slice(0, 3).join(' ')} -> ${brief(r)}`);
      }
      const got = resolve(plan.items[0].target, filePath);
      console.log(`[info] long path: file present=${existsSync(got)}`);
    }
    if (IS_WIN) {
      const q = spawnSync('reg', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem', '/v', 'LongPathsEnabled'], { encoding: 'utf8', windowsHide: true });
      const m = /LongPathsEnabled\s+REG_DWORD\s+(\S+)/.exec(q.stdout || '');
      console.log(`[info] LongPathsEnabled=${m ? m[1] : 'not set (' + (q.stderr || '').trim() + ')'}`);
    }
  }
}
R.finish();
