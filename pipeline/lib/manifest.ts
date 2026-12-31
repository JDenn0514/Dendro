import type { Candidate } from './candidates.ts';
import { approvedVerdicts } from './verdicts.ts';
import { PHOTO_FIELD_NAMES } from './verdicts.ts';
import type { PhotoFields, Verdict } from './verdicts.ts';
import { JPEG_QUALITY, MAX_SIDE, objectKey, sha256Hex } from './images.ts';
import type { Resize } from './images.ts';
import type { Storage } from './storage.ts';

/** The photo fields are on a row that came through the photo intake, and on no other. */
export interface ManifestRow extends Partial<PhotoFields> {
  hash: string;
  target: string;
  channel: string;
  source: string;
  author: string;
  license: string;
  origin: string;
  tags: string[];
  checked_by: string;
  checked_at: string;
  note: string;
  /** Set on a photo the app holds back for now. The file stays in the bucket. */
  difficulty?: Difficulty;
  retired?: boolean;
  retired_reason?: string;
  retired_at?: string;
}

/** The one difficulty a row can carry. A row with no field is a normal photo. */
export const DIFFICULTIES = ['hard'] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

/** The verdict tag that makes the build give a new row `difficulty: "hard"`. */
export const HARD_TAG = 'hard';

export interface PublishDeps {
  storage: Storage;
  resize: Resize;
  // The caller owns the path. Task 14 builds this from deps.root.
  readLocal: (path: string) => Uint8Array;
}

// The app prints these three as the photo credit, so an empty one reaches a page.
const CREDIT_FIELDS: ('author' | 'source' | 'license')[] = ['author', 'source', 'license'];

export async function publishApproved(input: {
  deps: PublishDeps;
  candidates: Candidate[];
  verdicts: Verdict[];
  rows: ManifestRow[];
}): Promise<{
  rows: ManifestRow[];
  uploaded: string[];
  skipped: string[];
  /** Candidate id to the hash of its resized bytes, for every approved candidate. */
  hashes: Record<string, string>;
}> {
  const { deps } = input;
  const byId = new Map<string, Candidate>();
  for (const candidate of input.candidates) byId.set(candidate.id, candidate);

  const rows = input.rows.slice();
  const uploaded: string[] = [];
  const skipped: string[] = [];
  const hashes: Record<string, string> = {};

  // approvedVerdicts applies the last-row-wins rule, so an approve the owner
  // later rejected never reaches the bucket.
  for (const verdict of approvedVerdicts(input.verdicts)) {
    const candidate = byId.get(verdict.candidate_id);
    if (candidate === undefined) {
      throw new Error(`no candidate for approved verdict ${verdict.candidate_id}`);
    }
    if (candidate.local === null) {
      throw new Error(`candidate ${candidate.id} has no cached file`);
    }
    for (const field of CREDIT_FIELDS) {
      if (candidate[field].trim() === '') {
        throw new Error(`candidate ${candidate.id} has an empty ${field}`);
      }
    }
    // validateVerdicts (Task 9) rejects this before the CLI gets here. The
    // guard holds for a direct caller.
    if (verdict.channel === null) {
      throw new Error(`candidate ${candidate.id} has no channel`);
    }
    const channel = verdict.channel;

    const original = deps.readLocal(candidate.local);
    const resized = await deps.resize(original, MAX_SIDE, JPEG_QUALITY);
    const hash = sha256Hex(resized);
    hashes[candidate.id] = hash;
    const key = objectKey(hash);

    // `images retire` removed this object, and the approved verdict is still in the run.
    // Without this the next build puts the same bytes back at the same public url, which
    // is the one thing a takedown must not do. The row stays as it is.
    const retired = rows.some(
      (row) =>
        row.hash === hash
        && row.target === candidate.target
        && row.channel === channel
        && row.retired === true,
    );
    if (retired) {
      skipped.push(key);
      continue;
    }

    if (await deps.storage.head(key)) {
      skipped.push(key);
    } else {
      await deps.storage.put(key, resized, 'image/jpeg');
      uploaded.push(key);
    }

    const present = rows.some(
      (row) => row.hash === hash && row.target === candidate.target && row.channel === channel,
    );
    // A row already in the manifest keeps its difficulty. The owner may have cleared it.
    if (present) continue;

    // Field order is the app manifest's order. A person reads the JSON diff.
    const row: ManifestRow = {
      hash,
      target: candidate.target,
      channel,
      source: candidate.source,
      author: candidate.author,
      license: candidate.license,
      origin: candidate.origin,
      tags: verdict.tags.slice(),
      checked_by: verdict.checked_by,
      checked_at: verdict.checked_at,
      note: verdict.note,
    };
    const { photo } = verdict;
    if (photo !== undefined) {
      for (const name of PHOTO_FIELD_NAMES) Object.assign(row, { [name]: photo[name] });
    }
    // The app holds a hard photo back until it reads the difficulty step itself.
    if (approvedHard(verdict)) row.difficulty = 'hard';
    rows.push(row);
  }

  return { rows, uploaded, skipped, hashes };
}

/**
 * The build gives the new row of this approve `difficulty: "hard"`. An intake approve is hard
 * at difficulty step 3 (spec ruling 4). An older approve is hard when it has the `hard` tag.
 */
function approvedHard(verdict: Verdict): boolean {
  if (verdict.photo !== undefined) return verdict.photo.step === 3;
  return verdict.tags.includes(HARD_TAG);
}

// Pure. The caller removes the object after the validator and the append-only
// check pass.
export function retireRows(
  rows: ManifestRow[],
  hash: string,
  reason: string,
  at: string,
): { rows: ManifestRow[]; retired: number } {
  let retired = 0;
  const next = rows.map((row) => {
    if (row.hash !== hash) return row;
    retired += 1;
    return { ...row, retired: true, retired_reason: reason, retired_at: at };
  });
  return { rows: next, retired };
}

/**
 * Pure. Sets or clears `difficulty` on every row that carries the hash, the rows
 * `retireRows` would touch. `null` clears it. `changed` counts the rows whose value
 * moved, so a second identical call reports 0. The object in the bucket is not touched.
 */
export function setDifficulty(
  rows: ManifestRow[],
  hash: string,
  difficulty: Difficulty | null,
): { rows: ManifestRow[]; matched: number; changed: number } {
  let matched = 0;
  let changed = 0;
  const next = rows.map((row) => {
    if (row.hash !== hash) return row;
    matched += 1;
    if ((row.difficulty ?? null) === difficulty) return row;
    changed += 1;
    if (difficulty !== null) return { ...row, difficulty };
    const { difficulty: _cleared, ...rest } = row;
    return rest;
  });
  return { rows: next, matched, changed };
}

/**
 * Pure. Sets the photo fields on every row that carries the hash, and keeps `difficulty` in line
 * with the difficulty step: `hard` at step 3, and no value at step 1 or 2 (spec ruling 4). The
 * fields go where `publishApproved` puts them.
 */
export function setPhotoFields(
  rows: ManifestRow[],
  hash: string,
  fields: PhotoFields,
): { rows: ManifestRow[]; matched: number } {
  let matched = 0;
  const next = rows.map((row) => {
    if (row.hash !== hash) return row;
    matched += 1;
    const { difficulty: _old, retired, retired_reason, retired_at, ...rest } = row;
    const out: ManifestRow = { ...rest };
    for (const name of PHOTO_FIELD_NAMES) {
      delete out[name];
      Object.assign(out, { [name]: fields[name] });
    }
    if (fields.step === 3) out.difficulty = 'hard';
    return retired === undefined ? out : { ...out, retired, retired_reason, retired_at };
  });
  return { rows: next, matched };
}

/**
 * Pure. The ids of the approved candidates whose manifest row is hard and not retired.
 * `photos fetch` has no image hash, so a row matches on the target, the channel of the
 * approve, and the origin. `publishApproved` copies all three from the candidate.
 * An approve with no row yet is hard when the build gives its row `difficulty: "hard"`. A
 * row that is there wins over the approve.
 */
export function hardCandidateIds(
  rows: ManifestRow[],
  candidates: Candidate[],
  verdicts: Verdict[],
): Set<string> {
  const keyOf = (target: string, channel: string, origin: string): string =>
    `${target}|${channel}|${origin}`;
  const hard = new Set(
    rows
      .filter((row) => row.difficulty === 'hard' && row.retired !== true)
      .map((row) => keyOf(row.target, row.channel, row.origin)),
  );
  const present = new Set(rows.map((row) => keyOf(row.target, row.channel, row.origin)));
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const ids = new Set<string>();
  for (const verdict of approvedVerdicts(verdicts)) {
    const candidate = byId.get(verdict.candidate_id);
    if (candidate === undefined || verdict.channel === null) continue;
    const key = keyOf(candidate.target, verdict.channel, candidate.origin);
    const pending = !present.has(key) && approvedHard(verdict);
    if (hard.has(key) || pending) ids.add(candidate.id);
  }
  return ids;
}

/** Pure. The rows of one target the app shows: not retired and not hard. */
export function shownRows(rows: ManifestRow[], target: string): ManifestRow[] {
  return rows.filter(
    (row) => row.target === target && row.retired !== true && row.difficulty !== 'hard',
  );
}
