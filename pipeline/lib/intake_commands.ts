import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { baseRef, baseResolved } from './command_support.ts';
import type { CliDeps } from './commands.ts';
import { sha256Hex } from './hash.ts';
import { gitShowOf } from './ids.ts';
import { asRecord, asString } from './json_fields.ts';
import { parseFlags } from './run.ts';

/** The record of the intake method: the models, the rule, and the sha256 of each frozen file. */
export const FROZEN_PATH = 'pipeline/intake/frozen.json';

/**
 * Checks the frozen intake files against the record at the base ref, not the record of this
 * checkout. So a change cannot move a frozen file and its hash together (ruling 6 of
 * 2026-11-17). It uses node and git only, because CI runs it with no node_modules.
 */
export async function intakeFrozen(rest: string[], deps: CliDeps): Promise<number> {
  const base = baseRef(parseFlags(rest));
  if (!baseResolved(deps, base)) return 1;
  const text = gitShowOf(deps.exec, base)(FROZEN_PATH);
  if (text === null) {
    console.log(`${base} has no ${FROZEN_PATH}, so there is nothing to check`);
    return 0;
  }
  const hashes = asRecord(asRecord(JSON.parse(text))?.sha256);
  if (hashes === null || Object.keys(hashes).length === 0) {
    console.error(`${FROZEN_PATH} at ${base} has no sha256 map`);
    return 1;
  }

  const errors: string[] = [];
  const read = (file: string): Uint8Array | null => {
    const full = path.join(deps.root, ...file.split('/'));
    return fs.existsSync(full) ? fs.readFileSync(full) : null;
  };
  for (const [file, want] of Object.entries(hashes)) {
    const bytes = read(file);
    if (bytes === null) errors.push(`${file} is frozen at ${base}, and it is missing`);
    else if (sha256Hex(bytes) !== asString(want)) {
      errors.push(`${file} is frozen at ${base}, and it changed`);
    }
  }
  // The exec trims what git prints, so the text of `git show` cannot prove that the record
  // has the same bytes. The blob id of the file can.
  const blob = deps.exec('git', ['rev-parse', '--verify', `${base}:${FROZEN_PATH}`]);
  if (blob.code !== 0) throw new Error(`git rev-parse failed with code ${blob.code}: ${blob.out}`);
  const record = read(FROZEN_PATH);
  if (record === null) errors.push(`${FROZEN_PATH} is missing`);
  else if (gitBlobId(record) !== blob.out.trim()) {
    errors.push(`${FROZEN_PATH} differs from the record at ${base}`);
  }

  for (const message of errors) console.error(message);
  if (errors.length > 0) {
    console.error('A change to a frozen intake file is a new method. It needs a new eval and the owner.');
    return 1;
  }
  console.log(`the frozen intake files match ${base}`);
  return 0;
}

/** The id that git gives a file with these bytes. */
function gitBlobId(bytes: Uint8Array): string {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}
