// Live GUI checks in headless Chrome against the real Hub API. Few requests, sequential by the page's own queue.
// usage: node gui-live.mjs <html file> <workdir> <baseRepoIdForDerivedSearch>
import { launch } from './cdp.mjs';
import { join, resolve } from 'node:path';
import { createResults, ensureDir, fileUrl, requireArgs } from './lib.mjs';

const [targetArg, workArg, baseId] = requireArgs(3, 'node tests/gui-live.mjs <html file> <workdir> <base repo id, e.g. Qwen/Qwen3-8B>');
const target = resolve(targetArg);
const work = ensureDir(resolve(workArg));
const pageUrl = fileUrl(target);
const R = createResults();
const { check } = R;

const b = await launch({ profileDir: join(work, 'chrome-profile-live') });
try {
  await b.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await b.goto(pageUrl);
  const ev = (s) => b.eval(s);
  const hf = () => b.requests.filter((r) => /^https:\/\/huggingface\.co\//.test(r.url));
  const other = () => b.requests.filter((r) => /^https?:/.test(r.url) && !/^https:\/\/huggingface\.co\//.test(r.url));
  const rowsSel = '#gridBody tr[data-id]:not(.detailrow)';
  const until = async (expr, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(expr)) return true; await b.wait(250); } return false; };
  check('no request before any click', hf().length === 0 && other().length === 0);

  // 1) file list for a truncated row (or the first row)
  const tid = await ev("(() => { const s = window.HF_ATRISK_SNAPSHOT.rows; const r = s.find(x => x.filesTruncated) || s[0]; return r.id; })()");
  await ev(`document.getElementById('q').value = ${JSON.stringify(tid)}; document.getElementById('q').dispatchEvent(new Event('input', {bubbles:true}))`);
  await b.wait(600);
  await ev(`document.querySelector(${JSON.stringify(rowsSel + ' [data-act="expand"]')}).click()`);
  const before = await ev("document.querySelectorAll('#gridBody tr.detailrow input[data-act=\"pick\"]').length");
  const hadBtn = await ev("(() => { const x = document.querySelector('#gridBody tr.detailrow [data-act=\"files\"]'); if (!x) return false; x.click(); return true; })()");
  check('file-list button present for ' + tid, hadBtn);
  await until(`document.querySelectorAll('#gridBody tr.detailrow input[data-act="pick"]').length !== ${before} || !document.querySelector('#gridBody tr.detailrow [data-act="files"]')`);
  await b.wait(500);
  const after = await ev("document.querySelectorAll('#gridBody tr.detailrow input[data-act=\"pick\"]').length");
  check('file list loaded live', hf().length === 1 && after >= before && after > 0, `files ${before} -> ${after}, url=${hf()[0]?.url}`);
  console.log('rateInfo:', await ev("document.getElementById('rateInfo').textContent"));
  await ev("document.getElementById('resetFilters').click()");

  // 2) derived search
  await ev("document.getElementById('liveBox').open = true");
  await ev(`document.getElementById('liveQ').value = ${JSON.stringify(baseId)}`);
  const nBefore = await ev('document.querySelectorAll(".badge.live").length');
  await ev("document.getElementById('liveGo').click()");
  await until("!document.getElementById('liveGo').disabled && document.getElementById('liveMsg').textContent.length > 0", 20000);
  await b.wait(400);
  console.log('liveMsg:', await ev("document.getElementById('liveMsg').textContent"));
  console.log('resultInfo:', (await ev("document.getElementById('resultInfo').textContent")).replace(/\s+/g, ' '));
  const liveRows = await ev("(() => { const out = []; for (const tr of document.querySelectorAll('#gridBody tr[data-id]:not(.detailrow)')) { if (tr.querySelector('.badge.live')) out.push(tr.dataset.id + ' | ' + tr.textContent.replace(/\\s+/g, ' ').slice(0, 150)); } return out.slice(0, 4); })()");
  console.log('live rows on page 1:', liveRows.length, '\n  ' + liveRows.join('\n  '));
  check('derived search made exactly one more request', hf().length === 2, hf()[1]?.url?.slice(0, 220));
  check('search URL uses base_model filter and expand[]', !!hf()[1] && decodeURIComponent(hf()[1].url).includes(`filter=base_model:${baseId}`) && hf()[1].url.includes('expand'));

  // 3) status check on three selected rows
  await ev(`(() => { for (let i = 0; i < 3; i++) { const c = [...document.querySelectorAll(${JSON.stringify(rowsSel + ' input[data-act="sel"]')})].find(c => !c.checked); if (c) c.click(); } })()`);
  await b.wait(200);
  console.log('selection:', await ev("document.getElementById('selCount').textContent"));
  const t0 = Date.now();
  await ev("document.getElementById('bStatus').click()");
  await until("document.getElementById('progress').hidden === true && !document.getElementById('bStatus').disabled", 30000);
  await b.wait(500);
  const statusReqs = hf().slice(2);
  check('status check: one request per selected row', statusReqs.length === 3, statusReqs.map((r) => r.url.replace('https://huggingface.co', '')).join(' '));
  const statuses = await ev(`[...document.querySelectorAll(${JSON.stringify(rowsSel)})].filter(tr => tr.querySelector('input[data-act="sel"]').checked).map(tr => tr.dataset.id + ' => ' + tr.lastElementChild.textContent.trim())`);
  console.log('statuses:\n  ' + statuses.join('\n  '));
  check('status labels filled', statuses.length === 3 && statuses.every((s) => !/=> (–|-)?$/.test(s)));
  console.log(`status batch took ${Date.now() - t0} ms for 3 requests`);

  // discipline
  const all = hf();
  check('no Authorization header on any request', all.every((r) => !Object.keys(r.headers).some((k) => k.toLowerCase() === 'authorization')));
  check('only huggingface.co was contacted', other().length === 0, other().map((r) => r.url).join(' ').slice(0, 200));
  console.log('total live requests:', all.length);
  check('no JS exceptions', b.exceptions.length === 0, b.exceptions.join(' | ').slice(0, 300));
  const errs = b.consoleLog.filter((c) => /error/.test(c.type));
  check('no console errors', errs.length === 0, errs.map((e) => e.text).join(' | ').slice(0, 300));
  await ev("window.scrollTo(0, 0)");
  await b.screenshot(join(work, 'shot-live.png'));
} catch (e) {
  check('live test ran to the end', false, e.stack || String(e));
} finally {
  await b.close();
}
R.finish();
