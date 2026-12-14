// Seeds file: loading, validation, and --only selection.

import type { Seed, SeedsFile } from '../schema.ts';
import { SEEDS_SCHEMA_ID } from '../schema.ts';
import { lower, UsageError } from './common.ts';
import { stripBom } from './fsx.ts';

const COUNTRIES = ['CN', 'RU', 'IR', 'KP'];

/** Parse and validate a seeds file. `where` (the file path) is named in every error. */
export function loadSeeds(text: string, where = 'seeds file'): SeedsFile {
  let sf: SeedsFile;
  try {
    sf = JSON.parse(stripBom(text)) as SeedsFile;
  } catch (e) {
    throw new UsageError(`${where}: not valid JSON (${e instanceof Error ? e.message : String(e)})`);
  }
  const bad = (msg: string) => new UsageError(`${where}: ${msg}`);
  if (!sf || typeof sf !== 'object' || sf.schema !== SEEDS_SCHEMA_ID) throw bad(`"schema" must be "${SEEDS_SCHEMA_ID}"`);
  for (const k of ['seeds', 'safeguardKeywords', 'cyberKeywords', 'sweepKeywords', 'pipelines', 'exclude'] as const) {
    if (!Array.isArray(sf[k])) throw bad(`"${k}" must be an array`);
  }
  // An empty or non-string keyword would match every repo name (or break a query), so reject it up front.
  const strings = (at: string, xs: unknown[]) => {
    xs.forEach((x, i) => {
      if (typeof x !== 'string' || x.trim() === '') throw bad(`${at}[${i}] must be a non-empty string`);
    });
  };
  for (const k of ['safeguardKeywords', 'cyberKeywords', 'sweepKeywords', 'pipelines', 'exclude'] as const) {
    strings(k, sf[k]);
  }
  const handles = new Map<string, number>();
  sf.seeds.forEach((s: unknown, i) => {
    if (typeof s !== 'object' || s === null) throw bad(`seeds[${i}] must be an object`);
    const seed = s as Record<string, unknown>;
    for (const k of ['handle', 'entity', 'hq']) {
      if (typeof seed[k] !== 'string' || (seed[k] as string).trim() === '') {
        throw bad(`seeds[${i}].${k} must be a non-empty string`);
      }
    }
    if (typeof seed.country !== 'string' || !COUNTRIES.includes(seed.country)) {
      throw bad(`seeds[${i}].country must be one of ${COUNTRIES.join(', ')}, got ${JSON.stringify(seed.country)}`);
    }
    const key = lower(seed.handle as string);
    const prev = handles.get(key);
    if (prev !== undefined) throw bad(`seeds[${i}].handle "${seed.handle}" repeats seeds[${prev}] (case is ignored)`);
    handles.set(key, i);
    if (seed.keywords !== undefined) {
      if (!Array.isArray(seed.keywords)) throw bad(`seeds[${i}].keywords must be an array`);
      strings(`seeds[${i}].keywords`, seed.keywords);
    }
  });
  return sf;
}

export function selectSeeds(sf: SeedsFile, only: string[] | null): Seed[] {
  if (!only) return sf.seeds;
  const want = new Map(only.map((h) => [lower(h), h]));
  const picked = sf.seeds.filter((s) => want.has(lower(s.handle)));
  const known = new Set(picked.map((s) => lower(s.handle)));
  const missing = [...want.entries()].filter(([k]) => !known.has(k)).map(([, h]) => h);
  if (missing.length) throw new UsageError(`--only: not in seeds file: ${missing.join(', ')}`);
  return picked;
}
