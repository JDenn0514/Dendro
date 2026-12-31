// The photo intake method, Sonnet FR: what each pass sees, and what the code computes from the
// answers. Pure: no file, no network, and no model. It ports the replay of the intake eval
// (evals/2026-10-14-intake-eval/lib/), and a test holds it to the picks of that eval.
//
// A photo's key is its candidate id. The agents never see it: they see an opaque code (choice 12).
import { cellSteps } from '../../app/logic/step.js';
import { SCHEMAS } from '../intake/schemas.mjs';
import { downloadFailed, lastRows, type Candidate } from './candidates.ts';
import type { RunScope } from './run.ts';
import type { Verdict } from './verdicts.ts';

export type Pass = 'reject' | 'judge' | 'rank';
export const PASSES: Pass[] = ['reject', 'judge', 'rank'];
export type Step = 1 | 2 | 3;
export const STEPS: Step[] = [1, 2, 3];
/** The parts that the judge brief knows, in the order of the review sheet. */
export const PARTS = ['leaf', 'bark', 'fruit'];

/** `pipeline/intake/frozen.json`: the method as a record, not flags (choice 3). */
export interface FrozenRecord {
  method: string;
  rules: string;
  variant: string;
  rule: string;
  filter_rule: string;
  batch: number;
  models: Record<Pass, string>;
  effort: string;
  sha256: Record<string, string>;
}

/** A judge's answers for one photo, as the frozen schema gives them, less the photo code. */
export interface Answer {
  part: string;
  photo_features: Record<string, string>;
  whole: boolean;
  alone: boolean;
  too_close: boolean | null;
  side: string | null;
  causes: string[];
  scale: string;
  season: string;
  growth_stage: string | null;
  usual_look: boolean;
  not_for: string[];
  reject: string[];
  escalate: string;
  note: string;
  description?: string;
}
/** Candidate id to the answers of one pass. */
export type Answers = Record<string, Answer>;

export interface AnswerRow {
  candidate_id: string;
  pass: 'reject' | 'judge';
  model: string;
  effort: string;
  brief_sha256: string;
  schema_sha256: string;
  job: string;
  wf_run: string;
  answers: Answer;
  at: string;
}

/** Difficulty step (as text) to photos, in fetch order when sent and best first when ranked. */
export type Groups = Record<string, string[]>;

export interface RankRow {
  cell: string;
  target: string;
  channel: string;
  model: string;
  effort: string;
  /** The candidate ids sent, per group. */
  groups: Groups;
  /** The candidate ids of each group, best first. */
  orders: Groups;
  unread: string[];
  note: string;
  job: string;
  wf_run: string;
  at: string;
}

export interface CostRow {
  wf_run: string;
  job: string;
  pass: Pass;
  model: string;
  effort: string;
  photos: number;
  /** The candidate ids of the job, so that a retry sends the same photos. */
  candidate_ids: string[];
  agent: string;
  input: number;
  output: number;
  cache_write: number;
  cache_read: number;
  usd: number;
  seconds: number | null;
  /** False for a void attempt. Its answers did not count, but its tokens cost money. */
  counted: boolean;
  /** Why the attempt is void, or null. */
  reason: string | null;
  at: string;
}

export interface Pool {
  target: string;
  /** The scientific name of the tree. Null for a concept target, which has no one species. */
  tree: string | null;
  /** Part to depth feature, from the authored species file. */
  depthFeature: Record<string, string>;
  /** In fetch order. */
  photos: Candidate[];
}

export interface TargetInfo {
  tree: string | null;
  depthFeature?: Record<string, string>;
}

export const cellName = (target: string, part: string): string => `${target}-${part}`;

/** The targets of the run in run order, then any other target that a candidate names, such as a variety. */
export function targetsIn(candidates: Candidate[], scope: Pick<RunScope, 'species' | 'concepts'>): string[] {
  const run = scope.concepts.length > 0 ? scope.concepts : scope.species;
  return [...new Set([...run, ...candidates.map((one) => one.target)])];
}

/**
 * The photos of each target in fetch order (choice 13): the last row of each id, with no failed
 * download, and with a repeated file dropped. A target with no photo has no pool.
 */
export function speciesPools(
  candidates: Candidate[],
  scope: Pick<RunScope, 'species' | 'concepts'>,
  info: Record<string, TargetInfo> = {},
): Pool[] {
  const rows = lastRows(candidates).filter((one) => !downloadFailed(one));
  const pools: Pool[] = [];
  for (const target of targetsIn(rows, scope)) {
    const hashes = new Set<string>();
    const photos = rows.filter((one) => {
      if (one.target !== target) return false;
      if (one.file_hash === null || one.file_hash === undefined) return true;
      if (hashes.has(one.file_hash)) return false;
      hashes.add(one.file_hash);
      return true;
    });
    if (photos.length === 0) continue;
    pools.push({
      target,
      tree: info[target]?.tree ?? null,
      depthFeature: info[target]?.depthFeature ?? {},
      photos,
    });
  }
  return pools;
}

/** Keeps each code already given, and gives a new photo the next one: c0001, c0002, and so on. */
export function assignCodes(pools: Pool[], codes: Record<string, string>): Record<string, string> {
  const out = { ...codes };
  let last = Object.values(codes).reduce((max, code) => Math.max(max, Number(code.slice(1))), 0);
  for (const pool of pools) {
    for (const photo of pool.photos) {
      if (out[photo.id] !== undefined) continue;
      last += 1;
      out[photo.id] = `c${String(last).padStart(4, '0')}`;
    }
  }
  return out;
}

/** The hashes that an answer must carry to count: the brief and the schema of the record. */
export function frozenHashes(frozen: FrozenRecord): { brief: string; schema: string } {
  return {
    brief: frozen.sha256[`pipeline/intake/judge-${frozen.variant}.md`],
    schema: frozen.sha256['pipeline/intake/schemas.mjs'],
  };
}

/** The answers of one pass that the frozen brief and schema gave. The last row of a photo wins. */
export function answersOf(rows: AnswerRow[], pass: 'reject' | 'judge', frozen: FrozenRecord): Answers {
  const want = frozenHashes(frozen);
  const out: Answers = {};
  for (const row of rows) {
    if (row.pass !== pass) continue;
    if (row.brief_sha256 !== want.brief || row.schema_sha256 !== want.schema) continue;
    out[row.candidate_id] = row.answers;
  }
  return out;
}

export interface StepResult {
  /** Null when the photo is in no cell: it has no answer, or the part `other`. */
  cell: string | null;
  keep: boolean;
  step: Step | null;
  /** The line of the rule that rejected the photo, or null. */
  line: string | null;
  thin_cell: boolean;
}

/**
 * Keep and the difficulty step of each photo, with the thin-cell rule run on each cell. The part
 * that the judge gave sets the cell. A port of `judgeSteps` of the eval's replay.
 */
export function judgeSteps(
  target: string,
  photos: { id: string }[],
  answers: Answers,
  rule: string,
): Map<string, StepResult> {
  const out = new Map<string, StepResult>();
  const byPart = new Map<string, { key: string; n: number; answers: Answer }[]>();
  photos.forEach(({ id }, n) => {
    const answer = answers[id];
    if (answer === undefined || !PARTS.includes(answer.part)) {
      const line = answer === undefined ? 'no_answer' : 'part_other';
      out.set(id, { cell: null, keep: false, step: null, line, thin_cell: false });
      return;
    }
    const cell = byPart.get(answer.part) ?? [];
    cell.push({ key: id, n, answers: answer });
    byPart.set(answer.part, cell);
  });
  for (const [part, cell] of byPart) {
    for (const one of cellSteps(cell, part, { rule })) {
      out.set(one.key, {
        cell: cellName(target, part),
        keep: one.keep,
        step: one.step as Step | null,
        line: one.line,
        thin_cell: one.thin_cell,
      });
    }
  }
  return out;
}

/** The photos of a pool that the reject pass keeps under the filter rule. The judge pass takes these. */
export function passedFilter(pool: Pool, reject: Answers, frozen: FrozenRecord): Candidate[] {
  const steps = judgeSteps(pool.target, pool.photos, reject, frozen.filter_rule);
  return pool.photos.filter((one) => steps.get(one.id)?.keep === true);
}

/** The judge's two escalations. The brief keeps the third, `license`, from the judge. */
export function judgeEscalation(answer: Answer | undefined): 'mismatch' | 'quality' | null {
  return answer?.escalate === 'mismatch' || answer?.escalate === 'quality' ? answer.escalate : null;
}

export interface Decided {
  /** Rejected by a person or by hand, or escalated by hand until the owner decides. No pick takes them. */
  drops: Set<string>;
  /** Approved photos. Each one holds its slot, at the difficulty step of its approve. */
  approved: Map<string, { part: string; step: Step | null }>;
}

/** The `checked_by` of a verdict that `intake check` writes for the code, not for the owner. */
export const INTAKE = 'intake';

/** What the verdicts of the run say so far. The last row of a candidate wins. */
export function decidedOf(verdicts: Verdict[]): Decided {
  const last = new Map(verdicts.map((one) => [one.candidate_id, one]));
  const decided: Decided = { drops: new Set(), approved: new Map() };
  for (const [id, one] of last) {
    if (one.verdict !== 'approve' && one.checked_by !== INTAKE) decided.drops.add(id);
    if (one.verdict === 'approve' && one.channel !== null) {
      decided.approved.set(id, { part: one.channel, step: one.photo?.step ?? null });
    }
  }
  return decided;
}

/**
 * The photos that can be ranked and picked: past the reject pass, not dropped, and not escalated
 * by the judge. An escalated photo waits for the owner's decision, unless an approve gave it.
 */
function livePhotos(pool: Pool, reject: Answers, judge: Answers, decided: Decided, frozen: FrozenRecord): Candidate[] {
  return passedFilter(pool, reject, frozen).filter((one) => {
    if (decided.drops.has(one.id)) return false;
    return judgeEscalation(judge[one.id]) === null || decided.approved.has(one.id);
  });
}

export interface RankSet {
  cell: string;
  target: string;
  part: string;
  tree: string;
  groups: Groups;
}

/**
 * Per cell, the photos that the filter rule keeps on the judge's answers, grouped by the difficulty
 * step of the method's rule. A photo that only the last line of that rule rejects sits with step 3.
 * A cell with fewer than 2 photos needs no agent. A port of `rankSets` of the eval.
 */
export function rankSets(
  pools: Pool[],
  reject: Answers,
  judge: Answers,
  decided: Decided,
  parts: string[],
  frozen: FrozenRecord,
): RankSet[] {
  const sets: RankSet[] = [];
  for (const pool of pools) {
    const photos = livePhotos(pool, reject, judge, decided, frozen);
    const wide = judgeSteps(pool.target, photos, judge, frozen.filter_rule);
    const narrow = judgeSteps(pool.target, photos, judge, frozen.rule);
    for (const part of poolParts(pool, parts)) {
      const cell = cellName(pool.target, part);
      const groups: Groups = {};
      let count = 0;
      for (const { id } of photos) {
        const one = wide.get(id);
        if (one?.keep !== true || one.cell !== cell) continue;
        const own = narrow.get(id) as StepResult;
        const group = String(own.keep ? own.step : 3);
        (groups[group] ??= []).push(id);
        count += 1;
      }
      if (count < 2) continue;
      const sorted = Object.fromEntries(Object.entries(groups).sort(([a], [b]) => Number(a) - Number(b)));
      sets.push({ cell, target: pool.target, part, tree: pool.tree ?? pool.target, groups: sorted });
    }
  }
  return sets;
}

/** The parts of a run that a pool can fill. A concept target such as bark/plated has one part. */
export function poolParts(pool: { target: string }, parts: string[]): string[] {
  const slash = pool.target.indexOf('/');
  const own = slash === -1 ? parts : [pool.target.slice(0, slash)];
  return PARTS.filter((part) => own.includes(part) && parts.includes(part));
}

/** The view of a photo, from the judge's answers. A port of `viewOf` of the eval. */
export function viewOf(answer: Answer | undefined): string | null {
  if (answer === undefined) return null;
  const features = answer.photo_features ?? {};
  if (answer.part === 'leaf') {
    const what = features.arrangement === 'clear' ? 'a leaf on a twig' : 'one leaf';
    return `${what}, ${answer.side ?? 'unknown'} side`;
  }
  if (answer.part === 'fruit') return features.hang === 'clear' ? 'fruit on the twig' : 'picked fruit';
  if (answer.part === 'bark') return features.texture === 'clear' ? 'close bark' : 'far bark';
  return null;
}

/**
 * The most common view among the kept difficulty step 1 photos of the same part of the other
 * species of the genus in the run. A tie goes to the view met first. Null when there is none.
 */
export function groupLine(pools: Pool[], set: RankSet, judge: Answers, frozen: FrozenRecord): string | null {
  const own = pools.find((pool) => pool.target === set.target);
  if (own === undefined || own.tree === null) return null;
  const genus = genusOf(own.tree);
  const count = new Map<string, number>();
  for (const pool of pools) {
    if (pool.target === set.target || pool.tree === null || genusOf(pool.tree) !== genus) continue;
    const steps = judgeSteps(pool.target, pool.photos, judge, frozen.rule);
    for (const { id } of pool.photos) {
      const one = steps.get(id);
      if (one?.step !== 1 || one.cell !== cellName(pool.target, set.part)) continue;
      const view = viewOf(judge[id]) as string;
      count.set(view, (count.get(view) ?? 0) + 1);
    }
  }
  let best: string | null = null;
  for (const [view, n] of count) if (best === null || n > (count.get(best) as number)) best = view;
  return best;
}

const genusOf = (tree: string): string => tree.split(' ')[0];

/** The text of each depth feature that a species file can name. A new one needs its text here. */
const DEPTH_TEXT: Record<string, string> = {
  two_heads: 'two seed balls on one stalk show clearly.',
};

export interface JudgePhoto {
  key: string;
  abs: string;
  tree: string;
  source_species: string;
  depth?: Record<string, string>;
}

function photoLine(photo: JudgePhoto): string {
  const depth = Object.entries(photo.depth ?? {}).map(([part, feature]) => {
    const text = DEPTH_TEXT[feature];
    if (text === undefined) {
      throw new Error(`no text for the depth feature ${feature}. Add it to DEPTH_TEXT in pipeline/lib/intake.ts.`);
    }
    return ` | depth feature: when the part is ${part}, also answer \`${feature}\`: ${text}`;
  });
  const { key, abs, tree, source_species: source } = photo;
  return `- ${key}: ${abs} | tree: ${tree} | source name: ${source}${depth.join('')}`;
}

/** The prompt of a reject or judge call, with the frozen shape of the eval. */
export function promptJudge(photos: JudgePhoto[], briefPath: string): string {
  return [
    `Read the brief at ${briefPath} and follow it.`,
    'Photos (key: path | the tree | the name on the source page):',
    ...photos.map(photoLine),
  ].join('\n');
}

/** The prompt of a ranking call, with the frozen shape of the eval. */
export function promptRank(
  cell: { species: string; part: string },
  groups: Groups,
  sheets: string[],
  briefPath: string,
  line: string | null,
): string {
  return [
    `Read the brief at ${briefPath} and follow it.`,
    `Cell: ${cell.species}, ${cell.part}.`,
    ...(line === null ? [] : [`Group line: the other species of the genus mostly show ${line}.`]),
    'Contact sheets:',
    ...sheets.map((sheet) => `- ${sheet}`),
    'Groups:',
    ...Object.entries(groups).map(([group, keys]) => `- group "${group}": ${keys.join(', ')}`),
  ].join('\n');
}

export interface Job {
  label: string;
  pass: Pass;
  model: string;
  effort: string;
  /** Photo code to candidate id, in fetch order. */
  codes: Record<string, string>;
  prompt: string;
  schema: Record<string, unknown>;
  /** A rank job only. */
  cell?: string;
  target?: string;
  part?: string;
  /** A rank job only: the codes of each group. */
  groups?: Groups;
}

/** Where the agents find the images and the briefs, and what the photos are called. */
export interface JobContext {
  frozen: FrozenRecord;
  codes: Record<string, string>;
  appPath: (code: string) => string;
  judgeBrief: string;
  rankBrief: string;
  /** The contact sheets of a rank set, made before the prompt names them. */
  sheets: (set: RankSet) => string[];
}

/** The seed of the eval. With the place of a call in its species, it fixes the order inside the call. */
export const CALL_SEED = 20261014;

/** The photos of one judge job, with its label. A retry builds the same job from the same photos. */
export interface JudgeCall {
  label: string;
  pool: Pool;
  photos: Candidate[];
}

/**
 * The calls of the reject pass (every photo) or the judge pass (the photos that the reject pass
 * keeps), less the photos already answered. A call holds the photos of one species. `used` holds
 * the labels of the jobs that ran already, so the calls of a later fetch get new numbers.
 */
export function judgeCalls(
  pools: Pool[],
  pass: 'reject' | 'judge',
  answers: { reject: Answers; judge: Answers },
  frozen: FrozenRecord,
  used: Iterable<string> = [],
): JudgeCall[] {
  const labels = [...used];
  const calls: JudgeCall[] = [];
  for (const pool of pools) {
    const all = pass === 'reject' ? pool.photos : passedFilter(pool, answers.reject, frozen);
    const todo = all.filter((one) => answers[pass][one.id] === undefined);
    const prefix = `${pass}:${pool.target}:b`;
    const last = labels
      .filter((label) => label.startsWith(prefix))
      .reduce((max, label) => Math.max(max, Number(label.slice(prefix.length))), 0);
    for (let at = 0; at < todo.length; at += frozen.batch) {
      const number = last + at / frozen.batch + 1;
      calls.push({
        label: `${prefix}${String(number).padStart(2, '0')}`,
        pool,
        photos: todo.slice(at, at + frozen.batch),
      });
    }
  }
  return calls;
}

/**
 * The frozen judge schema, with the count of the photos of one call. The tool then refuses an answer
 * that leaves a photo out, and the agent corrects it (docs/decisions/2026-12-31-intake-answer-count.md).
 */
function judgeSchema(count: number): Record<string, unknown> {
  const { results } = SCHEMAS.JUDGE.properties;
  return { ...SCHEMAS.JUDGE, properties: { results: { ...results, minItems: count, maxItems: count } } };
}

export function judgeJob(call: JudgeCall, pass: 'reject' | 'judge', context: JobContext): Job {
  const { frozen, codes } = context;
  const number = Number(call.label.slice(call.label.lastIndexOf(':b') + 2));
  const { tree } = call.pool;
  const lines = call.photos.map((one): JudgePhoto => ({
    key: codes[one.id],
    abs: context.appPath(codes[one.id]),
    // A concept target has no one tree. Its photos are of the species that each source names.
    tree: tree ?? one.source_species ?? call.pool.target,
    source_species: one.source_species ?? 'not given',
    depth: call.pool.depthFeature,
  }));
  const shown = shuffle(lines, mulberry32(CALL_SEED + (number - 1) * frozen.batch));
  return {
    label: call.label,
    pass,
    model: frozen.models[pass],
    effort: frozen.effort,
    codes: Object.fromEntries(call.photos.map((one) => [codes[one.id], one.id])),
    prompt: promptJudge(shown, context.judgeBrief),
    schema: judgeSchema(call.photos.length),
  };
}

export function judgeJobs(
  pools: Pool[],
  pass: 'reject' | 'judge',
  answers: { reject: Answers; judge: Answers },
  context: JobContext,
  used: Iterable<string> = [],
): Job[] {
  return judgeCalls(pools, pass, answers, context.frozen, used).map((call) => judgeJob(call, pass, context));
}

/** The last ranking of each cell. */
export function lastRanks(rows: RankRow[]): Map<string, RankRow> {
  return new Map(rows.map((row) => [row.cell, row]));
}

/**
 * A ranking still holds when it had each photo of the set in the same group. A new photo needs a
 * new ranking of the whole cell. A photo that the owner dropped does not.
 */
export function rankHolds(set: RankSet, row: RankRow | undefined): boolean {
  if (row === undefined) return false;
  return Object.entries(set.groups).every(([group, ids]) =>
    ids.every((id) => (row.groups[group] ?? []).includes(id)));
}

export function rankJob(set: RankSet, label: string, line: string | null, context: JobContext): Job {
  const { frozen, codes } = context;
  const groups = Object.fromEntries(
    Object.entries(set.groups).map(([group, ids]) => [group, ids.map((id) => codes[id])]),
  );
  return {
    label,
    pass: 'rank',
    model: frozen.models.rank,
    effort: frozen.effort,
    codes: Object.fromEntries(Object.values(set.groups).flat().map((id) => [codes[id], id])),
    prompt: promptRank({ species: set.tree, part: set.part }, groups, context.sheets(set), context.rankBrief, line),
    schema: SCHEMAS.RANK,
    cell: set.cell,
    target: set.target,
    part: set.part,
    groups,
  };
}

/**
 * `rank:<cell>`, and `rank:<cell>:r2` for the next ranking of a cell after a later fetch. `closed`
 * holds the labels of void jobs that do not run again.
 */
export function rankLabel(cell: string, rows: RankRow[], closed: string[] = []): string {
  const own = (label: string): boolean => label === `rank:${cell}` || label.startsWith(`rank:${cell}:r`);
  const done = rows.filter((row) => row.cell === cell).length + closed.filter(own).length;
  return done === 0 ? `rank:${cell}` : `rank:${cell}:r${done + 1}`;
}

/** One job for each set that no earlier ranking holds for. */
export function rankJobs(
  pools: Pool[],
  sets: RankSet[],
  judge: Answers,
  rows: RankRow[],
  context: JobContext,
  closed: string[] = [],
): Job[] {
  const last = lastRanks(rows);
  return sets
    .filter((set) => !rankHolds(set, last.get(set.cell)))
    .map((set) => rankJob(set, rankLabel(set.cell, rows, closed), groupLine(pools, set, judge, context.frozen), context));
}

export interface Quota {
  name: string;
  /** `depth` when the species file sets it, else `default`. */
  source: 'depth' | 'default';
  slots: Record<Step, number>;
  usual_look_min: number;
}

const QUOTAS: Record<string, Record<Step, number>> = {
  Q332: { 1: 3, 2: 3, 3: 2 },
  Q221: { 1: 2, 2: 2, 3: 1 },
};
const USUAL_LOOK_MIN = 2;
const QUOTA_OF_DEPTH: Record<string, string> = {
  species: 'Q332',
  subgroup: 'Q221',
  group: 'Q221',
  none: 'Q221',
};

/** The quota of a cell, from the `depth` of its part in the authored species file (choice 4). */
export function quotaOf(species: Record<string, unknown> | null, part: string): Quota {
  const depths = species?.depth as Record<string, unknown> | undefined;
  const depth = depths?.[part];
  const name = depth === undefined ? 'Q332' : QUOTA_OF_DEPTH[String(depth)];
  if (name === undefined) throw new Error(`unknown depth ${String(depth)} for the part ${part}`);
  return {
    name,
    source: depth === undefined ? 'default' : 'depth',
    slots: { ...QUOTAS[name] },
    usual_look_min: USUAL_LOOK_MIN,
  };
}

type ByStep<T> = Record<Step, T>;
const byStep = <T>(value: (step: Step) => T): ByStep<T> => ({ 1: value(1), 2: value(2), 3: value(3) });

export interface CellPicks {
  cell: string;
  target: string;
  part: string;
  quota: Quota;
  /** Photos that an earlier check approved. Each one holds a slot. */
  approved: ByStep<string[]>;
  /** The photos that fill the open slots, best first. */
  picks: ByStep<string[]>;
  /** The next photos in the ranked order. */
  reserves: ByStep<string[]>;
  /** The pick that only the thin-cell rule kept, or null. */
  thin_cell: string | null;
  /** How many slots have no photo. */
  short: ByStep<number>;
  /** How many more photos with the usual look difficulty step 1 needs. */
  usual_look_short: number;
}

export const RESERVES = 2;

/**
 * Fills the open slots of one difficulty step from the photos in ranked order. While too few of
 * the photos have the usual look, the next photo that has it takes the place of the last pick that
 * does not. A port of `fill` of the eval's replay, with the approved photos as fixed.
 */
function fill(
  ranked: string[],
  approved: string[],
  slots: number,
  usualMin: number,
  usual: (id: string) => boolean,
): { picks: string[]; rest: string[]; usualShort: number } {
  const open = Math.max(0, slots - approved.length);
  const picks = ranked.slice(0, open);
  const spare = ranked.slice(open).filter(usual);
  const need = Math.min(usualMin, slots) - approved.filter(usual).length;
  while (picks.filter(usual).length < need && spare.length > 0) {
    const out = picks.findLastIndex((id) => !usual(id));
    if (out < 0) break;
    picks.splice(out, 1);
    picks.push(spare.shift() as string);
  }
  picks.sort((a, b) => ranked.indexOf(a) - ranked.indexOf(b));
  return {
    picks,
    rest: ranked.filter((id) => !picks.includes(id)),
    usualShort: Math.max(0, need - picks.filter(usual).length),
  };
}

/** The ranking of a cell as one list: difficulty step 1, then 2, then 3. */
function joinedOrder(row: RankRow | undefined): string[] {
  return row === undefined ? [] : STEPS.flatMap((step) => row.orders[String(step)] ?? []);
}

/**
 * The picks, the reserves, and the short slots of every cell of the run (choices 5, 6, and 17). A
 * slot with no photo stays short: no photo moves to another difficulty step to fill it.
 */
export function picks(input: {
  pools: Pool[];
  reject: Answers;
  judge: Answers;
  ranks: RankRow[];
  decided: Decided;
  parts: string[];
  quota: (target: string, part: string) => Quota;
  frozen: FrozenRecord;
}): CellPicks[] {
  const { pools, reject, judge, decided, frozen } = input;
  const last = lastRanks(input.ranks);
  const usual = (id: string): boolean => judge[id]?.usual_look === true;
  const cells: CellPicks[] = [];
  for (const pool of pools) {
    const photos = livePhotos(pool, reject, judge, decided, frozen);
    const steps = judgeSteps(pool.target, photos, judge, frozen.rule);
    for (const part of poolParts(pool, input.parts)) {
      const cell = cellName(pool.target, part);
      const position = new Map(joinedOrder(last.get(cell)).map((id, index) => [id, index]));
      const at = (id: string): number => position.get(id) ?? Number.MAX_SAFE_INTEGER;
      // A sort is stable, so photos that no ranking placed keep fetch order, after the others.
      const ranked = photos
        .map((one) => one.id)
        .filter((id) => !decided.approved.has(id))
        .filter((id) => steps.get(id)?.keep === true && steps.get(id)?.cell === cell)
        .sort((a, b) => at(a) - at(b));
      const held = pool.photos
        .map((one) => one.id)
        .filter((id) => decided.approved.get(id)?.part === part);
      const heldStep = (id: string): Step => decided.approved.get(id)?.step ?? steps.get(id)?.step ?? 2;

      const quota = input.quota(pool.target, part);
      const filled = byStep((step) => {
        const own = held.filter((id) => heldStep(id) === step);
        const min = step === 1 ? quota.usual_look_min : 0;
        const list = ranked.filter((id) => steps.get(id)?.step === step);
        return { own, ...fill(list, own, quota.slots[step], min, usual) };
      });
      cells.push({
        cell,
        target: pool.target,
        part,
        quota,
        approved: byStep((step) => filled[step].own),
        picks: byStep((step) => filled[step].picks),
        reserves: byStep((step) => filled[step].rest.slice(0, RESERVES)),
        thin_cell: ranked.find((id) => steps.get(id)?.thin_cell === true) ?? null,
        short: byStep((step) =>
          Math.max(0, quota.slots[step] - filled[step].own.length - filled[step].picks.length)),
        usual_look_short: filled[1].usualShort,
      });
    }
  }
  return cells;
}

/** USD, measured on the held-out set of the eval (choice 16). */
const COST = {
  reject: 0.00125,
  judge: 0.0138,
  rank: { cell: 0.0757, photo: 0.00086 },
  /** The share of the candidates that the reject pass keeps, before it ran. */
  passed: 0.55,
};
/** The printed range, and the ceiling of a run: 1.5 times its estimate. */
export const RANGE = { low: 0.75, high: 1.5 };

export interface Estimate {
  agents: Record<string, number>;
  usd: number;
  low: number;
  high: number;
}

/** The USD of one job, from its pass and its number of photos. */
function jobUsd(pass: Pass, photos: number): number {
  return pass === 'rank' ? COST.rank.cell + COST.rank.photo * photos : COST[pass] * photos;
}

export function estimate(jobs: Pick<Job, 'pass' | 'model' | 'codes'>[]): Estimate {
  const agents: Record<string, number> = {};
  let usd = 0;
  for (const job of jobs) {
    agents[job.model] = (agents[job.model] ?? 0) + 1;
    usd += jobUsd(job.pass, Object.keys(job.codes).length);
  }
  return { agents, usd, low: usd * RANGE.low, high: usd * RANGE.high };
}

/**
 * The USD that the whole run should cost with no void attempt: each photo rejected or passed once,
 * each passed photo judged once, and each cell ranked. A count that a pass already gave replaces
 * its guess. The rankings that counted stay in, because a later fetch ranks a cell again.
 */
export function runEstimate(input: {
  pools: Pool[];
  parts: string[];
  reject: Answers;
  judge: Answers;
  decided: Decided;
  ranks: RankRow[];
  frozen: FrozenRecord;
}): number {
  const { pools, parts, reject, judge, frozen } = input;
  let usd = 0;
  let judged = 0;
  let known = true;
  for (const pool of pools) {
    usd += jobUsd('reject', pool.photos.length);
    const passed = passedFilter(pool, reject, frozen);
    const rejectDone = pool.photos.every((one) => reject[one.id] !== undefined);
    judged += rejectDone ? passed.length : COST.passed * pool.photos.length;
    if (!rejectDone || passed.some((one) => judge[one.id] === undefined)) known = false;
  }
  usd += jobUsd('judge', judged);
  const size = (groups: Groups): number => Object.values(groups).flat().length;
  for (const row of input.ranks) usd += jobUsd('rank', size(row.groups));
  if (known) {
    const last = lastRanks(input.ranks);
    for (const set of rankSets(pools, reject, judge, input.decided, parts, frozen)) {
      if (!rankHolds(set, last.get(set.cell))) usd += jobUsd('rank', size(set.groups));
    }
  } else {
    const cells = pools.reduce((sum, pool) => sum + poolParts(pool, parts).length, 0);
    usd += COST.rank.cell * cells + COST.rank.photo * judged;
  }
  return usd;
}

/** A small seeded generator, the one of the eval. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle<T>(items: T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
