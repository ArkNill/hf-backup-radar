// Minimal Chrome DevTools Protocol driver for headless verification (Node >= 22: global WebSocket + fetch).
// Uses its own throwaway profile directory; never touches the user's browser profile. Works with Chrome,
// Chromium and Edge on Windows, macOS and Linux (see findBrowser in lib.mjs; CHROME_PATH overrides).
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUSY_CODES, ensureDir, findBrowser, killTree, rmRetry, sleep } from './lib.mjs';

const wait = sleep;

// Browsers still alive when Node exits (an uncaught error between launch and close) are killed synchronously.
const live = new Set();
process.on('exit', () => {
  for (const child of live) killTree(child.pid);
});

const exited = (child) => child.exitCode !== null || child.signalCode !== null;

function waitExit(child, ms) {
  if (exited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, ms);
    const onExit = () => {
      clearTimeout(t);
      resolve(true);
    };
    child.once('exit', onExit);
  });
}

/** Stops the browser: forced kill of the whole tree when it has not exited, then removes the profile. */
async function shutdown(child, profileDir) {
  if (!(await waitExit(child, 5000))) {
    killTree(child.pid);
    await waitExit(child, 5000);
  }
  live.delete(child);
  await rmRetry(profileDir);
}

/**
 * Starts a headless browser and connects to its first page.
 * Options: profileDir (required, recreated), width, height, browserPath (default: findBrowser()),
 * startTimeoutMs, and _connectPort (failure-path tests only: connect to this port instead of the real one).
 */
export async function launch({ profileDir, width = 1440, height = 1000, browserPath, startTimeoutMs = 30000, _connectPort } = {}) {
  if (!profileDir) throw new Error('launch: profileDir is required');
  const exe = browserPath ?? findBrowser();
  if (!exe) throw new Error('no Chrome, Chromium or Edge found; set CHROME_PATH to the browser executable');
  await rmRetry(profileDir);
  ensureDir(profileDir);

  const child = spawn(exe, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-sync',
    `--user-data-dir=${profileDir}`, '--remote-debugging-port=0', `--window-size=${width},${height}`,
    '--allow-file-access-from-files', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  live.add(child);
  let spawnError = null;
  let stderrTail = '';
  child.on('error', (e) => {
    spawnError = e;
  });
  // stderr must be drained or a chatty browser blocks on a full pipe; only the tail is kept for messages.
  child.stderr.on('data', (d) => {
    stderrTail = (stderrTail + d.toString('utf8')).slice(-2000);
  });
  const died = () => {
    if (spawnError) return `could not start ${exe}: ${spawnError.message}`;
    if (exited(child)) return `browser exited early (code ${child.exitCode}, signal ${child.signalCode}): ${stderrTail.trim().slice(-400)}`;
    return null;
  };

  let ws = null;
  try {
    const portFile = join(profileDir, 'DevToolsActivePort');
    let port = null;
    const t0 = Date.now();
    while (!port) {
      const why = died();
      if (why) throw new Error(why);
      if (Date.now() - t0 > startTimeoutMs) throw new Error(`browser did not expose a devtools port within ${startTimeoutMs} ms`);
      await wait(100);
      // The browser may still be writing the file: on Windows a read at that moment fails with EBUSY.
      // An unreadable or half-written file just means "not ready yet"; the loop tries again.
      try {
        if (existsSync(portFile)) port = Number(readFileSync(portFile, 'utf8').split('\n')[0]) || null;
      } catch (e) {
        if (!BUSY_CODES.has(e.code) && e.code !== 'ENOENT') throw e;
      }
    }
    const connectPort = _connectPort ?? port;
    let target = null;
    let lastErr = null;
    // Time-bounded rather than counted: on Windows a refused localhost connect alone takes about a second.
    const t1 = Date.now();
    while (!target && Date.now() - t1 < 8000) {
      const why = died();
      if (why) throw new Error(why);
      try {
        const list = await (await fetch(`http://127.0.0.1:${connectPort}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
        target = list.find((t) => t.type === 'page');
      } catch (e) {
        lastErr = e;
      }
      if (!target) await wait(100);
    }
    if (!target) throw new Error(`no page target on port ${connectPort}${lastErr ? ': ' + (lastErr.cause?.code || lastErr.message) : ''}`);
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('devtools websocket did not open')), 10000);
      ws.onopen = () => {
        clearTimeout(t);
        res();
      };
      ws.onerror = (e) => {
        clearTimeout(t);
        rej(new Error('devtools websocket error: ' + (e.message || 'unknown')));
      };
    });
  } catch (e) {
    try {
      ws?.close();
    } catch {}
    killTree(child.pid);
    await shutdown(child, profileDir);
    throw e;
  }

  let seq = 0;
  const pending = new Map();
  const listeners = new Map();
  const consoleLog = [];
  const exceptions = [];
  const requests = [];
  const downloads = new Map(); // guid -> { guid, url, suggestedFilename, state, filePath }
  const finished = []; // completed or canceled downloads not yet handed out by waitForDownload
  const downloadWaiters = [];
  const settleDownloads = () => {
    while (finished.length && downloadWaiters.length) downloadWaiters.shift()(finished.shift());
  };

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
      return;
    }
    const p = msg.params;
    if (msg.method === 'Runtime.consoleAPICalled') consoleLog.push({ type: p.type, text: p.args.map((a) => a.value ?? a.description ?? '').join(' ') });
    if (msg.method === 'Runtime.exceptionThrown') exceptions.push(p.exceptionDetails.exception?.description ?? p.exceptionDetails.text);
    if (msg.method === 'Log.entryAdded' && ['error', 'warning'].includes(p.entry.level)) consoleLog.push({ type: 'log-' + p.entry.level, text: p.entry.text + ' ' + (p.entry.url ?? '') });
    if (msg.method === 'Network.requestWillBeSent') requests.push({ url: p.request.url, method: p.request.method, headers: p.request.headers });
    if (msg.method === 'Browser.downloadWillBegin') {
      downloads.set(p.guid, { guid: p.guid, url: p.url, suggestedFilename: p.suggestedFilename, state: 'inProgress', filePath: null });
    }
    if (msg.method === 'Browser.downloadProgress' && (p.state === 'completed' || p.state === 'canceled')) {
      const d = downloads.get(p.guid) ?? { guid: p.guid, url: null, suggestedFilename: null };
      d.state = p.state;
      d.filePath = p.filePath ?? null;
      downloads.set(p.guid, d);
      finished.push(d);
      settleDownloads();
    }
    for (const fn of listeners.get(msg.method) ?? []) fn(p);
  };
  ws.onclose = () => {
    for (const { reject } of pending.values()) reject(new Error('devtools connection closed'));
    pending.clear();
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) {
      reject(new Error(`devtools connection is not open (${method})`));
      return;
    }
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  /** Next event `method`; `.cancel()` drops the listener and its timer (a pending timer keeps Node alive). */
  const once = (method, timeoutMs = 15000) => {
    let t;
    let fn;
    const drop = () => {
      clearTimeout(t);
      listeners.set(method, (listeners.get(method) ?? []).filter((f) => f !== fn));
    };
    const promise = new Promise((resolve, reject) => {
      t = setTimeout(() => {
        drop();
        reject(new Error('timeout waiting for ' + method));
      }, timeoutMs);
      fn = (p) => {
        drop();
        resolve(p);
      };
      listeners.set(method, [...(listeners.get(method) ?? []), fn]);
    });
    promise.cancel = drop;
    return promise;
  };

  let closed = false;
  const api = {
    consoleLog, exceptions, requests, send, wait,
    pid: child.pid,
    profileDir,
    executable: exe,
    async goto(url, { timeoutMs = 15000 } = {}) {
      const loaded = once('Page.loadEventFired', timeoutMs);
      loaded.catch(() => {});
      let r;
      try {
        r = await send('Page.navigate', { url });
      } catch (e) {
        loaded.cancel();
        throw e;
      }
      if (r.errorText) {
        loaded.cancel();
        throw new Error(`navigation to ${url} failed: ${r.errorText}`);
      }
      await loaded;
      await wait(300);
    },
    async eval(expression) {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (r.exceptionDetails) throw new Error('eval failed: ' + (r.exceptionDetails.exception?.description ?? r.exceptionDetails.text));
      return r.result.value;
    },
    async screenshot(path, { fullPage = false } = {}) {
      const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: fullPage });
      writeFileSync(path, Buffer.from(r.data, 'base64'));
      return path;
    },
    async setViewport(w, h) { await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }); },
    async setDark(dark) { await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }] }); },
    /**
     * Next finished download not handed out yet (so a download that completed before this call is not lost).
     * Requires Browser.setDownloadBehavior with eventsEnabled: true. Rejects on cancel or timeout.
     */
    waitForDownload({ timeoutMs = 20000 } = {}) {
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => {
          const i = downloadWaiters.indexOf(take);
          if (i >= 0) downloadWaiters.splice(i, 1);
          // A download that began but never finished usually means the browser is holding it behind a
          // dangerous-file prompt (script extensions on Windows); name it so the failure is diagnosable.
          const stuck = [...downloads.values()].filter((d) => d.state === 'inProgress').map((d) => d.suggestedFilename || d.guid);
          reject(new Error(`no download finished within ${timeoutMs} ms` + (stuck.length ? `; still in progress: ${stuck.join(', ')}` : '; none began')));
        }, timeoutMs);
        const take = (d) => {
          clearTimeout(t);
          if (d.state === 'completed') resolve(d);
          else reject(new Error(`download ${d.suggestedFilename ?? d.guid} was ${d.state}`));
        };
        downloadWaiters.push(take);
        settleDownloads();
      });
    },
    /** Browser.close, then a forced tree kill if the process is still there; finally the profile is removed. */
    async close() {
      if (closed) return;
      closed = true;
      try {
        await Promise.race([send('Browser.close'), wait(3000)]);
      } catch {}
      try {
        ws.close();
      } catch {}
      await shutdown(child, profileDir);
    },
  };

  // Setup failures after the connection still must not leave the browser behind.
  try {
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Log.enable');
    await send('Network.enable');
    // Grant clipboard so "copy" buttons can be exercised.
    await send('Browser.grantPermissions', { permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] }).catch(() => {});
  } catch (e) {
    await api.close();
    throw e;
  }
  return api;
}
