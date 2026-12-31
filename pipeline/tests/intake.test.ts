import { test } from 'node:test';
import assert from 'node:assert/strict';

import * as evalPrompts from '../../evals/2026-10-14-intake-eval/lib/prompts.mjs';
import { mulberry32 as evalRandom, shuffle as evalShuffle } from '../../evals/2026-10-14-intake-eval/lib/seed.mjs';
import type { Candidate } from '../lib/candidates.ts';
import {
  CALL_SEED,
  answersOf,
  assignCodes,
  decidedOf,
  estimate,
  frozenHashes,
  groupLine,
  judgeJobs,
  passedFilter,
  picks,
  quotaOf,
  rankJobs,
  rankSets,
  runEstimate,
  speciesPools,
  targetsIn,
  viewOf,
  type Answer,
  type AnswerRow,
  type Answers,
  type CellPicks,
  type Decided,
  type JobContext,
  type Pool,
  type RankRow,
  type Step,
} from '../lib/intake.ts';
import type { Verdict } from '../lib/verdicts.ts';
import {
  AT,
  FROZEN,
  STEP_ANSWER,
  UNDECIDED,
  answer,
  heldout,
  heldoutRanks,
  photo,
  rankRow,
} from './intake_helpers.ts';
import { photoFields } from './helpers.ts';

const PARTS = ['leaf', 'bark', 'fruit'];
const HELD = heldout();
const HELD_SCOPE = { species: Object.keys(HELD.trees), concepts: [] };
const HELD_POOLS = speciesPools(
  HELD.candidates,
  HELD_SCOPE,
  Object.fromEntries(Object.entries(HELD.trees).map(([target, tree]) => [target, { tree }])),
);

function contextOf(pools: Pool[], over: Partial<JobContext> = {}): JobContext {
  return {
    frozen: FROZEN,
    codes: assignCodes(pools, {}),
    appPath: (code) => `/cache/app/${code}.jpg`,
    judgeBrief: '/repo/pipeline/intake/judge-V1.md',
    rankBrief: '/repo/pipeline/intake/rank.md',
    sheets: (set) => [`/cache/sheets/${set.cell}/1.jpg`],
    ...over,
  };
}

function pick(pools: Pool[], reject: Answers, judge: Answers, over: {
  ranks?: RankRow[]; decided?: Decided; parts?: string[]; quota?: (target: string, part: string) => ReturnType<typeof quotaOf>;
} = {}): CellPicks[] {
  return picks({
    pools,
    reject,
    judge,
    ranks: over.ranks ?? [],
    decided: over.decided ?? UNDECIDED,
    parts: over.parts ?? PARTS,
    quota: over.quota ?? ((_target, part) => quotaOf(null, part)),
    frozen: FROZEN,
  });
}

/** One pool of leaf photos. `steps` gives the difficulty step of each, and `over` changes one answer. */
function leaves(steps: Step[], over: Record<number, Partial<Answer>> = {}): {
  pools: Pool[]; ids: string[]; answers: Answers;
} {
  const photos = steps.map((_, i) => photo('QUAL', i + 1));
  const ids = photos.map((one) => one.id);
  const answers = Object.fromEntries(
    steps.map((step, i) => [ids[i], answer('leaf', { ...STEP_ANSWER[step], ...over[i] })]),
  );
  return { pools: [{ target: 'QUAL', tree: 'Quercus alba', depthFeature: {}, photos }], ids, answers };
}

// ---- Parity with the eval.

test('parity: the held-out set gives the 51 picks of the eval, in the same cells and difficulty steps', () => {
  const cells = pick(HELD_POOLS, HELD.reject, HELD.judge, { ranks: heldoutRanks(HELD) });
  assert.deepEqual(Object.fromEntries(cells.map((one) => [one.cell, one.picks])), HELD.picks);
  assert.equal(cells.flatMap((one) => Object.values(one.picks).flat()).length, 51);
});

test('parity: the judge pass takes the 114 photos that the reject pass keeps', () => {
  const kept = HELD_POOLS.flatMap((pool) => passedFilter(pool, HELD.reject, FROZEN));
  assert.equal(kept.length, 114);
  const jobs = judgeJobs(HELD_POOLS, 'judge', { reject: HELD.reject, judge: {} }, contextOf(HELD_POOLS));
  assert.deepEqual(jobs.flatMap((job) => Object.values(job.codes)), kept.map((one) => one.id));
});

test('parity: each rank set has the groups of the FR job that ran', () => {
  const sets = rankSets(HELD_POOLS, HELD.reject, HELD.judge, UNDECIDED, PARTS, FROZEN);
  const ran = Object.entries(HELD.orders).filter(([, one]) => one.ran_fr);
  assert.equal(ran.length, 6);
  for (const [cell, one] of ran) assert.deepEqual(sets.find((set) => set.cell === cell)?.groups, one.groups, cell);
  assert.deepEqual(sets.map((set) => set.cell).sort(), Object.keys(HELD.orders).sort());
});

// ---- Pools and codes.

test('speciesPools keeps fetch order and drops failed downloads and repeated files', () => {
  const failed = photo('QUAL', 1, { fetch_error: 'status 500', file_hash: null });
  const again = { ...failed, fetch_error: null, file_hash: 'QUAL-1' };
  const rows = [
    failed,
    photo('QURU', 1),
    photo('QUAL', 2),
    photo('QUAL', 3, { file_hash: 'QUAL-2' }),
    photo('QUAL', 4, { fetch_error: 'status 404', file_hash: null }),
    again,
    photo('QUALX', 1),
  ];
  const pools = speciesPools(rows, { species: ['QUAL', 'ACRU', 'QURU'], concepts: [] });
  assert.deepEqual(pools.map((pool) => pool.target), ['QUAL', 'QURU', 'QUALX']);
  assert.deepEqual(pools[0].photos, [again, rows[2]]);
  assert.deepEqual(targetsIn(rows, { species: ['QUAL'], concepts: [] }), ['QUAL', 'QURU', 'QUALX']);
});

test('assignCodes keeps the codes already given and adds new ones', () => {
  const { pools, ids } = leaves([1, 1, 1]);
  const first = assignCodes([{ ...pools[0], photos: pools[0].photos.slice(1) }], {});
  assert.deepEqual(first, { [ids[1]]: 'c0001', [ids[2]]: 'c0002' });
  assert.deepEqual(assignCodes(pools, first), { ...first, [ids[0]]: 'c0003' });
});

// ---- Jobs and prompts.

test('judgeJobs: 82 photos of one species give 5 reject calls inside the species', () => {
  const jobs = judgeJobs(HELD_POOLS, 'reject', { reject: {}, judge: {} }, contextOf(HELD_POOLS));
  const labels = jobs.map((job) => job.label);
  assert.deepEqual(labels.filter((label) => label.includes('PLRA')), [
    'reject:PLRA:b01', 'reject:PLRA:b02', 'reject:PLRA:b03', 'reject:PLRA:b04', 'reject:PLRA:b05',
  ]);
  assert.equal(jobs.length, 12);
  assert.ok(jobs.every((job) => job.model === 'claude-haiku-5-5' && job.effort === 'high'));
});

const answerRow = (id: string, over: Partial<AnswerRow> = {}): AnswerRow => ({
  candidate_id: id,
  pass: 'judge',
  model: FROZEN.models.judge,
  effort: 'high',
  brief_sha256: frozenHashes(FROZEN).brief,
  schema_sha256: frozenHashes(FROZEN).schema,
  job: 'judge:QUAL:b01',
  wf_run: 'wf_1',
  answers: answer('leaf'),
  at: AT,
  ...over,
});

test('the judge pass skips a photo answered with the same hashes, and no other', () => {
  const { pools, ids, answers } = leaves([1, 1, 1, 1]);
  const rows = [
    answerRow(ids[0]),
    answerRow(ids[1], { brief_sha256: 'old' }),
    answerRow(ids[2], { schema_sha256: 'old' }),
    answerRow(ids[3], { pass: 'reject' }),
  ];
  const judge = answersOf(rows, 'judge', FROZEN);
  const jobs = judgeJobs(pools, 'judge', { reject: answers, judge }, contextOf(pools), ['judge:QUAL:b01']);
  assert.deepEqual(jobs.map((job) => job.label), ['judge:QUAL:b02'], 'a later call gets a new number');
  assert.deepEqual(Object.values(jobs[0].codes), ids.slice(1));
  assert.equal(jobs[0].model, 'claude-sonnet-5-5');
});

test('the prompt of a judge job is the prompt of the eval for the same photos, paths, and order', () => {
  const pools = HELD_POOLS.map((pool) => ({ ...pool, depthFeature: { fruit: 'two_heads' } }));
  const context = contextOf(pools);
  const jobs = judgeJobs(pools, 'reject', { reject: {}, judge: {} }, context);
  pools.forEach((pool) => {
    for (let at = 0; at < pool.photos.length; at += 20) {
      const lines = pool.photos.slice(at, at + 20).map((one: Candidate) => ({
        key: context.codes[one.id],
        abs: `/cache/app/${context.codes[one.id]}.jpg`,
        tree: pool.tree,
        source_species: one.source_species,
        depth: { fruit: 'two_heads' },
      }));
      const want = evalPrompts.promptJudge(evalShuffle(lines, evalRandom(CALL_SEED + at)), context.judgeBrief);
      const label = `reject:${pool.target}:b${String(at / 20 + 1).padStart(2, '0')}`;
      assert.equal(jobs.find((job) => job.label === label)?.prompt, want, label);
    }
  });
});

test('a depth feature with no text stops the job', () => {
  const { pools } = leaves([1]);
  pools[0].depthFeature = { leaf: 'mystery' };
  assert.throws(() => judgeJobs(pools, 'reject', { reject: {}, judge: {} }, contextOf(pools)), /mystery/);
});

test('the prompt of a rank job is the prompt of the eval, and shows codes only', () => {
  const context = contextOf(HELD_POOLS);
  const sets = rankSets(HELD_POOLS, HELD.reject, HELD.judge, UNDECIDED, PARTS, FROZEN);
  const jobs = rankJobs(HELD_POOLS, sets, HELD.judge, [], context);
  assert.equal(jobs.length, 9);
  for (const job of jobs) {
    const set = sets.find((one) => one.cell === job.cell);
    assert.ok(set !== undefined);
    const line = groupLine(HELD_POOLS, set, HELD.judge, FROZEN);
    const want = evalPrompts.promptRank(
      { species: set.tree, part: set.part }, job.groups, context.sheets(set), context.rankBrief, line);
    assert.equal(job.prompt, want);
    assert.ok(!Object.values(job.codes).some((id) => job.prompt.includes(id)));
  }
  assert.equal(groupLine(HELD_POOLS, sets.find((set) => set.target === 'PLRA')!, HELD.judge, FROZEN), null);
  assert.ok(jobs.some((job) => job.prompt.includes('Group line: the other species of the genus')));
});

test('a cell is ranked again only when it holds a new photo', () => {
  const { pools, ids, answers } = leaves([1, 1, 2]);
  const context = contextOf(pools);
  const setsOf = (decided: Decided) => rankSets(pools, answers, answers, decided, PARTS, FROZEN);
  const full = rankRow('QUAL-leaf', { 1: [ids[0], ids[1]], 2: [ids[2]] });
  const old = rankRow('QUAL-leaf', { 1: [ids[0], ids[1]] });
  assert.equal(rankJobs(pools, setsOf(UNDECIDED), answers, [full], context).length, 0);
  assert.deepEqual(rankJobs(pools, setsOf(UNDECIDED), answers, [old], context).map((job) => job.label), ['rank:QUAL-leaf:r2']);
  const drop = { ...UNDECIDED, drops: new Set([ids[0]]) };
  assert.equal(rankJobs(pools, setsOf(drop), answers, [full], context).length, 0);
});

test('rankSets leaves out a dropped photo, a photo the reject pass rejects, an escalation, and a cell of 1', () => {
  const { pools, ids, answers } = leaves([1, 1, 1, 1, 1], { 2: { escalate: 'mismatch' } });
  const reject = { ...answers, [ids[1]]: answer('leaf', { reject: ['blur'] }) };
  const decided = { ...UNDECIDED, drops: new Set([ids[0]]) };
  const [set] = rankSets(pools, reject, answers, decided, PARTS, FROZEN);
  assert.deepEqual(set.groups, { 1: [ids[3], ids[4]] });
  const less = { ...UNDECIDED, drops: new Set([ids[0], ids[3]]) };
  assert.deepEqual(rankSets(pools, reject, answers, less, PARTS, FROZEN), []);
});

test('viewOf names the view of each part', () => {
  assert.equal(viewOf(answer('leaf')), 'one leaf, upper side');
  assert.equal(viewOf(answer('bark')), 'close bark');
  assert.equal(viewOf(answer('fruit', { photo_features: { hang: 'clear' } })), 'fruit on the twig');
});

// ---- The quota.

test('quotaOf reads the depth of the part, and gives Q332 by default', () => {
  const group = quotaOf({ depth: { leaf: 'group', bark: 'species' } }, 'leaf');
  assert.deepEqual([group.name, group.source, group.slots], ['Q221', 'depth', { 1: 2, 2: 2, 3: 1 }]);
  assert.equal(quotaOf({ depth: { leaf: 'none' } }, 'leaf').name, 'Q221');
  assert.deepEqual([quotaOf({ depth: { bark: 'species' } }, 'bark').name], ['Q332']);
  assert.deepEqual([quotaOf({ depth: { leaf: 'group' } }, 'bark').name, quotaOf({}, 'bark').source], ['Q332', 'default']);
  assert.deepEqual([quotaOf(null, 'bark').name, quotaOf(null, 'bark').source], ['Q332', 'default']);
  assert.throws(() => quotaOf({ depth: { leaf: 'genus' } }, 'leaf'), /unknown depth genus/);
});

test('a concept target has the one cell of its part, with Q332', () => {
  const photos = [photo('bark/plated', 1), photo('bark/plated', 2)];
  const answers = Object.fromEntries(photos.map((one, i) => [one.id, answer(i === 0 ? 'bark' : 'leaf')]));
  const pools = [{ target: 'bark/plated', tree: null, depthFeature: {}, photos }];
  const cells = pick(pools, answers, answers, { parts: ['bark', 'leaf'] });
  assert.deepEqual(cells.map((one) => [one.cell, one.quota.name]), [['bark/plated-bark', 'Q332']]);
  assert.deepEqual(cells[0].picks[1], [photos[0].id]);
  const [job] = judgeJobs(pools, 'reject', { reject: {}, judge: {} }, contextOf(pools));
  assert.match(job.prompt, /tree: Quercus alba \| source name: Quercus alba/);
});

// ---- The picks.

test('difficulty step 1 swaps in the usual look for the last other pick', () => {
  const plain = { usual_look: false };
  const { pools, ids, answers } = leaves([1, 1, 1, 1, 1], { 0: plain, 1: plain, 2: plain });
  const [cell] = pick(pools, answers, answers, { parts: ['leaf'] });
  assert.deepEqual(cell.picks[1], [ids[0], ids[3], ids[4]]);
  assert.deepEqual(cell.reserves[1], [ids[1], ids[2]]);
  assert.equal(cell.usual_look_short, 0);
});

test('a short slot stays short, and no photo moves to another difficulty step', () => {
  const { pools, ids, answers } = leaves([2, 2, 2, 2, 1], { 4: { usual_look: false } });
  const [cell] = pick(pools, answers, answers, { parts: ['leaf'] });
  assert.deepEqual(cell.picks, { 1: [ids[4]], 2: ids.slice(0, 3), 3: [] });
  assert.deepEqual(cell.short, { 1: 2, 2: 0, 3: 2 });
  assert.equal(cell.usual_look_short, 2);
  assert.deepEqual(cell.reserves[2], [ids[3]]);
});

test('the picks and the 2 reserves follow the ranked order, and an unranked photo comes last', () => {
  const { pools, ids, answers } = leaves([1, 1, 1, 1, 1, 1, 1]);
  const order = [6, 5, 4, 3, 2, 1].map((i) => ids[i]);
  const ranks = [rankRow('QUAL-leaf', { 1: ids }, { 1: order })];
  const [cell] = pick(pools, answers, answers, { ranks, parts: ['leaf'] });
  assert.deepEqual(cell.picks[1], [ids[6], ids[5], ids[4]]);
  assert.deepEqual(cell.reserves[1], [ids[3], ids[2]]);
  const drops = new Set([ids[6], ids[5], ids[4], ids[3]]);
  const [later] = pick(pools, answers, answers, { ranks, decided: { ...UNDECIDED, drops }, parts: ['leaf'] });
  assert.deepEqual(later.picks[1], [ids[2], ids[1], ids[0]], 'a dropped photo does not come back');
});

test('the thin-cell photo is a pick at difficulty step 3, and it is marked', () => {
  const hard = { photo_features: { shape: 'search', margin: 'clear' }, causes: ['light'] };
  const { pools, ids, answers } = leaves([1, 1], { 0: hard, 1: hard });
  const [cell] = pick(pools, answers, answers, { parts: ['leaf'] });
  assert.deepEqual(cell.picks, { 1: [], 2: [], 3: [ids[0]] });
  assert.equal(cell.thin_cell, ids[0]);
});

const verdict = (id: string, over: Partial<Verdict>): Verdict => ({
  candidate_id: id, verdict: 'approve', channel: 'leaf', tags: [], case: null, note: '', checked_by: 'owner', checked_at: AT, ...over,
});

test('an approved photo holds a slot at the step of its approve, and is not picked again', () => {
  const { pools, ids, answers } = leaves([1, 1, 1, 1, 2]);
  const decided = decidedOf([
    verdict(ids[0], { photo: photoFields({ step: 2 }) }),
    verdict(ids[1], { photo: photoFields({ step: 1 }) }),
    verdict(ids[2], { verdict: 'reject' }),
  ]);
  const [cell] = pick(pools, answers, answers, { decided, parts: ['leaf'] });
  assert.deepEqual(cell.approved, { 1: [ids[1]], 2: [ids[0]], 3: [] });
  assert.deepEqual(cell.picks, { 1: [ids[3]], 2: [ids[4]], 3: [] });
  assert.deepEqual(cell.short, { 1: 1, 2: 1, 3: 2 });
});

test('a reject that the code wrote is not a drop of the owner, and an escalated photo is not picked', () => {
  const { pools, ids, answers } = leaves([1, 1], { 1: { escalate: 'quality' } });
  const decided = decidedOf([verdict(ids[0], { verdict: 'reject', checked_by: 'intake' })]);
  assert.deepEqual([...decided.drops], []);
  const [cell] = pick(pools, answers, answers, { decided, parts: ['leaf'] });
  assert.deepEqual(cell.picks[1], [ids[0]]);
});

test('a photo that a person escalated by hand is not picked until the owner decides', () => {
  const { pools, ids, answers } = leaves([1, 1]);
  const row = verdict(ids[0], { verdict: 'escalate', case: 'license', checked_by: 'photo_check_agent' });
  const [cell] = pick(pools, answers, answers, { decided: decidedOf([row]), parts: ['leaf'] });
  assert.deepEqual(cell.picks[1], [ids[1]]);
  const owner = verdict(ids[0], { photo: photoFields({ step: 1 }) });
  const [after] = pick(pools, answers, answers, { decided: decidedOf([row, owner]), parts: ['leaf'] });
  assert.deepEqual(after.approved[1], [ids[0]]);
});

// ---- The cost.

test('estimate: 208 photos in 3 species give 12 Haiku agents and USD 0.26', () => {
  const jobs = judgeJobs(HELD_POOLS, 'reject', { reject: {}, judge: {} }, contextOf(HELD_POOLS));
  const cost = estimate(jobs);
  assert.deepEqual(cost.agents, { 'claude-haiku-5-5': 12 });
  assert.ok(Math.abs(cost.usd - 0.26) < 1e-9);
  assert.ok(Math.abs(cost.low - 0.195) < 1e-9 && Math.abs(cost.high - 0.39) < 1e-9);
  const sets = rankSets(HELD_POOLS, HELD.reject, HELD.judge, UNDECIDED, PARTS, FROZEN);
  const rank = estimate(rankJobs(HELD_POOLS, sets, HELD.judge, [], contextOf(HELD_POOLS)));
  const photos = sets.flatMap((set) => Object.values(set.groups).flat()).length;
  assert.ok(Math.abs(rank.usd - (9 * 0.0757 + 0.00086 * photos)) < 1e-9);
});

test('runEstimate is near the measured USD 2.68 of the held-out set, before and after the passes', () => {
  const base = { pools: HELD_POOLS, parts: PARTS, decided: UNDECIDED, frozen: FROZEN };
  const before = runEstimate({ ...base, reject: {}, judge: {}, ranks: [] });
  const during = runEstimate({ ...base, reject: HELD.reject, judge: HELD.judge, ranks: [] });
  const after = runEstimate({ ...base, reject: HELD.reject, judge: HELD.judge, ranks: heldoutRanks(HELD) });
  for (const usd of [before, during, after]) assert.ok(Math.abs(usd - 2.68) < 0.15, String(usd));
  assert.ok(Math.abs(during - after) < 1e-9);
});
