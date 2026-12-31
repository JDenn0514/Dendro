import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { sha256Hex } from '../lib/hash.ts';

const ROOT = path.join(import.meta.dirname, '..', '..');
const EVAL = 'evals/2026-10-14-intake-eval';
const read = (file: string): Buffer => fs.readFileSync(path.join(ROOT, ...file.split('/')));

const frozen = JSON.parse(read('pipeline/intake/frozen.json').toString('utf8'));
const evalFrozen = JSON.parse(read(`${EVAL}/frozen.json`).toString('utf8'));

/** Each copy, and the eval file that it copies. */
const COPIES: Record<string, string> = {
  'app/logic/step.js': 'lib/step.mjs',
  'pipeline/intake/judge-V1.md': 'briefs/judge-V1.md',
  'pipeline/intake/schemas.mjs': 'lib/schemas.mjs',
};

for (const [copy, source] of Object.entries(COPIES)) {
  test(`${copy} has the sha256 that the eval froze`, () => {
    assert.equal(sha256Hex(read(copy)), evalFrozen.sha256[source], `${copy} changed`);
    assert.equal(frozen.sha256[copy], evalFrozen.sha256[source]);
  });
}

test('pipeline/intake/rank.md is the ranking brief of the eval', () => {
  const copy = 'pipeline/intake/rank.md';
  assert.equal(sha256Hex(read(copy)), sha256Hex(read(`${EVAL}/briefs/rank.md`)), `${copy} changed`);
  assert.equal(frozen.sha256[copy], sha256Hex(read(copy)));
});

test('the method record holds the set-up that the eval froze', () => {
  assert.equal(frozen.variant, evalFrozen.variant);
  assert.equal(frozen.rule, evalFrozen.rule);
  assert.equal(frozen.batch, evalFrozen.batch);
  for (const model of ['sonnet', 'haiku']) assert.equal(frozen.effort, evalFrozen.effort[model]);
  assert.deepEqual(frozen.models, {
    reject: 'claude-haiku-5-5',
    judge: 'claude-sonnet-5-5',
    rank: 'claude-sonnet-5-5',
  });
  assert.equal(Object.keys(frozen.sha256).length, 4);
});

test('app/logic/step.js has no import', () => {
  assert.doesNotMatch(read('app/logic/step.js').toString('utf8'), /^\s*import\b|\bimport\(|\brequire\(/m);
});
