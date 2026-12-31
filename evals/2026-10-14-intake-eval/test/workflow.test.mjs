import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildJobs, renderScript, writeBriefs, tracerPhotos, changedJobs, MODELS } from '../make-workflow.mjs';
import { SCHEMAS } from '../lib/schemas.mjs';
import { EVAL } from '../lib/paths.mjs';

const config = {
  seed: 20261014,
  tracer_model: 'haiku',
  efforts: ['medium', 'high', 'xhigh'],
  effort: { opus: 'high', sonnet: 'high', haiku: 'high' },
  rank_effort: 'high',
  variants: ['V1', 'V2'],
  model_opt: { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' },
  depth_features: { PLHI: { fruit: 'two_heads' } },
  leading: { variant: 'V1', batch: 20, effort: { opus: 'high', sonnet: 'medium', haiku: 'medium' } },
};
let order = 0;
const cell = (target, part, n, species = `${target} species`) => ({
  cell: `${target}-${part}`, target, part, species,
  photos: Array.from({ length: n }, (_, i) => ({
    key: `${target}-${part}-${String(i + 1).padStart(2, '0')}`, n: i + 1, order: ++order, target, part,
    url: `https://x/${target}/${part}/${i + 1}.jpg`, fetch_url: `https://x/${target}/${part}/${i + 1}.jpg`,
    code: `p${String(order).padStart(3, '0')}`, source_species: `${target} source`, owner: { keep: true, step: 1 },
  })),
});
// 13 + 12 + 6 + 8 + 7 + 9 = 55 photos, in key order.
const POOL = { set: 'key', cells: [cell('ACRU', 'leaf', 13), cell('ACRU', 'bark', 12), cell('ACRU', 'fruit', 6), cell('PLHI', 'leaf', 8), cell('PLHI', 'bark', 7), cell('PLHI', 'fruit', 9, 'Platanus ×hispanica')] };
const keysOf = jobs => jobs.flatMap(j => j.keys);
const codeOf = new Map(POOL.cells.flatMap(c => c.photos.map(p => [p.key, p.code])));

test('tracerPhotos takes 4 leaf, 3 bark, and 3 fruit photos, fixed by the seed', () => {
  const a = tracerPhotos(POOL, config.seed);
  assert.deepEqual(['leaf', 'bark', 'fruit'].map(p => a.filter(x => x.part === p).length), [4, 3, 3]);
  assert.deepEqual(a.map(x => x.key), tracerPhotos(POOL, config.seed).map(x => x.key));
  assert.notDeepEqual(a.map(x => x.key), tracerPhotos(POOL, 7).map(x => x.key));
  assert.deepEqual(a.map(x => x.order), [...a.map(x => x.order)].sort((x, y) => x - y));
});

test('tracer plan: 3 model checks, a V1 and a V2 call per model, and one Haiku ranking', () => {
  const jobs = buildJobs(POOL, 'tracer', config);
  assert.equal(jobs.length, 10);
  assert.equal(new Set(jobs.map(j => j.label)).size, 10);
  const checks = jobs.filter(j => j.kind === 'check');
  assert.deepEqual(checks.map(j => [j.label, j.model_opt, j.schema, j.keys.length]), [
    ['check:opus', 'claude-opus-5-5', 'CHECK', 2], ['check:sonnet', 'claude-sonnet-5-5', 'CHECK', 2], ['check:haiku', 'claude-haiku-5-5', 'CHECK', 2],
  ]);
  const judges = jobs.filter(j => j.kind === 'judge');
  assert.deepEqual(judges.map(j => j.label), MODELS.flatMap(m => [`judge:${m}:high:V1:b01`, `judge:${m}:high:V2:b01`]));
  const ten = tracerPhotos(POOL, config.seed).map(p => p.key);
  for (const j of judges) assert.deepEqual(j.keys, ten);
  assert.ok(judges.every(j => j.schema === 'JUDGE' && j.effort === 'high'));
  assert.ok(judges.find(j => j.variant === 'V2').prompt.includes(path.join(EVAL, 'briefs', 'judge-V2.md')));
  const [rank] = jobs.filter(j => j.kind === 'rank');
  assert.equal(rank.label, 'rank:haiku:high:ACRU-fruit');
  assert.equal(rank.model_opt, 'claude-haiku-5-5');
  assert.deepEqual(Object.keys(rank.groups), ['all']);
  assert.equal(rank.keys.length, 6);
  assert.deepEqual(rank.sheets.map(s => s.file), [path.join(EVAL, 'images', 'sheets', 'key', 'ACRU-fruit', 'all-1.jpg')]);
});

test('tracer-effort plan: V1 at medium and xhigh for each model, on the same 10 photos', () => {
  const jobs = buildJobs(POOL, 'tracer-effort', config);
  assert.deepEqual(jobs.map(j => j.label), MODELS.flatMap(m => [`judge:${m}:medium:V1:b01`, `judge:${m}:xhigh:V1:b01`]));
  assert.ok(jobs.every(j => j.keys.length === 10 && j.variant === 'V1'));
});

test('key-judge plan: calls of 10 across the cells in key order, for each model and variant', () => {
  const jobs = buildJobs(POOL, 'key-judge', config);
  assert.equal(jobs.length, 3 * 2 * 6);
  const one = jobs.filter(j => j.model === 'sonnet' && j.variant === 'V2');
  assert.deepEqual(one.map(j => j.keys.length), [10, 10, 10, 10, 10, 5]);
  assert.deepEqual(keysOf(one), POOL.cells.flatMap(c => c.photos.map(p => p.key)));
  // The first call ends inside ACRU-leaf; the second crosses into ACRU-bark.
  assert.deepEqual(one[1].keys.slice(2, 4), ['ACRU-leaf-13', 'ACRU-bark-01']);
  assert.equal(one[5].label, 'judge:sonnet:high:V2:b06');
  assert.ok(jobs.every(j => j.effort === 'high' && j.model_opt === config.model_opt[j.model]));
});

test('key-batch20 plan: V1 at high in calls of 20, for each model, with labels apart from the calls of 10', () => {
  const jobs = buildJobs(POOL, 'key-batch20', config);
  const one = jobs.filter(j => j.model === 'haiku');
  assert.deepEqual(one.map(j => j.keys.length), [20, 20, 15]);
  assert.deepEqual(keysOf(one), POOL.cells.flatMap(c => c.photos.map(p => p.key)));
  assert.deepEqual(jobs.map(j => j.label).slice(0, 3), ['judge:opus:high:V1:n20:b01', 'judge:opus:high:V1:n20:b02', 'judge:opus:high:V1:n20:b03']);
  assert.ok(jobs.every(j => j.batch === 20 && j.variant === 'V1' && j.effort === 'high'));
  assert.ok(buildJobs(POOL, 'key-judge', config).every(j => j.batch === 10));
  const ten = new Set(buildJobs(POOL, 'key-judge', config).map(j => j.label));
  assert.ok(jobs.every(j => !ten.has(j.label)));
});

test('key-effort plan: the named variant at medium and xhigh for each model', () => {
  const jobs = buildJobs(POOL, 'key-effort', config, { variant: 'V2' });
  assert.equal(jobs.length, 3 * 2 * 6);
  assert.deepEqual([...new Set(jobs.map(j => j.effort))], ['medium', 'xhigh']);
  assert.ok(jobs.every(j => j.variant === 'V2'));
  assert.throws(() => buildJobs(POOL, 'key-effort', config), /needs --variant/);
  assert.throws(() => buildJobs(POOL, 'nope', config), /unknown plan nope/);
});

test('key-n20 plan: the leading variant in calls of 20, for each model whose leading effort is not high', () => {
  const jobs = buildJobs(POOL, 'key-n20', config);
  assert.deepEqual([...new Set(jobs.map(j => `${j.model}:${j.effort}`))], ['sonnet:medium', 'haiku:medium']);
  assert.ok(jobs.every(j => j.batch === 20 && j.variant === 'V1'));
  assert.equal(jobs[0].label, 'judge:sonnet:medium:V1:n20:b01');
  assert.deepEqual(keysOf(jobs.filter(j => j.model === 'haiku')), POOL.cells.flatMap(c => c.photos.map(p => p.key)));
  // Opus leads at high, and key-batch20 already holds that set-up.
  const b20 = new Set(buildJobs(POOL, 'key-batch20', config).map(j => j.label));
  assert.ok(jobs.every(j => !b20.has(j.label)));
});

test('key-repeat plan: the same jobs as the first calls-of-20 run of each leading set-up', () => {
  const jobs = buildJobs(POOL, 'key-repeat', config);
  assert.equal(jobs.length, 3 * 3);
  const first = [...buildJobs(POOL, 'key-batch20', config).filter(j => j.model === 'opus'), ...buildJobs(POOL, 'key-n20', config)];
  assert.deepEqual(jobs.map(j => [j.label, j.prompt, j.effort]), first.map(j => [j.label, j.prompt, j.effort]));
});

test('key-rank plan: R for each model and cell with 2 or more photos to rank; FR only where its set differs from R', () => {
  // Every photo a plain step 1 answer for every model; Haiku rejects ACRU-leaf-01 only.
  const ans = Object.fromEntries(POOL.cells.flatMap(c => c.photos.map(p => [p.key, { part: c.part, photo_features: { shape: 'clear', margin: 'clear', texture: 'clear', pattern: 'clear', kind: 'clear' }, whole: true, alone: true, too_close: false, causes: [], reject: [], side: 'upper' }])));
  const filter = { ...ans, 'ACRU-leaf-01': { ...ans['ACRU-leaf-01'], reject: ['blur'] } };
  const jobs = buildJobs(POOL, 'key-rank', config, { answers: { opus: ans, sonnet: ans, haiku: ans }, filter });
  const r = jobs.filter(j => j.method === 'R'), fr = jobs.filter(j => j.method === 'FR');
  assert.equal(r.length, 3 * 6);
  assert.deepEqual(fr.map(j => j.label), ['rank:opus:high:FR:ACRU-leaf', 'rank:sonnet:high:FR:ACRU-leaf']);
  assert.ok(!fr[0].keys.includes('ACRU-leaf-01'));
  const one = r.find(j => j.label === 'rank:opus:high:ACRU-leaf');
  assert.deepEqual(Object.keys(one.groups), ['1']);
  assert.equal(one.keys.length, 13);
  assert.ok(jobs.every(j => j.kind === 'rank' && j.effort === 'high' && j.schema === 'RANK' && j.model_opt === config.model_opt[j.model]));
  // R and FR sheets of one cell do not share a file.
  assert.ok(fr[0].sheets.every(s => !one.sheets.some(x => x.file === s.file)));
  assert.match(one.prompt, /group "1": ACRU-leaf-01, /);
  // ACRU and PLHI share no genus, so no prompt has a group line.
  assert.ok(jobs.every(j => !j.prompt.includes('Group line')));
  assert.throws(() => buildJobs(POOL, 'key-rank', config), /needs the judge answers/);
});

test('opts.models limits key-n20 and key-repeat to the models named', () => {
  const jobs = buildJobs(POOL, 'key-repeat', config, { models: ['sonnet', 'haiku'] });
  assert.deepEqual([...new Set(jobs.map(j => j.model))], ['sonnet', 'haiku']);
  assert.throws(() => buildJobs(POOL, 'key-repeat', config, { models: ['gpt'] }), /unknown model gpt/);
});

test('changedJobs: the jobs whose label or prompt is not in the old job list', () => {
  const old = [{ label: 'a', prompt: 'x' }, { label: 'b', prompt: 'y' }];
  const now = [{ label: 'a', prompt: 'x' }, { label: 'b', prompt: 'z' }, { label: 'c', prompt: 'x' }];
  assert.deepEqual(changedJobs(now, old).map(j => j.label), ['b', 'c']);
});

test('judge prompts list the 440 px copies, the tree, and the source name, and nothing of the owner', () => {
  const jobs = buildJobs(POOL, 'key-judge', config);
  const j = jobs.find(x => x.label === 'judge:opus:high:V1:b01');
  assert.ok(j.prompt.includes(`- p002: ${path.join(EVAL, 'images', 'app', 'key', 'p002.jpg')} | tree: ACRU species | source name: ACRU source`));
  for (const x of jobs) {
    assert.ok(!x.prompt.includes('https://x/'), `${x.label} lists a source URL`);
    assert.ok(!/owner|keep|step/i.test(x.prompt.split('\n').slice(1).join('\n')), `${x.label} names an owner field`);
  }
});

// The judge sets the part, so every PLHI photo names the depth feature, with the part it applies to.
test('judge and check prompts show only the codes, never a key or a part, and the job maps each code back', () => {
  const jobs = [...buildJobs(POOL, 'tracer', config), ...buildJobs(POOL, 'key-judge', config)].filter(j => j.kind !== 'rank');
  for (const j of jobs) {
    const body = j.prompt.split('\n').slice(1).join('\n');
    assert.ok(!/ACRU-|PLHI-|-leaf|-bark|-fruit/.test(body), `${j.label} shows a key`);
    assert.deepEqual(Object.values(j.codes).sort(), [...j.keys].sort());
    for (const [code, key] of Object.entries(j.codes)) assert.equal(codeOf.get(key), code);
  }
});

test('the photos of a judge call are in a fixed shuffled order, not in key order', () => {
  const jobs = buildJobs(POOL, 'key-judge', config).filter(j => j.model === 'opus' && j.variant === 'V1');
  const shown = j => j.prompt.split('\n').filter(l => l.startsWith('- ')).map(l => j.codes[l.slice(2, l.indexOf(':'))]);
  assert.deepEqual(shown(jobs[0]).sort(), [...jobs[0].keys].sort());
  assert.ok(jobs.some(j => shown(j).join() !== j.keys.join()), 'no call is shuffled');
  assert.deepEqual(shown(jobs[0]), shown(buildJobs(POOL, 'key-judge', config)[0]));
});

test('the depth feature goes on the PLHI photos only, for the part fruit', () => {
  const jobs = buildJobs(POOL, 'key-judge', config);
  const lines = jobs.filter(j => j.model === 'opus' && j.variant === 'V1').flatMap(j => j.prompt.split('\n')).filter(l => l.startsWith('- '));
  const withDepth = lines.filter(l => l.includes('when the part is fruit, also answer `two_heads`')).map(l => l.slice(2, l.indexOf(':')));
  assert.deepEqual(withDepth.sort(), POOL.cells.slice(3).flatMap(c => c.photos.map(p => p.code)).sort());
});

test('renderScript writes a pure-literal meta and the job list', () => {
  const jobs = buildJobs(POOL, 'tracer', config);
  const s = renderScript('tracer', jobs);
  const lines = s.split('\n');
  assert.ok(lines[0].startsWith('export const meta = {'));
  const meta = JSON.parse(lines[0].slice('export const meta = '.length));
  assert.equal(meta.name, 'intake-eval-tracer');
  assert.deepEqual(meta.phases.map(p => p.title), ['check', 'judge', 'rank']);
  const slim = JSON.parse(lines[1].slice('const JOBS = '.length));
  assert.equal(slim.length, jobs.length);
  assert.equal(slim[0].model, 'claude-opus-5-5');
  assert.equal(slim[0].effort, 'high');
  assert.ok(s.includes('agent(j.prompt, { label: j.label, phase: j.phase, model: j.model, effort: j.effort, schema: SCHEMAS[j.schema] })'));
  const schemas = JSON.parse(lines[2].slice('const SCHEMAS = '.length));
  assert.deepEqual(schemas, SCHEMAS);
});

// A held-out pool: one cell per species, with no part (Task 8). The judge sets the part.
const hcell = (target, n, species) => ({
  cell: target, target, part: null, species,
  photos: Array.from({ length: n }, (_, i) => ({
    key: `${target}-${String(i + 1).padStart(2, '0')}`, n: i + 1, target, part: null,
    url: `https://x/${target}/${i + 1}.jpg`, fetch_url: `https://x/${target}/${i + 1}.jpg`,
    code: `h${String(++order).padStart(3, '0')}`, source_species: `${target} source`,
  })),
});
const HPOOL = { set: 'heldout', cells: [hcell('PLRA', 45, 'Platanus racemosa'), hcell('QULA', 20, 'Quercus laurifolia'), hcell('QUAU', 7, 'Quercus austrina')] };
const FROZEN = { variant: 'V1', rule: 'P', batch: 20, effort: { opus: 'high', sonnet: 'high', haiku: 'high' } };

test('heldout-judge plan: the frozen set-up, in calls of 20 inside one species, in fetch order', () => {
  const jobs = buildJobs(HPOOL, 'heldout-judge', config, { frozen: FROZEN });
  // ceil(45/20) + ceil(20/20) + ceil(7/20) = 3 + 1 + 1 calls per model.
  assert.equal(jobs.length, 3 * 5);
  assert.equal(new Set(jobs.map(j => j.label)).size, jobs.length);
  const opus = jobs.filter(j => j.model === 'opus');
  assert.deepEqual(opus.map(j => j.label), ['judge:opus:high:V1:n20:PLRA:b01', 'judge:opus:high:V1:n20:PLRA:b02', 'judge:opus:high:V1:n20:PLRA:b03', 'judge:opus:high:V1:n20:QULA:b01', 'judge:opus:high:V1:n20:QUAU:b01']);
  assert.deepEqual(opus.map(j => j.keys.length), [20, 20, 5, 20, 7]);
  assert.deepEqual(keysOf(opus), HPOOL.cells.flatMap(c => c.photos.map(p => p.key)));
  assert.ok(jobs.every(j => j.set === 'heldout' && j.batch === 20 && j.variant === 'V1' && j.effort === 'high' && j.schema === 'JUDGE'));
  assert.ok(jobs.every(j => j.keys.every(k => k.startsWith(j.label.split(':')[5]))), 'each call holds the photos of one species');
  const j = opus[3];
  assert.match(j.prompt, /tree: Quercus laurifolia \| source name: QULA source/);
  assert.ok(j.prompt.includes(path.join(EVAL, 'images', 'app', 'heldout', `${HPOOL.cells[1].photos[0].code}.jpg`)));
  assert.ok(!/PLRA-|QULA-|QUAU-/.test(j.prompt.split('\n').slice(1).join('\n')), 'the prompt shows only the codes');
  assert.ok(j.prompt.includes(path.join(EVAL, 'briefs', 'judge-V1.md')));
  assert.throws(() => buildJobs(HPOOL, 'heldout-judge', config), /needs frozen.json/);
});

test('heldout-rank plan: the cells come from each judge part; R for 3 models, FR for Opus and Sonnet where the set differs', () => {
  const step1 = part => ({ part, photo_features: { shape: 'clear', margin: 'clear', texture: 'clear', pattern: 'clear', kind: 'clear' }, whole: true, alone: true, too_close: false, causes: [], reject: [], side: 'upper' });
  // Opus: every PLRA photo a leaf, every QULA photo bark. Sonnet: PLRA-01 and PLRA-02 fruit, the rest leaf.
  const keys = c => HPOOL.cells.find(x => x.cell === c).photos.map(p => p.key);
  const opus = Object.fromEntries([...keys('PLRA').map(k => [k, step1('leaf')]), ...keys('QULA').map(k => [k, step1('bark')])]);
  const sonnet = { ...opus, 'PLRA-01': step1('fruit'), 'PLRA-02': step1('fruit') };
  const haiku = { ...opus, 'PLRA-03': { ...step1('leaf'), reject: ['blur'] } };
  const jobs = buildJobs(HPOOL, 'heldout-rank', config, { answers: { opus, sonnet, haiku }, filter: haiku });
  assert.deepEqual(jobs.map(j => j.label), [
    'rank:opus:high:PLRA-leaf', 'rank:opus:high:QULA-bark', 'rank:opus:high:FR:PLRA-leaf',
    'rank:sonnet:high:PLRA-leaf', 'rank:sonnet:high:PLRA-fruit', 'rank:sonnet:high:QULA-bark', 'rank:sonnet:high:FR:PLRA-leaf',
    'rank:haiku:high:PLRA-leaf', 'rank:haiku:high:QULA-bark',
  ]);
  const one = jobs.find(j => j.label === 'rank:sonnet:high:PLRA-fruit');
  assert.deepEqual(one.keys, ['PLRA-01', 'PLRA-02']);
  assert.match(one.prompt, /Cell: Platanus racemosa, fruit\./);
  assert.deepEqual(one.sheets.map(s => s.file), [path.join(EVAL, 'images', 'sheets', 'heldout', 'PLRA-fruit', 'sonnet-1-1.jpg')]);
  assert.ok(!jobs.find(j => j.label === 'rank:opus:high:FR:PLRA-leaf').keys.includes('PLRA-03'));
  assert.ok(jobs.every(j => j.set === 'heldout' && j.effort === 'high' && j.schema === 'RANK'));
  assert.throws(() => buildJobs(HPOOL, 'heldout-rank', config), /needs the judge answers/);
});

// A small skill text that extractChecks accepts. The first words of each check are in REJECT_STARTS (lib/prompts.mjs).
const skillText = (extra = '') => [
  '**Reject** when any of these is yes:',
  ...['You cannot make out it.', 'Leaf: the photo shows a crown.', 'Bark: the camera looks up.', 'Blur smears it.', 'The subject is a dead leaf.', 'A plant name label.', 'Buds, flowers, or catkins.', 'The leaf is from a sucker.', 'The image is black-and-white.', 'Fruit: the main part is gone.'].map((t, i) => `${i + 1}. ${t}${extra}`),
  '**Escalate** when.', '**Not a fault.** A hand.', '**Hard:** old.', '## The three escalation cases', '1. mismatch.', 'Everything else',
].join('\n');
const tempEval = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intake-eval-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const briefFiles = dir => Object.fromEntries(fs.readdirSync(path.join(dir, 'briefs')).sort().map(f => [f, fs.readFileSync(path.join(dir, 'briefs', f), 'utf8')]));

test('writeBriefs writes the three briefs, and writes them again while nothing is frozen', t => {
  const dir = tempEval(t);
  writeBriefs(dir, skillText());
  const first = briefFiles(dir);
  assert.deepEqual(Object.keys(first), ['judge-V1.md', 'judge-V2.md', 'rank.md']);
  writeBriefs(dir, skillText(' New words.'));
  assert.notEqual(briefFiles(dir)['judge-V1.md'], first['judge-V1.md']);
});

test('writeBriefs throws when frozen.json exists and a brief text differs, and writes nothing', t => {
  const dir = tempEval(t);
  writeBriefs(dir, skillText());
  fs.writeFileSync(path.join(dir, 'frozen.json'), '{}');
  const before = briefFiles(dir);
  assert.doesNotThrow(() => writeBriefs(dir, skillText()), 'the same text is no change');
  assert.throws(() => writeBriefs(dir, skillText(' New words.')), /frozen\.json exists.*judge-V1, judge-V2/);
  assert.throws(() => writeBriefs(dir, 'a skill with no reject checks'), /frozen\.json exists/);
  assert.deepEqual(briefFiles(dir), before);
});
