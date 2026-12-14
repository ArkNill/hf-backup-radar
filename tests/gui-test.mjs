// Offline GUI checks in a real (headless) Chrome or Edge: render, filters, sort, expand, select, exports,
// persistence, plus the browser lifecycle on failure paths. No button that triggers a network call is pressed.
// usage: node gui-test.mjs <dir containing index.html + snapshot.js | single html> <workdir>
import { launch } from './cdp.mjs';
import { statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  IS_WIN, PS_PARSE_COMMAND, bashFileArgs, createResults, ensureDir, fileUrl, findShells, pidsWithArg, requireArgs,
  rmRetry, run, sleep,
  readFileRetry,
} from './lib.mjs';

const [targetArg, workArg] = requireArgs(2, 'node tests/gui-test.mjs <index dir | single html> <workdir>');
const target = resolve(targetArg);
const work = ensureDir(resolve(workArg));
const pageUrl = fileUrl(statSync(target).isDirectory() ? join(target, 'index.html') : target);
const dl = join(work, 'downloads');
await rmRetry(dl);
ensureDir(dl);

const R = createResults();
const { check } = R;
const { shells } = findShells();
const shellExe = (name) => shells.find((s) => s.name === name)?.exe ?? null;

// ---------------------------------------------------------------- lifecycle: failures leave no browser behind
async function leftovers(profileDir) {
  // Helpers can take a moment to notice that the main process is gone.
  for (let i = 0; i < 20; i++) {
    const pids = pidsWithArg(profileDir);
    if (pids === null || pids.length === 0) return pids;
    await sleep(250);
  }
  return pidsWithArg(profileDir);
}

{
  const prof = join(work, 'chrome-profile-badport');
  let threw = null;
  try {
    const b = await launch({ profileDir: prof, _connectPort: 9 });
    await b.close();
  } catch (e) {
    threw = e;
  }
  check('launch fails cleanly when the devtools port is wrong', !!threw, threw ? threw.message.slice(0, 120) : 'no error');
  const left = await leftovers(prof);
  if (left === null) R.skip('no browser process after failed launch', 'cannot list processes here');
  else check('no browser process after failed launch', left.length === 0, `pids=${left.join(',')}`);
}
{
  const prof = join(work, 'chrome-profile-missing');
  const b = await launch({ profileDir: prof });
  let threw = null;
  try {
    await b.goto(fileUrl(join(work, 'does-not-exist.html')));
  } catch (e) {
    threw = e;
  } finally {
    await b.close();
  }
  check('navigation to a missing page throws', !!threw, threw ? threw.message.slice(0, 120) : 'no error');
  const left = await leftovers(prof);
  if (left === null) R.skip('no browser process after close', 'cannot list processes here');
  else check('no browser process after close', left.length === 0, `pids=${left.join(',')}`);
  let profileGone = false;
  try {
    statSync(prof);
  } catch {
    profileGone = true;
  }
  check('profile directory removed after close', profileGone);
}

// ---------------------------------------------------------------- script file checks
async function checkShellScript(file) {
  const buf = await readFileRetry(file);
  const text = buf.toString('utf8');
  check('backup.sh has no BOM', !(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf));
  check('backup.sh uses LF line ends', !text.includes('\r'));
  const bash = shellExe('bash');
  if (!bash) {
    R.skip('backup.sh passes bash -n', 'bash not found');
  } else {
    // Syntax check only (-n): the script itself must never run here, it would call the real hf.
    const inv = bashFileArgs(bash, file);
    inv.args.splice(inv.args.length - 1, 0, '-n');
    const n = await run(inv, { timeoutMs: 60000 });
    check('backup.sh passes bash -n', n.code === 0, (n.stderr || '').trim().slice(0, 300));
  }
  console.log('backup.sh head:\n' + text.split('\n').slice(0, 14).join('\n'));
}

async function checkPowerShellScript(file) {
  const buf = await readFileRetry(file);
  check('backup.ps1 starts with a UTF-8 BOM', buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, buf.subarray(0, 3).toString('hex'));
  const text = buf.toString('utf8');
  const lf = (text.match(/\n/g) || []).length;
  const crlf = (text.match(/\r\n/g) || []).length;
  check('backup.ps1 uses CRLF line ends only', lf > 0 && lf === crlf, `lf=${lf} crlf=${crlf}`);
  let parsed = 0;
  for (const name of ['powershell', 'pwsh']) {
    const exe = shellExe(name);
    if (!exe) continue;
    parsed++;
    const r = await run({ file: exe, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', PS_PARSE_COMMAND], options: {} }, {
      env: { ...process.env, HF_PS_PARSE_FILE: file }, timeoutMs: 120000,
    });
    check(`backup.ps1 parses without errors in ${name}`, r.code === 0, (r.stdout + r.stderr).trim().slice(0, 400));
  }
  // PowerShell is only an expected shell on Windows (same rule as shell-args); elsewhere its absence is not a SKIP.
  if (!parsed && IS_WIN) R.skip('backup.ps1 parses without errors', 'neither powershell nor pwsh found');
  else if (!parsed) R.info('backup.ps1 parse check not run: no pwsh on this machine');
  console.log('backup.ps1 head:\n' + text.split(/\r?\n/).slice(0, 14).join('\n'));
}

async function checkScriptFile(d) {
  const name = d.suggestedFilename || basename(d.filePath || '');
  const file = d.filePath || join(dl, name);
  if (name.endsWith('.ps1')) await checkPowerShellScript(file);
  else if (name.endsWith('.sh')) await checkShellScript(file);
  else check('script download has a known extension', false, name);
  return name;
}

// ---------------------------------------------------------------- the page
const b = await launch({ profileDir: join(work, 'chrome-profile') });
try {
  console.log('browser:', b.executable);
  await b.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dl, eventsEnabled: true });
  await b.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await b.goto(pageUrl);
  const ev = (s) => b.eval(s);
  const rowsSel = "#gridBody tr[data-id]:not(.detailrow)";
  const visibleIds = () => ev(`[...document.querySelectorAll(${JSON.stringify(rowsSel)})].map(tr => tr.dataset.id)`);
  const setInput = (id, v) => ev(`(() => { const e = document.getElementById(${JSON.stringify(id)}); e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event('input', {bubbles:true})); e.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  const click = (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; e.click(); return true; })()`);

  const total = await ev('window.HF_ATRISK_SNAPSHOT ? window.HF_ATRISK_SNAPSHOT.rows.length : -1');
  check('snapshot present', total > 0, `rows=${total}`);
  const pageSize = Math.min(total, 100);
  check('first page rendered', (await visibleIds()).length === pageSize, `visible=${(await visibleIds()).length}`);
  check('no JS exceptions on load', b.exceptions.length === 0, b.exceptions.join(' | ').slice(0, 300));
  const errs = b.consoleLog.filter((c) => /error/.test(c.type));
  check('no console errors on load', errs.length === 0, errs.map((e) => e.text).join(' | ').slice(0, 300));
  const net0 = b.requests.filter((r) => /^https?:/.test(r.url));
  check('zero network requests before any click', net0.length === 0, net0.map((r) => r.url).join(' ').slice(0, 300));
  console.log('snapMeta:', (await ev("document.getElementById('snapMeta').textContent")).replace(/\s+/g, ' ').slice(0, 260));
  console.log('billLine:', (await ev("document.getElementById('billLine').textContent")).replace(/\s+/g, ' ').slice(0, 260));
  check('seed list collapsed by default', (await ev("document.getElementById('seedBox').open")) === false, await ev("document.getElementById('seedCount').textContent"));
  await b.screenshot(join(work, 'shot-top.png'));

  // --- filters
  const expectHigh = await ev("window.HF_ATRISK_SNAPSHOT.rows.filter(r => r.risk === 'high').length");
  await click('button.chip[data-facet="risk"][data-value="high"]');
  let ids = await visibleIds();
  check('risk=high chip filters rows', ids.length === Math.min(expectHigh, 100), `visible=${ids.length} expected=${expectHigh}`);
  console.log('resultInfo:', (await ev("document.getElementById('resultInfo').textContent")).replace(/\s+/g, ' '));
  await click('#resetFilters');
  check('reset restores all rows', (await visibleIds()).length === pageSize);

  await setInput('q', 'gguf'); await b.wait(500);
  const expectQ = await ev("window.HF_ATRISK_SNAPSHOT.rows.filter(r => [r.id, r.root, r.license, r.author].some(v => typeof v === 'string' && v.toLowerCase().includes('gguf'))).length");
  ids = await visibleIds();
  check('text search narrows rows', ids.length === Math.min(expectQ, 100), `visible=${ids.length} expected=${expectQ}`);
  await click('#resetFilters');

  const thr = 30;
  await setInput('minParams', String(thr));
  const expKnown = await ev(`window.HF_ATRISK_SNAPSHOT.rows.filter(r => typeof r.params === 'number' && r.params >= ${thr}e9).length`);
  const expUnknown = await ev("window.HF_ATRISK_SNAPSHOT.rows.filter(r => r.params == null).length");
  ids = await visibleIds();
  check('threshold keeps >= N B plus unknown', ids.length === Math.min(expKnown + expUnknown, 100), `visible=${ids.length} expected=${expKnown}+${expUnknown}`);
  await click('#incUnknown');
  ids = await visibleIds();
  check('threshold without unknown', ids.length === Math.min(expKnown, 100), `visible=${ids.length} expected=${expKnown}`);
  await click('#resetFilters');

  // --- sort by size (two clicks: both directions must be monotonic)
  for (const round of [1, 2]) {
    await click('button.sort[data-sort="size"]');
    const sizes = await ev(`[...document.querySelectorAll(${JSON.stringify(rowsSel)})].map(tr => { const r = window.HF_ATRISK_SNAPSHOT.rows.find(x => x.id === tr.dataset.id); return r ? r.sizeBytes : null; }).filter(v => v != null)`);
    const asc = sizes.every((v, i) => i === 0 || sizes[i - 1] <= v);
    const desc = sizes.every((v, i) => i === 0 || sizes[i - 1] >= v);
    check(`sort by size round ${round} is monotonic`, asc || desc, `${asc ? 'asc' : desc ? 'desc' : 'unsorted'} n=${sizes.length}`);
  }
  await click('button.sort[data-sort="downloads"]');

  // --- expand + pick + commands
  const firstId = (await visibleIds())[0];
  await click(`${rowsSel} [data-act="expand"]`);
  const detail = await ev("(() => { const d = document.querySelector('#gridBody tr.detailrow'); return d ? d.textContent.replace(/\\s+/g, ' ').slice(0, 700) : null; })()");
  check('row expands', !!detail, (detail || '').slice(0, 200));
  const cmdBefore = await ev("(() => { const d = document.querySelector('#gridBody tr.detailrow pre.cmd'); return d ? d.textContent : null; })()");
  console.log('row command (whole repo):\n' + cmdBefore);
  // The sha may be bare (older pages) or double-quoted (current pages, so PowerShell never reads it as a number).
  check('whole-repo command pins revision', !!cmdBefore && /^hf download \S+ --revision ("?)[0-9a-f]{40}\1 --local-dir "\.\/hf-backup\/[^"]+"/m.test(cmdBefore) && /^hf cache verify \S+ --revision ("?)[0-9a-f]{40}\1 --local-dir "/m.test(cmdBefore));
  const picked = await ev("(() => { const c = document.querySelector('#gridBody tr.detailrow input[data-act=\"pick\"]'); if (!c) return null; c.click(); return c.dataset.path; })()");
  const cmdAfter = await ev("(() => { const d = document.querySelector('#gridBody tr.detailrow pre.cmd'); return d ? d.textContent : null; })()");
  console.log('picked file:', picked, '\nrow command (picked):\n' + cmdAfter);
  check('picking a file switches to --include form', !!picked && !!cmdAfter && cmdAfter.includes(`--include "${picked}" --include "README.md" --include "LICENSE*" --include "*.json"`));
  check('picking a file selects the row', (await ev("document.getElementById('selCount').textContent")).includes('1'), await ev("document.getElementById('selCount').textContent"));

  // --- select two more rows
  await ev(`(() => { const boxes = [...document.querySelectorAll(${JSON.stringify(rowsSel + ' input[data-act="sel"]')})].filter(c => !c.checked).slice(0, 2); for (const c of boxes) c.click(); })()`);
  // re-query after each render: click sequentially
  await ev(`(() => { const c = [...document.querySelectorAll(${JSON.stringify(rowsSel + ' input[data-act="sel"]')})].find(c => !c.checked); if (c) c.click(); })()`);
  const selText = await ev("document.getElementById('selCount').textContent + ' | ' + document.getElementById('selSize').textContent");
  console.log('selection bar:', selText);
  const selN = Number((selText.match(/(\d+)/) || [])[1]);
  check('three rows selected', selN === 3, selText);

  // --- exports
  await click('#bCopy');
  await b.wait(300);
  const outCmd = await ev("document.getElementById('outText').value");
  const clip = await ev("navigator.clipboard.readText().catch(e => 'CLIPBOARD-ERR ' + e.message)");
  const cmdLines = outCmd.split('\n').filter((l) => l.trim());
  check('copy commands: download+verify per row', cmdLines.filter((l) => l.startsWith('hf download ')).length === 3 && cmdLines.filter((l) => l.startsWith('hf cache verify ')).length === 3, `lines=${cmdLines.length}`);
  // Windows hands clipboard text back with CRLF line endings; the page writes LF.
  const lf = (t) => String(t).replace(/\r\n/g, '\n').trim();
  check('clipboard received the commands', lf(clip) === lf(outCmd), JSON.stringify({ got: String(clip).length, want: outCmd.length, crlf: /\r\n/.test(String(clip)), head: String(clip).slice(0, 60) }));
  await click('#bMd');
  await b.wait(300);
  const outMd = await ev("document.getElementById('outText').value");
  console.log('markdown:\n' + outMd.split('\n').slice(0, 3).join('\n'));
  check('markdown list has 3 linked items', outMd.split('\n').filter((l) => /^- \[[^\]]+\]\(https:\/\/huggingface\.co\/[^)]+\) — /.test(l)).length === 3);

  // Script export: one file per shell when the page offers a shell switch (#shellSel), else the old backup.sh.
  const scriptBtn = (await ev("document.getElementById('bScript') ? '#bScript' : document.getElementById('bSh') ? '#bSh' : null"));
  const choices = await ev(`(() => {
    const el = document.getElementById('shellSel');
    if (!el) return null;
    if (el.tagName === 'SELECT') return [...el.options].map(o => o.value);
    return [...el.querySelectorAll('input[type=radio], button, [data-shell]')].map(x => x.dataset.shell || x.value).filter(Boolean);
  })()`);
  const chooseShell = (v) => ev(`(() => {
    const el = document.getElementById('shellSel'); const v = ${JSON.stringify(v)};
    if (el.tagName === 'SELECT') { el.value = v; el.dispatchEvent(new Event('input', {bubbles:true})); el.dispatchEvent(new Event('change', {bubbles:true})); return el.value === v; }
    const x = [...el.querySelectorAll('input[type=radio], button, [data-shell]')].find(x => (x.dataset.shell || x.value) === v);
    if (!x) return false; x.click(); return true;
  })()`);
  check('script export button present', !!scriptBtn);
  const scriptNames = [];
  const exportScript = async (label) => {
    await click(scriptBtn);
    try {
      const d = await b.waitForDownload();
      check(`script downloaded (${label})`, true, d.suggestedFilename);
      scriptNames.push(await checkScriptFile(d));
    } catch (e) {
      check(`script downloaded (${label})`, false, e.message);
    }
  };
  if (scriptBtn && choices === null) {
    R.skip('shell switch exercises every shell', '#shellSel not on this page');
    await exportScript('default');
  } else if (scriptBtn) {
    check('shell switch offers two shells', choices.length >= 2, JSON.stringify(choices));
    for (const v of choices) {
      check(`shell switch selects ${v}`, await chooseShell(v));
      await exportScript(v);
    }
    check('shell switch yields backup.ps1 and backup.sh', scriptNames.some((n) => n.endsWith('.ps1')) && scriptNames.some((n) => n.endsWith('.sh')), scriptNames.join(', '));
  }
  await click('#bManifest');
  const mfDl = await b.waitForDownload().catch((e) => ({ error: e }));
  check('manifest.json downloaded', !mfDl.error && /\.json$/.test(mfDl.suggestedFilename || ''), mfDl.error ? mfDl.error.message : mfDl.suggestedFilename);
  if (!mfDl.error) {
    const m = JSON.parse(await readFileRetry(mfDl.filePath || join(dl, mfDl.suggestedFilename), 'utf8'));
    check('manifest schema + 3 items', m.schema === 'hf-atrisk-manifest/1' && Array.isArray(m.items) && m.items.length === 3, `schema=${m.schema} items=${m.items?.length}`);
    const withPick = m.items.find((i) => i.id === firstId);
    check('manifest carries the picked file', !!withPick && withPick.files.length === 1 && withPick.files[0].path === picked, JSON.stringify(withPick?.files?.[0] ?? null).slice(0, 160));
    console.log('manifest item sample:', JSON.stringify(m.items[1]).slice(0, 240));
  }

  // --- persistence across reload
  await b.goto(pageUrl);
  const selAfter = await ev("document.getElementById('selCount').textContent");
  check('selection survives reload', /3/.test(selAfter), selAfter);
  await b.screenshot(join(work, 'shot-selected.png'));
  await b.setDark(true); await b.wait(200);
  await b.screenshot(join(work, 'shot-dark.png'));
  await b.setDark(false);
  await click('#bClear');
  check('clear selection', /\b0\b/.test(await ev("document.getElementById('selCount').textContent")), await ev("document.getElementById('selCount').textContent"));

  const netEnd = b.requests.filter((r) => /^https?:/.test(r.url));
  check('still zero network requests after offline actions', netEnd.length === 0, netEnd.map((r) => r.url).join(' ').slice(0, 300));
  check('no JS exceptions overall', b.exceptions.length === 0, b.exceptions.join(' | ').slice(0, 400));
  const errs2 = b.consoleLog.filter((c) => /error/.test(c.type));
  check('no console errors overall', errs2.length === 0, errs2.map((e) => e.text).join(' | ').slice(0, 400));
} catch (e) {
  check('gui test ran to the end', false, e.stack || String(e));
} finally {
  await b.close();
}
if (IS_WIN) console.log('platform: windows');
R.finish();
