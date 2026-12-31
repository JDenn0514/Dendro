// The images that the intake agents see: a 440 px copy of each photo for the judges, and contact
// sheets for the rankers. Both stay in pipeline/cache/, which git ignores. The copies and the tiles
// carry the opaque photo code only. This module does not load sharp: the CLI passes the image work in.
import fs from 'node:fs';
import path from 'node:path';

import { downloadFailed, type Candidate } from './candidates.ts';
import type { Http } from './http.ts';
import { sha256Hex, type Resize } from './images.ts';
import type { Groups } from './intake.ts';

/** The size that the learner sees, and the quality of the eval's copies. */
export const APP_PX = 440;
export const APP_QUALITY = 85;

/** A contact sheet holds 9 tiles in a 3 by 3 grid. */
export const PER_SHEET = 9;
export const SHEET_COLUMNS = 3;

export interface Tile {
  file: string;
  /** The photo code, printed on the tile. */
  label: string;
}

/** Draws one contact sheet to `out`. The real one is `sharpCompose`. A test passes a fake. */
export type Compose = (tiles: Tile[], out: string) => Promise<void>;

/** `pipeline/cache/intake/<name>`: the copies and the sheets of one run. */
export function intakeCache(root: string, name: string): string {
  return path.join(root, 'pipeline', 'cache', 'intake', name);
}

export function appPath(root: string, name: string, code: string): string {
  return path.join(intakeCache(root, name), 'app', `${code}.jpg`);
}

/** A concept cell such as bark/plated-bark has a slash, so its folder is bark.plated-bark. */
export function sheetDir(root: string, name: string, cell: string): string {
  return path.join(intakeCache(root, name), 'sheets', cell.replace(/\//g, '.'));
}

const IMAGE_STARTS: number[][] = [
  [0xff, 0xd8, 0xff], // JPEG
  [0x89, 0x50, 0x4e, 0x47], // PNG
  [0x47, 0x49, 0x46, 0x38], // GIF
  [0x52, 0x49, 0x46, 0x46], // WebP
  [0x49, 0x49, 0x2a, 0x00], // TIFF
  [0x4d, 0x4d, 0x00, 0x2a], // TIFF
];

/**
 * True for the first bytes of an image file. An error page can come back with status 200, and the
 * HTTP layer gives no content type, so the bytes decide.
 */
export function looksLikeImage(bytes: Uint8Array): boolean {
  return IMAGE_STARTS.some((start) => start.every((byte, i) => bytes[i] === byte));
}

/**
 * The bytes of the original. When the cached file is gone, it comes again from its URL, through
 * the run's HTTP layer. The photo is never skipped or replaced: a failed download, a page that is
 * not an image, and a file that changed at its URL each throw, with the candidate and the host.
 */
export async function originalBytes(root: string, candidate: Candidate, http: Http): Promise<Uint8Array> {
  if (candidate.local !== null) {
    const file = path.join(root, candidate.local);
    if (fs.existsSync(file)) return fs.readFileSync(file);
  }
  const { host } = new URL(candidate.file_url);
  const stop = (why: string): never => {
    throw new Error(`candidate ${candidate.id} (${candidate.target}): ${why} from ${host}: ${candidate.file_url}`);
  };
  const result = await http.getBytes(candidate.file_url);
  if (!result.ok || result.bytes === null) return stop(`the download failed (${result.error ?? result.status})`);
  const { bytes } = result;
  if (!looksLikeImage(bytes)) return stop('no image came back. Run the command again with --refresh. The answer is');
  const hash = sha256Hex(bytes);
  if (candidate.file_hash !== null && candidate.file_hash !== hash) {
    return stop('the file is not the one that photos fetch saved. It came');
  }
  const local = candidate.local ?? path.join('pipeline', 'cache', candidate.source_key, `${hash}.jpg`);
  const file = path.join(root, local);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return bytes;
}

/** Writes the 440 px copy as the eval made it: EXIF rotate, fit inside, quality 85. */
export async function appCopy(bytes: Uint8Array, out: string, resize: Resize, label: string): Promise<void> {
  let copy: Uint8Array;
  try {
    copy = await resize(bytes, APP_PX, APP_QUALITY);
  } catch (error) {
    throw new Error(`candidate ${label}: the image does not decode: ${(error as Error).message}`);
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, copy);
}

/** `app/ids.json`: which candidate each copy shows. The agents never read it. */
const copyIds = (root: string, name: string): string => path.join(intakeCache(root, name), 'app', 'ids.json');

/**
 * Makes each copy that is not there yet. A copy under the code of another candidate, such as one of
 * an earlier run with the same name, is made again. The first failure throws.
 */
export async function makeCopies(input: {
  root: string;
  name: string;
  photos: Candidate[];
  codes: Record<string, string>;
  http: Http;
  resize: Resize;
}): Promise<void> {
  const { root, name, http, resize } = input;
  const file = copyIds(root, name);
  const ids: Record<string, string> = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  for (const photo of input.photos) {
    if (downloadFailed(photo)) throw new Error(`candidate ${photo.id} has no photo: its download failed`);
    const code = input.codes[photo.id];
    const out = appPath(root, name, code);
    if (fs.existsSync(out) && ids[code] === photo.id) continue;
    await appCopy(await originalBytes(root, photo, http), out, resize, photo.id);
    ids[code] = photo.id;
    fs.writeFileSync(file, JSON.stringify(ids), 'utf8');
  }
}

export interface Sheet {
  file: string;
  codes: string[];
}

/** The sheets of a cell, by group, with at most 9 photos on each: `<dir>/<group>-<n>.jpg`. */
export function sheetsFor(dir: string, groups: Groups): Sheet[] {
  return Object.entries(groups).flatMap(([group, codes]) => {
    const sheets: Sheet[] = [];
    for (let at = 0; at < codes.length; at += PER_SHEET) {
      sheets.push({
        file: path.join(dir, `${group}-${at / PER_SHEET + 1}.jpg`),
        codes: codes.slice(at, at + PER_SHEET),
      });
    }
    return sheets;
  });
}

/** Draws the contact sheets of one cell. `groups` holds photo codes. Returns the sheets in order. */
export async function contactSheets(
  dir: string,
  groups: Groups,
  copyOf: (code: string) => string,
  compose: Compose,
): Promise<Sheet[]> {
  const sheets = sheetsFor(dir, groups);
  fs.mkdirSync(dir, { recursive: true });
  for (const sheet of sheets) {
    await compose(sheet.codes.map((code) => ({ file: copyOf(code), label: code })), sheet.file);
  }
  return sheets;
}
