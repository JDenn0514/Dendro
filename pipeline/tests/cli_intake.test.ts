import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { SCHEMAS } from '../intake/schemas.mjs';
import { runCommand } from '../lib/commands.ts';
import type { Answer, AnswerRow, CostRow, RankRow } from '../lib/intake.ts';
import type { PicksFile } from '../lib/intake_check.ts';
import { readJsonl, writeJsonl } from '../lib/jsonl.ts';
import { readRun, writeRun } from '../lib/run.ts';
import { changes } from './helpers.ts';
import { jobsIn, playWorkflow, setupIntake, writeAnswers, type Harness } from './intake_harness.ts';
import { answer, heldout, heldoutRanks, photo, STEP_ANSWER } from './intake_helpers.ts';

const LEAVES = Array.from({ length: 22 }, (_, i) => photo('QUAL', i));
const setup = (t: TestContext): Harness => setupIntake(t, ['QUAL'], LEAVES);

const run = (h: Harness, ...argv: string[]): Promise<number> => runCommand(['intake', ...argv], h.deps);
const jobs = (h: Harness, pass: string, ...more: string[]): Promise<number> =>
  run(h, 'jobs', 'demo', '--pass', pass, '--out', h.outDir, ...more);
const collect = (h: Harness, pass: string, ...ids: string[]): Promise<number> =>
  run(h, 'collect', 'demo', '--pass', pass, ...ids.flatMap((id) => ['--run', id]));

const good = (): Answer => answer('leaf');
const rowsOf = <T>(h: Harness, file: string): T[] => readJsonl<T>(path.join(h.dir, 'intake', file));
const script = (h: Harness, pass: string): string => path.join(h.outDir, `demo-${pass}.js`);
const near = (got: number, want: number): void => assert.ok(Math.abs(got - want) < 1e-9, `${got} is not ${want}`);

test('intake jobs writes the script, the job list, the codes, and the copies', async (t) => {
  const h = setup(t);
  assert.equal(await jobs(h, 'reject'), 0, h.err.join(' | '));

  const list = jobsIn(h, 'reject');
  assert.deepEqual(list.map((job) => [job.label, job.model, Object.keys(job.codes).length]), [
    ['reject:QUAL:b01', 'claude-haiku-5-5', 20],
    ['reject:QUAL:b02', 'claude-haiku-5-5', 2],
  ]);
  const codes = JSON.parse(fs.readFileSync(path.join(h.dir, 'intake', 'codes.json'), 'utf8'));
  assert.equal(codes[LEAVES[0].id], 'c0001');
  assert.equal(fs.existsSync(path.join(h.root, 'pipeline/cache/intake/demo/app/c0022.jpg')), true);
  assert.equal(h.fetched.length, 22);
  // 22 photos rejected, 55% of them judged, and 3 cells ranked, times 1.5.
  assert.deepEqual(h.out.slice(0, 3), [
    'reject pass: 2 agents (2 claude-haiku-5-5)',
    'estimate: USD 0.03 (0.02 to 0.04)',
    'spent so far: USD 0.00; ceiling of the run: USD 0.65',
  ]);
});

test('the script runs as a workflow, and gives each agent its model, effort, and schema', async (t) => {
  const h = setup(t);
  await jobs(h, 'reject');
  const text = fs.readFileSync(script(h, 'reject'), 'utf8');
  assert.match(text, /^export const meta = \{"name":"intake-demo-reject"/);
  const calls: { prompt: string; options: Record<string, unknown> }[] = [];
  const body = text.replace('export const meta', 'const meta');
  const workflow = new Function('parallel', 'agent', 'log', `return (async () => { ${body} })()`);
  const result = await workflow(
    (list: (() => unknown)[]) => Promise.all(list.map((one) => one())),
    async (prompt: string, options: Record<string, unknown>) => {
      calls.push({ prompt, options });
      return calls.length === 1 ? { ok: true } : null;
    },
    () => {},
  );
  assert.deepEqual(result, [
    { label: 'reject:QUAL:b01', result: { ok: true } },
    { label: 'reject:QUAL:b02', result: null },
  ]);
  assert.equal(calls[0].options.model, 'claude-haiku-5-5');
  assert.equal(calls[0].options.effort, 'high');
  assert.equal((calls[0].options.schema as { type: string }).type, 'object');
  assert.match(calls[0].prompt, /tree: Quercus alba/);
});

test('intake jobs refuses an old run, a changed brief, another branch, and a pass before its turn', async (t) => {
  const h = setup(t);
  assert.equal(await jobs(h, 'judge'), 1);
  assert.match(h.err.join('\n'), /the judge pass cannot start: 22 photos have no answer of the reject pass/);
  assert.equal(await jobs(h, 'rank'), 1);

  h.exec.branch = 'main';
  assert.equal(await jobs(h, 'reject'), 1);
  h.exec.branch = 'content/demo';

  const brief = path.join(h.root, 'pipeline/intake/rank.md');
  const text = fs.readFileSync(brief);
  fs.appendFileSync(brief, 'x');
  assert.equal(await jobs(h, 'reject'), 1);
  assert.match(h.err.join('\n'), /pipeline\/intake\/rank\.md is not the frozen file/);
  fs.writeFileSync(brief, text);

  const scope = readRun(h.root, 'demo');
  delete scope.intake;
  writeRun(h.root, scope);
  assert.equal(await jobs(h, 'reject'), 1);
  assert.match(h.err.join('\n'), /has no intake field/);
  assert.equal(fs.existsSync(h.outDir), false);
});

test('the rank pass refuses to start while a kept photo has no judge answer', async (t) => {
  const h = setup(t);
  const all = Object.fromEntries(LEAVES.map((one) => [one.id, good()]));
  const { [LEAVES[3].id]: _left, ...most } = all;
  writeAnswers(h, all, most);
  assert.equal(await jobs(h, 'rank'), 1);
  assert.match(h.err.join('\n'), /the rank pass cannot start: 1 photos have no answer of the judge pass/);
});

test('the reject pass needs the saved POWO files of each species with a POWO photo', async (t) => {
  const origin = 'https://powo.science.kew.org/taxon/urn:lsid:ipni.org:names:295763-1/images';
  const h = setupIntake(t, ['QUAL', 'QURU'], [photo('QUAL', 1, { origin }), photo('QURU', 1)]);
  assert.equal(await jobs(h, 'reject'), 1);
  assert.deepEqual(h.err.splice(0), ['QUAL has POWO photos, so the reject pass needs --powo <dir>']);

  const powo = path.join(h.root, 'powo');
  fs.mkdirSync(powo);
  assert.equal(await jobs(h, 'reject', '--powo', powo), 1);
  assert.deepEqual(h.err.splice(0), [
    `QUAL: ${path.join(powo, 'QUAL-rows.json')} is missing`,
    `QUAL: ${path.join(powo, 'QUAL-295763-1.html')} is missing`,
  ]);
  fs.writeFileSync(path.join(powo, 'QUAL-rows.json'), '[]');
  assert.equal(await jobs(h, 'reject', '--powo', powo), 1);
  assert.equal(fs.existsSync(script(h, 'reject')), false);
  fs.writeFileSync(path.join(powo, 'QUAL-295763-1.html'), '');
  assert.equal(await jobs(h, 'reject', '--powo', powo), 0, h.err.join(' | '));
});

test('intake jobs writes no script when the run would pass its ceiling', async (t) => {
  const h = setup(t);
  const cost = { job: 'old', pass: 'reject', counted: true, usd: 5, candidate_ids: [] };
  writeJsonl(path.join(h.dir, 'intake', 'costs.jsonl'), [cost]);
  assert.equal(await jobs(h, 'reject'), 1);
  assert.match(h.err.join('\n'), /USD 5\.03 would pass the ceiling of USD 0\.65\. No script was written/);
  assert.equal(fs.existsSync(h.outDir), false);
  assert.equal(h.fetched.length, 0);
});

test('intake collect records the answers and the cost, commits, and a second collect adds nothing', async (t) => {
  const h = setup(t);
  await jobs(h, 'reject');
  playWorkflow(h, 'reject', 'wf_1', good);
  assert.equal(await collect(h, 'reject', 'wf_1'), 0, h.err.join(' | '));

  const answers = rowsOf<AnswerRow>(h, 'answers.jsonl');
  assert.equal(answers.length, 22);
  assert.deepEqual(answers[0].answers, good());
  assert.deepEqual([answers[0].candidate_id, answers[0].pass, answers[0].wf_run], [LEAVES[0].id, 'reject', 'wf_1']);

  const costs = rowsOf<CostRow>(h, 'costs.jsonl');
  assert.deepEqual(costs.map((one) => [one.job, one.photos, one.counted]), [
    ['reject:QUAL:b01', 20, true],
    ['reject:QUAL:b02', 2, true],
  ]);
  const [{ input, output, cache_write, cache_read, seconds, usd }] = costs;
  assert.deepEqual([input, output, cache_write, cache_read, seconds], [2000, 1000, 4000, 20000, 2]);
  // 2 messages under 100,000 tokens: the low card of Haiku.
  near(usd, (2000 * 0.1 + 1000 * 0.5 + 4000 * 0.125 + 20000 * 0.01) / 1e6);

  const commits = (): string[][] => changes(h.exec).filter((one) => one.args.includes('commit')).map((one) => one.args);
  assert.equal(commits().length, 1);
  assert.ok(commits()[0].includes('content(demo): intake reject answers'));
  assert.ok(h.out.includes('no job to run again'));

  assert.equal(await collect(h, 'reject', 'wf_1'), 0);
  assert.equal(rowsOf(h, 'answers.jsonl').length, 22);
  assert.equal(rowsOf(h, 'costs.jsonl').length, 2);
  assert.equal(commits().length, 1);
});

test('intake collect voids each bad job, and lists it with the reason', async (t) => {
  const cases: [string, Parameters<typeof playWorkflow>[4], RegExp][] = [
    ['another tool', { 'reject:QUAL:b02': { tools: ['Read', 'Bash'] } }, /b02: used the tool Bash/],
    ['another model', { 'reject:QUAL:b02': { model: 'claude-sonnet-5-5' } }, /b02: ran claude-sonnet-5-5, not claude-haiku-5-5/],
    ['a photo left out', {
      'reject:QUAL:b02': { result: (one) => ({ results: (one.results as unknown[]).slice(1) }) },
    }, /b02: c0021 is left out/],
    ['no result', { 'reject:QUAL:b02': { result: () => null } }, /b02: no result/],
  ];
  for (const [name, agents, reason] of cases) {
    await t.test(name, async (one) => {
      const h = setup(one);
      await jobs(h, 'reject');
      playWorkflow(h, 'reject', 'wf_1', good, agents);
      assert.equal(await collect(h, 'reject', 'wf_1'), 0, h.err.join(' | '));
      assert.equal(rowsOf(h, 'answers.jsonl').length, 20);
      assert.deepEqual(rowsOf<CostRow>(h, 'costs.jsonl').map((row) => row.counted), [true, false]);
      assert.match(h.out.join('\n'), reason);

      assert.equal(await jobs(h, 'reject'), 1);
      assert.match(h.err.join('\n'), /--retry first/);
      assert.equal(await jobs(h, 'reject', '--retry'), 0, h.err.join(' | '));
      const [again, ...others] = jobsIn(h, 'reject');
      assert.equal(others.length, 0);
      assert.equal(again.label, 'reject:QUAL:b02');
      assert.deepEqual(Object.values(again.codes), LEAVES.slice(20).map((row) => row.id));
    });
  }
});

test('a job that no run holds is listed, and --retry sends it', async (t) => {
  const h = setup(t);
  await jobs(h, 'reject');
  playWorkflow(h, 'reject', 'wf_1', good, { 'reject:QUAL:b02': null });
  assert.equal(await collect(h, 'reject', 'wf_1'), 0, h.err.join(' | '));
  assert.ok(h.out.includes('run again: reject:QUAL:b02: the run has no agent for it'));
  assert.equal(await jobs(h, 'reject', '--retry'), 0, h.err.join(' | '));
  assert.deepEqual(jobsIn(h, 'reject').map((job) => job.label), ['reject:QUAL:b02']);
});

test('a job runs 3 times at most', async (t) => {
  const h = setup(t);
  await jobs(h, 'reject');
  const bad = { 'reject:QUAL:b02': { tools: ['Bash'] } };
  playWorkflow(h, 'reject', 'wf_1', good, bad);
  await collect(h, 'reject', 'wf_1');
  for (const id of ['wf_2', 'wf_3']) {
    assert.equal(await jobs(h, 'reject', '--retry'), 0, h.err.join(' | '));
    playWorkflow(h, 'reject', id, good, bad);
    assert.equal(await collect(h, 'reject', id), 0, h.err.join(' | '));
  }
  fs.rmSync(h.outDir, { recursive: true });
  h.err.length = 0;
  assert.equal(await jobs(h, 'reject', '--retry'), 1);
  assert.deepEqual(h.err, [
    'reject:QUAL:b02 had 3 void attempts, so it does not run again:',
    '  1. used the tool Bash (run wf_1)',
    '  2. used the tool Bash (run wf_2)',
    '  3. used the tool Bash (run wf_3)',
  ]);
  assert.equal(fs.existsSync(h.outDir), false);
});

test('a photo rejected by hand closes its void job, and the other photos go in a new one', async (t) => {
  const h = setup(t);
  await jobs(h, 'reject');
  playWorkflow(h, 'reject', 'wf_1', good, { 'reject:QUAL:b02': { tools: ['Bash'] } });
  await collect(h, 'reject', 'wf_1');
  const [bad, other] = LEAVES.slice(20);
  assert.equal(await runCommand(['photos', 'verdict', 'demo', '--candidate', bad.id, '--verdict', 'reject', '--note', 'Broken file.'], h.deps), 0, h.err.join(' | '));
  assert.equal(await jobs(h, 'reject'), 0, h.err.join(' | '));
  const [job, ...more] = jobsIn(h, 'reject');
  assert.equal(more.length, 0);
  assert.notEqual(job.label, 'reject:QUAL:b02');
  assert.deepEqual(Object.values(job.codes), [other.id]);

  playWorkflow(h, 'reject', 'wf_2', good);
  assert.equal(await collect(h, 'reject', 'wf_2'), 0, h.err.join(' | '));
  assert.equal(await runCommand(['photos', 'verdict', 'demo', '--candidate', bad.id, '--verdict', 'approve', '--channel', 'leaf', '--note', 'Good after all.'], h.deps), 0, h.err.join(' | '));
  h.err.length = 0;
  assert.equal(await jobs(h, 'reject'), 0, h.err.join(' | '));
  assert.ok(h.out.includes('the reject pass has no job to run'));
  assert.equal(await jobs(h, 'judge'), 0, h.err.join(' | '));
});

test('a verdict by hand closes a void rank job, and an approve does not open it again', async (t) => {
  const h = setup(t);
  for (const [pass, id] of [['reject', 'wf_1'], ['judge', 'wf_2']] as const) {
    await jobs(h, pass);
    playWorkflow(h, pass, id, good);
    assert.equal(await collect(h, pass, id), 0, h.err.join(' | '));
  }
  const rule = (...more: string[]): Promise<number> =>
    runCommand(['photos', 'verdict', 'demo', '--candidate', LEAVES[0].id, '--note', 'By hand.', ...more], h.deps);
  const voidRun = async (id: string, label: string): Promise<void> => {
    assert.deepEqual(jobsIn(h, 'rank').map((job) => job.label), [label]);
    playWorkflow(h, 'rank', id, good, { [label]: { tools: ['Bash'] } });
    assert.equal(await collect(h, 'rank', id), 0, h.err.join(' | '));
  };
  assert.equal(await jobs(h, 'rank'), 0, h.err.join(' | '));
  const [{ label }] = jobsIn(h, 'rank');
  await voidRun('wf_3', label);
  assert.equal(await jobs(h, 'rank'), 1, 'an open void job needs --retry');

  assert.equal(await rule('--verdict', 'reject'), 0, h.err.join(' | '));
  assert.equal(await jobs(h, 'rank'), 0, h.err.join(' | '));
  await voidRun('wf_4', `${label}:r2`);
  assert.equal(await rule('--verdict', 'approve', '--channel', 'leaf'), 0, h.err.join(' | '));
  assert.equal(await jobs(h, 'rank', '--retry'), 0, h.err.join(' | '));
  assert.deepEqual(jobsIn(h, 'rank').map((job) => job.label), [`${label}:r2`]);
});

test('a download that fails leaves the codes that the finished copies have', async (t) => {
  const h = setup(t);
  const { getBytes } = h.deps.http;
  h.deps.http.getBytes = async (url, ...more) => {
    if (h.fetched.length === 3) throw new Error('the network is down');
    return getBytes(url, ...more);
  };
  assert.equal(await jobs(h, 'reject'), 1);
  assert.match(h.err.join('\n'), /the network is down/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.dir, 'intake', 'codes.json'), 'utf8'))[LEAVES[0].id], 'c0001');
});

test('each judging agent must answer for each photo of its call, and the schema is else the frozen one', async (t) => {
  const h = setup(t);
  await jobs(h, 'reject');
  const list = jobsIn(h, 'reject');
  const results = list.map((job) => (job.schema.properties as { results: Record<string, unknown> }).results);
  assert.deepEqual(results.map((one) => [one.minItems, one.maxItems]), [[20, 20], [2, 2]]);
  for (const [i, job] of list.entries()) {
    const { minItems, maxItems, ...rest } = results[i];
    assert.deepEqual({ ...job.schema, properties: { results: rest } }, JSON.parse(JSON.stringify(SCHEMAS.JUDGE)));
  }
  // The script holds the schemas that the agents get.
  assert.match(fs.readFileSync(script(h, 'reject'), 'utf8'), /"?minItems"?: ?2\b/);
});

test('intake collect refuses an unknown run and a run of another pass', async (t) => {
  const h = setup(t);
  await jobs(h, 'reject');
  assert.equal(await collect(h, 'reject', 'wf_9'), 1);
  assert.match(h.err.join('\n'), /no run record wf_9\.json/);
  assert.equal(await collect(h, 'reject'), 1);
});

test('the three passes and the pick run end to end', async (t) => {
  const h = setup(t);
  const answers = Object.fromEntries(
    LEAVES.map((one, i) => [one.id, answer('leaf', STEP_ANSWER[((i % 3) + 1) as 1 | 2 | 3])]),
  );
  for (const [pass, id] of [['reject', 'wf_1'], ['judge', 'wf_2'], ['rank', 'wf_3']] as const) {
    assert.equal(await jobs(h, pass), 0, h.err.join(' | '));
    if (pass === 'rank') assert.equal(await run(h, 'pick', 'demo', '--out', h.outDir), 1);
    playWorkflow(h, pass, id, (one) => answers[one]);
    assert.equal(await collect(h, pass, id), 0, h.err.join(' | '));
  }
  const [row] = rowsOf<RankRow>(h, 'ranks.jsonl');
  assert.equal(row.cell, 'QUAL-leaf');
  assert.deepEqual(row.orders['1'], LEAVES.filter((_, i) => i % 3 === 0).map((one) => one.id));
  assert.equal(fs.existsSync(path.join(h.root, 'pipeline/cache/intake/demo/sheets/QUAL-leaf/1-1.jpg')), true);

  assert.equal(await jobs(h, 'rank'), 0);
  assert.ok(h.out.includes('the rank pass has no job to run'));
  assert.equal(await run(h, 'pick', 'demo', '--out', h.outDir), 0, h.err.join(' | '));
  const file = JSON.parse(fs.readFileSync(path.join(h.dir, 'intake', 'picks.json'), 'utf8')) as PicksFile;
  assert.deepEqual(file.cells[0].picks[1], [0, 3, 6].map((i) => LEAVES[i].id));
  assert.ok(h.out.some((line) => line.startsWith('QUAL-leaf (Q332, default): step 1 3/3, step 2 3/3, step 3 2/2; 6 reserves')));
});

test('intake pick on the held-out set writes the 51 picks of the eval', async (t) => {
  const set = heldout();
  const h = setupIntake(t, Object.keys(set.trees), set.candidates);
  writeAnswers(h, set.reject, set.judge);
  writeJsonl(path.join(h.dir, 'intake', 'ranks.jsonl'), heldoutRanks(set));
  assert.equal(await run(h, 'pick', 'demo', '--out', h.outDir), 0, h.err.join(' | '));
  const file = JSON.parse(fs.readFileSync(path.join(h.dir, 'intake', 'picks.json'), 'utf8')) as PicksFile;
  assert.deepEqual(Object.fromEntries(file.cells.map((one) => [one.cell, one.picks])), set.picks);
  assert.ok(h.out.some((line) => line.startsWith('51 picks, ')));
});
