import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import type { Step } from '../lib/intake.ts';
import {
  drawPicks,
  haikuSplit,
  ladderState,
  observeReport,
  seedOf,
  wilsonLower,
  type AgreementCheck,
  type AgreementRow,
  type DrawItem,
  type LadderConfig,
  type Rung,
} from '../lib/intake_ladder.ts';
import { REPO } from './intake_helpers.ts';

const NULLS = JSON.parse(fs.readFileSync(path.join(REPO, 'pipeline/intake/ladder.json'), 'utf8')) as LadderConfig;
const SET: LadderConfig = { bar: { step1: 0.88, other: 0.88 }, min_checked: 100, window: 5, rung: null };

const items = (counts: Record<Step, number>): DrawItem[] =>
  ([1, 2, 3] as Step[]).flatMap((step) =>
    Array.from({ length: counts[step] }, (_, i) => ({ id: `${step}-${i}`, step, thin_cell: false })));
const perStep = (drawn: Map<string, unknown>): number[] =>
  [1, 2, 3].map((step) => [...drawn.keys()].filter((id) => id.startsWith(`${step}-`)).length);

const check = (id: string, step: Step, keep: boolean, over: Partial<AgreementCheck> = {}): AgreementCheck => ({
  candidate_id: id, target: 'QUAL', part: 'leaf', step, thin_cell: false, how: 'all', keep,
  owner_step: keep ? step : null, haiku_keep: true, haiku_step: step, ...over,
});

/** A checked run, with `kept` of `n` picks kept in each stratum. */
function runRow(n: number, kept: number, over: Partial<AgreementRow> = {}): AgreementRow {
  const day = over.at ?? '2026-12-01T00:00:00Z';
  const checks = ([1, 2] as Step[]).flatMap((step) =>
    Array.from({ length: n }, (_, i) => check(`${step}-${i}`, step, i < kept)));
  return { run: `run-${day}`, sheet: day, at: day, rung: 1, ladder: 1, widened: [], checks, flags: [], answered: [], ...over };
}
const at = (day: number, ladder: Rung = 1): Partial<AgreementRow> =>
  ({ at: `2026-12-0${day}T00:00:00Z`, ladder, rung: ladder });

test('rung 1 shows every pick', () => {
  assert.deepEqual([...new Set(drawPicks(items({ 1: 3, 2: 2, 3: 1 }), 1, 7).values())], ['all']);
});

test('rung 2 shows every step 1 pick and thin-cell photo, and draws at least 30 of the others', () => {
  const list = items({ 1: 40, 2: 100, 3: 100 });
  list[150].thin_cell = true;
  const drawn = drawPicks(list, 2, seedOf('demo'));
  assert.equal([...drawn.values()].filter((how) => how === 'census').length, 41);
  assert.equal(drawn.get(list[150].id), 'census');
  assert.equal([...drawn.values()].filter((how) => how === 'draw').length, 40);
  assert.equal(drawPicks(items({ 1: 0, 2: 60, 3: 40 }), 2, 1).size, 30);
  assert.equal(drawPicks(items({ 1: 0, 2: 12, 3: 5 }), 2, 1).size, 17);
});

test('a second draw with the same run name gives the same photos, and another name does not', () => {
  const list = items({ 1: 40, 2: 100, 3: 100 });
  const ids = (name: string, rung: Rung): string[] => [...drawPicks(list, rung, seedOf(name)).keys()];
  for (const rung of [2, 3] as Rung[]) {
    assert.deepEqual(ids('demo', rung), ids('demo', rung));
    assert.notDeepEqual(ids('demo', rung), ids('demo2', rung));
  }
});

test('rung 3 draws 20%, 10%, and 5% of the steps, and grows to 30 with the same weights', () => {
  assert.deepEqual(perStep(drawPicks(items({ 1: 200, 2: 200, 3: 200 }), 3, 1)), [40, 20, 10]);
  assert.deepEqual(perStep(drawPicks(items({ 1: 50, 2: 50, 3: 50 }), 3, 1)), [17, 9, 4]);
  assert.deepEqual(perStep(drawPicks(items({ 1: 5, 2: 5, 3: 2 }), 3, 1)), [5, 5, 2]);
  assert.deepEqual(perStep(drawPicks(items({ 1: 0, 2: 40, 3: 0 }), 3, 1)), [0, 30, 0]);
});

test('the Wilson lower bound of 141 of 150 is 0.890', () => {
  assert.equal(wilsonLower(141, 150).toFixed(3), '0.890');
  assert.equal(wilsonLower(0, 0), 0);
});

test('the committed ladder.json has no bar, so the ladder observes on rung 1', () => {
  assert.deepEqual(NULLS, { bar: { step1: null, other: null }, min_checked: null, window: 5, rung: null });
  const state = ladderState([runRow(200, 200)], NULLS);
  assert.deepEqual([state.rung, state.observe], [1, true]);
  assert.match(state.why, /^observe/);
});

test('the ladder moves down one rung with enough checks and a lower bound at the bar', () => {
  assert.equal(ladderState([runRow(100, 99)], SET).rung, 2);
  const few = ladderState([runRow(99, 99)], SET);
  assert.equal(few.rung, 1);
  assert.match(few.why, /step1 has 99 of the 100 checks/);
  const low = ladderState([runRow(100, 90)], SET);
  assert.equal(low.rung, 1);
  assert.match(low.why, /the lower bound of step1 is below/);
});

test('a move down needs new checks of each stratum after the last move down', () => {
  const rows = [runRow(100, 99, at(1)), runRow(60, 60, at(2, 2))];
  const state = ladderState(rows, SET);
  assert.equal(state.rung, 2);
  assert.equal(state.strata.step1.since_down, 60);
  assert.equal(ladderState([...rows, runRow(40, 40, at(3, 2))], SET).rung, 3);
  assert.equal(ladderState([...rows, runRow(40, 40, at(3, 2)), runRow(200, 200, at(4, 3))], SET).rung, 3);
});

test('a keep share below its bar in either stratum moves the ladder up one rung', () => {
  const bad = runRow(100, 99, at(2, 3));
  bad.checks = bad.checks.map((one, i) => (one.step === 2 && i % 4 === 0 ? { ...one, keep: false } : one));
  const state = ladderState([bad], SET);
  assert.equal(state.rung, 2);
  assert.match(state.why, /keep share of other is below its bar/);
  assert.equal(ladderState([{ ...bad, ladder: 1 }], SET).rung, 1);
});

test('the window drops old runs, and a widen check stays out of the pooled share', () => {
  const old = runRow(100, 0, at(1));
  const news = [2, 3, 4, 5, 6].map((day) => runRow(30, 30, at(day)));
  assert.equal(ladderState([old, ...news], SET).strata.step1.share, 1);
  const widen = runRow(50, 0, at(7));
  widen.checks = widen.checks.map((one) => ({ ...one, how: 'widen' }));
  const state = ladderState([...news, widen], SET);
  assert.equal(state.strata.step1.checked, 150);
  assert.equal(state.runs.length, 5);
});

test('the rung that the owner sets wins', () => {
  assert.equal(ladderState([], { ...NULLS, rung: 3 }).rung, 3);
  assert.equal(ladderState([runRow(100, 10)], { ...SET, rung: 2 }).rung, 2);
});

test('the observe report names what rungs 2 and 3 leave out, and the drops among it', () => {
  const row = runRow(50, 40);
  const [two, three] = observeReport([row]);
  assert.deepEqual([two.rung, two.picks, two.left_out.length], [2, 100, 20]);
  assert.deepEqual([three.rung, three.left_out.length], [3, 70]);
  const kept = new Map(row.checks.map((one) => [one.candidate_id, one.keep]));
  for (const one of [two, three]) assert.deepEqual(one.dropped, one.left_out.filter((id) => !kept.get(id)));
  assert.ok(three.dropped.length > 0);
  assert.ok(two.left_out.every((id) => id.startsWith('2-')));
  assert.deepEqual(observeReport([{ ...row, rung: 2 }]), []);
});

test('the keep share splits by Haiku agreement on keep and difficulty step', () => {
  const row = runRow(0, 0);
  row.checks = [
    check('a', 1, true),
    check('b', 1, false, { haiku_step: 2 }),
    check('c', 2, true, { haiku_keep: false, haiku_step: null }),
  ];
  assert.deepEqual(haikuSplit([row]), { agrees: { checked: 1, kept: 1 }, differs: { checked: 2, kept: 1 } });
});
