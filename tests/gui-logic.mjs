// Test harness for index.html: evaluates the <script id="hf-core"> block in a bare VM context
// (no DOM) and checks the pure functions against the sample fixture.
// Usage: node gui-logic.mjs <index.html> <snapshot.sample.js> <scratch-dir> [live-responses-dir]
// The scratch directory is created when missing. bash is used, when present, to run generated scripts with a fake hf.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';

const [htmlPath, fixturePath, scratch, respDir] = process.argv.slice(2);
if (!htmlPath || !fixturePath || !scratch) throw new Error('usage: node gui-logic.mjs <index.html> <snapshot.sample.js> <scratch-dir> [live-responses-dir]');
fs.mkdirSync(scratch, { recursive: true });
const html = fs.readFileSync(htmlPath, 'utf8');
const m = /<script id="hf-core">([\s\S]*?)<\/script>/.exec(html);
if (!m) throw new Error('hf-core script not found');
const ctx = vm.createContext({ console, setTimeout, clearTimeout, URL });
vm.runInContext(m[1], ctx, { filename: 'hf-core.js' });
const C = ctx.HFCore;

const fixCtx = vm.createContext({ window: {} });
vm.runInContext(fs.readFileSync(fixturePath, 'utf8'), fixCtx);
const snap = fixCtx.window.HF_ATRISK_SNAPSHOT;

let pass = 0;
let fail = 0;
const out = [];
function eq(name, got, want) {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  if (g === w) pass++;
  else {
    fail++;
    out.push('FAIL ' + name + '\n  got:  ' + g + '\n  want: ' + w);
  }
}
const ok = (name, cond) => eq(name, !!cond, true);

const rows = snap.rows.map(C.normalizeRow);
const byId = new Map(rows.map((r) => [r.id, r]));

// ---------- 1. formatting
eq('params 8.2B', C.fmtParams(8190735360), '8.2B');
eq('params 568M', C.fmtParams(568e6), '568M');
eq('params null', C.fmtParams(null), '\u2013');
eq('bytes 5.0 GB', C.fmtBytes(5.0e9), '5.0 GB');
eq('bytes 812 MB', C.fmtBytes(812e6), '812 MB');
eq('bytes no 1000 MB', C.fmtBytes(999.8e6), '1.0 GB');
eq('bytes null', C.fmtBytes(null), '\u2013');
eq('count 1.4M', C.fmtCount(1400000), '1.4M');
eq('count 210K', C.fmtCount(210466), '210K');
eq('count 16.9M', C.fmtCount(16903175), '16.9M');
eq('count small', C.fmtCount(3), '3');
eq('count null', C.fmtCount(null), '\u2013');
eq('label proto-safe', C.label('risk', '__proto__'), '__proto__');
eq('label relation', C.label('relation', 'quantized'), '양자화');

// ---------- 2. risk rule parity with fixture rows; stored risk is never trusted (item 10)
for (const r of snap.rows) eq('riskOf ' + r.id, C.normalizeRow(r).risk, r.risk);
eq('risk recomputed (tampered moderate -> high)', C.normalizeRow({ ...snap.rows[4], risk: 'moderate' }).risk, 'high');
eq('risk recomputed (tampered high on origin -> elevated)', C.normalizeRow({ ...snap.rows[0], signals: ['origin_seed', 'user_account', 'safeguard_removed'], risk: 'high' }).risk, 'elevated');
eq('risk recomputed (missing -> computed)', C.normalizeRow({ ...snap.rows[3], risk: undefined }).risk, 'elevated');

// ---------- 3. filter
const F = () => C.emptyFilter();
eq('filter none = 7', C.filterRows(rows, F(), new Set()).length, 7);
let f = F();
f.q = 'gguf qwen3-8b';
eq('filter text multi-term', C.filterRows(rows, f, new Set()).map((r) => r.id), ['Qwen/Qwen3-8B-GGUF', 'example-user/Example-Qwen3-8B-abliterated-GGUF']);
f = F();
f.q = 'MIT';
eq('filter text license', C.filterRows(rows, f, new Set()).map((r) => r.id), ['ai-sage/GigaChat4-37B-A4B-GGUF']);
f = F();
f.risk.add('high');
f.risk.add('elevated');
eq('filter risk chips', C.filterRows(rows, f, new Set()).length, 3);
f = F();
f.country.add('RU');
eq('filter country', C.filterRows(rows, f, new Set()).length, 1);
f = F();
f.formats.add('none');
eq('filter formats none', C.filterRows(rows, f, new Set()).map((r) => r.id), ['example-org/Example-qwen-pentest-lora']);
f = F();
f.minParamsB = 5;
eq('threshold 5B incl unknown', C.filterRows(rows, f, new Set()).length, 4); // 2x 8.2B + 2 null params
f.includeUnknownParams = false;
eq('threshold 5B excl unknown', C.filterRows(rows, f, new Set()).length, 2);
f = F();
f.minDownloads = 1000000;
eq('min downloads', C.filterRows(rows, f, new Set()).length, 3);
f = F();
f.selectedOnly = true;
eq('selected only', C.filterRows(rows, f, new Set(['Qwen/Qwen3-8B-GGUF'])).length, 1);
f = F();
f.tier.add('name-match');
f.authorType.add('unknown');
eq('tier+authorType', C.filterRows(rows, f, new Set()).length, 1);

// ---------- 4. sort
eq('default sort', C.sortRows(rows, 'risk', 'asc').map((r) => r.id), [
  'example-user/Example-Qwen3-8B-abliterated-GGUF', // high
  'bartowski/Qwen_Qwen3-4B-Instruct-2507-GGUF', // elevated 210K
  'example-org/Example-qwen-pentest-lora', // elevated 1.2K
  'Qwen/Qwen3-4B-Instruct-2507', // moderate 16.9M
  'unsloth/Qwen3-4B-Instruct-2507-GGUF',
  'Qwen/Qwen3-8B-GGUF',
  'ai-sage/GigaChat4-37B-A4B-GGUF',
]);
eq('sort size desc nulls last', C.sortRows(rows, 'size', 'desc').map((r) => r.sizeBytes), [67833126808, 61000000000, 36500000000, 23000000000, 8060000000, 5030000000, null]);
eq('sort size asc nulls last', C.sortRows(rows, 'size', 'asc').map((r) => r.sizeBytes).at(-1), null);
eq('sort params asc first', C.sortRows(rows, 'params', 'asc')[0].params, 4022468096);
eq('paginate', (() => { const p = C.paginate(Array.from({ length: 250 }, (_, i) => i), 9, 100); return [p.page, p.pages, p.slice.length]; })(), [2, 3, 50]);

// ---------- 5. commands (exact strings)
const g8 = byId.get('Qwen/Qwen3-8B-GGUF');
const uns = byId.get('unsloth/Qwen3-4B-Instruct-2507-GGUF');
const pFull = C.planExport([g8], () => [], './hf-backup/');
const pPick = C.planExport([g8], () => ['Qwen3-8B-Q4_K_M.gguf'], '');
const pNull = C.planExport([uns], () => [], undefined);
const SHA = '7c41481f57cb95916b40956ab2f0b139b296d974';
eq('cmd full download', pFull.items[0].cmds.download, `hf download Qwen/Qwen3-8B-GGUF --revision "${SHA}" --local-dir "./hf-backup/Qwen/Qwen3-8B-GGUF"`);
eq('cmd full verify', pFull.items[0].cmds.verify, `hf cache verify Qwen/Qwen3-8B-GGUF --revision "${SHA}" --local-dir "./hf-backup/Qwen/Qwen3-8B-GGUF"`);
eq('cmd pick download', pPick.items[0].cmds.download,
  `hf download Qwen/Qwen3-8B-GGUF --include "Qwen3-8B-Q4_K_M.gguf" --include "README.md" --include "LICENSE*" --include "*.json" --revision "${SHA}" --local-dir "./hf-backup/Qwen/Qwen3-8B-GGUF"`);
eq('cmd null-sha download', pNull.items[0].cmds.download, 'hf download unsloth/Qwen3-4B-Instruct-2507-GGUF --local-dir "./hf-backup/unsloth/Qwen3-4B-Instruct-2507-GGUF"');
eq('cmd null-sha verify', pNull.items[0].cmds.verify, 'hf cache verify unsloth/Qwen3-4B-Instruct-2507-GGUF --local-dir "./hf-backup/unsloth/Qwen3-4B-Instruct-2507-GGUF"');
eq('pick size', pPick.items[0].sizeBytes, 5027783488);
const all3 = C.planExport([g8, uns], (id) => (id === g8.id ? ['Qwen3-8B-Q4_K_M.gguf'] : []), './hf-backup');
eq('commandsText lines', C.commandsText(all3).split('\n').length, 5); // 4 lines + trailing newline
ok('commandsText no continuation', !/\\\n|`\n/.test(C.commandsText(all3)));
eq('dest with $ blocked', C.planExport([g8], () => [], '$HOME/x').destOk, false);
eq('dest with backslash normalised', C.planExport([g8], () => [], 'D:\\hf').items[0].cmds.verify.endsWith('--local-dir "D:/hf/Qwen/Qwen3-8B-GGUF"'), true);
eq('dest windows slash ok', C.planExport([g8], () => [], 'D:/hf').items[0].cmds.verify.endsWith('--local-dir "D:/hf/Qwen/Qwen3-8B-GGUF"'), true);
eq('unsafe pick blocked', C.planExport([g8], () => ['a"b.gguf'], '').skipped.length, 1);
eq('bad sha blocked', C.planExport([{ ...g8, sha: 'abc;rm -rf' }], () => [], '').skipped.length, 1);
fs.writeFileSync(path.join(scratch, 'cmd-samples.txt'), [pFull.items[0].cmds.download, pFull.items[0].cmds.verify, pPick.items[0].cmds.download, pNull.items[0].cmds.download, pNull.items[0].cmds.verify].join('\n') + '\n');

// ---------- 6. manifest / markdown / backup.sh
const meta = { createdAt: '2026-12-14T10:00:00.000Z', snapshotGeneratedAt: snap.generatedAt };
const man = C.buildManifest(all3, meta);
eq('manifest keys', Object.keys(man), ['schema', 'createdAt', 'snapshotGeneratedAt', 'dest', 'items']);
eq('manifest schema', man.schema, 'hf-atrisk-manifest/1');
eq('manifest item keys', Object.keys(man.items[0]), ['id', 'sha', 'license', 'root', 'relation', 'files', 'sizeBytes']);
eq('manifest picked files', man.items[0].files, [{ path: 'Qwen3-8B-Q4_K_M.gguf', size: 5027783488, sha256: null }]);
eq('manifest whole repo files', man.items[1].files, []);
eq('manifest whole size', man.items[1].sizeBytes, 67833126808);
const md = C.markdownList(all3);
eq('markdown line', md.split('\n')[0], '- [Qwen/Qwen3-8B-GGUF](https://huggingface.co/Qwen/Qwen3-8B-GGUF) \u2014 양자화 \u2190 Qwen/Qwen3-8B \u00b7 8.2B \u00b7 5.0 GB \u00b7 30일 963K');
const failRow = C.normalizeRow({ ...snap.rows[1], id: 'test/fail-me', sha: null });
const ghostRow = C.normalizeRow({ ...snap.rows[1], id: 'test/ghost-row', sha: null, files: [{ path: 'ghost Q4 (1).gguf', size: 9, sha256: null }] });
const shPlan = C.planExport([g8, failRow, ghostRow, uns], (id) => (id === g8.id ? ['Qwen3-8B-Q4_K_M.gguf'] : id === ghostRow.id ? ['ghost Q4 (1).gguf'] : []), './hf-backup');
const sh = C.backupScript(shPlan, { ...meta, snapshotGeneratedAt: '2026-12-14T09:10:00Z\nrm -rf ~' });
ok('sh shebang', sh.startsWith('#!/usr/bin/env bash\n'));
ok('sh set -u', sh.includes('\nset -u\n'));
ok('sh header count', sh.includes('# Items: 4 | Total size: '));
ok('sh comment injection dropped', sh.includes('# Snapshot generated at: unknown') && !sh.includes('rm -rf ~'));
fs.writeFileSync(path.join(scratch, 'backup.sh'), sh);
fs.writeFileSync(path.join(scratch, 'manifest.json'), JSON.stringify(man, null, 2));

// ---------- 7. untrusted ids (acceptance 3)
const evil = C.normalizeRow({ ...snap.rows[4], id: '<img src=x onerror=alert(1)>/x', root: '<script>alert(2)</script>' });
eq('evil id unsafe', C.isSafeId(evil.id), false);
const evilPlan = C.planExport([evil, g8], () => [], './hf-backup');
eq('evil skipped', evilPlan.skipped.map((s) => s.id), ['<img src=x onerror=alert(1)>/x']);
ok('evil not in commands', !C.commandsText(evilPlan).includes('<img'));
ok('evil not in markdown', !C.markdownList(evilPlan).includes('<'));
ok('evil not in manifest', !JSON.stringify(C.buildManifest(evilPlan, meta)).includes('<img'));
ok('evil not in backup.sh', !C.backupScript(evilPlan, meta).includes('<img'));
eq('evil url encoded', C.repoUrl(evil.id), 'https://huggingface.co/%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E/x');
for (const bad of ['../x', 'a/..', '-rf/x', 'a/b c', 'a/b;c', 'a/b"', 'a/$(x)', 'a/b`', 'a', 'a/b/c', './x']) eq('unsafe id ' + bad, C.isSafeId(bad), false);
for (const good of ['Qwen/Qwen3-8B', 'unsloth/Qwen3-4B-Instruct-2507-GGUF', 'a_b/c.d-e']) eq('safe id ' + good, C.isSafeId(good), true);
eq('https only', [C.isHttpsUrl('javascript:alert(1)'), C.isHttpsUrl('http://x'), C.isHttpsUrl('https://modelscope.cn/models/Qwen/X')], [false, false, true]);
eq('resolve url', C.resolveUrl('Qwen/Qwen3-8B-GGUF', null, 'sub dir/Q 4.gguf'), 'https://huggingface.co/Qwen/Qwen3-8B-GGUF/resolve/main/sub%20dir/Q%204.gguf?download=true');

// ---------- 8. live URL builders
const EXP = 'expand[]=author&expand[]=baseModels&expand[]=cardData&expand[]=createdAt&expand[]=disabled&expand[]=downloads&expand[]=downloadsAllTime&expand[]=gated&expand[]=gguf&expand[]=lastModified&expand[]=library_name&expand[]=likes&expand[]=pipeline_tag&expand[]=private&expand[]=safetensors&expand[]=sha&expand[]=tags';
eq('url derived', C.buildSearchUrl('derived', ' Qwen/Qwen3-8B ').url, 'https://huggingface.co/api/models?filter=base_model:Qwen/Qwen3-8B&sort=downloads&direction=-1&limit=50&' + EXP);
eq('url keyword', C.buildSearchUrl('keyword', 'qwen abliterated&x=1').url, 'https://huggingface.co/api/models?search=qwen%20abliterated%26x%3D1&sort=downloads&direction=-1&limit=50&' + EXP);
eq('url author', C.buildSearchUrl('author', 'bartowski').url, 'https://huggingface.co/api/models?author=bartowski&sort=downloads&direction=-1&limit=50&' + EXP);
ok('url derived rejects junk', C.buildSearchUrl('derived', 'Qwen/X&author=y').error);
ok('url author rejects junk', C.buildSearchUrl('author', 'a/b').error);
eq('url files', C.filesUrl('Qwen/Qwen3-8B-GGUF'), 'https://huggingface.co/api/models/Qwen/Qwen3-8B-GGUF?blobs=true');
eq('url status', C.apiModelUrl('Qwen/Qwen3-8B-GGUF'), 'https://huggingface.co/api/models/Qwen/Qwen3-8B-GGUF');

// ---------- 9. live classification (synthetic)
const lctx = C.liveContext(snap.seeds, rows);
const o = C.classifyLive({ id: 'Qwen/Qwen9-1B', author: 'Qwen', tags: ['safetensors'], downloads: 5, safetensors: { total: 1.2e9 } }, lctx);
eq('live origin', [o.tier, o.root, o.lineage, o.signals, o.risk, o.relation, o.params, o.formats], ['origin', 'Qwen/Qwen9-1B', [], ['origin_seed'], 'moderate', 'original', 1.2e9, ['safetensors']]);
const d1 = C.classifyLive({ id: 'someone/Qwen3-8B-GGUF-abliterated', author: 'someone', baseModels: { relation: 'quantized', models: [{ id: 'Qwen/Qwen3-8B-GGUF' }] }, tags: ['gguf'] }, lctx);
eq('live derived from snapshot row', [d1.tier, d1.root, d1.lineage, d1.seed, d1.country, d1.relation, d1.signals, d1.risk, d1.authorType],
  ['derived', 'Qwen/Qwen3-8B', ['Qwen/Qwen3-8B-GGUF', 'Qwen/Qwen3-8B'], 'Qwen', 'CN', 'quantized', ['derived_lineage', 'card_declares_base', 'safeguard_removed'], 'elevated', 'unknown']);
const d2 = C.classifyLive({ id: 'x/y-pentest', author: 'x', tags: ['base_model:finetune:ai-sage/GigaChat3-10B', 'base_model:ai-sage/GigaChat3-10B'] }, lctx);
eq('live derived from seed via tags', [d2.tier, d2.root, d2.lineage, d2.country, d2.relation, d2.signals], ['derived', 'ai-sage/GigaChat3-10B', ['ai-sage/GigaChat3-10B'], 'RU', 'finetune', ['derived_lineage', 'card_declares_base', 'cyber_keyword']]);
const u = C.classifyLive({ id: 'x/z', author: 'x', baseModels: { relation: 'finetune', models: [{ id: 'meta-llama/Llama-3.1-8B' }] } }, lctx);
eq('live unclassified', [u.tier, u.risk, u.root], [null, null, null]);
const nm = C.classifyLive({ id: 'x/w', author: 'x', baseModels: { relation: 'adapter', models: [{ id: 'example-org/Example-qwen-pentest-lora' }] } }, lctx);
eq('live child of name-match not derived', nm.tier, null);

// ---------- 10. status classification
eq('status same', C.classifyStatus(200, { id: g8.id, sha: SHA, gated: false }, g8).label, '그대로');
eq('status changed', C.classifyStatus(200, { id: g8.id, sha: 'f'.repeat(40), gated: false }, g8).label, '변경됨');
eq('status gated', C.classifyStatus(200, { id: g8.id, sha: SHA, gated: 'manual' }, g8).label, '게이트 변경');
eq('status disabled', C.classifyStatus(200, { id: g8.id, sha: SHA, gated: false, disabled: true }, g8).label, '비활성');
eq('status 404', C.classifyStatus(404, null, g8).label, '사라짐 또는 비공개');
eq('status 401', C.classifyStatus(401, null, g8).code, 'gone');
eq('status 500', C.classifyStatus(500, null, g8).code, 'error');
eq('status nosha', C.classifyStatus(200, { id: uns.id, sha: 'a'.repeat(40), gated: false }, uns).code, 'same');

// ---------- 11. rate limit parsing and request discipline (fake clock, fake fetch)
eq('ratelimit parse', C.parseRateLimit('"api";r=499;t=211'), { r: 499, t: 211 });
eq('ratelimit missing', C.parseRateLimit(null), null);

function fakeEnv(responses) {
  let t = 1000;
  const calls = [];
  const fetchFn = async (url) => {
    calls.push({ url, at: t });
    const r = responses.shift();
    t += r.latency || 50;
    return { status: r.status, ok: r.status >= 200 && r.status < 300, headers: { get: (h) => (h === 'RateLimit' ? r.rl || null : null) }, json: async () => r.body || {} };
  };
  const client = C.createLiveClient({ fetchFn, now: () => t, wait: async (ms) => { t += ms; } });
  return { client, calls, advance: (ms) => { t += ms; } };
}

{
  const env = fakeEnv([{ status: 200, rl: '"api";r=100;t=200' }, { status: 200, rl: '"api";r=99;t=199' }, { status: 200, rl: '"api";r=98;t=198' }]);
  for (let i = 0; i < 3; i++) await env.client.request('u' + i);
  const gaps = env.calls.slice(1).map((c, i) => c.at - (env.calls[i].at + 50));
  ok('interval >= 600ms between requests', gaps.every((g) => g >= 600));
}
{
  const env = fakeEnv([{ status: 200, latency: 10 }, { status: 200 }]);
  const p1 = env.client.request('a');
  let busyKind = null;
  try { await env.client.request('b'); } catch (e) { busyKind = e.kind; }
  await p1;
  eq('concurrent request refused (one at a time)', busyKind, 'busy');
  eq('only one fetch happened', env.calls.length, 1);
}
{
  const env = fakeEnv([{ status: 200, rl: '"api";r=3;t=40' }, { status: 200 }]);
  const res = await env.client.request('a');
  eq('low remaining flagged', res.lowRemaining, true);
  let kind = null;
  try { await env.client.request('b'); } catch (e) { kind = e.kind + ':' + e.detail.seconds; }
  eq('cooldown after r<=3', kind, 'cooldown:40');
  eq('no fetch during cooldown', env.calls.length, 1);
  env.advance(41000);
  await env.client.request('c');
  eq('allowed after t seconds', env.calls.length, 2);
}
for (const code of [429, 403]) {
  const env = fakeEnv([{ status: code, rl: '"api";r=0;t=120' }, { status: 200 }]);
  let k1 = null;
  try { await env.client.request('a'); } catch (e) { k1 = e.kind + ':' + e.detail.status; }
  eq('halt on ' + code, k1, 'blocked:' + code);
  env.advance(10 * 60 * 1000);
  let k2 = null;
  try { await env.client.request('b'); } catch (e) { k2 = e.kind; }
  eq('no automatic retry after ' + code, [k2, env.calls.length], ['blocked', 1]);
  env.client.resume();
  await env.client.request('c');
  eq('manual resume works after ' + code, env.calls.length, 2);
}
{
  const env = fakeEnv([{ status: 200 }]);
  const ac = new AbortController();
  ac.abort();
  let k = null;
  try { await env.client.request('a', ac.signal); } catch (e) { k = e.kind; }
  eq('aborted before fetch', [k, env.calls.length], ['aborted', 0]);
}

// ---------- 13. review fixes
// item 1: allow-list for repo file paths (reviewer inputs)
const CURLY = 'evil\u201d; calc.exe; \u201cx.gguf';
for (const bad of [CURLY, 'model-[Q4].gguf', 'a*b.gguf', 'a?b.gguf', '\u2018x\u2019.gguf', 'a\u202eb.gguf', '-x.gguf', '/etc/passwd', 'a/../b.gguf', '..', 'a"b', 'a$b', 'a`b', 'a\\b', 'a!b', 'a\nb', ''])
  eq('file path refused ' + JSON.stringify(bad), C.isSafeFilePath(bad), false);
for (const good of ['README.md', 'sub dir/Q 4 (1).gguf', '한글모델-Q4_K_M.gguf', 'a+b=c@d,e.json', 'x/y/z.safetensors'])
  eq('file path allowed ' + JSON.stringify(good), C.isSafeFilePath(good), true);
const trap = { ...g8, files: [{ path: CURLY, size: 1, sha256: null }, { path: 'model-[Q4].gguf', size: 2, sha256: null }, { path: 'a*b.gguf', size: 3, sha256: null }, { path: 'ok.gguf', size: 4, sha256: null }] };
for (const p of [CURLY, 'model-[Q4].gguf', 'a*b.gguf']) {
  const tp = C.planExport([trap], () => [p], './hf-backup');
  eq('picked unsafe file skipped ' + JSON.stringify(p), [tp.items.length, tp.skipped.length], [0, 1]);
}
const okTrap = C.planExport([trap], () => ['ok.gguf'], './hf-backup');
ok('safe pick still works', okTrap.items.length === 1 && okTrap.items[0].cmds.download.includes('--include "ok.gguf"') && !C.commandsText(okTrap).includes('calc'));

// item 2: destination allow-list
const destCases = [
  ['~/hf-backup', false, '따옴표 안에서는 ~가 펴지지 않습니다 — 절대 경로나 ./ 경로를 쓰세요'],
  ['D:\\hf-backup', true],
  ['$HOME/x', false, null], ['a/../b', false, null], ['hf\u201dx', false, null], ['-rf', false, null], ['./a/[x]', false, null],
  ['/mnt/data/hf', true], ['./a b (1)', true], ['../../x', true], ['D:/hf-backup', true], ['D:/', true], ['/', true], ['', true], ['./', true], ['한글 폴더', true],
];
for (const [d, good, reason] of destCases) {
  const issue = C.destIssue(C.normalizeDest(d));
  eq('dest ' + JSON.stringify(d), issue === null, good);
  if (reason) eq('dest reason ' + JSON.stringify(d), issue, reason);
}
const tildePlan = C.planExport([g8, uns], () => [], '~/hf-backup');
eq('rejected dest -> no export items', [tildePlan.destOk, tildePlan.items.length, C.commandsText(tildePlan), C.markdownList(tildePlan), C.buildManifest(tildePlan, meta).items.length], [false, 0, '', '', 0]);
eq('drive root dest', C.planExport([g8], () => [], 'D:/').items[0].cmds.verify.endsWith('--local-dir "D:/Qwen/Qwen3-8B-GGUF"'), true);

// item 3: stored picks validated against sha and the current file list
const stored = {
  [g8.id]: { sha: SHA, paths: ['Qwen3-8B-Q4_K_M.gguf', 'gone-from-new-snapshot.gguf'] },
  [uns.id]: { sha: null, paths: ['Qwen3-4B-Instruct-2507-IQ4_XS.gguf'] },
  'Qwen/Qwen3-4B-Instruct-2507': { sha: 'deadbeef'.repeat(5), paths: ['model-00001-of-00003.safetensors'] },
  'bartowski/Qwen_Qwen3-4B-Instruct-2507-GGUF': ['Qwen_Qwen3-4B-Instruct-2507-Q8_0.gguf'], // old format without sha
  'not/in-snapshot': { sha: null, paths: ['a.gguf'] },
};
const rp = C.restorePicks(stored, rows);
eq('restore kept', [...rp.picks.entries()], [[g8.id, ['Qwen3-8B-Q4_K_M.gguf']], [uns.id, ['Qwen3-4B-Instruct-2507-IQ4_XS.gguf']]]);
eq('restore dropped count', rp.dropped, 4);
const stale = C.planExport([g8], () => ['Qwen3-8B-Q4_K_M.gguf', 'gone-from-new-snapshot.gguf'], './hf-backup');
eq('export uses listed paths only', stale.items[0].picks, ['Qwen3-8B-Q4_K_M.gguf']);
ok('manifest sizes never null for picks', C.buildManifest(stale, meta).items[0].files.every((f) => typeof f.size === 'number'));
const allStale = C.planExport([g8], () => ['gone-from-new-snapshot.gguf'], './hf-backup');
eq('all picks stale -> skipped, not whole repo', [allStale.items.length, allStale.skipped[0].reason], [0, '고른 파일이 현재 파일 목록에 없습니다 — 다시 고르세요']);

// item 4: backup.sh checks picked files exist
const sh4 = C.backupScript(all3, meta);
ok('backup.sh file test', sh4.includes('  [ -f "./hf-backup/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf" ] || { echo "missing file: Qwen3-8B-Q4_K_M.gguf" >&2; missing=1; }'));
ok('backup.sh missing counted as failure', sh4.includes('failed+=("Qwen/Qwen3-8B-GGUF (missing file)")'));
ok('backup.sh whole-repo item has no file test', !sh4.includes('[ -f "./hf-backup/unsloth/'));

// item 5: status batch takes unchecked rows only
const many = Array.from({ length: 150 }, (_, i) => ({ id: 'o/r' + i }));
const checked = new Set(many.slice(0, 20).map((r) => r.id));
const sb = C.statusBatch(many, (id) => checked.has(id), 100);
eq('status batch', [sb.batch.length, sb.batch[0].id, sb.remaining], [100, 'o/r20', 30]);
eq('status batch small', C.statusBatch(many.slice(0, 25), (id) => checked.has(id), 100).remaining, 0);

// items 6 and 7: unreadable responses halt; gap measured after the body is read
{
  let t = 0;
  const calls = [];
  const fetchFn = async (url) => {
    calls.push({ url, at: t });
    if (url === 'neterr') throw new TypeError('Failed to fetch');
    return {
      status: 200, ok: true, headers: { get: () => null },
      json: async () => {
        t += 2000; // slow body
        if (url === 'bodyerr') throw new TypeError('network error while reading body');
        return {};
      },
    };
  };
  const client = C.createLiveClient({ fetchFn, now: () => t, wait: async (ms) => { t += ms; } });
  await client.request('a');
  const endA = t;
  await client.request('b');
  ok('gap counted from end of body read', calls[1].at - endA >= 600);
  let k = null;
  try { await client.request('neterr'); } catch (e) { k = e.kind; }
  eq('fetch TypeError -> network halt', k, 'network');
  let k2 = null;
  try { await client.request('c'); } catch (e) { k2 = e.kind; }
  eq('halt persists, no request sent', [k2, calls.length], ['network', 3]);
  client.resume();
  await client.request('d');
  eq('resume re-allows', calls.length, 4);
  let k3 = null;
  try { await client.request('bodyerr'); } catch (e) { k3 = e.kind; }
  eq('body read TypeError -> network halt', [k3, client.state().halted && client.state().halted.reason], ['network', 'network']);
}

// item 9: parent ids matched case-insensitively
const ci = C.classifyLive({ id: 'someone/x-GGUF', author: 'someone', baseModels: { relation: 'quantized', models: [{ id: 'qwen/qwen3-8b-gguf' }] } }, lctx);
eq('case-insensitive parent', [ci.tier, ci.lineage, ci.root], ['derived', ['Qwen/Qwen3-8B-GGUF', 'Qwen/Qwen3-8B'], 'Qwen/Qwen3-8B']);

// item 12: keyword scope
const kw = (m) => C.classifyLive(m, lctx).signals.filter((s) => s === 'safeguard_removed' || s === 'cyber_keyword');
eq('kw: own repo name', kw({ id: 'x/Model-Uncensored', author: 'x' }), ['safeguard_removed']);
eq('kw: plain tag', kw({ id: 'x/m', author: 'x', tags: ['abliterated'] }), ['safeguard_removed']);
eq('kw: parent repo name', kw({ id: 'x/m', author: 'x', baseModels: { relation: 'quantized', models: [{ id: 'huihui-ai/Qwen3-8B-abliterated' }] } }), ['safeguard_removed']);
eq('kw: inherited ancestor', kw({ id: 'x/m', author: 'x', baseModels: { relation: 'quantized', models: [{ id: 'example-user/Example-Qwen3-8B-abliterated-GGUF' }] } }), ['safeguard_removed']);
eq('kw: account name ignored', kw({ id: 'hacking-lab/m', author: 'hacking-lab' }), []);
eq('kw: parent account ignored', kw({ id: 'x/m', author: 'x', baseModels: { relation: 'finetune', models: [{ id: 'malware-org/base' }] } }), []);
eq('kw: prefixed tags ignored', kw({ id: 'x/m', author: 'x', tags: ['dataset:foo/malware-set', 'license:exploit-ok', 'base_model:abc/clean'] }), []);

// ---------- 14. Windows support: destination parsing, argv, scripts per shell, export warnings
const REL_TEXT = '상대 경로는 명령을 실행하는 터미널의 현재 폴더 기준입니다. 관리자 PowerShell은 C:/Windows/System32에서 시작합니다. 예: D:/hf-backup';
const pdCases = [
  // input, value, kind, issue pattern (null = usable)
  ['D:\\models', 'D:/models', 'drive', null],
  ['D:\\models\\', 'D:/models', 'drive', null],
  ['\\\\nas\\share\\hf', '//nas/share/hf', 'unc', null],
  ['//nas/share/hf/', '//nas/share/hf', 'unc', null],
  ['D:/', 'D:/', 'drive', null],
  ['D:\\', 'D:/', 'drive', null],
  ['D:', 'D:/', 'drive', null],
  ['./x', './x', 'relative', null],
  ['../../x', '../../x', 'relative', null],
  ['x/y', 'x/y', 'relative', null],
  ['/mnt/hf/', '/mnt/hf', 'absolute', null],
  ['/', '/', 'absolute', null],
  ['  D:/hf  ', 'D:/hf', 'drive', null],
  ['~/x', '~/x', 'relative', /~가 펴지지 않습니다/],
  ['D:/nul', 'D:/nul', 'drive', /예약 이름.*nul$/],
  ['D:/con/x', 'D:/con/x', 'drive', /예약 이름.*con$/],
  ['x/aux.txt', 'x/aux.txt', 'relative', /예약 이름.*aux\.txt$/],
  ['D:/COM1.log/x', 'D:/COM1.log/x', 'drive', /예약 이름/],
  ['D:/a /b', 'D:/a /b', 'drive', /공백으로 끝납니다/],
  ['D:/hf.', 'D:/hf.', 'drive', /\. 이나 공백으로 끝납니다/],
  ['./x./y', './x./y', 'relative', /\. 이나 공백으로 끝납니다/],
  ['//nas', '//nas', 'unc', /UNC 경로/],
  ['\\\\nas\\', '//nas', 'unc', /UNC 경로/],
  ['D:/../x', 'D:/../x', 'drive', /\.\. 은 쓸 수 없습니다/],
  ['/./x', '/./x', 'absolute', /\. 이나 \.\. 조각/],
  ['D:/a:b', 'D:/a:b', 'drive', /글자·숫자와/],
  ['D:/hf$x', 'D:/hf$x', 'drive', /글자·숫자와/],
];
for (const [input, value, kind, issue] of pdCases) {
  const p = C.parseDest(input);
  eq('parseDest value ' + JSON.stringify(input), p.value, value);
  eq('parseDest kind ' + JSON.stringify(input), p.kind, kind);
  if (issue) ok('parseDest issue ' + JSON.stringify(input) + ' -> ' + p.issue, typeof p.issue === 'string' && issue.test(p.issue));
  else eq('parseDest usable ' + JSON.stringify(input), p.issue, null);
}
eq('parseDest empty', C.parseDest('   '), { value: '', issue: '받을 폴더를 적으세요', kind: null, warnings: [] });
eq('parseDest relative warning', C.parseDest('./x').warnings, [REL_TEXT]);
eq('parseDest drive no warning', C.parseDest('D:/x').warnings, []);
eq('parseDest rejected has no warning', C.parseDest('./nul').warnings, []);
eq('normalizeDest wraps parseDest', [C.normalizeDest('D:\\models\\'), C.normalizeDest(''), C.normalizeDest('./')], ['D:/models', './hf-backup', '.']);
eq('destIssue wraps parseDest', [C.destIssue('D:\\models'), C.destIssue(''), C.destIssue('D:/nul') === C.parseDest('D:/nul').issue], [null, '받을 폴더를 적으세요', true]);
eq('unc dest in command', C.planExport([g8], () => [], '\\\\nas\\share\\hf').items[0].cmds.download.endsWith('--local-dir "//nas/share/hf/Qwen/Qwen3-8B-GGUF"'), true);
eq('reserved dest refused in plan', C.planExport([g8], () => [], 'D:/con/hf').skipped[0].reason.startsWith('받을 폴더: '), true);

// winSegmentIssue / winPathIssue (shared by the destination check and the file-name warning)
for (const bad of ['a<b', 'a>b', 'a:b', 'a"b', 'a|b', 'a?b', 'a*b', 'a\u0001b', 'x.', 'x ', 'CON', 'con.txt', 'Lpt9.bin', 'nul.tar.gz', 'COM1'])
  ok('winSegmentIssue refuses ' + JSON.stringify(bad), C.winSegmentIssue(bad));
for (const good of ['console', 'com10', 'lpt', 'aux_data', 'a.b', '한글', 'README.md', '.gitattributes'])
  eq('winSegmentIssue allows ' + JSON.stringify(good), C.winSegmentIssue(good), null);
eq('winPathIssue nested', [!!C.winPathIssue('sub/nul.txt'), !!C.winPathIssue('sub dir/ok.gguf'), !!C.winPathIssue('dir./x')], [true, false, true]);

// argv is what hf receives; cmds (one line) are rendered from it
const tokens = (line) => [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((x) => (x[1] !== undefined ? x[1] : x[2]));
const ghostRowW = C.normalizeRow({ ...snap.rows[1], id: 'test/ghost-row', sha: '1234567', files: [{ path: 'ghost Q4 (1).gguf', size: 9, sha256: null }] });
const argvPlan = C.planExport([g8, ghostRowW, uns], (id) => (id === g8.id ? ['Qwen3-8B-Q4_K_M.gguf'] : id === ghostRowW.id ? ['ghost Q4 (1).gguf'] : []), 'D:\\hf');
eq('argv download', argvPlan.items[0].argv.download, ['download', 'Qwen/Qwen3-8B-GGUF', '--include', 'Qwen3-8B-Q4_K_M.gguf', '--include', 'README.md', '--include', 'LICENSE*', '--include', '*.json', '--revision', SHA, '--local-dir', 'D:/hf/Qwen/Qwen3-8B-GGUF']);
eq('argv verify', argvPlan.items[0].argv.verify, ['cache', 'verify', 'Qwen/Qwen3-8B-GGUF', '--revision', SHA, '--local-dir', 'D:/hf/Qwen/Qwen3-8B-GGUF']);
eq('argv without sha', argvPlan.items[2].argv.verify, ['cache', 'verify', 'unsloth/Qwen3-4B-Instruct-2507-GGUF', '--local-dir', 'D:/hf/unsloth/Qwen3-4B-Instruct-2507-GGUF']);
eq('item target / pickedPaths', [argvPlan.items[0].target, argvPlan.items[0].pickedPaths, argvPlan.items[2].pickedPaths], ['D:/hf/Qwen/Qwen3-8B-GGUF', ['Qwen3-8B-Q4_K_M.gguf'], []]);
for (const it of argvPlan.items) {
  eq('cmds.download matches argv ' + it.row.id, tokens(it.cmds.download), ['hf'].concat(it.argv.download));
  eq('cmds.verify matches argv ' + it.row.id, tokens(it.cmds.verify), ['hf'].concat(it.argv.verify));
}
ok('numeric-looking sha is quoted', argvPlan.items[1].cmds.download.includes('--revision "1234567"') && argvPlan.items[1].cmds.verify.includes('--revision "1234567"'));
ok('repo id stays bare', argvPlan.items[1].cmds.download.startsWith('hf download test/ghost-row --include "ghost Q4 (1).gguf"'));

// scriptFor: bash
const metaW = { createdAt: '2026-12-14T10:00:00.000Z', snapshotGeneratedAt: snap.generatedAt };
const shW = C.scriptFor('bash', argvPlan, metaW);
eq('bash script fields', [shW.shell, shW.filename, shW.bom, shW.eol, shW.runHint], ['bash', 'backup.sh', false, '\n', 'bash backup.sh']);
eq('backupScript is scriptFor bash', C.backupScript(argvPlan, metaW), shW.text);
ok('bash script has no CR', !shW.text.includes('\r'));
ok('bash script quotes sha', shW.text.includes('--revision "' + SHA + '"'));
ok('bash summary text', shW.text.includes('  echo "Failed: ${#failed[@]} of 3"') && shW.text.includes('  echo "All 3 item(s) done."'));

// scriptFor: PowerShell
const psW = C.scriptFor('powershell', argvPlan, metaW);
const psText = psW.text;
const psLines = psText.split('\r\n');
eq('ps script fields', [psW.shell, psW.filename, psW.bom, psW.eol, psW.runHint], ['powershell', 'backup.ps1', true, '\r\n', 'powershell -ExecutionPolicy Bypass -File .\\backup.ps1']);
ok('ps text has no BOM character', !psText.includes('\uFEFF'));
ok('ps every line break is CRLF', !/[^\r]\n/.test(psText) && !psText.startsWith('\n') && psText.endsWith('\r\n'));
eq('ps first line', psLines[0], 'param([switch]$NoPause)');
ok('ps header comments', psText.includes('\r\n# Generated at: 2026-12-14T10:00:00.000Z\r\n') && psText.includes('\r\n# Items: 3 | Total size: ') && psText.includes('\r\n# Run: powershell -ExecutionPolicy Bypass -File .\\backup.ps1\r\n'));
ok('ps hf check', psText.includes('if (-not (Get-Command hf -ErrorAction SilentlyContinue)) {'));
ok('ps install hints', psText.includes("  Write-Host '  pip install -U huggingface_hub'") && psText.includes('  Write-Host \'  powershell -ExecutionPolicy ByPass -c "irm https://hf.co/cli/install.ps1 | iex"\''));
const hfCheckEnd = psLines.indexOf('  exit 1');
ok('ps hf check exits 1 before any download', hfCheckEnd > 0 && psLines.findIndex((l) => l.startsWith('& hf download')) > hfCheckEnd);
ok('ps download line in single quotes', psLines.includes("& hf download 'Qwen/Qwen3-8B-GGUF' --include 'Qwen3-8B-Q4_K_M.gguf' --include 'README.md' --include 'LICENSE*' --include '*.json' --revision '" + SHA + "' --local-dir 'D:/hf/Qwen/Qwen3-8B-GGUF'"));
ok('ps verify line in single quotes', psLines.includes("  & hf cache verify 'unsloth/Qwen3-4B-Instruct-2507-GGUF' --local-dir 'D:/hf/unsloth/Qwen3-4B-Instruct-2507-GGUF'"));
ok('ps download exit code checked', psLines.filter((l) => l === 'if ($LASTEXITCODE -ne 0) {').length === 3);
ok('ps file test', psText.includes("if (-not (Test-Path -LiteralPath 'D:/hf/test/ghost-row/ghost Q4 (1).gguf' -PathType Leaf)) { Write-Host 'missing file: ghost Q4 (1).gguf'; $missing = $true }"));
ok('ps failure reasons', ["$failed += 'Qwen/Qwen3-8B-GGUF (download)'", "$failed += 'Qwen/Qwen3-8B-GGUF (missing file)'", "if ($LASTEXITCODE -ne 0) { $failed += 'Qwen/Qwen3-8B-GGUF (verify)' }"].every((s) => psText.includes(s)));
ok('ps summary', psText.includes("  Write-Host 'All 3 item(s) done.'") && psText.includes("  Write-Host ('Failed: ' + $failed.Count + ' of 3')") && psText.includes("  foreach ($f in $failed) { Write-Host ('  ' + $f) }"));
ok('ps ends with pause then exit code', psLines.slice(-3).join('|') === 'Wait-BeforeExit|exit $exitCode|');
ok('ps pause honours -NoPause and is guarded', psText.includes('  if ($NoPause) { return }') && /try \{\r\n[^\r]*\r\n {4}\[void\]\(Read-Host 'Press Enter to close'\)\r\n {2}\} catch \{/.test(psText));
ok('ps sets ErrorActionPreference', psText.includes("$ErrorActionPreference = 'Continue'"));
// Data only ever appears inside single quotes: double quotes are limited to comments and the fixed installer hint.
ok('ps double quotes only in comments and installer hint', psLines.filter((l) => l.includes('"')).every((l) => l.startsWith('#') || l.trimStart().startsWith('# ') || l.includes('irm https://hf.co/cli/install.ps1')));
ok('ps no expandable strings with $ data', !psLines.some((l) => !l.trimStart().startsWith('#') && /"[^"]*\$/.test(l)));
// Escaping is applied even though the allow-lists already refuse quotes.
const quotePlan = { items: [{ row: { id: "o/it's" }, target: "D:/x'y\u2019z", pickedPaths: ["a'b.gguf"], sizeBytes: 1,
  argv: { download: ['download', "o/it's", '--include', "a'b.gguf", '--local-dir', "D:/x'y\u2019z"], verify: ['cache', 'verify', "o/it's", '--local-dir', "D:/x'y\u2019z"] } }] };
const qps = C.scriptFor('powershell', quotePlan, metaW).text;
ok('ps doubles single quotes', qps.includes("& hf download 'o/it''s' --include 'a''b.gguf' --local-dir 'D:/x''y\u2019\u2019z'") && qps.includes("Test-Path -LiteralPath 'D:/x''y\u2019\u2019z/a''b.gguf'") && qps.includes("$failed += 'o/it''s (download)'"));
let unknownShell = null;
try { C.scriptFor('cmd', argvPlan, metaW); } catch (e) { unknownShell = e.name; }
eq('scriptFor unknown shell throws', unknownShell, 'RangeError');
fs.writeFileSync(path.join(scratch, 'backup.ps1'), '\uFEFF' + psText);

// planWarnings
const W = {
  fat32: 'FAT32로 포맷된 드라이브에는 4 GB를 넘는 파일을 쓸 수 없습니다. NTFS나 exFAT 드라이브를 쓰세요.',
  longpath: '전체 경로가 260자에 가깝거나 넘습니다. hf는 받을 수 있지만 탐색기나 다른 프로그램이 파일을 못 열 수 있습니다. 받을 폴더를 짧게 하세요(예: D:/hf).',
  winname: '윈도우에서 저장할 수 없는 파일 이름이 들어 있습니다. 그 파일은 받지 못합니다.',
  'relative-dest': REL_TEXT,
  'many-items': '항목이 많으면 붙여 넣기보다 스크립트 저장을 쓰세요. 실패한 항목을 끝에 모아 보여 줍니다.',
};
const PS = { shell: 'powershell' };
const BASH = { shell: 'bash' };
const codes = (ws) => ws.map((w) => w.code);
const warnOf = (ws, code) => ws.find((w) => w.code === code) || null;
const q4b = byId.get('Qwen/Qwen3-4B-Instruct-2507');
const smallPick = C.planExport([q4b], () => ['model-00003-of-00003.safetensors'], 'D:/hf');
eq('warnings none for small pick on short drive path', C.planWarnings(smallPick, PS), []);
const bigPick = C.planExport([g8, q4b], (id) => (id === g8.id ? ['Qwen3-8B-Q4_K_M.gguf'] : ['model-00003-of-00003.safetensors']), 'D:/hf');
eq('fat32 for picked file > 4 GB', warnOf(C.planWarnings(bigPick, PS), 'fat32'), { code: 'fat32', message: W.fat32, ids: [g8.id] });
eq('fat32 for bash too', codes(C.planWarnings(bigPick, BASH)), ['fat32']);
eq('fat32 for whole repo with a big listed file', warnOf(C.planWarnings(C.planExport([uns], () => [], 'D:/hf'), BASH), 'fat32').ids, [uns.id]);
const noList = (size) => C.normalizeRow({ ...snap.rows[1], id: 'test/no-list', sha: null, files: [], sizeBytes: size });
eq('fat32 when the file list is unknown and the repo is big', codes(C.planWarnings(C.planExport([noList(5e9)], () => [], 'D:/hf'), BASH)), ['fat32']);
eq('no fat32 when the file list is unknown and the repo is small', codes(C.planWarnings(C.planExport([noList(4e9)], () => [], 'D:/hf'), BASH)), []);
const longDest = 'D:/' + 'a'.repeat(170);
const longPlan = C.planExport([q4b], () => ['model-00003-of-00003.safetensors'], longDest);
eq('longpath on PowerShell', warnOf(C.planWarnings(longPlan, PS), 'longpath'), { code: 'longpath', message: W.longpath, ids: [q4b.id] });
eq('no longpath on bash', codes(C.planWarnings(longPlan, BASH)), []);
const t0 = smallPick.items[0];
eq('longpath threshold (target + 1 + longest + 38 > 240)', [t0.target.length + 1 + 'model-00003-of-00003.safetensors'.length + 38 > 240, codes(C.planWarnings(smallPick, PS)).includes('longpath')], [false, false]);
const edgeDest = 'D:/' + 'b'.repeat(240 - 38 - 1 - 'model-00003-of-00003.safetensors'.length - '/Qwen/Qwen3-4B-Instruct-2507'.length - 3);
const edgePlan = C.planExport([q4b], () => ['model-00003-of-00003.safetensors'], edgeDest);
const edgeLen = edgePlan.items[0].target.length + 1 + 'model-00003-of-00003.safetensors'.length + 38;
eq('longpath edge: 240 is fine, 241 warns', [edgeLen, codes(C.planWarnings(edgePlan, PS)).includes('longpath'), codes(C.planWarnings(C.planExport([q4b], () => ['model-00003-of-00003.safetensors'], edgeDest + 'c'), PS)).includes('longpath')], [240, false, true]);
const winRow = C.normalizeRow({ ...snap.rows[1], id: 'test/winname', sha: null, sizeBytes: 3, files: [{ path: 'sub/nul.txt', size: 1, sha256: null }, { path: 'ok.gguf', size: 2, sha256: null }] });
eq('winname on PowerShell', warnOf(C.planWarnings(C.planExport([winRow], () => [], 'D:/hf'), PS), 'winname'), { code: 'winname', message: W.winname, ids: [winRow.id] });
eq('no winname on bash', codes(C.planWarnings(C.planExport([winRow], () => [], 'D:/hf'), BASH)), []);
eq('no winname when only a safe file is picked', codes(C.planWarnings(C.planExport([winRow], () => ['ok.gguf'], 'D:/hf'), PS)), []);
eq('relative-dest', warnOf(C.planWarnings(C.planExport([q4b], () => ['model-00003-of-00003.safetensors'], './hf-backup'), BASH), 'relative-dest'), { code: 'relative-dest', message: W['relative-dest'], ids: [] });
eq('relative-dest for the default destination', codes(C.planWarnings(C.planExport([q4b], () => ['model-00003-of-00003.safetensors'], ''), PS)), ['relative-dest']);
eq('no relative-dest for a rejected destination', codes(C.planWarnings(C.planExport([q4b], () => [], './nul'), PS)), []);
const manyRows = (n) => Array.from({ length: n }, (_, i) => C.normalizeRow({ ...snap.rows[1], id: 'o/r' + i, sha: null, files: [{ path: 'm.gguf', size: 1, sha256: null }], sizeBytes: 1 }));
eq('many-items above 20', warnOf(C.planWarnings(C.planExport(manyRows(21), () => [], 'D:/hf'), BASH), 'many-items'), { code: 'many-items', message: W['many-items'], ids: [] });
eq('no many-items at 20', codes(C.planWarnings(C.planExport(manyRows(20), () => [], 'D:/hf'), BASH)), []);
eq('warning order', codes(C.planWarnings(C.planExport(manyRows(20).concat([winRow, g8]), () => [], './' + 'z'.repeat(200)), PS)), ['fat32', 'longpath', 'winname', 'relative-dest', 'many-items']);

// detectShell
eq('detectShell', ['Win32', 'Windows', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Linux x86_64', 'MacIntel', 'macOS', 'Linux', 'Darwin', 'Windows'.toLowerCase(), '', undefined].map(C.detectShell),
  ['powershell', 'powershell', 'powershell', 'bash', 'bash', 'bash', 'bash', 'bash', 'powershell', 'bash', 'bash']);

// ---------- 15. bash: run the generated script and the copied commands with a fake hf (skipped when bash is missing)
// Absolute path, so a run can use a PATH without hf (and without bash) to test the missing-hf branch.
const bashProbe = spawnSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' });
const bashPath = bashProbe.status === 0 ? bashProbe.stdout.trim() : '';
if (bashProbe.error || !path.isAbsolute(bashPath)) {
  out.push('bash not available: script execution tests skipped');
} else {
  const runRoot = path.resolve(scratch, 'bash-run-' + Date.now() + '-' + process.pid);
  const bin = path.join(runRoot, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  // Logs every argument vector; fails or skips file creation for the ids named in FAKE_HF_* variables.
  fs.writeFileSync(path.join(bin, 'hf'), [
    '#!/usr/bin/env bash',
    '{ printf "%s\\n" "ARGV"; printf "%s\\n" "$@"; printf "%s\\n" "END"; } >> "$FAKE_HF_LOG"',
    'if [ "$1" = download ]; then',
    '  id=$2; shift 2; dir=; incs=()',
    '  while [ $# -gt 0 ]; do case "$1" in --include) incs+=("$2"); shift 2;; --local-dir) dir=$2; shift 2;; *) shift;; esac; done',
    '  [ "$id" = "${FAKE_HF_FAIL_DOWNLOAD:-}" ] && exit 3',
    '  if [ "$id" != "${FAKE_HF_NOCREATE:-}" ]; then',
    '    mkdir -p "$dir"',
    '    for p in "${incs[@]+"${incs[@]}"}"; do case "$p" in *"*"*) ;; *) mkdir -p "$(dirname "$dir/$p")"; : > "$dir/$p";; esac; done',
    '  fi',
    '  exit 0',
    'fi',
    'if [ "$1" = cache ] && [ "$2" = verify ]; then [ "$3" = "${FAKE_HF_FAIL_VERIFY:-}" ] && exit 4; exit 0; fi',
    'exit 2',
    '',
  ].join('\n'), { mode: 0o755 });
  const readLog = (file) => {
    const vecs = [];
    let cur = null;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (line === 'ARGV') cur = [];
      else if (line === 'END') { vecs.push(cur); cur = null; } else if (cur) cur.push(line);
    }
    return vecs;
  };
  const runBash = (name, script, extraEnv, pathDirs) => {
    const dir = path.join(runRoot, name);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'backup.sh');
    fs.writeFileSync(file, script);
    const log = path.join(dir, 'hf.log');
    fs.writeFileSync(log, '');
    const r = spawnSync(bashPath, [file], {
      cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: pathDirs, HOME: dir, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', FAKE_HF_LOG: log, ...extraEnv },
    });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr, argv: readLog(log), dir };
  };
  const sysPath = bin + path.delimiter + (process.env.PATH || '');
  const syn = spawnSync('bash', ['-n', path.join(scratch, 'backup.sh')], { stdio: 'ignore' });
  eq('bash -n on generated backup.sh', syn.status, 0);

  const dlFail = C.normalizeRow({ ...snap.rows[1], id: 'test/dl-fail', sha: null });
  const missRow = C.normalizeRow({ ...snap.rows[1], id: 'test/missing', sha: null, files: [{ path: 'ghost Q4 (1).gguf', size: 9, sha256: null }] });
  const vfFail = C.normalizeRow({ ...snap.rows[1], id: 'test/verify-fail', sha: '1234567' });
  const runPlan = C.planExport([g8, dlFail, missRow, vfFail], (id) => (id === g8.id ? ['Qwen3-8B-Q4_K_M.gguf'] : id === missRow.id ? ['ghost Q4 (1).gguf'] : []), './hf-backup');
  const mixed = runBash('mixed', C.scriptFor('bash', runPlan, metaW).text, { FAKE_HF_FAIL_DOWNLOAD: 'test/dl-fail', FAKE_HF_NOCREATE: 'test/missing', FAKE_HF_FAIL_VERIFY: 'test/verify-fail' }, sysPath);
  eq('bash run: exit code 1 with failures', mixed.code, 1);
  ok('bash run: progress lines', ['[1/4] Qwen/Qwen3-8B-GGUF', '[2/4] test/dl-fail', '[3/4] test/missing', '[4/4] test/verify-fail'].every((s) => mixed.stdout.includes(s + '\n')));
  ok('bash run: failure summary', mixed.stdout.endsWith('\nFailed: 3 of 4\n  test/dl-fail (download)\n  test/missing (missing file)\n  test/verify-fail (verify)\n'));
  ok('bash run: missing file reported', mixed.stderr.includes('missing file: ghost Q4 (1).gguf'));
  ok('bash run: picked file created under the target', fs.existsSync(path.join(mixed.dir, 'hf-backup/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf')));
  const expectVecs = [
    runPlan.items[0].argv.download, runPlan.items[0].argv.verify,
    runPlan.items[1].argv.download,
    runPlan.items[2].argv.download,
    runPlan.items[3].argv.download, runPlan.items[3].argv.verify,
  ];
  eq('bash run: hf received exactly the argv', mixed.argv, expectVecs);
  const okRun = runBash('success', C.scriptFor('bash', C.planExport([g8, uns], (id) => (id === g8.id ? ['Qwen3-8B-Q4_K_M.gguf'] : []), './hf-backup'), metaW).text, {}, sysPath);
  eq('bash run: success exit code 0', okRun.code, 0);
  ok('bash run: success summary', okRun.stdout.endsWith('\nAll 2 item(s) done.\n'));
  const noHf = runBash('no-hf', C.scriptFor('bash', runPlan, metaW).text, {}, path.join(runRoot, 'empty-path'));
  eq('bash run: hf missing -> exit 1, nothing run', [noHf.code, noHf.argv.length], [1, 0]);
  ok('bash run: hf missing -> install hint', noHf.stderr.includes('hf CLI not found.') && noHf.stderr.includes('  pip install -U huggingface_hub'));
  // The copied commands (one line each) must deliver the same argv through bash quoting.
  const pasted = runBash('pasted', C.commandsText(argvPlan), {}, sysPath);
  eq('pasted commands: hf received the argv', pasted.argv, argvPlan.items.flatMap((it) => [it.argv.download, it.argv.verify]));
  out.push('bash runs in ' + runRoot);
}

// ---------- 12. real responses saved by curl (optional)
if (respDir && fs.existsSync(respDir)) {
  const read = (n) => (fs.existsSync(path.join(respDir, n)) ? JSON.parse(fs.readFileSync(path.join(respDir, n), 'utf8')) : null);
  const search = read('search.json');
  if (search) {
    const cls = search.map((x) => C.classifyLive(x, lctx)).filter(Boolean);
    const tiers = {};
    for (const c of cls) tiers[c.tier || 'none'] = (tiers[c.tier || 'none'] || 0) + 1;
    out.push('real search: ' + search.length + ' items -> ' + JSON.stringify(tiers) + ' · relations ' + JSON.stringify([...new Set(cls.map((c) => c.relation))]));
    ok('real search classified', cls.length === search.length && cls.every((c) => c.tier === 'derived' || c.tier === 'origin' || c.tier === null));
    ok('real search derived exists', cls.some((c) => c.tier === 'derived' && c.root === 'Qwen/Qwen3-4B-Instruct-2507'));
    out.push('real search sample: ' + JSON.stringify(cls.slice(0, 2).map((c) => [c.id, c.tier, c.relation, c.root, c.lineage, c.signals, c.risk, c.params, c.formats, c.license])));
  }
  const blobs = read('blobs.json');
  if (blobs) {
    const p = C.parseSiblings(blobs);
    out.push('real blobs: sha=' + p.sha + ' files=' + p.files.length + ' total=' + C.fmtBytes(p.totalBytes) + ' first=' + JSON.stringify(p.files[0]));
    ok('real blobs parsed', p.files.length > 0 && p.files.every((x) => typeof x.path === 'string'));
  }
  const st = read('status.json');
  if (st) {
    const r0 = byId.get('Qwen/Qwen3-4B-Instruct-2507');
    out.push('real status vs fixture: ' + JSON.stringify(C.classifyStatus(200, st, r0)));
  }
}

out.push(`RESULT ${pass} passed, ${fail} failed`);
console.log(out.join('\n'));
process.exit(fail ? 1 : 0);
