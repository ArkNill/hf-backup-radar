// Offline GUI checks in a real (headless) Chrome: render, filters, sort, expand, select, exports, persistence.
// No button that triggers a network call is pressed here.
// usage: node gui-test.mjs <dir containing index.html + snapshot.js | single html> <workdir>
import { launch } from './cdp.mjs';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

const target = resolve(process.argv[2]);
const work = resolve(process.argv[3]);
const pageUrl = 'file://' + (statSync(target).isDirectory() ? join(target, 'index.html') : target);
const dl = join(work, 'downloads');
rmSync(dl, { recursive: true, force: true }); mkdirSync(dl, { recursive: true });

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`); };

const b = await launch({ profileDir: join(work, 'chrome-profile') });
try {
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
  check('whole-repo command pins revision', !!cmdBefore && /^hf download \S+ --revision [0-9a-f]{40} --local-dir "\.\/hf-backup\/[^"]+"/m.test(cmdBefore) && /^hf cache verify \S+ --revision [0-9a-f]{40} --local-dir "/m.test(cmdBefore));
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
  check('clipboard received the commands', clip === outCmd || clip.trim() === outCmd.trim(), clip.slice(0, 80));
  await click('#bMd');
  await b.wait(300);
  const outMd = await ev("document.getElementById('outText').value");
  console.log('markdown:\n' + outMd.split('\n').slice(0, 3).join('\n'));
  check('markdown list has 3 linked items', outMd.split('\n').filter((l) => /^- \[[^\]]+\]\(https:\/\/huggingface\.co\/[^)]+\) — /.test(l)).length === 3);

  await click('#bSh'); await b.wait(800);
  await click('#bManifest'); await b.wait(800);
  const files = readdirSync(dl);
  console.log('downloads:', files.join(', '));
  const sh = files.find((f) => f.endsWith('.sh'));
  const mf = files.find((f) => f.endsWith('.json'));
  check('backup.sh downloaded', !!sh);
  if (sh) {
    let syntaxOk = true; try { execFileSync('bash', ['-n', join(dl, sh)]); } catch { syntaxOk = false; }
    check('backup.sh passes bash -n', syntaxOk);
    console.log('backup.sh head:\n' + readFileSync(join(dl, sh), 'utf8').split('\n').slice(0, 14).join('\n'));
  }
  check('manifest.json downloaded', !!mf);
  if (mf) {
    const m = JSON.parse(readFileSync(join(dl, mf), 'utf8'));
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
} finally {
  await b.close();
}
console.log(`RESULT ${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
