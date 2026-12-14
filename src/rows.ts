// Building one snapshot row from data already fetched. Pure: no requests, no clock, no logging.

import type { AuthorType, FileEntry, Relation, Row, Seed, SeedsFile, Tier } from '../schema.ts';
import { riskOf } from '../schema.ts';
import type { HubItem, Sibling, WalkResult } from './common.ts';
import { cmpId, ggufTotal, lower, num, ownerOf, stTotal, tagsOf } from './common.ts';
import { declaredParents, normRelation, resolveParams, signalsFor } from './lineage.ts';

const WEIGHT_EXT = ['.gguf', '.safetensors', '.bin', '.pt', '.pth', '.ckpt', '.onnx', '.npz', '.tflite'];
export const MAX_FILES = 60;

export function normGated(v: unknown): Row['gated'] {
  if (v === 'auto' || v === 'manual') return v;
  // Defensive: a bare `true` still means access is gated; report the stricter mode.
  if (v === true) return 'manual';
  return false;
}

export function licenseOf(item: HubItem | undefined): string | null {
  if (!item) return null;
  const l = item.cardData ? item.cardData.license : undefined;
  if (typeof l === 'string' && l.trim()) return l.trim();
  if (Array.isArray(l)) {
    const parts = l.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim());
    if (parts.length) return parts.join(', ');
  }
  const tag = tagsOf(item).find((t) => t.startsWith('license:'));
  return tag ? tag.slice('license:'.length) : null;
}

export function inferFormats(names: string[], tags: string[], library: string | null): string[] {
  const n = names.map(lower);
  const t = new Set(tags.map(lower));
  const lib = library ? lower(library) : '';
  const out: string[] = [];
  if (n.some((x) => x.endsWith('.gguf')) || t.has('gguf') || lib === 'gguf') out.push('gguf');
  if (n.some((x) => x.endsWith('.safetensors')) || t.has('safetensors')) out.push('safetensors');
  if (t.has('mlx') || lib === 'mlx') out.push('mlx');
  if (n.some((x) => x.endsWith('.onnx')) || t.has('onnx') || lib === 'onnx') out.push('onnx');
  return out;
}

function siblingSize(s: Sibling): number {
  return num(s && s.size) ?? num(s && s.lfs && s.lfs.size) ?? 0;
}

export function weightFiles(siblings: Sibling[]): { files: FileEntry[]; truncated: boolean } {
  const all: FileEntry[] = [];
  for (const s of siblings) {
    if (!s || typeof s.rfilename !== 'string') continue;
    const name = lower(s.rfilename);
    if (!WEIGHT_EXT.some((e) => name.endsWith(e))) continue;
    const sha = s.lfs && typeof s.lfs.sha256 === 'string' ? s.lfs.sha256 : null;
    all.push({ path: s.rfilename, size: siblingSize(s), sha256: sha });
  }
  all.sort((a, b) => b.size - a.size || cmpId(a.path, b.path));
  return { files: all.slice(0, MAX_FILES), truncated: all.length > MAX_FILES };
}

/** Uploading account: the `author` field when present, else the owner part of the id. */
export function authorOf(c: { id: string; item: HubItem }): string {
  return typeof c.item.author === 'string' && c.item.author ? c.item.author : ownerOf(c.id);
}

export interface RowInput {
  cand: { id: string; tier: Tier; item: HubItem };
  /** Single-repo response (with siblings) for this repo. */
  detail: HubItem;
  walk: WalkResult;
  /** Seed the row is attributed to (origin: uploader; derived: owner of root; name-match: keyword seed). */
  seed: Seed;
  authorType: AuthorType;
  keywords: Pick<SeedsFile, 'safeguardKeywords' | 'cyberKeywords'>;
  /** Known safetensors total of an ancestor (from data already in hand), or null. */
  stOf: (id: string) => number | null;
}

export function buildRow(x: RowInput): Row {
  const { cand: c, detail, walk: w, seed } = x;
  const item = c.item;
  const own = declaredParents(item);
  const ownDetail = declaredParents(detail);
  const declared = own.ids.length > 0 || ownDetail.ids.length > 0;
  const rawRel = own.ids.length ? own.rawRelation : ownDetail.rawRelation;
  let relation: Relation;
  if (c.tier === 'origin') relation = declared ? normRelation(rawRel) : 'original';
  else relation = declared ? normRelation(rawRel) : 'unknown';
  const tags = Array.isArray(detail.tags) ? tagsOf(detail) : tagsOf(item);
  const signals = signalsFor(
    { tier: c.tier, declared, lineage: w.lineage, authorType: x.authorType, id: c.id, tags },
    x.keywords,
  );
  const siblings = Array.isArray(detail.siblings) ? detail.siblings : null;
  const wf = siblings ? weightFiles(siblings) : { files: [], truncated: false };
  const library = item.library_name ?? detail.library_name ?? null;
  return {
    id: c.id,
    author: authorOf(c),
    authorType: x.authorType,
    tier: c.tier,
    relation,
    country: seed.country,
    seed: seed.handle,
    root: w.root,
    lineage: w.lineage,
    signals,
    risk: riskOf(c.tier, signals),
    params: resolveParams(
      stTotal(detail) ?? stTotal(item),
      ggufTotal(detail) ?? ggufTotal(item),
      relation,
      w.lineage,
      x.stOf,
    ),
    sizeBytes: siblings ? siblings.reduce((a, s) => a + siblingSize(s), 0) : null,
    nFiles: siblings ? siblings.length : null,
    files: wf.files,
    filesTruncated: wf.truncated,
    downloads: num(item.downloads) ?? 0,
    downloadsAllTime: num(item.downloadsAllTime),
    likes: num(item.likes) ?? 0,
    license: licenseOf(detail) ?? licenseOf(item),
    gated: normGated(detail.gated !== undefined ? detail.gated : item.gated),
    pipeline: item.pipeline_tag ?? detail.pipeline_tag ?? null,
    library,
    formats: inferFormats(siblings ? siblings.map((s) => String(s && s.rfilename)) : [], tags, library),
    sha: detail.sha ?? item.sha ?? null,
    createdAt: item.createdAt ?? detail.createdAt ?? null,
    lastModified: detail.lastModified ?? item.lastModified ?? null,
    modelscope: null,
  };
}
