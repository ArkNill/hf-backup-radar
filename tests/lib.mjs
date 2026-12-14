// Shared helpers for the test suites. Node >= 22 built-ins only, no npm dependencies.
// Everything that depends on the platform takes `platform` / `env` parameters so the Windows branches can be
// checked as plain values on Linux.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

export const IS_WIN = process.platform === 'win32';
export const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(TESTS_DIR, '..');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const pathApi = (platform) => (platform === 'win32' ? path.win32 : path.posix);

// ------------------------------------------------------------------ files and URLs

/** file:// URL for a local path (handles spaces, non-ASCII, "#" and Windows drive letters). */
export function fileUrl(p, platform = process.platform) {
  if (platform === process.platform) return pathToFileURL(path.resolve(p)).href;
  const win = platform === 'win32';
  return pathToFileURL(pathApi(platform).resolve(p), { windows: win }).href;
}

/** Forward-slash form of a path. Windows tools accept "C:/a/b"; the page refuses backslashes in folders. */
export const toSlash = (p) => String(p).replace(/\\/g, '/');

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const RETRY_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES']);

/**
 * Recursive remove that retries while Windows still holds handles (a browser that has just exited, an
 * antivirus scan). Missing paths are fine.
 */
export async function rmRetry(p, { retries = 20, delayMs = 250 } = {}) {
  for (let i = 0; ; i++) {
    try {
      fs.rmSync(p, { recursive: true, force: true });
      return;
    } catch (e) {
      if (!RETRY_CODES.has(e.code) || i >= retries) throw e;
      await sleep(delayMs);
    }
  }
}

/** A directory name that is new for this run, so reruns never depend on cleaning up the previous one. */
/** Error codes Windows returns while another process (the browser, antivirus, the indexer) still holds a file. */
export const BUSY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

/** Reads a file that another process has just written, waiting out a short lock. */
export async function readFileRetry(p, encoding, { retries = 40, delayMs = 100 } = {}) {
  for (let i = 0; ; i++) {
    try {
      return fs.readFileSync(p, encoding);
    } catch (e) {
      if (!BUSY_CODES.has(e.code) || i >= retries) throw e;
      await sleep(delayMs);
    }
  }
}

export function runStamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '') + '-' + process.pid;
}

export const sha256File = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');

// ------------------------------------------------------------------ executables

/** Directories of PATH. On Windows the variable may be spelled "Path"; the lookup is case-insensitive there. */
export function pathDirs(env = process.env, platform = process.platform) {
  const key = Object.keys(env).find((k) => (platform === 'win32' ? k.toUpperCase() === 'PATH' : k === 'PATH'));
  const raw = key ? env[key] : '';
  return String(raw || '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
}

/**
 * Returns a copy of `env` with `dir` first on PATH. On Windows every spelling of the key is replaced by a single
 * "Path" entry: a plain object passed to spawn keeps duplicates, and which one wins is undefined.
 */
export function withPathFirst(env, dir, platform = process.platform) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (platform === 'win32' ? k.toUpperCase() === 'PATH' : k === 'PATH') continue;
    out[k] = v;
  }
  const sep = platform === 'win32' ? ';' : ':';
  out[platform === 'win32' ? 'Path' : 'PATH'] = [dir, ...pathDirs(env, platform)].join(sep);
  return out;
}

const isFile = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/** First match of `name` on PATH (with PATHEXT on Windows), or null. `exists` is injectable for tests. */
export function which(name, { env = process.env, platform = process.platform, exists = isFile, exclude = () => false } = {}) {
  const P = pathApi(platform);
  const exts = platform === 'win32'
    ? (P.extname(name) ? [''] : String(env.PATHEXT || env.Pathext || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean))
    : [''];
  for (const dir of pathDirs(env, platform)) {
    for (const ext of exts) {
      const full = P.join(dir.replace(/^"(.*)"$/, '$1'), name + ext.toLowerCase());
      if (!exclude(full) && exists(full)) return full;
    }
  }
  return null;
}

/** Candidate browser executables in preference order. Pure: no file system access. */
export function browserCandidates(platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    const W = path.win32;
    const pf = env.ProgramFiles || env.PROGRAMFILES || 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] || env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const local = env.LOCALAPPDATA || env.LocalAppData || null;
    const list = [
      W.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      W.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ];
    if (local) list.push(W.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    list.push(W.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), W.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    return { paths: list, names: [] };
  }
  if (platform === 'darwin') {
    return {
      paths: [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
      ],
      names: [],
    };
  }
  return { paths: [], names: ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'] };
}

/**
 * Browser to drive over CDP: CHROME_PATH if set (an explicit value that does not exist is an error, not a
 * silent fallback), else the first installed candidate, else null.
 */
export function findBrowser({ env = process.env, platform = process.platform, exists = isFile } = {}) {
  const explicit = env.CHROME_PATH;
  if (explicit) {
    if (!exists(explicit)) throw new Error(`CHROME_PATH points to a missing file: ${explicit}`);
    return explicit;
  }
  const { paths, names } = browserCandidates(platform, env);
  for (const p of paths) if (exists(p)) return p;
  for (const n of names) {
    const hit = which(n, { env, platform, exists });
    if (hit) return hit;
  }
  return null;
}

/** WSL's launcher (System32\bash.exe) and the Store alias are not Git Bash; they must never be picked. */
export function isWslBash(p) {
  const s = toSlash(p).toLowerCase();
  return /\/windows\/(system32|sysnative)\//.test(s) || s.includes('/windowsapps/');
}

/**
 * Shells that are present, as [{ name, exe }]. `expected` lists the shells this platform must have (a missing
 * one is a SKIP); any other shell found is used but its absence is not reported.
 */
export function findShells({ env = process.env, platform = process.platform, exists = isFile } = {}) {
  const found = [];
  const add = (name, exe) => exe && found.push({ name, exe });
  if (platform === 'win32') {
    const W = path.win32;
    const sysRoot = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
    const ps51 = W.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    add('powershell', which('powershell', { env, platform, exists }) || (exists(ps51) ? ps51 : null));
    add('pwsh', which('pwsh', { env, platform, exists }));
    const comspec = env.ComSpec || env.COMSPEC;
    add('cmd', comspec && exists(comspec) ? comspec : which('cmd', { env, platform, exists }));
    const pf = env.ProgramFiles || env.PROGRAMFILES || 'C:\\Program Files';
    const gitBash = W.join(pf, 'Git', 'bin', 'bash.exe');
    add('bash', which('bash', { env, platform, exists, exclude: isWslBash }) || (exists(gitBash) ? gitBash : null));
    return { shells: found, expected: ['powershell', 'pwsh', 'cmd', 'bash'] };
  }
  add('bash', which('bash', { env, platform, exists }));
  add('pwsh', which('pwsh', { env, platform, exists }));
  return { shells: found, expected: ['bash'] };
}

/** Python 3 interpreter as { cmd, args }, or null. Order: python3, python, py -3 (Store aliases are skipped). */
export function findPython({ env = process.env, platform = process.platform } = {}) {
  const exclude = platform === 'win32' ? (p) => toSlash(p).toLowerCase().includes('/windowsapps/') : () => false;
  for (const [name, args] of [['python3', []], ['python', []], ['py', ['-3']]]) {
    const exe = which(name, { env, platform, exclude });
    if (!exe) continue;
    const r = spawnSync(exe, [...args, '-c', 'import sys; print(sys.version_info[0])'], {
      encoding: 'utf8', timeout: 30000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (r.status === 0 && r.stdout.trim() === '3') return { cmd: exe, args };
  }
  return null;
}

// ------------------------------------------------------------------ shell invocations (pure)

/**
 * One command line run by PowerShell exactly as typed. Node quotes the argument with the MSVC rules (embedded
 * " becomes \"); powershell.exe and pwsh.exe both undo that before joining the -Command text.
 */
export function psCommandArgs(exe, line, platform = process.platform) {
  const pre = ['-NoLogo', '-NoProfile', '-NonInteractive'];
  if (platform === 'win32') pre.push('-ExecutionPolicy', 'Bypass');
  return { file: exe, args: [...pre, '-Command', line], options: {} };
}

/** A .ps1 file run the documented way. -NonInteractive turns a forgotten pause into an error instead of a hang. */
export function psFileArgs(exe, ps1, scriptArgs = ['-NoPause'], platform = process.platform) {
  const pre = ['-NoLogo', '-NoProfile', '-NonInteractive'];
  if (platform === 'win32') pre.push('-ExecutionPolicy', 'Bypass');
  return { file: exe, args: [...pre, '-File', ps1, ...scriptArgs], options: {} };
}

/** Parse-only check of the .ps1 named by $env:HF_PS_PARSE_FILE (no quoting of the path inside the command). */
export const PS_PARSE_COMMAND =
  '$errs = $null; $tokens = $null; ' +
  '[void][System.Management.Automation.Language.Parser]::ParseFile($env:HF_PS_PARSE_FILE, [ref]$tokens, [ref]$errs); ' +
  'if ($errs -and $errs.Count) { foreach ($e in $errs) { Write-Output ($e.Extent.StartLineNumber.ToString() + ": " + $e.Message) }; exit 1 }; exit 0';

/**
 * cmd.exe line. libuv would rewrite inner quotes as \" (which cmd does not understand), so the arguments are
 * passed verbatim the way Node itself does for `shell: true`: /d /s /c "<line>", and /s strips the outer pair.
 * `codepage` switches the console code page first; && keeps a failed chcp from running the command anyway.
 * windowsHide stays off: it maps to CREATE_NO_WINDOW, and without a console chcp cannot set a code page.
 */
export function cmdArgs(comspec, line, codepage = null) {
  const body = codepage ? `chcp ${codepage} >nul && ${line}` : line;
  return { file: comspec, args: ['/d', '/s', '/c', `"${body}"`], options: { windowsVerbatimArguments: true, windowsHide: false } };
}

export function bashCommandArgs(exe, line) {
  return { file: exe, args: ['--noprofile', '--norc', '-c', line], options: {} };
}

/** Git Bash takes "C:/x/y.sh" reliably; backslash paths depend on MSYS conversion. */
export function bashFileArgs(exe, file, platform = process.platform) {
  return { file: exe, args: ['--noprofile', '--norc', platform === 'win32' ? toSlash(file) : file], options: {} };
}

/** How a pasted command line is run by each shell: PowerShell -Command, cmd /d /s /c, bash -c. */
export function lineInvocation(shell, line, { codepage = null, platform = process.platform } = {}) {
  if (shell.name === 'powershell' || shell.name === 'pwsh') return psCommandArgs(shell.exe, line, platform);
  if (shell.name === 'cmd') return cmdArgs(shell.exe, line, codepage);
  if (shell.name === 'bash') return bashCommandArgs(shell.exe, line);
  throw new Error(`unknown shell ${shell.name}`);
}

/** How a generated script file is run: powershell/pwsh -File <ps1> -NoPause, bash <sh>. */
export function scriptInvocation(shell, file, platform = process.platform) {
  if (shell.name === 'powershell' || shell.name === 'pwsh') return psFileArgs(shell.exe, file, ['-NoPause'], platform);
  if (shell.name === 'bash') return bashFileArgs(shell.exe, file, platform);
  throw new Error(`no script runner for ${shell.name}`);
}

/**
 * Bytes to write for a scriptFor() result: optional BOM plus the requested line ends. `eol` may be given as the
 * characters ("\r\n") or as a label ("CRLF"); the text is normalised either way, so a text that already carries
 * CRLF is not doubled.
 */
export function scriptBytes(sc) {
  const crlf = sc.eol === '\r\n' || /^crlf$/i.test(String(sc.eol));
  const body = String(sc.text).replace(/\r?\n/g, crlf ? '\r\n' : '\n');
  return Buffer.from((sc.bom ? '\uFEFF' : '') + body, 'utf8');
}

// ------------------------------------------------------------------ processes

/** Kills a process tree. Windows needs taskkill /T: child.kill() leaves the browser's helper processes. */
export function killTree(pid) {
  if (!pid) return;
  if (IS_WIN) {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
}

/** Runs a program, captures output, and kills it after `timeoutMs`. Never rejects. */
export function run(inv, { cwd, env, timeoutMs = 120000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let child;
    try {
      child = spawn(inv.file, inv.args, {
        cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...(inv.options || {}),
      });
    } catch (error) {
      resolve({ code: null, signal: null, stdout: '', stderr: '', error, timedOut: false, ms: 0 });
      return;
    }
    const out = [];
    const err = [];
    let error = null;
    let timedOut = false;
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => {
      error = e;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        code, signal, error, timedOut, ms: Date.now() - t0,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

/**
 * PIDs of processes whose command line contains `needle`, or null when this platform cannot list them.
 * Used to prove that no browser helper outlived a test.
 */
export function pidsWithArg(needle) {
  if (process.platform === 'linux') {
    const out = [];
    for (const d of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(d) || Number(d) === process.pid) continue;
      try {
        const cmd = fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').replace(/\0/g, ' ');
        if (cmd.includes(needle)) out.push(Number(d));
      } catch {}
    }
    return out;
  }
  if (process.platform === 'darwin') {
    const r = spawnSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' });
    if (r.status !== 0) return null;
    return r.stdout.split('\n').filter((l) => l.includes(needle)).map((l) => Number(l.trim().split(/\s+/)[0]))
      .filter((p) => p && p !== process.pid);
  }
  if (IS_WIN) {
    const ps = findShells().shells.find((s) => s.name === 'powershell' || s.name === 'pwsh');
    if (!ps) return null;
    const r = spawnSync(ps.exe, ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:HF_PID_NEEDLE) } | ForEach-Object { $_.ProcessId }'], {
      encoding: 'utf8', windowsHide: true, env: { ...process.env, HF_PID_NEEDLE: needle }, timeout: 60000,
    });
    if (r.status !== 0) return null;
    return r.stdout.split(/\r?\n/).map((s) => Number(s.trim())).filter((p) => p && p !== process.pid && p !== r.pid);
  }
  return null;
}

// ------------------------------------------------------------------ page core

/** Evaluates the <script id="hf-core"> block of a page in a bare VM context (no DOM) and returns HFCore. */
export function loadCore(htmlPath) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const m = /<script id="hf-core">([\s\S]*?)<\/script>/.exec(html);
  if (!m) throw new Error(`hf-core script not found in ${htmlPath}`);
  const ctx = vm.createContext({ console, setTimeout, clearTimeout, URL });
  vm.runInContext(m[1], ctx, { filename: 'hf-core.js' });
  if (!ctx.HFCore) throw new Error(`HFCore not defined by ${htmlPath}`);
  return ctx.HFCore;
}

/** Values from a VM context have foreign prototypes; compare them as plain JSON data. */
export const plain = (v) => JSON.parse(JSON.stringify(v));

// ------------------------------------------------------------------ fake hf

const STUB_DIR = path.join(TESTS_DIR, 'stub-hf');

/**
 * Builds the stub wheel and installs it into a venv under `scratch` (never into the machine's Python).
 * Returns { binDir, exe } (binDir = venv "bin" or "Scripts"), or null when no Python 3 exists.
 * Throws when Python exists but the venv cannot be made. The venv is reused while the stub source is unchanged.
 */
export async function ensureStubHf(scratch) {
  const py = findPython();
  if (!py) return null;
  const venv = path.join(scratch, 'stub-venv');
  const binDir = path.join(venv, IS_WIN ? 'Scripts' : 'bin');
  const exe = path.join(binDir, IS_WIN ? 'hf.exe' : 'hf');
  const venvPy = path.join(binDir, IS_WIN ? 'python.exe' : 'python');
  const hash = createHash('sha256')
    .update(fs.readFileSync(path.join(STUB_DIR, 'stub_hf.py')))
    .update(fs.readFileSync(path.join(STUB_DIR, 'make_wheel.py')))
    .digest('hex');
  const stampFile = path.join(venv, '.stub-hash');
  if (isFile(exe) && isFile(stampFile) && fs.readFileSync(stampFile, 'utf8') === hash) return { binDir, exe };

  await rmRetry(venv);
  ensureDir(scratch);
  // Isolated from user config and site-packages; pip never reaches the network (--no-index, local wheel).
  const env = { ...process.env, PYTHONNOUSERSITE: '1', PIP_CONFIG_FILE: os.devnull,
    PIP_DISABLE_PIP_VERSION_CHECK: '1', PIP_NO_INPUT: '1' };
  const step = async (label, inv) => {
    const r = await run(inv, { env, timeoutMs: 300000 });
    if (r.code !== 0) throw new Error(`${label} failed (${r.code}): ${(r.stderr || r.stdout || String(r.error)).trim().slice(-600)}`);
    return r;
  };
  await step('venv', { file: py.cmd, args: [...py.args, '-I', '-m', 'venv', venv] });
  const wheelDir = ensureDir(path.join(scratch, 'stub-wheel'));
  const built = await step('make_wheel', { file: venvPy, args: ['-I', path.join(STUB_DIR, 'make_wheel.py'), wheelDir] });
  const wheel = built.stdout.trim().split(/\r?\n/).pop();
  await step('pip install', { file: venvPy, args: ['-I', '-m', 'pip', 'install', '--no-index', '--no-deps', '--force-reinstall', wheel] });
  if (!isFile(exe)) throw new Error(`stub installed but ${exe} is missing`);
  fs.writeFileSync(stampFile, hash);
  return { binDir, exe };
}

/** Reads the stub's JSONL log: one argv array per call. Missing file = no calls. */
export function readStubLog(p) {
  if (!isFile(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).argv);
}

// ------------------------------------------------------------------ results

/** Counter with the summary line every suite prints last: RESULT <pass> passed, <fail> failed, <skip> skipped. */
export function createResults() {
  const counts = { passed: 0, failed: 0, skipped: 0 };
  return {
    counts,
    check(name, ok, detail = '') {
      if (ok) counts.passed++;
      else counts.failed++;
      console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
      return !!ok;
    },
    skip(name, reason = '') {
      counts.skipped++;
      console.log(`SKIP ${name}${reason ? ' (' + reason + ')' : ''}`);
    },
    info(text) {
      console.log('     ' + text);
    },
    /** Prints the RESULT line and sets the exit code (1 when anything failed). */
    finish() {
      console.log(`RESULT ${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped`);
      process.exitCode = counts.failed ? 1 : 0;
      return counts;
    },
  };
}

/** Usage check: prints usage and exits 2 when fewer than `n` positional arguments were given. */
export function requireArgs(n, usage, argv = process.argv.slice(2)) {
  const pos = argv.filter((a) => !a.startsWith('--'));
  if (pos.length < n) {
    console.error('usage: ' + usage);
    process.exit(2);
  }
  return pos;
}
