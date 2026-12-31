import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { runCommand } from '../lib/commands.ts';
import type { Answers } from '../lib/intake.ts';
import type { PicksFile } from '../lib/intake_check.ts';
import type { AgreementRow } from '../lib/intake_ladder.ts';
import { sheetPages } from '../lib/intake_sheet.ts';
import { readJsonl, writeJsonl } from '../lib/jsonl.ts';
import type { Verdict } from '../lib/verdicts.ts';
import { setLadder, setupIntake, writeAnswers, type Harness } from './intake_harness.ts';
import { answer, photo, rankRow, STEP_ANSWER } from './intake_helpers.ts';

type Reply = Record<string, unknown>;
const run = (h: Harness, ...argv: string[]): Promise<number> => runCommand(['intake', ...argv], h.deps);
const pick = (h: Harness, ...more: string[]): Promise<number> => run(h, 'pick', 'demo', '--out', h.outDir, ...more);
const read = <T>(h: Harness, name: string): T => JSON.parse(fs.readFileSync(path.join(h.dir, 'intake', name), 'utf8')) as T;
const picksOf = (h: Harness): PicksFile => read<PicksFile>(h, 'picks.json');
const agreement = (h: Harness): AgreementRow[] => read<AgreementRow[]>(h, 'agreement.json');
const verdicts = (h: Harness): Verdict[] => readJsonl<Verdict>(path.join(h.dir, 'verdicts.jsonl'));
const html = (h: Harness): string => fs.readFileSync(path.join(h.outDir, 'sheet', 'index.html'), 'utf8');
const codeOf = (h: Harness): Record<string, string> => read(h, 'codes.json');

/** Species with `n` good leaf photos at each difficulty step, and with 2 rejects. Ranked in fetch order. */
function setup(t: TestContext, species: string[], n: number, change: (judge: Answers, ids: string[]) => void = () => {}) {
  const photos = species.map((target) => Array.from({ length: 3 * n + 2 }, (_, i) => photo(target, i)));
  const h = setupIntake(t, species, photos.flat());
  const reject: Answers = {};
  const judge: Answers = {};
  const ranks = photos.map((own, k) => {
    const ids = own.map((one) => one.id);
    ids.slice(0, 3 * n).forEach((id, i) => {
      reject[id] = answer('leaf');
      judge[id] = answer('leaf', STEP_ANSWER[(Math.floor(i / n) + 1) as 1 | 2 | 3]);
    });
    reject[ids[3 * n]] = answer('leaf', { reject: ['blur'], note: 'Out of focus.' });
    reject[ids[3 * n + 1]] = answer('leaf');
    judge[ids[3 * n + 1]] = answer('leaf', { reject: ['hybrid'], note: 'A hybrid.' });
    change(judge, ids);
    const groups = Object.fromEntries([1, 2, 3].map((step) => [String(step), ids.slice((step - 1) * n, step * n)]));
    return rankRow(`${species[k]}-leaf`, groups);
  });
  writeAnswers(h, reject, judge);
  writeJsonl(path.join(h.dir, 'intake', 'ranks.jsonl'), ranks);
  return { h, ids: photos.map((own) => own.map((one) => one.id)) };
}

/** Keeps every photo of the sheet at its proposed step, with `replies` in place by candidate id. */
function exportFile(h: Harness, replies: Record<string, Reply | null> = {}, extra: Record<string, Reply> = {}): string {
  const file = picksOf(h);
  const codes = codeOf(h);
  const step = (id: string): number => [1, 2, 3].find((one) =>
    file.cells.some((cell) => [...cell.picks[one as 1], ...cell.reserves[one as 1]].includes(id))) as number;
  const docs = Object.keys(file.sheet).filter((id) => replies[id] !== null)
    .map((id) => ({ id: codes[id], data: replies[id] ?? { verdict: 'keep', step: step(id), at: 'x' } }));
  for (const [id, data] of Object.entries(extra)) docs.push({ id, data });
  const out = path.join(h.root, 'export.json');
  fs.writeFileSync(out, JSON.stringify(docs));
  return out;
}
const check = (h: Harness, file: string): Promise<number> => run(h, 'check', 'demo', '--from', file);
const DROP: Reply = { verdict: 'drop' };

test('the sheet shows every pick and reserve, and no answer of the owner', async (t) => {
  const { h } = setup(t, ['QUAL'], 5, (judge, ids) => {
    judge[ids[0]].note = 'A <b>clear</b> photo.';
    judge[ids[0]].not_for = ['species'];
  });
  assert.equal(await pick(h), 0, h.err.join(' | '));
  const page = html(h);
  const codes = codeOf(h);
  const cell = picksOf(h).cells[0];
  const shown = [cell.picks, cell.reserves].flatMap((one) => Object.values(one).flat());
  assert.equal(shown.length, 14);
  for (const id of shown) {
    assert.ok(page.includes(`data-id="${codes[id]}"`), id);
    assert.ok(fs.existsSync(path.join(h.outDir, 'sheet', 'photos', `${codes[id]}.jpg`)));
    assert.equal(page.includes(id), false, 'the page shows codes, not candidate ids');
  }
  assert.equal((page.match(/<article/g) ?? []).length, 14);
  assert.ok(page.includes('A &lt;b&gt;clear&lt;/b&gt; photo.'));
  assert.ok(page.includes('Author 0'));
  assert.ok(page.includes('not for species'));
  assert.doesNotMatch(page, /owner|checked_by/i);
  assert.ok(page.indexOf('>Step 3<') < page.indexOf('>Step 1, reserve<'));
});

test('a sheet with more than 200 photos splits into pages by species', () => {
  const section = (target: string, n: number) => ({ target, title: target, items: Array(n).fill({}) });
  const pages = sheetPages([section('A', 90), section('A', 30), section('B', 80), section('C', 1), section('D', 201)]);
  assert.deepEqual(pages.map((page) => page.map((one) => one.target)), [['A', 'A', 'B'], ['C'], ['D']]);
});

test('intake check refuses a bad export and writes nothing', async (t) => {
  const { h, ids: [ids] } = setup(t, ['QUAL'], 5);
  await pick(h);
  const codes = codeOf(h);
  const cases: [string, Record<string, Reply | null>, Record<string, Reply>, RegExp][] = [
    ['a keep with no step', { [ids[0]]: { verdict: 'keep' } }, {}, /c0001 is a keep with no difficulty step/],
    ['an unknown code', {}, { c9999: DROP }, /c9999 is not a photo code/],
    ['off the sheet', {}, { [codes[ids[15]]]: DROP }, /c0016 is not on the sheet/],
    ['an unanswered pick', { [ids[1]]: null }, {}, /c0002 is a pick with no answer/],
    ['a bad answer', { [ids[1]]: { verdict: 'maybe' } }, {}, /c0002 has the unknown answer maybe/],
    ['a bad not_for', { [ids[1]]: { verdict: 'keep', step: 1, not_for: ['A b'] } }, {}, /c0002 has a bad not_for/],
  ];
  for (const [name, replies, extra, message] of cases) {
    h.err.length = 0;
    assert.equal(await check(h, exportFile(h, replies, extra)), 1, name);
    assert.match(h.err.join('\n'), message);
  }
  assert.equal(fs.existsSync(path.join(h.dir, 'verdicts.jsonl')), false);
  assert.equal(fs.existsSync(path.join(h.dir, 'intake', 'agreement.json')), false);
});

test('intake check writes the owner rows, the code rejects, and the agreement row', async (t) => {
  const { h, ids: [ids] } = setup(t, ['QUAL'], 5, (judge, own) => {
    judge[own[3]].growth_stage = 'ripe';
    judge[own[3]].not_for = ['species', 'Only for experts.'];
  });
  await pick(h);
  const file = exportFile(h, {
    [ids[0]]: { ...DROP, note: 'Two trees.', flag: true },
    [ids[1]]: { verdict: 'keep', step: 1, not_for: ['subgroup', 'margin'] },
    [ids[5]]: { verdict: 'keep', step: 3 },
  });
  assert.equal(await check(h, file), 0, h.err.join(' | '));
  const last = new Map(verdicts(h).map((one) => [one.candidate_id, one]));
  const kind = (id: string): string => `${last.get(id)?.verdict} ${last.get(id)?.checked_by}`;

  assert.equal(kind(ids[0]), 'reject owner');
  assert.equal(last.get(ids[0])?.note, 'Dropped on the review sheet. The owner flagged the caption. Owner: Two trees.');
  assert.equal(kind(ids[3]), 'approve owner', 'the first reserve fills the slot of the drop');
  assert.equal(last.get(ids[4]), undefined, 'a kept reserve that no slot needs has no row');
  assert.deepEqual(last.get(ids[1])?.photo, {
    step: 1, usual_look: true, season: 'summer', growth_stage: 'mature',
    photo_features: ['shape', 'margin', 'venation'], side: 'upper', scale: 'none',
    not_for: ['subgroup', 'margin'], rules: '2026-10',
  });
  assert.equal(last.get(ids[3])?.photo?.growth_stage, null, 'a stage of another part is left out');
  assert.deepEqual(last.get(ids[3])?.photo?.not_for, ['species']);

  // The step 2 pick that the owner put at step 3 waits behind the two step 3 picks. A reserve fills step 2.
  assert.equal(last.get(ids[5]), undefined);
  assert.equal(kind(ids[8]), 'approve owner');
  assert.equal(kind(ids[15]), 'reject intake');
  assert.match(last.get(ids[15])?.note ?? '', /claude-haiku-5-5\)\. Out of focus\./);
  assert.match(last.get(ids[16])?.note ?? '', /claude-sonnet-5-5\)\. A hybrid\./);
  assert.ok(h.out.includes('QUAL-leaf: step 1 3/3, step 2 3/3, step 3 2/2'));

  const [row] = agreement(h);
  assert.deepEqual([row.run, row.rung, row.checks.length, row.widened], ['demo', 1, 8, []]);
  assert.deepEqual(row.flags, [{ candidate_id: ids[0], note: 'Two trees.' }]);
  // Haiku called every photo step 1.
  const picked = row.checks.find((one) => one.candidate_id === ids[5]);
  assert.deepEqual([picked?.step, picked?.owner_step, picked?.haiku_keep, picked?.haiku_step], [2, 3, true, 1]);

  const before = verdicts(h).length;
  assert.equal(await check(h, file), 0);
  assert.equal(verdicts(h).length, before);
  assert.equal(agreement(h).length, 1);

  h.out.length = 0;
  assert.equal(await run(h, 'agreement'), 0);
  assert.ok(h.out.includes('step 1 picks: 2 of 3 kept (66.7%), lower bound 20.8%, 3 checks since the last move down'));
  assert.ok(h.out.some((line) => line.startsWith('rung 1: observe')));
  assert.ok(h.out.includes('observe demo, rung 2: 0 of 8 picks left out, 0 of them dropped by the owner'));
  assert.ok(h.out.includes('Haiku agrees: 2 of 3 kept (66.7%)'));
  assert.ok(h.out.includes('Haiku differs: 5 of 5 kept (100.0%)'));
});

test('an escalation of the judge waits for the owner, and too many stop the check', async (t) => {
  const { h, ids: [ids] } = setup(t, ['QUAL'], 5, (judge, own) => {
    judge[own[0]].escalate = 'mismatch';
  });
  await pick(h);
  assert.equal(picksOf(h).sheet[ids[0]], undefined);
  assert.equal(await check(h, exportFile(h)), 0, h.err.join(' | '));
  const row = verdicts(h).find((one) => one.candidate_id === ids[0]);
  assert.deepEqual([row?.verdict, row?.case, row?.checked_by], ['escalate', 'mismatch', 'intake']);

  await t.test('the stop rule', async (one) => {
    const bad = setup(one, ['QUAL'], 14, (judge, own) => {
      for (const id of own.slice(0, 12)) judge[id].escalate = 'quality';
    }).h;
    await pick(bad);
    assert.equal(await check(bad, exportFile(bad)), 1);
    assert.match(bad.err.join('\n'), /stop rule fired\. Nothing written/);
    assert.match(bad.err.join('\n'), /^c0001 \S+: quality: /m);
    assert.equal(fs.existsSync(path.join(bad.dir, 'verdicts.jsonl')), false);
  });
});

test('rung 3: a drop widens its species, and the code approves the unchecked picks of the others', async (t) => {
  const species = ['QUAL', 'QURU', 'PLRA', 'QULA', 'QUAU'];
  const { h } = setup(t, species, 5);
  setLadder(h.root, { rung: 3 });
  assert.equal(await pick(h), 0, h.err.join(' | '));
  const first = picksOf(h);
  const picked = (target: string): string[] =>
    first.cells.filter((cell) => cell.target === target).flatMap((cell) => Object.values(cell.picks).flat());
  assert.equal(Object.values(first.sheet).filter((how) => how === 'draw').length, 30);
  const wide = species.find((one) => picked(one).some((id) => first.sheet[id]) && picked(one).some((id) => !first.sheet[id])) as string;
  const drop = picked(wide).find((id) => first.sheet[id]) as string;
  const unseen = picked(wide).filter((id) => first.sheet[id] === undefined);

  assert.equal(await pick(h, '--widen'), 1);
  assert.equal(await check(h, exportFile(h, { [drop]: DROP })), 0, h.err.join(' | '));
  const approves = verdicts(h).filter((one) => one.verdict === 'approve' && one.checked_by === 'intake').map((one) => one.candidate_id);
  const others = species.filter((one) => one !== wide).flatMap(picked).filter((id) => first.sheet[id] === undefined);
  assert.deepEqual([...approves].sort(), [...others].sort());
  assert.ok(approves.length > 0);
  assert.ok(h.out.some((line) => line.startsWith(`widened: ${wide}.`)));

  h.deps.now = () => new Date('2026-12-01T11:00:00Z');
  assert.equal(await pick(h, '--widen'), 0, h.err.join(' | '));
  const second = picksOf(h);
  assert.deepEqual([...new Set(second.cells.map((cell) => cell.target))], [wide]);
  const again = Object.entries(second.sheet).filter(([, how]) => how === 'widen').map(([id]) => id);
  assert.ok(unseen.every((id) => again.includes(id)));
  assert.equal(await check(h, exportFile(h)), 0, h.err.join(' | '));
  assert.ok(h.out.includes('no species widened'));
  const rows = agreement(h);
  assert.deepEqual(rows.map((row) => [...new Set(row.checks.map((one) => one.how))]), [['draw'], ['widen']]);
  const owned = new Set(verdicts(h).filter((one) => one.checked_by === 'owner').map((one) => one.candidate_id));
  assert.ok(unseen.every((id) => owned.has(id)));
});

test('rung 3: a later pick puts the picks of a widened species, and the answered picks, on the sheet', async (t) => {
  const species = ['QUAL', 'QURU', 'PLRA', 'QULA', 'QUAU'];
  const { h } = setup(t, species, 5);
  setLadder(h.root, { rung: 3 });
  await pick(h);
  const first = picksOf(h);
  const picked = (file: PicksFile, target: string): string[] =>
    file.cells.filter((cell) => cell.target === target).flatMap((cell) => Object.values(cell.picks).flat());
  const wide = species.find((one) => picked(first, one).some((id) => first.sheet[id]) && picked(first, one).some((id) => !first.sheet[id])) as string;
  const drop = picked(first, wide).find((id) => first.sheet[id]) as string;
  // Its new step is full, so this kept pick gets no row, and the next pick proposes it again.
  // The reserves have no answer, so none takes its slot.
  const cell = first.cells.find((one) => one.target !== wide && one.picks[2].some((id) => first.sheet[id]));
  const moved = cell?.picks[2].find((id) => first.sheet[id]) as string;
  const reserves = Object.fromEntries((cell?.reserves[2] ?? []).map((id) => [id, null]));
  const file = exportFile(h, { ...reserves, [drop]: DROP, [moved]: { verdict: 'keep', step: 1 } });
  assert.equal(await check(h, file), 0, h.err.join(' | '));
  assert.equal(verdicts(h).some((one) => one.candidate_id === moved), false);

  h.deps.now = () => new Date('2026-12-01T11:00:00Z');
  assert.equal(await pick(h), 0, h.err.join(' | '));
  const second = picksOf(h);
  for (const id of picked(second, wide)) assert.equal(second.sheet[id], 'widen', id);
  assert.equal(second.sheet[moved], 'widen');
});

test('intake pick lists each pick and reserve whose species the CLI did not confirm', async (t) => {
  const { h, ids: [ids] } = setup(t, ['QUAL'], 5);
  const file = path.join(h.dir, 'candidates.jsonl');
  writeJsonl(file, readJsonl<Record<string, unknown>>(file).map((one) =>
    ({ ...one, identity_match: one.id === ids[1] ? null : one.id === ids[2] ? false : true })));
  assert.equal(await pick(h), 0, h.err.join(' | '));
  assert.ok(h.out.includes('confirm the species on the source page: c0002, c0003'), h.out.join(' | '));
});

test('an export of [] records the rows of the code when no sheet was made', async (t) => {
  const { h, ids: [ids] } = setup(t, ['QUAL'], 1, (judge, own) => {
    for (const id of own.slice(0, 3)) judge[id].reject = ['hybrid'];
  });
  assert.equal(await pick(h), 0, h.err.join(' | '));
  assert.ok(h.out.some((line) => line.startsWith('no pick to check')));
  assert.equal(await check(h, exportFile(h)), 0, h.err.join(' | '));
  assert.deepEqual(verdicts(h).map((one) => `${one.verdict} ${one.checked_by}`), Array(ids.length).fill('reject intake'));
});

test('--check names more photos than the ladder asks for, and never fewer', async (t) => {
  const { h } = setup(t, ['QUAL'], 5);
  assert.equal(await pick(h, '--check', 'step1'), 1);
  assert.match(h.err.join('\n'), /--check step1 is rung 2, and the ladder is on rung 1/);
  setLadder(h.root, { rung: 3 });
  assert.equal(await pick(h, '--check', 'full'), 0, h.err.join(' | '));
  assert.deepEqual([picksOf(h).rung, picksOf(h).ladder], [1, 3]);
});
