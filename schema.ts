// Snapshot contract shared by scan.ts (writer, code under src/) and index.html (reader).
// Only erasable TypeScript syntax is used here so the file runs under
// `node --experimental-strip-types` and `bun` without a build step.

export const SCHEMA_ID = 'hf-atrisk-snapshot/1';
export const SEEDS_SCHEMA_ID = 'hf-atrisk-seeds/1';
export const MANIFEST_SCHEMA_ID = 'hf-atrisk-manifest/1';

/** Covered nations under 10 U.S.C. 4872(d), referenced by the FEOC definition (42 U.S.C. 18741(a)(5)(C)). */
export type Country = 'CN' | 'RU' | 'IR' | 'KP';

/** Hugging Face account type of the repo owner. A proxy only: a company lab can run a user-type account. */
export type AuthorType = 'org' | 'user' | 'unknown';

/**
 * origin     = published by a seed account (an entity headquartered in a covered nation)
 * derived    = base_model metadata chain reaches a seed-account repo
 * name-match = repo name contains a seed family keyword, but no lineage metadata was found (weak evidence)
 */
export type Tier = 'origin' | 'derived' | 'name-match';

/**
 * Relation to the immediate parent, as declared on the Hub: `baseModels.relation` when present, otherwise the
 * relation part of the first `base_model:<relation>:<id>` tag. A parent declared only by `cardData.base_model`
 * (or a relation outside the four below) gives `unknown`. `original` = an origin repo with no declared parent.
 */
export type Relation = 'original' | 'quantized' | 'finetune' | 'merge' | 'adapter' | 'unknown';

export type Risk = 'high' | 'elevated' | 'moderate';

/**
 * Evidence flags. They state which rule matched; they are not predictions.
 * Bill references are to the sponsor's copy of the TRACE Act dated 2026-12-07.
 *
 * Keyword scope for safeguard_removed and cyber_keyword (case-insensitive substring): the repo-name part of
 * the row's own id (never the account name), the row's own tags without a `:` (prefixed tags such as
 * `base_model:`, `dataset:`, `license:` are skipped), and the repo-name part of every lineage ancestor.
 */
export type Signal =
  | 'origin_seed' //        owner is a seed account                                   -> Sec. 2(f)(5)(A)(i)
  | 'derived_lineage' //    base_model chain reaches a seed-account repo              -> Sec. 2(f)(5)(A)(ii), (f)(8)
  | 'card_declares_base' // the repo's own metadata names a parent in the covered lineage -> Sec. 2(d)(3)(C) "clearly indicates"
  | 'user_account' //       owner is a user-type account (individual uploader likely) -> Sec. 2(a)(2)(A) government ID
  | 'safeguard_removed' //  keyword match (scope below) on a safeguard-removal keyword -> Sec. 2(f)(15)(B)
  | 'cyber_keyword' //      keyword match (scope below) on an offensive-security keyword (weak) -> Sec. 2(f)(5)(B)(iii), (f)(7)
  | 'name_only'; //         matched by family keyword only, lineage not confirmed

export const SIGNALS: Signal[] = [
  'origin_seed',
  'derived_lineage',
  'card_declares_base',
  'user_account',
  'safeguard_removed',
  'cyber_keyword',
  'name_only',
];

/**
 * Risk label rule (fixed, documented in README):
 *   high     = tier is not origin AND user_account AND (safeguard_removed OR cyber_keyword)
 *   elevated = (tier is not origin AND user_account) OR safeguard_removed OR cyber_keyword
 *   moderate = everything else
 */
export function riskOf(tier: Tier, signals: Signal[]): Risk {
  const has = (s: Signal) => signals.includes(s);
  const flagged = has('safeguard_removed') || has('cyber_keyword');
  if (tier !== 'origin' && has('user_account') && flagged) return 'high';
  if ((tier !== 'origin' && has('user_account')) || flagged) return 'elevated';
  return 'moderate';
}

export interface Seed {
  /** Hugging Face account handle, exact case. */
  handle: string;
  /** Legal or commonly used name of the publishing entity. */
  entity: string;
  country: Country;
  /** Headquarters city (publicly known). */
  hq: string;
  /** Lower-case substrings that identify this publisher's model families in third-party repo names. */
  keywords?: string[];
  /** Public source backing the entity/HQ claim. */
  evidence?: string;
  note?: string;
}

export interface SeedsFile {
  schema: typeof SEEDS_SCHEMA_ID;
  seeds: Seed[];
  /** Substrings (case-insensitive) matched against repo names and plain tags; scope is described at Signal. */
  safeguardKeywords: string[];
  cyberKeywords: string[];
  /** Global keyword searches used to find safeguard-removed derivatives. */
  sweepKeywords: string[];
  /** Pipelines whose global top-download lists are swept for derivatives. */
  pipelines: string[];
  /** Repo ids to skip entirely. */
  exclude: string[];
}

export interface SeedResolved extends Seed {
  accountType: AuthorType;
  hfFullname: string | null;
  numModels: number | null;
}

export interface FileEntry {
  path: string;
  size: number;
  /** LFS sha256 when the file is stored in LFS/Xet, else null. */
  sha256: string | null;
}

export interface Row {
  /** `owner/name` */
  id: string;
  author: string;
  authorType: AuthorType;
  tier: Tier;
  relation: Relation;
  /** Origin rows: country of the uploading seed. Derived and name-match rows: country of the seed at the root of the lineage. */
  country: Country;
  /** Handle of that seed. */
  seed: string;
  /** Top-most seed-account repo in the lineage. For an origin repo without a parent this is its own id. null for name-match. */
  root: string | null;
  /** Ancestors, nearest first: [parent, grandparent, ..., root]. Empty for a root. */
  lineage: string[];
  signals: Signal[];
  risk: Risk;
  /**
   * Parameter count. The repo's own safetensors total when present. Otherwise the nearest lineage ancestor's
   * safetensors total (from data already fetched) is used: always for `quantized`, and for other relations
   * when the own GGUF total is missing or below half of the ancestor's. Else the own GGUF total, or null.
   */
  params: number | null;
  /** Sum of all file sizes at `sha` (full download size). */
  sizeBytes: number | null;
  nFiles: number | null;
  /** Weight files only, largest first, capped. */
  files: FileEntry[];
  filesTruncated: boolean;
  /** Downloads in the last 30 days as reported by the Hub. */
  downloads: number;
  downloadsAllTime: number | null;
  likes: number;
  license: string | null;
  gated: false | 'auto' | 'manual';
  pipeline: string | null;
  library: string | null;
  /** Inferred from file extensions and tags, e.g. ['gguf'], ['safetensors'], ['mlx'], ['onnx']. */
  formats: string[];
  /** Commit hash at scan time. Backup commands pin this revision. */
  sha: string | null;
  createdAt: string | null;
  lastModified: string | null;
  /** URL of a same-name repo confirmed on ModelScope (origin rows only), else null. */
  modelscope: string | null;
}

export interface Snapshot {
  schema: typeof SCHEMA_ID;
  /** ISO 8601 UTC */
  generatedAt: string;
  generator: string;
  bill: { name: string; status: string; textUrl: string; textDate: string; note: string };
  scan: {
    maxRows: number;
    basesPerSeed: number;
    expandBases: number;
    childrenPerBase: number;
    depth: number;
    intervalMs: number;
    requests: number;
    anonymous: boolean;
    /** Optional (absent in older snapshots): the remaining scan options. */
    expandChildren?: number;
    sweepLimit?: number;
    maxWalk?: number;
    modelscope?: boolean;
  };
  seeds: SeedResolved[];
  stats: {
    rows: number;
    byTier: Record<Tier, number>;
    byRisk: Record<Risk, number>;
    byCountry: Partial<Record<Country, number>>;
    totalBytes: number;
    uniqueAuthors: number;
  };
  rows: Row[];
}

/** Export written by the GUI for the items a user selected. */
export interface Manifest {
  schema: typeof MANIFEST_SCHEMA_ID;
  createdAt: string;
  snapshotGeneratedAt: string | null;
  dest: string;
  items: {
    id: string;
    sha: string | null;
    license: string | null;
    root: string | null;
    relation: Relation;
    /** Files the user picked; empty array means the whole repo. */
    files: FileEntry[];
    sizeBytes: number | null;
  }[];
}
