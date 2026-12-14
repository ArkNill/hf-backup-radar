// Output rendering: snapshot.json, snapshot.js, list.md, list.csv, hf-atrisk.html, and their escaping rules.

import type { Row, Snapshot } from '../schema.ts';
import { encId } from './http.ts';

export const HTML_TAG = '<script src="snapshot.js"></script>';
/** Byte order mark for list.csv only: Excel on a Korean (or other non-UTF-8) Windows opens a CSV without it as ANSI. */
export const CSV_BOM = '\ufeff';

export interface Outputs {
  json: string;
  js: string;
  md: string;
  csv: string;
  html: string | null;
}

export function humanBytes(n: number | null): string {
  if (n === null) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let v = n;
  let u = 0;
  while (v >= 1000 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  return u === 0 ? `${v} B` : `${v.toFixed(1)} ${units[u]}`;
}

export function humanParams(n: number | null): string {
  if (n === null) return '';
  if (n >= 1e12) return `${(n / 1e12).toFixed(2)}T`;
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  return String(n);
}

/** Make JSON safe inside an inline <script>: no "</", no "<!--", no raw U+2028/U+2029. */
export function scriptSafeJson(json: string): string {
  return json
    .replace(/<\//g, '<\\/')
    .replace(/<!--/g, '\\u003c!--')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function renderHtml(indexHtml: string, json: string): string | null {
  const i = indexHtml.indexOf(HTML_TAG);
  if (i < 0) return null;
  // Concatenate instead of String.replace so "$&"-style sequences in the data are never interpreted.
  const inline = `<script>window.HF_ATRISK_SNAPSHOT = ${scriptSafeJson(json)};</script>`;
  return indexHtml.slice(0, i) + inline + indexHtml.slice(i + HTML_TAG.length);
}

/** Markdown table cell text: escape link/table syntax ([ ] ( ) \ |) and flatten line breaks. */
export function mdCell(s: string): string {
  return s.replace(/[[\]()\\|]/g, (ch) => `\\${ch}`).replace(/[\r\n]+/g, ' ');
}

/** Link target for a repo: each path segment percent-encoded; parentheses too, so the link cannot end early. */
export function hubLink(id: string): string {
  return `https://huggingface.co/${encId(id).replace(/\(/g, '%28').replace(/\)/g, '%29')}`;
}

export function renderMarkdown(s: Snapshot): string {
  const top = s.rows.slice(0, 100);
  const lines = [
    `# Hugging Face repos at risk under the ${s.bill.name} (snapshot)`,
    '',
    `- Generated: ${s.generatedAt} (${s.generator})`,
    `- Rows: ${s.stats.rows} (table shows the top ${top.length} by 30-day downloads)`,
    `- Total size: ${humanBytes(s.stats.totalBytes)} (${s.stats.totalBytes} bytes)`,
    `- Bill status: ${s.bill.status}`,
    '',
    '| # | Repo | Relation | Root | Params | Size | Downloads (30d) | Risk |',
    '|---:|---|---|---|---:|---:|---:|---|',
  ];
  top.forEach((r, i) => {
    const repo = `[${mdCell(r.id)}](${hubLink(r.id)})`;
    const root = r.root ? mdCell(r.root) : '-';
    lines.push(
      `| ${i + 1} | ${repo} | ${r.relation} | ${root} | ${humanParams(r.params)} | ${humanBytes(r.sizeBytes)} | ` +
        `${r.downloads} | ${r.risk} |`,
    );
  });
  return `${lines.join('\n')}\n`;
}

export function csvField(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = String(v);
  // Spreadsheet formula guard: a leading = + - @ TAB or CR would be evaluated as a formula.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV text without the byte order mark (renderOutputs adds it to the file). */
export function renderCsv(rows: Row[]): string {
  const cols = [
    'id', 'tier', 'relation', 'root', 'seed', 'country', 'authorType', 'risk', 'signals', 'params', 'sizeBytes',
    'downloads', 'likes', 'license', 'gated', 'sha', 'lastModified', 'url',
  ];
  const out = [cols.join(',')];
  for (const r of rows) {
    const vals = [
      r.id, r.tier, r.relation, r.root, r.seed, r.country, r.authorType, r.risk, r.signals.join(';'), r.params,
      r.sizeBytes, r.downloads, r.likes, r.license, r.gated, r.sha, r.lastModified, `https://huggingface.co/${r.id}`,
    ];
    out.push(vals.map(csvField).join(','));
  }
  return `${out.join('\n')}\n`;
}

/** snapshot.js and the page (null without index.html or its data tag): what a scan and --html-only both write. */
export function renderPage(s: Snapshot, indexHtml: string | null): { js: string; html: string | null } {
  const json = JSON.stringify(s, null, 2);
  return {
    js: `window.HF_ATRISK_SNAPSHOT = ${json};\n`,
    html: indexHtml === null ? null : renderHtml(indexHtml, json),
  };
}

export function renderOutputs(s: Snapshot, indexHtml: string | null): Outputs {
  const page = renderPage(s, indexHtml);
  return {
    json: `${JSON.stringify(s, null, 2)}\n`,
    js: page.js,
    md: renderMarkdown(s),
    csv: CSV_BOM + renderCsv(s.rows),
    html: page.html,
  };
}
