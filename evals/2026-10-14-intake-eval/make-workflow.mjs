// node make-workflow.mjs --plan tracer|tracer-effort|key-judge|key-batch20|key-effort|key-n20|key-repeat|key-rank|heldout-judge|heldout-rank [--variant V1|V2]
//   [--name <name>] [--models sonnet,haiku] [--reuse <old job list name>]
//   key-rank: [--runs key-batch20,key-n20] names the runs that hold the first calls-of-20 answers of each leading set-up.
//   heldout-judge, heldout-rank: the frozen set-up of frozen.json on heldout/pools.json. Both stop when a frozen
//   file changed. heldout-rank: [--runs heldout-judge] names the runs that hold the frozen answers.
// Writes briefs/judge-V1.md, judge-V2.md, rank.md, wf/<plan>.js, and wf/<plan>.jobs.json.
// The workflow is named intake-eval-<plan>. collect.mjs --name <plan> then writes runs/<plan>/.
// Prints the agent count per kind, model, and effort, and the USD estimate of estimate.mjs.
// Job kinds: `check` (the model check), `judge` (model, effort, variant, batch), and `rank` (model, set, cell, groups).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EVAL } from './lib/paths.mjs';
import { readJson, writeJson } from './lib/data.mjs';
import { SCHEMAS } from './lib/schemas.mjs';
import { extractChecks, briefJudge, briefRank, promptJudge, promptCheck, promptRank } from './lib/prompts.mjs';
import { mulberry32, shuffle } from './lib/seed.mjs';
import { sheetsFor, PER_SHEET } from './lib/sheet.mjs';
import { rankSets, groupLine, judgeCells } from './lib/rank-jobs.mjs';
import { estimateJobs, printEstimate } from './estimate.mjs';
import { buildViews } from './lib/views.mjs';
import { checkFrozen } from './lib/freeze.mjs';

export const MODELS = ['opus', 'sonnet', 'haiku'];
const BATCH = 10;
// The batch-size test (owner ruling 2026-10-23): V1 at high in calls of 20, against the calls of 10 of key-judge.
const BATCH_TEST = 20;

// The tracer's 10 key photos: 4 leaf, 3 bark, and 3 fruit, drawn with the seed, then in key order.
export function tracerPhotos(pool, seed) {
  const all = shuffle(pool.cells.flatMap(c => c.photos.map(p => ({ ...p, part: c.part }))), mulberry32(seed));
  const want = { leaf: 4, bark: 3, fruit: 3 };
  return all.filter(p => want[p.part]-- > 0).sort((a, b) => a.order - b.order);
}

// pool: a set's pools.json. opts.variant: the variant of the key-effort plan.
export function buildJobs(pool, plan, config, opts = {}) {
  const brief = name => path.join(EVAL, 'briefs', `${name}.md`);
  const cellOf = new Map(pool.cells.flatMap(c => c.photos.map(p => [p.key, c])));
  // Judges read the 440 px copy: the size that the learner sees. They see only the photo code (key-pools.mjs),
  // never the key, so the prompt does not give away the part or the place in the cell.
  const line = p => {
    const c = cellOf.get(p.key);
    return { key: p.code, abs: path.join(EVAL, 'images', 'app', pool.set, `${p.code}.jpg`), tree: c.species, source_species: p.source_species, depth: config.depth_features?.[c.target] };
  };
  const codes = list => Object.fromEntries(list.map(p => [p.code, p.key]));
  const base = (kind, m, effort) => ({ kind, phase: kind, set: pool.set, model: m, model_opt: config.model_opt[m], effort });
  const jobs = [];
  // target: the species symbol of a held-out call (choice 3: a call stays inside one species). It goes in the label.
  const judge = (photos, m, effort, variant, size = BATCH, target = null) => {
    for (let i = 0; i < photos.length; i += size) {
      const b = photos.slice(i, i + size);
      const n = String(i / size + 1).padStart(2, '0');
      const tag = (size === BATCH ? '' : `:n${size}`) + (target ? `:${target}` : '');
      // The photos of a call in an order fixed per call, the same for every model and variant.
      // The key order inside a cell follows the review prototype, so the prompt does not show it.
      const shown = shuffle(b, mulberry32(config.seed + i));
      jobs.push({ label: `judge:${m}:${effort}:${variant}${tag}:b${n}`, ...base('judge', m, effort), variant, batch: size, keys: b.map(p => p.key), codes: codes(b), schema: 'JUDGE', prompt: promptJudge(shown.map(line), brief(`judge-${variant}`)) });
    }
  };
  // method: 'R', or 'FR' for a ranking of the set left after Haiku's reject pass (views.mjs files it under :FR).
  const rank = (m, c, groups, groupLine, method = 'R') => {
    const tag = method === 'FR' ? 'FR' : '';
    const prefix = g => (g === 'all' ? 'all' : `${m}${tag}-${g}`);
    const sheets = Object.entries(groups).flatMap(([g, keys]) => sheetsFor(EVAL, pool.set, c.cell, prefix(g), keys));
    jobs.push({
      label: `rank:${m}:${config.rank_effort}:${tag ? 'FR:' : ''}${c.cell}`, ...base('rank', m, config.rank_effort), method, cell: c.cell, groups,
      keys: Object.values(groups).flat(), sheets, schema: 'RANK',
      prompt: promptRank(c, groups, sheets.map(s => s.file), brief('rank'), groupLine),
    });
  };
  const all = pool.cells.flatMap(c => c.photos);
  const offHigh = config.efforts.filter(e => e !== 'high');
  if (plan === 'tracer') {
    const ten = tracerPhotos(pool, config.seed);
    const two = ten.slice(0, 2);
    for (const m of MODELS) jobs.push({ label: `check:${m}`, ...base('check', m, config.effort[m]), variant: 'V1', keys: two.map(p => p.key), codes: codes(two), schema: 'CHECK', prompt: promptCheck(two.map(line), brief('judge-V1')) });
    for (const m of MODELS) for (const v of config.variants) judge(ten, m, config.effort[m], v);
    // One cell that fits on one sheet, ranked as one group: the tracer has no judge answers to group by yet.
    const c = pool.cells.find(x => x.photos.length <= PER_SHEET);
    rank(config.tracer_model, c, { all: c.photos.map(p => p.key) }, null);
  } else if (plan === 'tracer-effort') {
    const ten = tracerPhotos(pool, config.seed);
    for (const m of MODELS) for (const e of offHigh) judge(ten, m, e, 'V1');
  } else if (plan === 'key-judge') {
    for (const m of MODELS) for (const v of config.variants) judge(all, m, 'high', v);
  } else if (plan === 'key-batch20') {
    for (const m of MODELS) judge(all, m, 'high', 'V1', BATCH_TEST);
  } else if (plan === 'key-effort') {
    if (!config.variants.includes(opts.variant)) throw new Error('the key-effort plan needs --variant V1 or V2');
    for (const m of MODELS) for (const e of offHigh) judge(all, m, e, opts.variant);
  } else if (plan === 'key-n20' || plan === 'key-repeat') {
    // Owner ruling 2026-10-27: later runs use calls of 20. config.leading holds the leading variant and effort
    // of Task 5. key-n20 runs each leading set-up that has no calls-of-20 run yet (key-batch20 ran high).
    // key-repeat runs every leading set-up again, with the same labels and prompts: analyze.mjs --repeat.
    // opts.models: run only these models (a repeat after a change of leading effort).
    const { variant, batch, effort } = config.leading;
    for (const m of opts.models ?? []) if (!MODELS.includes(m)) throw new Error(`unknown model ${m}`);
    const models = MODELS.filter(m => !opts.models || opts.models.includes(m));
    for (const m of models) if (plan === 'key-repeat' || effort[m] !== 'high') judge(all, m, effort[m], variant, batch);
  } else if (plan === 'heldout-judge') {
    // Task 9: the frozen variant, call size, and efforts (frozen.json). Plan choice 3: the calls stay inside
    // one species, in fetch order, so each prompt names one tree: ceil(n / batch) calls per species and model.
    const f = opts.frozen;
    if (!f) throw new Error('the heldout-judge plan needs frozen.json');
    for (const m of MODELS) for (const c of pool.cells) judge(c.photos, m, f.effort[m], f.variant, f.batch, c.target);
  } else if (plan === 'key-rank' || plan === 'heldout-rank') {
    // opts.answers: { <model>: answers } of each model's leading (key) or frozen (held-out) set-up.
    // opts.filter: Haiku's answers of the same kind. FR runs for Opus and Sonnet only, and only where its set
    // differs from R's (plan choice 10). On the held-out set each judge's own part sets its cells (judgeCells).
    if (!opts.answers || !opts.filter) throw new Error(`the ${plan} plan needs the judge answers of each set-up`);
    for (const m of MODELS) {
      const cells = judgeCells(pool, opts.answers[m]);
      const cellOf = name => cells.find(c => c.cell === name);
      const r = rankSets(pool, opts.answers[m]);
      for (const [cell, groups] of Object.entries(r)) rank(m, cellOf(cell), groups, groupLine(pool, cell, opts.answers[m]));
      if (m === 'haiku') continue;
      const same = (a, b) => JSON.stringify(Object.values(a ?? {}).flat().sort()) === JSON.stringify(Object.values(b ?? {}).flat().sort());
      for (const [cell, groups] of Object.entries(rankSets(pool, opts.answers[m], opts.filter))) {
        if (!same(groups, r[cell])) rank(m, cellOf(cell), groups, groupLine(pool, cell, opts.answers[m]), 'FR');
      }
    }
  } else throw new Error(`unknown plan ${plan}`);
  return jobs;
}

// The jobs of a new job list that an old run does not hold already: a new label, or the same label with a new
// prompt. With --reuse, the script runs only these, and collect.mjs takes the rest from the old run.
export function changedJobs(jobs, old) {
  const was = new Map(old.map(j => [j.label, j.prompt]));
  return jobs.filter(j => was.get(j.label) !== j.prompt);
}

export function renderScript(name, jobs) {
  const phases = [...new Set(jobs.map(j => j.phase))].map(title => ({ title }));
  const meta = { name: `intake-eval-${name}`, description: `Intake eval agents (${jobs.length} agents)`, phases };
  const slim = jobs.map(j => ({ label: j.label, phase: j.phase, model: j.model_opt, effort: j.effort, schema: j.schema, prompt: j.prompt }));
  return [
    `export const meta = ${JSON.stringify(meta)}`,
    `const JOBS = ${JSON.stringify(slim)}`,
    `const SCHEMAS = ${JSON.stringify(SCHEMAS)}`,
    'const res = await parallel(JOBS.map(j => () => agent(j.prompt, { label: j.label, phase: j.phase, model: j.model, effort: j.effort, schema: SCHEMAS[j.schema] })))',
    'log(`${res.filter(r => r == null).length} of ${JOBS.length} agents returned nothing`)',
    'return JOBS.map((j, i) => ({ label: j.label, result: res[i] ?? null }))',
    '',
  ].join('\n');
}

// Stops before it writes when frozen.json exists and a brief would change: the frozen briefs are a closed
// record (intake pipeline plan, choice 2). They came from the photo-check skill of that time, which is kept as
// briefs/photo-check-skill.md, because the live skill has a new flow.
export function writeBriefs(evalDir = EVAL, skill = null) {
  const text = skill ?? fs.readFileSync(path.join(EVAL, 'briefs', 'photo-check-skill.md'), 'utf8');
  const file = name => path.join(evalDir, 'briefs', `${name}.md`);
  const frozen = fs.existsSync(path.join(evalDir, 'frozen.json'));
  const stop = why => { throw new Error(`frozen.json exists, and ${why}. The briefs stay as they are.`); };
  let checks;
  try { checks = extractChecks(text); } catch (e) { if (frozen) stop(`the briefs cannot be written again: ${e.message}`); throw e; }
  const briefs = { 'judge-V1': briefJudge(checks, 'V1'), 'judge-V2': briefJudge(checks, 'V2'), rank: briefRank() };
  if (frozen) {
    const changed = Object.keys(briefs).filter(n => !fs.existsSync(file(n)) || fs.readFileSync(file(n), 'utf8') !== briefs[n]);
    if (changed.length) stop(`these briefs would change: ${changed.join(', ')}`);
  }
  fs.mkdirSync(path.join(evalDir, 'briefs'), { recursive: true });
  for (const [name, brief] of Object.entries(briefs)) fs.writeFileSync(file(name), brief);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const opt = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const plan = opt('--plan');
  // --name: the name of the job list and script, when a plan runs a second time (default: the plan name).
  const name = opt('--name') ?? plan;
  const config = readJson(path.join(EVAL, 'config.json'));
  const heldout = plan?.startsWith('heldout-');
  const pool = readJson(path.join(EVAL, heldout ? 'heldout' : 'key', 'pools.json'));
  const opts = { variant: opt('--variant'), models: opt('--models')?.split(',') };
  if (heldout) {
    // Task 9: the held-out plans use frozen.json, and stop when a frozen file changed (freeze.mjs --check).
    // The check runs before writeBriefs, so that a change in prompts.mjs cannot overwrite the frozen brief.
    opts.frozen = readJson(path.join(EVAL, 'frozen.json'));
    if (opts.frozen.rule !== 'P') throw new Error(`rank-jobs.mjs groups by rule P, but the frozen rule is ${opts.frozen.rule}`);
    const text = f => (fs.existsSync(path.join(EVAL, f)) ? fs.readFileSync(path.join(EVAL, f), 'utf8') : null);
    const changed = checkFrozen(opts.frozen, Object.fromEntries(Object.keys(opts.frozen.sha256).map(f => [f, text(f)])));
    if (changed.length) throw new Error(`changed since the freeze: ${changed.join(', ')}`);
  } else writeBriefs();
  if (plan === 'key-rank' || plan === 'heldout-rank') {
    const runs = (opt('--runs') ?? (heldout ? 'heldout-judge' : 'key-batch20,key-n20')).split(',');
    const all = runs.map(r => path.join(EVAL, 'runs', r));
    const v = buildViews(all.flatMap(d => readJson(path.join(d, 'results.json')).jobs), Object.assign({}, ...all.map(d => readJson(path.join(d, 'tokens.json')))));
    const { variant, batch, effort } = heldout ? opts.frozen : config.leading;
    const setup = m => `${m}:${effort[m]}:${variant}:n${batch}`;
    opts.answers = Object.fromEntries(MODELS.map(m => {
      if (!v.answers[setup(m)]) throw new Error(`no answers of ${setup(m)} in runs ${runs.join(', ')}`);
      return [m, v.answers[setup(m)]];
    }));
    opts.filter = opts.answers.haiku;
    console.log(`answers: ${MODELS.map(setup).join(', ')} | problems in the runs: ${v.problems.length}`);
  }
  const jobs = buildJobs(pool, plan, config, opts);
  fs.mkdirSync(path.join(EVAL, 'wf'), { recursive: true });
  // --reuse <name>: the script runs only the jobs that wf/<name>.jobs.json does not hold already.
  const reuse = opt('--reuse');
  const run = reuse ? changedJobs(jobs, readJson(path.join(EVAL, 'wf', `${reuse}.jobs.json`))) : jobs;
  if (reuse) console.log(`reuse ${reuse}: ${jobs.length - run.length} jobs as they are, ${run.length} to run`);
  fs.writeFileSync(path.join(EVAL, 'wf', `${name}.js`), renderScript(name, run));
  writeJson(path.join(EVAL, 'wf', `${name}.jobs.json`), jobs);
  const count = {};
  for (const j of run) count[`${j.kind} ${j.model} ${j.effort}`] = (count[`${j.kind} ${j.model} ${j.effort}`] || 0) + 1;
  console.log(JSON.stringify(count, null, 1));
  console.log(`agents: ${run.length} | script: ${path.join(EVAL, 'wf', `${name}.js`)}`);
  printEstimate(estimateJobs(run));
}
