// Test harness for index.html: evaluates the <script id="hf-core"> block in a bare VM context
// (no DOM) and checks the pure functions against the sample fixture.
// Usage: node harness.mjs <index.html> <snapshot.sample.js> <scratch-dir> [live-responses-dir]
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const [htmlPath, fixturePath, scratch, respDir] = process.argv.slice(2);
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
eq('cmd full download', pFull.items[0].cmds.download, `hf download Qwen/Qwen3-8B-GGUF --revision ${SHA} --local-dir "./hf-backup/Qwen/Qwen3-8B-GGUF"`);
eq('cmd full verify', pFull.items[0].cmds.verify, `hf cache verify Qwen/Qwen3-8B-GGUF --revision ${SHA} --local-dir "./hf-backup/Qwen/Qwen3-8B-GGUF"`);
eq('cmd pick download', pPick.items[0].cmds.download,
  `hf download Qwen/Qwen3-8B-GGUF --include "Qwen3-8B-Q4_K_M.gguf" --include "README.md" --include "LICENSE*" --include "*.json" --revision ${SHA} --local-dir "./hf-backup/Qwen/Qwen3-8B-GGUF"`);
eq('cmd null-sha download', pNull.items[0].cmds.download, 'hf download unsloth/Qwen3-4B-Instruct-2507-GGUF --local-dir "./hf-backup/unsloth/Qwen3-4B-Instruct-2507-GGUF"');
eq('cmd null-sha verify', pNull.items[0].cmds.verify, 'hf cache verify unsloth/Qwen3-4B-Instruct-2507-GGUF --local-dir "./hf-backup/unsloth/Qwen3-4B-Instruct-2507-GGUF"');
eq('pick size', pPick.items[0].sizeBytes, 5027783488);
const all3 = C.planExport([g8, uns], (id) => (id === g8.id ? ['Qwen3-8B-Q4_K_M.gguf'] : []), './hf-backup');
eq('commandsText lines', C.commandsText(all3).split('\n').length, 5); // 4 lines + trailing newline
ok('commandsText no continuation', !/\\\n|`\n/.test(C.commandsText(all3)));
eq('dest with $ blocked', C.planExport([g8], () => [], '$HOME/x').destOk, false);
eq('dest with backslash blocked', C.planExport([g8], () => [], 'D:\\hf').items.length, 0);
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
  ['D:\\hf-backup', false, '윈도우에서도 /를 쓰세요(예: D:/hf-backup)'],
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
