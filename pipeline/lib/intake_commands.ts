import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { Candidate } from './candidates.ts';
import {
  baseRef,
  baseResolved,
  commitRun,
  flagValue,
  isoNow,
  lastVerdicts,
  positional,
  readJsonOr,
  readSpecies,
  relative,
  writeJson,
} from './command_support.ts';
import type { CliDeps } from './commands.ts';
import { sha256Hex } from './hash.ts';
import { gitShowOf } from './ids.ts';
import {
  INTAKE,
  PARTS,
  PASSES,
  RANGE,
  STEPS,
  answersOf,
  assignCodes,
  decidedOf,
  estimate,
  frozenHashes,
  groupLine,
  judgeJob,
  judgeJobs,
  judgeSteps,
  passedFilter,
  picks,
  quotaOf,
  rankHolds,
  rankJob,
  rankJobs,
  rankSets,
  runEstimate,
  speciesPools,
  targetsIn,
  type Answer,
  type AnswerRow,
  type Answers,
  type CellPicks,
  type CostRow,
  type Decided,
  type FrozenRecord,
  type Groups,
  type Job,
  type JobContext,
  type Pass,
  type Pool,
  type RankRow,
  type RankSet,
  type TargetInfo,
} from './intake.ts';
import {
  checkResult,
  exportEntries,
  readChecks,
  type PicksFile,
} from './intake_check.ts';
import { findRecord, readAttempts, type Attempt } from './intake_collect.ts';
import { appPath, contactSheets, intakeCache, makeCopies, sheetDir, sheetsFor } from './intake_images.ts';
import {
  RUNG_NAMES,
  STRATA,
  drawPicks,
  haikuSplit,
  ladderState,
  observeReport,
  seedOf,
  type AgreementRow,
  type How,
  type KeepCount,
  type LadderConfig,
  type LadderState,
  type Rung,
} from './intake_ladder.ts';
import { intakeReport, type IntakeReport } from './intake_report.ts';
import { sheetHtml, sheetPages, sheetSections } from './intake_sheet.ts';
import { asRecord, asString } from './json_fields.ts';
import { appendJsonl, readJsonl } from './jsonl.ts';
import { GAP_STATUSES, gapChannels, type ReportSpeciesRow } from './report.ts';
import {
  INTAKE_METHOD,
  flagValues,
  parseFlags,
  readJsonFile,
  readRun,
  requireRunBranch,
  runDir,
  type RunScope,
} from './run.ts';
import { readAuthored } from './species.ts';
import { OWNER, stopText } from './verdict_apply.ts';
import { stopRule, validateVerdicts, type Verdict } from './verdicts.ts';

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

/** Everything that the intake commands read about one run. */
interface IntakeRun {
  name: string;
  dir: string;
  scope: RunScope;
  frozen: FrozenRecord;
  pools: Pool[];
  verdicts: Verdict[];
  decided: Decided;
  reject: Answers;
  judge: Answers;
  ranks: RankRow[];
  costs: CostRow[];
  codes: Record<string, string>;
}

const intakeFile = (dir: string, file: string): string => path.join(dir, 'intake', file);
const jobsFile = (deps: CliDeps, name: string, pass: Pass): string =>
  path.join(intakeCache(deps.root, name), 'jobs', `${pass}.json`);
const listFile = (deps: CliDeps, name: string, pass: Pass): string =>
  path.join(intakeCache(deps.root, name), 'jobs', `${pass}.again.json`);

/** Reads the run, and refuses a run of the old flow (choice 18) and a run on a part that no brief covers. */
function readIntakeRun(deps: CliDeps, name: string): IntakeRun {
  requireRunBranch(deps.exec, name);
  const scope = readRun(deps.root, name);
  if (scope.intake !== INTAKE_METHOD) {
    throw new Error(`run ${name} has no intake field, so it keeps the old photo check: photos stage and photos apply.`);
  }
  const other = scope.channels.filter((one) => !PARTS.includes(one));
  if (other.length > 0) {
    throw new Error(`the intake judges ${PARTS.join(', ')} only, and run ${name} covers ${other.join(', ')}.`);
  }
  const dir = runDir(deps.root, name);
  const frozen = readFrozen(deps.root);
  const candidates = readJsonl<Candidate>(path.join(dir, 'candidates.jsonl'));
  const verdicts = readJsonl<Verdict>(path.join(dir, 'verdicts.jsonl'));
  const answers = readJsonl<AnswerRow>(intakeFile(dir, 'answers.jsonl'));
  const pools = speciesPools(candidates, scope, targetInfo(deps.root, candidates, scope));
  if (pools.length === 0) throw new Error(`run ${name} has no photo candidates. Run photos fetch first.`);
  return {
    name,
    dir,
    scope,
    frozen,
    pools,
    verdicts,
    decided: decidedOf(verdicts),
    reject: answersOf(answers, 'reject', frozen),
    judge: answersOf(answers, 'judge', frozen),
    ranks: readJsonl<RankRow>(intakeFile(dir, 'ranks.jsonl')),
    costs: readJsonl<CostRow>(intakeFile(dir, 'costs.jsonl')),
    codes: readJsonOr<Record<string, string>>(intakeFile(dir, 'codes.json'), {}),
  };
}

/** The method record. An agent must not read a brief that the record does not name, so each hash is checked. */
function readFrozen(root: string): FrozenRecord {
  const frozen = readJsonFile(path.join(root, ...FROZEN_PATH.split('/'))) as FrozenRecord;
  for (const [file, want] of Object.entries(frozen.sha256)) {
    const full = path.join(root, ...file.split('/'));
    if (!fs.existsSync(full) || sha256Hex(fs.readFileSync(full)) !== want) {
      throw new Error(`${file} is not the frozen file of ${FROZEN_PATH}.`);
    }
  }
  return frozen;
}

/** The scientific name and the depth features of each target. A concept target has neither. */
function targetInfo(root: string, candidates: Candidate[], scope: RunScope): Record<string, TargetInfo> {
  const ids = readJsonOr<Record<string, { scientific: string }>>(
    path.join(root, 'pipeline', 'data', 'plants_ids.json'), {});
  const varieties = new Map<string, string>();
  for (const record of Object.values(readSpecies(root))) {
    for (const one of (record.varieties ?? []) as { key: string; name: string }[]) varieties.set(one.key, one.name);
  }
  const info: Record<string, TargetInfo> = {};
  for (const target of targetsIn(candidates, scope)) {
    if (target.includes('/')) continue;
    const tree = ids[target]?.scientific ?? varieties.get(target);
    if (tree === undefined) {
      if (!candidates.some((one) => one.target === target)) continue;
      throw new Error(`no scientific name for the target ${target}. Run species list first.`);
    }
    info[target] = {
      tree,
      depthFeature: (authoredOf(root, target)?.depth_feature ?? {}) as Record<string, string>,
    };
  }
  return info;
}

function authoredOf(root: string, target: string): Record<string, unknown> | null {
  if (target.includes('/')) return null;
  return readAuthored(path.join(root, 'content_src', 'species'), target) as Record<string, unknown> | null;
}

function passOf(flags: Record<string, string>): Pass {
  const pass = PASSES.find((one) => one === flags.pass);
  if (pass === undefined) throw new Error(`--pass takes ${PASSES.join('|')}`);
  return pass;
}

function contextOf(deps: CliDeps, run: IntakeRun): JobContext {
  const copyOf = (code: string): string => appPath(deps.root, run.name, code);
  const brief = (file: string): string => path.join(deps.root, 'pipeline', 'intake', file);
  return {
    frozen: run.frozen,
    codes: run.codes,
    appPath: copyOf,
    judgeBrief: brief(`judge-${run.frozen.variant}.md`),
    rankBrief: brief('rank.md'),
    sheets: (set) => sheetsFor(sheetDir(deps.root, run.name, set.cell), codedGroups(set, run.codes)).map((one) => one.file),
  };
}

const codedGroups = (set: RankSet, codes: Record<string, string>): Groups =>
  Object.fromEntries(Object.entries(set.groups).map(([group, ids]) => [group, ids.map((id) => codes[id])]));

const setsOf = (run: IntakeRun): RankSet[] =>
  rankSets(run.pools, run.reject, run.judge, run.decided, run.scope.channels, run.frozen);

/** A photo with a verdict by hand, or an approve. It needs no answer of a judge. */
const isRuled = ({ decided }: IntakeRun, id: string): boolean => decided.drops.has(id) || decided.approved.has(id);

/** The pools less the photos that need no answer. */
const openPools = (run: IntakeRun): Pool[] =>
  run.pools.map((pool) => ({ ...pool, photos: pool.photos.filter((one) => !isRuled(run, one.id)) }));

/** Why the pass cannot start, or null. Each pass needs every answer of the pass before it. */
function notReady(run: IntakeRun, pass: Pass): string | null {
  if (pass === 'reject') return null;
  const noReject = openPools(run).flatMap((pool) => pool.photos).filter((one) => run.reject[one.id] === undefined).length;
  if (noReject > 0) return `${noReject} photos have no answer of the reject pass`;
  if (pass === 'judge') return null;
  const noJudge = openPools(run)
    .flatMap((pool) => passedFilter(pool, run.reject, run.frozen))
    .filter((one) => run.judge[one.id] === undefined).length;
  return noJudge > 0 ? `${noJudge} photos have no answer of the judge pass` : null;
}

const POWO_HOST = 'powo.science.kew.org';

/** The saved POWO files that are missing, one line each (choice 24). */
function missingPowo(run: IntakeRun, dir: string | null): string[] {
  const missing: string[] = [];
  for (const pool of run.pools) {
    const rows = pool.photos.filter((one) => new URL(one.origin).hostname === POWO_HOST);
    if (rows.length === 0) continue;
    if (dir === null) {
      missing.push(`${pool.target} has POWO photos, so the reject pass needs --powo <dir>`);
      continue;
    }
    const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    const rowsFile = `${pool.target}-rows.json`;
    if (!files.includes(rowsFile)) missing.push(`${pool.target}: ${path.join(dir, rowsFile)} is missing`);
    // The origin of a POWO row names the taxon: .../urn:lsid:ipni.org:names:<IPNI id>/images.
    const ids = new Set(rows.map((one) => /names:([0-9]+-[0-9]+)/.exec(one.origin)?.[1] ?? '<IPNI id>'));
    for (const id of ids) {
      const gallery = `${pool.target}-${id}.html`;
      if (!files.includes(gallery)) missing.push(`${pool.target}: ${path.join(dir, gallery)} is missing`);
    }
  }
  return missing;
}

/** A job runs 3 times at most: the first attempt and 2 retries (ruling 8). */
export const MAX_ATTEMPTS = 3;

/**
 * The jobs of a pass whose last attempt is void, with every void attempt of each. A job is closed,
 * and does not run again, when a person gave a verdict on one of its photos by hand. A rank job is
 * also closed when its cell has nothing left to rank, or a later job ranked it. An approve does not
 * close a rank job, because an approved photo stays in the ranking. A new job then takes the photos
 * that are left.
 */
function voidJobs(run: IntakeRun, costs: CostRow[], pass: Pass): { open: Map<string, CostRow[]>; closed: string[] } {
  const last = new Map(costs.filter((one) => one.pass === pass).map((one) => [one.job, one]));
  const cells = pass === 'rank' ? setsOf(run).map((set) => set.cell) : [];
  const open = new Map<string, CostRow[]>();
  const closed: string[] = [];
  const isClosed = (label: string, row: CostRow): boolean => {
    if (pass !== 'rank') return row.candidate_ids.some((id) => isRuled(run, id));
    const cell = cells.find((one) => isRankOf(label, one));
    if (cell === undefined || row.candidate_ids.some((id) => run.decided.drops.has(id))) return true;
    return costs.slice(costs.indexOf(row)).some((one) => one.counted && isRankOf(one.job, cell));
  };
  for (const [label, row] of last) {
    if (row.counted) continue;
    if (isClosed(label, row)) closed.push(label);
    else open.set(label, costs.filter((one) => one.job === label && !one.counted));
  }
  return { open, closed };
}

const isRankOf = (label: string, cell: string): boolean => label === `rank:${cell}` || label.startsWith(`rank:${cell}:r`);

/** The jobs to run again: the void ones, and the ones that the last collect did not find in a run. */
function retryJobs(deps: CliDeps, run: IntakeRun, pass: Pass, context: JobContext): { jobs: Job[]; stopped: string[] } {
  const { open } = voidJobs(run, run.costs, pass);
  const known = new Map(readJsonOr<Job[]>(jobsFile(deps, run.name, pass), []).map((job) => [job.label, job]));
  const ids = new Map([...open].map(([label, rows]) => [label, rows[rows.length - 1].candidate_ids]));
  for (const label of readJsonOr<string[]>(listFile(deps, run.name, pass), [])) {
    const job = known.get(label);
    if (job !== undefined && !run.costs.some((one) => one.job === label)) ids.set(label, Object.values(job.codes));
  }
  const jobs: Job[] = [];
  const stopped: string[] = [];
  const sets = pass === 'rank' ? setsOf(run) : [];
  for (const [label, photos] of ids) {
    const rows = open.get(label) ?? [];
    if (rows.length >= MAX_ATTEMPTS) {
      stopped.push(`${label} had ${rows.length} void attempts, so it does not run again:`);
      rows.forEach((row, i) => stopped.push(`  ${i + 1}. ${row.reason ?? 'void'} (run ${row.wf_run})`));
      continue;
    }
    if (pass === 'rank') {
      const set = sets.find((one) => isRankOf(label, one.cell));
      if (set !== undefined) jobs.push(rankJob(set, label, groupLine(run.pools, set, run.judge, run.frozen), context));
      continue;
    }
    const wanted = new Set(photos);
    const pool = run.pools.find((one) => one.photos.some((photo) => wanted.has(photo.id)));
    if (pool === undefined) throw new Error(`${label}: the run has none of its photos`);
    const call = { label, pool, photos: pool.photos.filter((one) => wanted.has(one.id)) };
    jobs.push(judgeJob(call, pass, context));
  }
  return { jobs, stopped };
}

/** `intake jobs`: writes the workflow script of one pass. The session launches it. */
export async function intakeJobs(rest: string[], deps: CliDeps): Promise<number> {
  const name = positional(rest, 'intake jobs <name> --pass reject|judge|rank --out <dir>');
  const flags = parseFlags(rest.slice(1));
  const pass = passOf(flags);
  const out = flagValue(flags, 'out');
  if (out === null) throw new Error('intake jobs needs --out <dir>, a folder outside the repo');
  const run = readIntakeRun(deps, name);
  const wait = notReady(run, pass);
  if (wait !== null) {
    console.error(`the ${pass} pass cannot start: ${wait}`);
    return 1;
  }
  const retry = flags.retry === 'true';
  // A retry sends only photos that an earlier script sent, after this check.
  if (pass === 'reject' && !retry) {
    const missing = missingPowo(run, flagValue(flags, 'powo'));
    for (const line of missing) console.error(line);
    if (missing.length > 0) return 1;
  }

  run.codes = assignCodes(run.pools, run.codes);
  const context = contextOf(deps, run);
  const sets = pass === 'rank' ? setsOf(run) : [];
  let jobs: Job[];
  let stopped: string[] = [];
  if (retry) {
    ({ jobs, stopped } = retryJobs(deps, run, pass, context));
  } else {
    const { open, closed } = voidJobs(run, run.costs, pass);
    if (open.size > 0) {
      console.error(`${[...open.keys()].join(', ')} had a void attempt. Run this command with --retry first.`);
      return 1;
    }
    jobs = pass === 'rank'
      ? rankJobs(run.pools, sets, run.judge, run.ranks, context, closed)
      : judgeJobs(openPools(run), pass, run, context, run.costs.map((one) => one.job));
  }
  for (const line of stopped) console.error(line);
  if (jobs.length === 0) {
    if (stopped.length > 0) return 1;
    console.log(`the ${pass} pass has no job to run`);
    return 0;
  }

  const cost = estimate(jobs);
  const spent = run.costs.reduce((sum, one) => sum + one.usd, 0);
  const ceiling = RANGE.high * runEstimate({ ...run, parts: run.scope.channels });
  const agents = Object.entries(cost.agents).map(([model, n]) => `${n} ${model}`).join(', ');
  console.log(`${pass} pass: ${jobs.length} agent${jobs.length === 1 ? '' : 's'} (${agents})`);
  console.log(`estimate: USD ${usd(cost.usd)} (${usd(cost.low)} to ${usd(cost.high)})`);
  console.log(`spent so far: USD ${usd(spent)}; ceiling of the run: USD ${usd(ceiling)}`);
  if (spent + cost.usd > ceiling) {
    console.error(`stopped: USD ${usd(spent + cost.usd)} would pass the ceiling of USD ${usd(ceiling)}. No script was written.`);
    return 1;
  }

  // The codes come first: a download that fails must not leave copies under codes that can change.
  writeJson(intakeFile(run.dir, 'codes.json'), run.codes);
  const byId = new Map(run.pools.flatMap((pool) => pool.photos).map((one) => [one.id, one]));
  const photos = [...new Set(jobs.flatMap((job) => Object.values(job.codes)))].map((id) => byId.get(id) as Candidate);
  await makeCopies({ root: deps.root, name, photos, codes: run.codes, http: deps.http, resize: deps.resize });
  for (const job of jobs) {
    if (job.pass !== 'rank') continue;
    const dir = sheetDir(deps.root, name, job.cell as string);
    await contactSheets(dir, job.groups as Groups, context.appPath, deps.compose);
  }

  const all = new Map(readJsonOr<Job[]>(jobsFile(deps, name, pass), []).map((job) => [job.label, job]));
  for (const job of jobs) all.set(job.label, job);
  writeJson(jobsFile(deps, name, pass), [...all.values()]);
  // The next collect says again which jobs did not run.
  fs.rmSync(listFile(deps, name, pass), { force: true });
  const folder = path.resolve(deps.root, out);
  const script = path.join(folder, `${name}-${pass}.js`);
  writeJson(path.join(folder, `${name}-${pass}.jobs.json`), jobs);
  fs.writeFileSync(script, renderScript(`intake-${name}-${pass}`, jobs), 'utf8');
  console.log(`script: ${script}`);
  return stopped.length > 0 ? 1 : 0;
}

/** A workflow script, in the form that the eval ran. The meta line must be a plain literal. */
export function renderScript(name: string, jobs: Job[]): string {
  const meta = {
    name,
    description: `Photo intake agents (${jobs.length})`,
    phases: [...new Set(jobs.map((job) => job.pass))].map((title) => ({ title })),
  };
  const schemas = Object.fromEntries(jobs.map((job) => [job.pass, job.schema]));
  const slim = jobs.map(({ label, pass, model, effort, prompt }) => ({ label, pass, model, effort, prompt }));
  return [
    `export const meta = ${JSON.stringify(meta)}`,
    `const JOBS = ${JSON.stringify(slim)}`,
    `const SCHEMAS = ${JSON.stringify(schemas)}`,
    'const res = await parallel(JOBS.map(j => () => agent(j.prompt, { label: j.label, phase: j.pass, model: j.model, effort: j.effort, schema: SCHEMAS[j.pass] })))',
    'log(`${res.filter(r => r == null).length} of ${JOBS.length} agents returned nothing`)',
    'return JOBS.map((j, i) => ({ label: j.label, result: res[i] ?? null }))',
    '',
  ].join('\n');
}

/** `intake collect`: records the answers and the cost of a workflow run, and commits them. */
export async function intakeCollect(rest: string[], deps: CliDeps): Promise<number> {
  const name = positional(rest, 'intake collect <name> --pass reject|judge|rank --run <id>');
  const pass = passOf(parseFlags(rest.slice(1)));
  const runIds = flagValues(rest, 'run');
  if (runIds.length === 0) throw new Error('intake collect needs --run <id>');
  const run = readIntakeRun(deps, name);
  const jobs = readJsonOr<Job[]>(jobsFile(deps, name, pass), []);
  if (jobs.length === 0) throw new Error(`no job list of the ${pass} pass. Run intake jobs first, in this checkout.`);

  const seen = new Set(run.costs.map((one) => `${one.wf_run} ${one.agent}`));
  const fresh: Attempt[] = [];
  for (const id of runIds) {
    const { attempts, unknown } = readAttempts(findRecord(deps.projectsDir, id), jobs);
    if (attempts.length === 0) throw new Error(`run ${id} has no job of the ${pass} pass of ${name}`);
    if (unknown.length > 0) console.error(`run ${id} also ran ${unknown.join(', ')}, which is not a job of this pass`);
    fresh.push(...attempts.filter((one) => !seen.has(`${one.runId} ${one.agentId}`)));
  }

  const at = isoNow(deps);
  const good = fresh.filter((one) => one.result !== null);
  if (pass === 'rank') appendJsonl(intakeFile(run.dir, 'ranks.jsonl'), good.map((one) => rankRowOf(one, at)));
  else appendJsonl(intakeFile(run.dir, 'answers.jsonl'), good.flatMap((one) => answerRowsOf(one, pass, run.frozen, at)));
  const rows = fresh.map((one) => costRowOf(one, at));
  appendJsonl(intakeFile(run.dir, 'costs.jsonl'), rows);

  const costs = [...run.costs, ...rows];
  const total = (list: CostRow[]): number => list.reduce((sum, one) => sum + one.usd, 0);
  console.log(
    `${pass} pass: ${good.length} job${good.length === 1 ? '' : 's'} counted, ${fresh.length - good.length} void; USD ${usd(total(rows))}, and USD ${usd(total(costs))} for the run so far`,
  );
  const unpriced = fresh.filter((one) => one.usage.unpriced > 0);
  if (unpriced.length > 0) {
    console.error(`${unpriced.length} attempts ran a model with no price, so the USD is too low`);
  }
  const again: string[] = [];
  for (const [label, attempts] of voidJobs(run, costs, pass).open) {
    again.push(label);
    console.log(`run again: ${label}: ${attempts[attempts.length - 1].reason ?? 'void'}`);
  }
  const ran = new Set(costs.map((one) => one.job));
  for (const job of jobs) {
    if (ran.has(job.label)) continue;
    again.push(job.label);
    console.log(`run again: ${job.label}: the run has no agent for it`);
  }
  writeJson(listFile(deps, name, pass), again);
  if (again.length === 0) console.log('no job to run again');
  if (rows.length > 0) commitRun(deps, name, `content(${name}): intake ${pass} answers`);
  return 0;
}

function answerRowsOf(one: Attempt, pass: 'reject' | 'judge', frozen: FrozenRecord, at: string): AnswerRow[] {
  const { job } = one;
  const hashes = frozenHashes(frozen);
  const results = one.result?.results as ({ key: string } & Answer)[];
  return results.map(({ key, ...answers }) => ({
    candidate_id: job.codes[key],
    pass,
    model: job.model,
    effort: job.effort,
    brief_sha256: hashes.brief,
    schema_sha256: hashes.schema,
    job: job.label,
    wf_run: one.runId,
    answers,
    at,
  }));
}

function rankRowOf(one: Attempt, at: string): RankRow {
  const { job } = one;
  const result = one.result as { orders: Groups; unread: string[]; note?: string };
  const ids = (groups: Groups): Groups =>
    Object.fromEntries(Object.entries(groups).map(([group, codes]) => [group, codes.map((code) => job.codes[code])]));
  return {
    cell: job.cell as string,
    target: job.target as string,
    channel: job.part as string,
    model: job.model,
    effort: job.effort,
    groups: ids(job.groups as Groups),
    orders: ids(result.orders),
    unread: (result.unread ?? []).map((code) => job.codes[code]),
    note: result.note ?? '',
    job: job.label,
    wf_run: one.runId,
    at,
  };
}

function costRowOf(one: Attempt, at: string): CostRow {
  const { job, usage } = one;
  return {
    wf_run: one.runId,
    job: job.label,
    pass: job.pass,
    model: job.model,
    effort: job.effort,
    photos: Object.keys(job.codes).length,
    candidate_ids: Object.values(job.codes),
    agent: one.agentId,
    input: usage.input,
    output: usage.output,
    cache_write: usage.cache_write,
    cache_read: usage.cache_read,
    usd: Number(usage.usd.toFixed(6)),
    seconds: one.seconds,
    counted: one.reason === null,
    reason: one.reason,
    at,
  };
}

const usd = (value: number): string => value.toFixed(2);

const LADDER_PATH = ['pipeline', 'intake', 'ladder.json'];

const readLadder = (root: string): LadderConfig => readJsonFile(path.join(root, ...LADDER_PATH)) as LadderConfig;

const readRows = (file: string): AgreementRow[] => readJsonOr<AgreementRow[]>(file, []);

/** The agreement rows of every run in the repo. */
function allAgreements(root: string): AgreementRow[] {
  const runs = path.join(root, 'pipeline', 'runs');
  const names = fs.existsSync(runs) ? fs.readdirSync(runs).sort() : [];
  return names.flatMap((name) => readRows(path.join(runs, name, 'intake', 'agreement.json')));
}

/** `intake pick`: fills the quota of each cell, and writes the owner's review sheet. */
export async function intakePick(rest: string[], deps: CliDeps): Promise<number> {
  const name = positional(rest, 'intake pick <name> --out <dir> [--check full|step1] [--widen]');
  const flags = parseFlags(rest.slice(1));
  const out = flagValue(flags, 'out');
  if (out === null) throw new Error('intake pick needs --out <dir>, a folder outside the repo');
  const run = readIntakeRun(deps, name);
  const wait = notReady(run, 'rank') ?? rankWait(run);
  if (wait !== null) {
    console.error(`intake pick cannot start: ${wait}`);
    return 1;
  }
  const state = ladderState(allAgreements(deps.root), readLadder(deps.root));
  const widen = flags.widen === 'true';
  const rows = readRows(intakeFile(run.dir, 'agreement.json'));
  const widened = rows.at(-1)?.widened ?? [];
  if (widen && widened.length === 0) {
    console.error('the last intake check widened no species, so there is nothing to check again');
    return 1;
  }
  const rung = checkRung(flags.check, state);
  const all = cellsOf(deps, run);
  const cells = widen ? all.filter((cell) => widened.includes(cell.target)) : all;
  const at = isoNow(deps);
  const file: PicksFile = {
    method: run.frozen.method, at, rung, ladder: state.rung, widen, cells, sheet: sheetOf(name, cells, rung, widen, rows),
  };
  writeJson(intakeFile(run.dir, 'picks.json'), file);
  printCells(cells);
  console.log(widen ? `widen: ${widened.join(', ')}` : `rung ${rung}: ${rung === state.rung ? state.why : `--check ${flags.check}`}`);
  console.log(`USD ${usd(run.costs.reduce((sum, one) => sum + one.usd, 0))} so far`);
  console.log(`picks in ${relative(deps.root, intakeFile(run.dir, 'picks.json'))}`);
  // Also a pick that is not on the sheet: the code can approve that one.
  const proposed = new Set(cells.flatMap((cell) => STEPS.flatMap((step) => [...cell.picks[step], ...cell.reserves[step]])));
  const unsure = run.pools.flatMap((pool) => pool.photos)
    .filter((one) => proposed.has(one.id) && one.identity_match !== true);
  if (unsure.length > 0) {
    console.log(`confirm the species on the source page: ${unsure.map((one) => run.codes[one.id]).join(', ')}`);
  }
  await writeSheet(deps, run, file, path.join(path.resolve(deps.root, out), 'sheet'));
  return 0;
}

/** `--check` can put more photos on the sheet than the ladder asks for, and never fewer (choice 21). */
function checkRung(check: string | undefined, state: LadderState): Rung {
  if (check === undefined) return state.rung;
  const rung = RUNG_NAMES[check];
  if (rung === undefined) throw new Error(`--check takes ${Object.keys(RUNG_NAMES).join('|')}`);
  if (rung > state.rung) {
    throw new Error(`--check ${check} is rung ${rung}, and the ladder is on rung ${state.rung}. Only the owner can go below it, in pipeline/intake/ladder.json.`);
  }
  return rung;
}

/**
 * How each photo comes onto the sheet: the drawn picks, and the reserves of each cell that has one.
 * The code never approves a pick of a species that an earlier check of this run widened, or a pick
 * that the owner answered before. So each one is on the sheet, outside the draw.
 */
function sheetOf(name: string, cells: CellPicks[], rung: Rung, widen: boolean, rows: AgreementRow[]): Record<string, How> {
  const wide = new Set(rows.flatMap((row) => row.widened));
  const answered = new Set(rows.flatMap((row) => row.answered));
  const items = cells.flatMap((cell) => STEPS.flatMap((step) =>
    cell.picks[step].map((id) => ({
      id, step, thin_cell: cell.thin_cell === id, always: widen || wide.has(cell.target) || answered.has(id),
    }))));
  const drawn = drawPicks(items.filter((one) => !one.always), rung, seedOf(name));
  for (const one of items) if (one.always) drawn.set(one.id, 'widen');
  const sheet: Record<string, How> = {};
  for (const cell of cells) {
    const shown = STEPS.flatMap((step) => cell.picks[step]).filter((id) => drawn.has(id));
    for (const id of shown) sheet[id] = drawn.get(id) as How;
    if (shown.length === 0) continue;
    for (const id of STEPS.flatMap((step) => cell.reserves[step])) sheet[id] = 'reserve';
  }
  return sheet;
}

/** Writes `sheet/index.html` with the copies beside it, or `sheet/1/`, `sheet/2/`, … for a large one. */
async function writeSheet(deps: CliDeps, run: IntakeRun, file: PicksFile, folder: string): Promise<void> {
  fs.rmSync(folder, { recursive: true, force: true });
  const candidates = new Map(run.pools.flatMap((pool) => pool.photos).map((one) => [one.id, one]));
  const trees = new Map(run.pools.map((pool) => [pool.target, pool.tree ?? pool.target]));
  const sections = sheetSections({ file, codes: run.codes, candidates, judge: run.judge, trees });
  if (sections.length === 0) {
    console.log('no pick to check, so there is no sheet. Run intake check on a file that holds [], for the rows of the code.');
    return;
  }
  // The copies are in the cache, which another checkout does not have.
  const photos = Object.keys(file.sheet).map((id) => candidates.get(id) as Candidate);
  await makeCopies({ root: deps.root, name: run.name, photos, codes: run.codes, http: deps.http, resize: deps.resize });
  const pages = sheetPages(sections);
  pages.forEach((page, i) => {
    const dir = pages.length === 1 ? folder : path.join(folder, String(i + 1));
    fs.mkdirSync(path.join(dir, 'photos'), { recursive: true });
    const items = page.flatMap((one) => one.items);
    for (const { code } of items) fs.copyFileSync(appPath(deps.root, run.name, code), path.join(dir, 'photos', `${code}.jpg`));
    const part = pages.length === 1 ? '' : `, page ${i + 1} of ${pages.length}`;
    fs.writeFileSync(path.join(dir, 'index.html'), sheetHtml(`Photo check ${run.name}${part}`, page), 'utf8');
    console.log(`sheet: ${path.join(dir, 'index.html')} (${items.length} photo${items.length === 1 ? '' : 's'})`);
  });
}

/** `intake check`: turns the owner's answers into verdicts. It writes nothing on a bad file. */
export async function intakeCheck(rest: string[], deps: CliDeps): Promise<number> {
  const name = positional(rest, 'intake check <name> --from <file>');
  const from = flagValues(rest, 'from');
  if (from.length === 0) throw new Error('intake check needs --from <file>, the export of the checks collection');
  const run = readIntakeRun(deps, name);
  const picksPath = intakeFile(run.dir, 'picks.json');
  if (!fs.existsSync(picksPath)) throw new Error('there is no picks.json. Run intake pick first.');
  const file = readJsonFile(picksPath) as PicksFile;
  const entries = from.flatMap((one) => exportOf(path.resolve(deps.root, one)));
  const { checks, problems, open } = readChecks(entries, run.codes, file);
  const at = isoNow(deps);
  const verdictsPath = path.join(run.dir, 'verdicts.jsonl');
  if (problems.length > 0) {
    for (const one of problems) console.error(one);
    console.error('nothing written');
    return 1;
  }
  const result = checkResult({ ...run, run: name, parts: run.scope.channels, file, checks, at });
  const all = [...run.verdicts, ...result.rows];
  const candidates = readJsonl<Candidate>(path.join(run.dir, 'candidates.jsonl'));
  const errors = validateVerdicts(all, candidates, run.scope.channels);
  if (errors.length > 0) {
    for (const one of errors) console.error(one);
    console.error('nothing written');
    return 1;
  }
  if (stopRule(all).fired) {
    const waiting = lastVerdicts(all).filter((one) => one.verdict === 'escalate');
    for (const one of waiting) console.error(`${run.codes[one.candidate_id] ?? ''} ${one.candidate_id}: ${one.case}: ${one.note}`);
    console.error(`${stopText(all)}. Nothing written. The owner decides the escalated photos with photos verdict, or changes the source list.`);
    return 1;
  }

  if (result.rows.length > 0) appendJsonl(verdictsPath, result.rows);
  recordAgreement(intakeFile(run.dir, 'agreement.json'), result.agreement);

  for (const cell of result.cells) {
    const text = STEPS.map((step) => `step ${step} ${cell.kept[step]}/${cell.slots[step]}`).join(', ');
    const short = STEPS.reduce((sum, step) => sum + Math.max(0, cell.slots[step] - cell.kept[step]), 0);
    console.log(`${cell.cell}: ${text}${short > 0 ? `; ${short} short` : ''}`);
  }
  if (open.length > 0) console.log(`reserves with no answer: ${open.map((id) => run.codes[id]).join(', ')}`);
  const count = (kind: string, by: string): number =>
    result.rows.filter((one) => one.verdict === kind && one.checked_by === by).length;
  console.log(
    `${result.rows.length} rows added: owner ${count('approve', OWNER)} approved, ${count('reject', OWNER)} dropped; code ${count('approve', INTAKE)} approved, ${count('reject', INTAKE)} rejected, ${count('escalate', INTAKE)} escalated`,
  );
  console.log(stopText(all));
  console.log(result.widened.length > 0
    ? `widened: ${result.widened.join(', ')}. Run intake pick --widen, or leave their unchecked picks out.`
    : 'no species widened');
  return 0;
}

/** An export is one JSON file, or a folder with one `<code>.json` for each answer. */
function exportOf(file: string): [string, unknown][] {
  if (!fs.existsSync(file)) throw new Error(`${file} does not exist`);
  if (!fs.statSync(file).isDirectory()) return exportEntries(readJsonFile(file));
  return fs.readdirSync(file).filter((one) => one.endsWith('.json')).sort()
    .map((one) => [path.basename(one, '.json'), readJsonFile(path.join(file, one))]);
}

/** One row for each sheet. A second check of the same sheet replaces its row. */
function recordAgreement(file: string, row: AgreementRow): void {
  const rows = readRows(file);
  const at = rows.findIndex((one) => one.sheet === row.sheet);
  if (at === -1) rows.push(row);
  else rows[at] = { ...row, at: rows[at].at };
  writeJson(file, rows);
}

const percent = (value: number): string => `${(100 * value).toFixed(1)}%`;

/** `intake agreement`: the owner's keep share over the last runs, and the rung that it gives. */
export async function intakeAgreement(_rest: string[], deps: CliDeps): Promise<number> {
  const rows = allAgreements(deps.root);
  const state = ladderState(rows, readLadder(deps.root));
  console.log(`runs in the window: ${state.runs.length === 0 ? 'none' : state.runs.join(', ')}`);
  for (const stratum of STRATA) {
    const one = state.strata[stratum];
    const label = stratum === 'step1' ? 'step 1 picks' : 'other picks';
    console.log(one.share === null
      ? `${label}: no checks`
      : `${label}: ${one.kept} of ${one.checked} kept (${percent(one.share)}), lower bound ${percent(one.lower)}, ${one.since_down} checks since the last move down`);
  }
  console.log(`rung ${state.rung}: ${state.why}`);
  if (state.observe) {
    const code = codeReader(deps.root);
    for (const one of observeReport(rows)) {
      const list = (ids: string[]): string => (ids.length === 0 ? '' : ` (${ids.map((id) => code(one.run, id)).join(', ')})`);
      console.log(`observe ${one.run}, rung ${one.rung}: ${one.left_out.length} of ${one.picks} picks left out${list(one.left_out)}, ${one.dropped.length} of them dropped by the owner${list(one.dropped)}`);
    }
  }
  const { agrees, differs } = haikuSplit(rows);
  const text = ({ checked, kept }: KeepCount): string => (checked === 0 ? 'no checks' : `${kept} of ${checked} kept (${percent(kept / checked)})`);
  console.log(`Haiku agrees: ${text(agrees)}`);
  console.log(`Haiku differs: ${text(differs)}`);
  return 0;
}

/** The photo code of a candidate, from the codes of its run. */
function codeReader(root: string): (run: string, id: string) => string {
  const cache = new Map<string, Record<string, string>>();
  return (run, id) => {
    const codes = cache.get(run) ?? readJsonOr<Record<string, string>>(intakeFile(runDir(root, run), 'codes.json'), {});
    cache.set(run, codes);
    return codes[id] ?? id;
  };
}

function rankWait(run: IntakeRun): string | null {
  const last = new Map(run.ranks.map((row) => [row.cell, row]));
  const open = setsOf(run).filter((set) => !rankHolds(set, last.get(set.cell))).map((set) => set.cell);
  return open.length > 0 ? `the rank pass has not ranked ${open.join(', ')}` : null;
}

function cellsOf(deps: CliDeps, run: IntakeRun): CellPicks[] {
  return picks({ ...run, parts: run.scope.channels, quota: (target, part) => quotaOf(authoredOf(deps.root, target), part) });
}

function printCells(cells: CellPicks[]): void {
  for (const cell of cells) {
    const steps = STEPS.map((step) => {
      const have = cell.approved[step].length + cell.picks[step].length;
      return `step ${step} ${have}/${cell.quota.slots[step]}`;
    });
    const reserves = STEPS.reduce((sum, step) => sum + cell.reserves[step].length, 0);
    const notes = [
      `${reserves} reserve${reserves === 1 ? '' : 's'}`,
      ...(cell.thin_cell === null ? [] : ['a thin-cell photo']),
      ...(cell.usual_look_short > 0 ? [`${cell.usual_look_short} short of the usual look`] : []),
    ];
    console.log(`${cell.cell} (${cell.quota.name}, ${cell.quota.source}): ${steps.join(', ')}; ${notes.join('; ')}`);
  }
  const short = cells.reduce((sum, cell) => sum + STEPS.reduce((n, step) => n + cell.short[step], 0), 0);
  const picked = cells.reduce((sum, cell) => sum + STEPS.reduce((n, step) => n + cell.picks[step].length, 0), 0);
  console.log(`${picked} picks, ${short} short slots`);
}

/** The intake part of `build.json`, from the files of the run. */
export function intakeReportOf(root: string, input: {
  name: string;
  scope: RunScope;
  candidates: Candidate[];
  verdicts: Verdict[];
  rows: ReportSpeciesRow[];
}): IntakeReport {
  const { scope } = input;
  const dir = runDir(root, input.name);
  const frozen = readJsonFile(path.join(root, ...FROZEN_PATH.split('/'))) as FrozenRecord;
  const judge = answersOf(readJsonl<AnswerRow>(intakeFile(dir, 'answers.jsonl')), 'judge', frozen);
  const steps = new Map(targetsIn(input.candidates, scope).flatMap((target) =>
    [...judgeSteps(target, input.candidates.filter((one) => one.target === target), judge, frozen.rule)]));
  return intakeReport({
    species: input.rows.filter((one) => GAP_STATUSES.includes(one.status)),
    channelsOf: (symbol) => gapChannels(symbol, scope.channels, scope.concepts),
    verdicts: input.verdicts,
    targetOf: new Map(input.candidates.map((one) => [one.id, one.target])),
    judge,
    costs: readJsonl<CostRow>(intakeFile(dir, 'costs.jsonl')),
    agreement: readRows(intakeFile(dir, 'agreement.json')),
    codes: readJsonOr<Record<string, string>>(intakeFile(dir, 'codes.json'), {}),
    // A hand approve has no photo object. It holds the slot that `picks` gives it.
    stepOf: (id) => steps.get(id)?.step ?? 2,
    quota: (symbol, channel) => quotaOf(authoredOf(root, symbol), channel),
  });
}
