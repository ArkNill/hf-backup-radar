// Shell argument tests: every generated command line and backup script is run by the real shells
// (PowerShell 5.1, PowerShell 7, cmd, bash - whichever exist) against a stub `hf` installed into a scratch venv,
// and the argv the stub receives must equal plan.items[i].argv exactly. No network.
// usage: node tests/shell-args.mjs <index.html | page with <script id="hf-core">> <scratch dir>
import { existsSync, writeFileSync } from 'node:fs';
import path, { join, resolve } from 'node:path';
import {
  IS_WIN, browserCandidates, cmdArgs, createResults, ensureDir, ensureStubHf, fileUrl, findBrowser, findShells,
  isWslBash, lineInvocation, loadCore, pathDirs, plain, psCommandArgs, psFileArgs, readStubLog, requireArgs, run,
  runStamp, scriptBytes, scriptInvocation, toSlash, which, withPathFirst,
} from './lib.mjs';

const [htmlArg, scratchArg] = requireArgs(2, 'node tests/shell-args.mjs <index.html> <scratch dir>');
const R = createResults();
const { check } = R;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------- 1. platform helpers as values (all platforms)
{
  const winEnv = {
    ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\system32\\cmd.exe',
    Path: 'C:\\Windows\\System32;C:\\Program Files\\PowerShell\\7;C:\\Program Files\\Git\\bin', PATHEXT: '.COM;.EXE;.BAT;.CMD',
  };
  const cand = browserCandidates('win32', winEnv).paths;
  check('win32 browser candidates: Chrome, then LOCALAPPDATA Chrome, then Edge', same(cand, [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ]), JSON.stringify(cand));
  const edgeOnly = new Set(['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe']);
  check('win32 findBrowser falls back to Edge', findBrowser({ platform: 'win32', env: winEnv, exists: (p) => edgeOnly.has(p) }) === [...edgeOnly][0]);
  check('findBrowser returns null when nothing is installed', findBrowser({ platform: 'win32', env: winEnv, exists: () => false }) === null);
  let threw = false;
  try {
    findBrowser({ platform: 'win32', env: { ...winEnv, CHROME_PATH: 'C:\\nope\\chrome.exe' }, exists: () => false });
  } catch {
    threw = true;
  }
  check('a CHROME_PATH that does not exist is an error, not a fallback', threw);
  check('linux findBrowser searches PATH names in order', findBrowser({ platform: 'linux', env: { PATH: '/a:/b' }, exists: (p) => p === '/b/chromium' }) === '/b/chromium');

  const files = new Set([
    'C:\\Windows\\System32\\bash.exe', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Windows\\system32\\cmd.exe',
  ]);
  const ws = findShells({ platform: 'win32', env: winEnv, exists: (p) => files.has(p) });
  check('win32 shells: PS 5.1 by full path, pwsh on Path, ComSpec, Git Bash (not WSL bash)', same(ws.shells, [
    { name: 'powershell', exe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' },
    { name: 'pwsh', exe: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' },
    { name: 'cmd', exe: 'C:\\Windows\\system32\\cmd.exe' },
    { name: 'bash', exe: 'C:\\Program Files\\Git\\bin\\bash.exe' },
  ]), JSON.stringify(ws.shells));
  check('WSL launcher and Store alias are not Git Bash', isWslBash('C:\\Windows\\System32\\bash.exe') && isWslBash('C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe') && !isWslBash('C:\\Program Files\\Git\\bin\\bash.exe'));
  check('win32 which() honours PATHEXT and a "Path" key', which('pwsh', { platform: 'win32', env: winEnv, exists: (p) => files.has(p) }) === 'C:\\Program Files\\PowerShell\\7\\pwsh.exe');

  const merged = withPathFirst({ Path: 'C:\\a', PATH: 'C:\\b', other: '1' }, 'C:\\venv\\Scripts', 'win32');
  check('win32 withPathFirst leaves exactly one Path key with the venv first',
    same(Object.keys(merged).filter((k) => k.toUpperCase() === 'PATH'), ['Path']) && merged.Path.startsWith('C:\\venv\\Scripts;') && merged.other === '1', JSON.stringify(merged));
  check('posix withPathFirst', withPathFirst({ PATH: '/usr/bin' }, '/v/bin', 'linux').PATH === '/v/bin:/usr/bin');
  check('pathDirs splits on ; for win32', same(pathDirs({ Path: 'C:\\a;C:\\b;' }, 'win32'), ['C:\\a', 'C:\\b']));

  check('file URL for a Windows path with space, Hangul and #',
    fileUrl('C:\\Users\\u\\한글 폴더\\a#b.html', 'win32') === 'file:///C:/Users/u/%ED%95%9C%EA%B8%80%20%ED%8F%B4%EB%8D%94/a%23b.html',
    fileUrl('C:\\Users\\u\\한글 폴더\\a#b.html', 'win32'));
  check('file URL for a POSIX path', fileUrl('/tmp/a b/c.html', 'linux') === 'file:///tmp/a%20b/c.html');
  check('win32 path join stays drive-rooted', path.win32.join('D:\\a', 'b c', '한글') === 'D:\\a\\b c\\한글' && toSlash('D:\\a\\b c\\한글') === 'D:/a/b c/한글');

  const line = 'hf download a/b --include "x (1).bin" --local-dir "./hf backup/a/b"';
  const pc = psCommandArgs('powershell.exe', line, 'win32');
  check('PowerShell -Command gets the line as one unchanged argument', same(pc.args, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', line]), JSON.stringify(pc.args));
  check('ExecutionPolicy is only passed on Windows', !psCommandArgs('pwsh', line, 'linux').args.includes('-ExecutionPolicy'));
  const pf = psFileArgs('pwsh.exe', 'C:\\t\\backup.ps1', ['-NoPause'], 'win32');
  check('PowerShell -File ends with the script and -NoPause', same(pf.args.slice(-3), ['-File', 'C:\\t\\backup.ps1', '-NoPause']) && pf.args.includes('Bypass'));
  const cm = cmdArgs('C:\\Windows\\system32\\cmd.exe', line, 65001);
  check('cmd line is passed verbatim inside one outer quote pair', cm.options.windowsVerbatimArguments === true && cm.options.windowsHide === false &&
    same(cm.args, ['/d', '/s', '/c', `"chcp 65001 >nul && ${line}"`]), JSON.stringify(cm.args));
  check('cmd without code page', same(cmdArgs('cmd.exe', 'hf version').args, ['/d', '/s', '/c', '"hf version"']));
  check('bash -c line', same(lineInvocation({ name: 'bash', exe: '/bin/bash' }, line).args, ['--noprofile', '--norc', '-c', line]));
  check('Git Bash gets a forward-slash script path', same(scriptInvocation({ name: 'bash', exe: 'bash.exe' }, 'C:\\t\\backup.sh', 'win32').args.slice(-1), ['C:/t/backup.sh']));
  const b1 = scriptBytes({ text: 'a\nb\r\nc', bom: true, eol: 'CRLF' });
  const b2 = scriptBytes({ text: 'a\r\nb', bom: false, eol: '\n' });
  check('script bytes: BOM + CRLF without doubling', b1.equals(Buffer.from('\uFEFFa\r\nb\r\nc', 'utf8')) && b2.equals(Buffer.from('a\nb')));
}

// ---------------------------------------------------------------- 2. the page core
const htmlPath = resolve(htmlArg);
const C = loadCore(htmlPath);
const scratch = ensureDir(resolve(scratchArg));
const runDir = ensureDir(join(scratch, 'run-' + runStamp()));
const logDir = ensureDir(join(runDir, 'logs'));

// Unusual but allowed names: spaces, ( ) , + = @, Hangul, sub-folders, a numeric-looking id and an all-digit sha
// (both are plain number tokens to PowerShell's parser if left bare), and a row without a sha.
const ROWS = [
  { id: 'org-a/Model.Name_v1-test', sha: '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c', sizeBytes: 3,
    files: [{ path: 'weights/model (final) v2.safetensors', size: 1 }, { path: 'a,b+c=d@e.bin', size: 1 }, { path: 'README.md', size: 1 }],
    picks: ['weights/model (final) v2.safetensors', 'a,b+c=d@e.bin'] },
  { id: 'org.b/repo_2', sha: 'abcdef0123456789abcdef0123456789abcdef01', sizeBytes: 1,
    files: [{ path: '한글 폴더/모델 파일.gguf', size: 1 }], picks: ['한글 폴더/모델 파일.gguf'] },
  { id: '123/456', sha: '1234567890123456789012345678901234567890', sizeBytes: 1, files: [{ path: 'x.bin', size: 1 }], picks: [] },
  { id: 'user/no-sha.v2', sha: null, sizeBytes: 1, files: [{ path: 'y.bin', size: 1 }], picks: [] },
];
const rows = ROWS.map(({ picks, ...r }) => (typeof C.normalizeRow === 'function' ? C.normalizeRow(r) : r));
const picksOf = (id) => ROWS.find((r) => r.id === id)?.picks ?? [];
const DESTS = [
  { label: 'rel', dest: './hf backup (1)' },
  // On Windows this is a drive path ("D:/a/..."); both end in a Hangul folder.
  { label: 'abs', dest: toSlash(join(runDir, 'abs dest', '백업 폴더')) },
];

const contract = { planExport: typeof C.planExport === 'function', commandsText: typeof C.commandsText === 'function', scriptFor: typeof C.scriptFor === 'function' };
let argvOk = false;
if (contract.planExport) {
  const p = C.planExport(rows, picksOf, DESTS[0].dest);
  argvOk = Array.isArray(p.items) && p.items.length > 0 && p.items.every((it) => it.argv && Array.isArray(it.argv.download) && Array.isArray(it.argv.verify));
}

function planFor(dest) {
  const plan = C.planExport(rows, picksOf, dest);
  check(`planExport accepts every fixture row (${dest})`, plan.items.length === ROWS.length && (!plan.skipped || plan.skipped.length === 0),
    JSON.stringify(plain(plan.skipped || [])).slice(0, 300));
  return plan;
}

let stub = null;
let stubSkip = null;
try {
  stub = await ensureStubHf(scratch);
  if (!stub) stubSkip = 'no Python 3 for the stub hf';
} catch (e) {
  stubSkip = 'stub hf could not be installed: ' + e.message.slice(0, 300);
}

const { shells, expected } = findShells();
console.log('shells: ' + (shells.map((s) => `${s.name}=${s.exe}`).join(' ') || 'none'));
const stubEnv = (log, extra = {}) => ({ ...withPathFirst(process.env, stub.binDir), STUB_HF_LOG: log, STUB_HF_TOUCH: '1',
  PYTHONIOENCODING: 'utf-8', ...extra });
const tail = (r) => `code=${r.code}${r.timedOut ? ' (timeout)' : ''}${r.error ? ' err=' + r.error.message : ''} out=${(r.stdout + r.stderr).replace(/\s+/g, ' ').trim().slice(-300)}`;

if (stubSkip) {
  R.skip('all shell runs', stubSkip);
} else if (!contract.planExport || !contract.commandsText) {
  R.skip('all shell runs', 'HFCore.planExport/commandsText missing');
} else {
  for (const name of expected) if (!shells.some((s) => s.name === name)) R.skip(`shell ${name}`, 'not found');
  console.log('stub hf: ' + stub.exe);

  // ---------------------------------------------------------------- 3. one-line commands, pasted as is
  if (!argvOk) {
    R.skip('one-line commands: argv equals plan.items[].argv', 'plan.items[].argv missing (older HFCore)');
  } else {
    for (const shell of shells) {
      const variants = [null];
      let restoreCp = null;
      if (shell.name === 'cmd') {
        variants[0] = 65001;
        // chcp changes the console shared with this process; the original page is put back afterwards.
        const cur = await run(cmdArgs(shell.exe, 'chcp'), { timeoutMs: 30000 });
        restoreCp = (/(\d+)\D*$/.exec(cur.stdout.trim()) || [])[1] || null;
        const probe = await run(cmdArgs(shell.exe, 'chcp 949'), { timeoutMs: 30000 });
        if (probe.code === 0) variants.push(949);
        else R.skip('cmd code page 949', 'chcp 949 not available');
        console.log(`cmd: original code page ${restoreCp ?? 'unknown'}, 949 ${probe.code === 0 ? 'available' : 'not available'}`);
      }
      for (const cp of variants) {
        const tag = shell.name + (cp ? `@${cp}` : '');
        for (const d of DESTS) {
          const plan = planFor(d.dest);
          const lines = C.commandsText(plan).split(/\r?\n/).filter((l) => l.trim());
          if (!check(`${tag} ${d.label}: two lines per item`, lines.length === plan.items.length * 2, `lines=${lines.length}`)) continue;
          const cwd = ensureDir(join(runDir, `line-${tag.replace('@', '-')}-${d.label}`));
          let okCount = 0;
          for (let i = 0; i < lines.length; i++) {
            const it = plan.items[i >> 1];
            const want = plain(i % 2 === 0 ? it.argv.download : it.argv.verify);
            const log = join(logDir, `line-${tag.replace('@', '-')}-${d.label}-${i}.jsonl`);
            const r = await run(lineInvocation(shell, lines[i], { codepage: cp }), { cwd, env: stubEnv(log), timeoutMs: 120000 });
            const got = readStubLog(log);
            const ok = r.code === 0 && got.length === 1 && same(got[0], want);
            if (ok) okCount++;
            else check(`${tag} ${d.label} line ${i + 1} argv`, false, `${tail(r)}\n       line: ${lines[i]}\n       got:  ${JSON.stringify(got)}\n       want: ${JSON.stringify([want])}`);
          }
          check(`${tag} ${d.label}: argv of every line equals plan argv`, okCount === lines.length, `${okCount}/${lines.length}`);
        }
      }
      if (restoreCp) await run(cmdArgs(shell.exe, `chcp ${restoreCp}`), { timeoutMs: 30000 });
    }
  }

  // ---------------------------------------------------------------- 4. generated scripts, four outcomes
  if (!contract.scriptFor) {
    R.skip('scripts: success / download failure / missing file / verify failure', 'HFCore.scriptFor missing');
  } else if (!argvOk) {
    R.skip('scripts: success / download failure / missing file / verify failure', 'plan.items[].argv missing');
  } else {
    const meta = { generatedAt: '2026-12-14T00:00:00Z', snapshotGeneratedAt: '2026-12-13T00:00:00Z' };
    const p0 = C.planExport(rows, picksOf, DESTS[0].dest);
    for (const kind of ['powershell', 'bash']) {
      const sc = C.scriptFor(kind, p0, meta);
      const wantName = kind === 'powershell' ? 'backup.ps1' : 'backup.sh';
      const crlf = sc.eol === '\r\n' || /^crlf$/i.test(String(sc.eol));
      check(`scriptFor(${kind}) metadata`, sc.filename === wantName && sc.bom === (kind === 'powershell') && crlf === (kind === 'powershell') && !String(sc.text).includes('\uFEFF'),
        JSON.stringify({ filename: sc.filename, bom: sc.bom, eol: sc.eol, shell: sc.shell }));
    }
    const ids = p0.items.map((it) => it.row.id);
    const picked = p0.items.find((it) => it.pickedPaths && it.pickedPaths.length);
    const CASES = [
      { label: 'success', env: {}, failId: null },
      { label: 'download failure', env: { STUB_HF_FAIL: ids[0] }, failId: ids[0], reason: 'download' },
      { label: 'missing file', env: { STUB_HF_SKIP_TOUCH: picked.row.id }, failId: picked.row.id, reason: 'missing file' },
      { label: 'verify failure', env: { STUB_HF_FAIL_VERIFY: ids[ids.length - 1] }, failId: ids[ids.length - 1], reason: 'verify' },
    ];
    const runners = shells.filter((s) => s.name === 'powershell' || s.name === 'pwsh' || s.name === 'bash');
    for (const shell of runners) {
      const kind = shell.name === 'bash' ? 'bash' : 'powershell';
      const runs = [...CASES.map((c) => ({ c, d: DESTS[0] })), { c: CASES[0], d: DESTS[1] }];
      for (const { c, d } of runs) {
        const plan = C.planExport(rows, picksOf, d.dest);
        const n = plan.items.length;
        const sc = C.scriptFor(kind, plan, meta);
        const slug = `script-${shell.name}-${c.label.replace(/ /g, '-')}-${d.label}`;
        const cwd = ensureDir(join(runDir, slug));
        const file = join(cwd, sc.filename);
        writeFileSync(file, scriptBytes(sc));
        const log = join(logDir, slug + '.jsonl');
        const r = await run(scriptInvocation(shell, file), { cwd, env: stubEnv(log, c.env), timeoutMs: 180000 });
        const out = (r.stdout + '\n' + r.stderr).replace(/\r/g, '');
        const failLines = out.split('\n').filter((l) => /^ {2}\S+ \((download|missing file|verify)\)$/.test(l));
        const wantLog = [];
        for (const it of plan.items) {
          wantLog.push(plain(it.argv.download));
          if (it.row.id === c.failId && (c.reason === 'download' || c.reason === 'missing file')) continue;
          wantLog.push(plain(it.argv.verify));
        }
        const got = readStubLog(log);
        const name = `${shell.name} ${sc.filename} ${c.label} (${d.label})`;
        if (!c.failId) {
          const ok = r.code === 0 && out.includes(`All ${n} item(s) done.`) && failLines.length === 0;
          check(`${name}: exit 0 and summary`, ok, ok ? '' : tail(r));
        } else {
          const ok = r.code === 1 && out.includes(`Failed: 1 of ${n}`) && same(failLines, [`  ${c.failId} (${c.reason})`]);
          check(`${name}: exit 1, one failure listed`, ok, ok ? failLines[0].trim() : `${tail(r)} failLines=${JSON.stringify(failLines)}`);
        }
        check(`${name}: hf calls`, same(got, wantLog), `got ${got.length} calls, want ${wantLog.length}` +
          (same(got, wantLog) ? '' : `\n       got:  ${JSON.stringify(got)}\n       want: ${JSON.stringify(wantLog)}`));
        if (!c.failId) {
          const missing = plan.items.flatMap((it) => (it.pickedPaths || []).map((p) => resolve(cwd, it.target, p))).filter((p) => !existsSync(p));
          check(`${name}: picked files landed under target`, missing.length === 0, missing.join(' | ').slice(0, 300));
        }
      }
    }
    if (!runners.length) R.skip('scripts', 'no PowerShell or bash found');
  }
}
if (IS_WIN) console.log('platform: windows');
R.finish();
