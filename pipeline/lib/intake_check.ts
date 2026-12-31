// What the owner's answers on the review sheet become: verdict rows, filled slots, and the
// agreement row (plan choices 6 to 9, 20, and 23). Pure.
import { PHOTO_FIELDS } from '../../app/logic/content.js';
import {
  INTAKE,
  STEPS,
  cellName,
  judgeEscalation,
  judgeSteps,
  passedFilter,
  type Answer,
  type Answers,
  type CellPicks,
  type FrozenRecord,
  type Pool,
  type Step,
} from './intake.ts';
import type { AgreementRow, How, Rung } from './intake_ladder.ts';
import { asArray, asRecord } from './json_fields.ts';
import { OWNER } from './verdict_apply.ts';
import { lastVerdictOf, type PhotoFields, type Verdict } from './verdicts.ts';

/** `runs/<name>/intake/picks.json`: the picks, and which of them the sheet shows. */
export interface PicksFile {
  method: string;
  at: string;
  rung: Rung;
  /** The rung that the ladder computed. */
  ladder: Rung;
  /** True for the second sheet, on the species with a dropped pick. */
  widen: boolean;
  cells: CellPicks[];
  /** Candidate id to how it came onto the sheet. A pick that is not here was left out. */
  sheet: Record<string, How>;
}

/** The owner's answer on one photo. */
export interface OwnerCheck {
  keep: boolean;
  step: Step | null;
  /** Null when the owner did not touch it: the judge's `not_for` stays. */
  not_for: string[] | null;
  flag: boolean;
  note: string;
}

/**
 * The export of the `checks` collection: a list of `{ id, data }`, that list under `docs`, or an
 * object of answers by photo code.
 */
export function exportEntries(value: unknown): [string, unknown][] {
  const list = asArray(value) ?? asArray(asRecord(value)?.docs);
  if (list === null) return Object.entries(asRecord(value) ?? {});
  return list.map((one) => {
    const doc = asRecord(one);
    const id = String(doc?.id ?? doc?.path ?? '');
    return [id.slice(id.lastIndexOf('/') + 1), doc?.data];
  });
}

/** The answers by candidate id. Each problem names its photo code, and any problem refuses the file. */
export function readChecks(
  entries: [string, unknown][],
  codes: Record<string, string>,
  file: PicksFile,
): { checks: Map<string, OwnerCheck>; problems: string[]; open: string[] } {
  const idOf = new Map(Object.entries(codes).map(([id, code]) => [code, id]));
  const checks = new Map<string, OwnerCheck>();
  const problems: string[] = [];
  for (const [code, value] of entries) {
    const id = idOf.get(code);
    const body = asRecord(value);
    if (id === undefined) problems.push(`${code} is not a photo code of this run`);
    else if (file.sheet[id] === undefined) problems.push(`${code} is not on the sheet`);
    else if (body === null) problems.push(`${code} has no answer`);
    // A flag or a note on a photo with no keep and no drop yet is not an answer.
    else if (body.verdict === undefined) continue;
    else if (body.verdict !== 'keep' && body.verdict !== 'drop') {
      problems.push(`${code} has the unknown answer ${String(body.verdict)}`);
    } else {
      const keep = body.verdict === 'keep';
      const step = STEPS.find((one) => one === body.step) ?? null;
      const notFor = asArray(body.not_for);
      if (keep && step === null) problems.push(`${code} is a keep with no difficulty step`);
      if (notFor !== null && cleanKeys(notFor).length !== notFor.length) {
        problems.push(`${code} has a bad not_for ${JSON.stringify(notFor)}`);
      }
      checks.set(id, {
        keep,
        step: keep ? step : null,
        not_for: notFor === null ? null : cleanKeys(notFor),
        flag: body.flag === true,
        note: typeof body.note === 'string' ? body.note.trim() : '',
      });
    }
  }
  const open = Object.keys(file.sheet).filter((id) => !checks.has(id));
  for (const id of open) {
    if (file.sheet[id] !== 'reserve') problems.push(`${codes[id]} is a pick with no answer`);
  }
  return { checks, problems, open };
}

/** The unique keys that `not_for` can hold. A judge can write free text there, which no row takes. */
function cleanKeys(values: unknown[]): string[] {
  return [...new Set(values.filter((one): one is string => typeof one === 'string' && /^[a-z][a-z_]*$/.test(one)))];
}

/**
 * The photo fields of an approve: the difficulty step and `not_for` of the owner, and the judge's
 * other answers (choice 7). An answer that does not fit the part is left out, so one odd value of
 * a judge does not block the run.
 */
export function photoFieldsOf(
  answer: Answer,
  part: string,
  step: Step,
  notFor: string[] | null,
  frozen: FrozenRecord,
): PhotoFields {
  const features = PHOTO_FIELDS.photo_features as Record<string, string[]>;
  const stages = PHOTO_FIELDS.growth_stage as Record<string, string[]>;
  const others = Object.values(features).flat();
  const clear = Object.entries(answer.photo_features ?? {}).filter(([, seen]) => seen === 'clear').map(([key]) => key);
  return {
    step,
    usual_look: answer.usual_look,
    season: answer.season,
    growth_stage: answer.growth_stage !== null && stages[part].includes(answer.growth_stage) ? answer.growth_stage : null,
    photo_features: cleanKeys(clear).filter((key) => features[part].includes(key) || !others.includes(key)),
    side: part === 'leaf' && PHOTO_FIELDS.side.includes(answer.side as string) ? answer.side : null,
    scale: answer.scale,
    not_for: notFor ?? cleanKeys(answer.not_for ?? []),
    rules: frozen.rules,
  };
}

export interface CellResult {
  cell: string;
  slots: Record<Step, number>;
  /** The photos that hold a slot of each difficulty step after the check. */
  kept: Record<Step, number>;
}

export interface CheckResult {
  /** The new rows, less the ones that the verdicts say already. */
  rows: Verdict[];
  widened: string[];
  cells: CellResult[];
  agreement: AgreementRow;
}

export function checkResult(input: {
  run: string;
  file: PicksFile;
  checks: Map<string, OwnerCheck>;
  pools: Pool[];
  parts: string[];
  reject: Answers;
  judge: Answers;
  verdicts: Verdict[];
  frozen: FrozenRecord;
  at: string;
}): CheckResult {
  const { file, checks, judge, frozen, at } = input;
  const row = (id: string, by: string, over: Partial<Verdict>): Verdict => ({
    candidate_id: id, verdict: 'reject', channel: null, tags: [], case: null, note: '', checked_by: by, checked_at: at, ...over,
  });
  const approve = (id: string, by: string, part: string, step: Step): Verdict => {
    const check = checks.get(id);
    return row(id, by, {
      verdict: 'approve',
      channel: part,
      note: withFlag(judge[id].note, check),
      photo: photoFieldsOf(judge[id], part, step, check?.not_for ?? null, frozen),
    });
  };
  const picked = (cell: CellPicks): string[] => STEPS.flatMap((step) => cell.picks[step]);
  const dropped = (id: string): boolean => checks.get(id)?.keep === false;
  // Only a species with a pick that the sheet left out has something to widen (choice 23).
  const unchecked = new Set(file.cells.filter((cell) => picked(cell).some((id) => file.sheet[id] === undefined)).map((cell) => cell.target));
  const hit = file.cells.filter((cell) => picked(cell).some(dropped)).map((cell) => cell.target);
  const widened = [...new Set(hit)].filter((target) => unchecked.has(target));

  const rows: Verdict[] = [];
  const cells = file.cells.map((cell): CellResult => {
    const kept = { 1: 0, 2: 0, 3: 0 };
    const reserves = STEPS.flatMap((step) => cell.reserves[step]);
    for (const step of STEPS) {
      const holds = cell.approved[step].length;
      // A pick that the sheet left out keeps its slot. In a widened species it waits for its check.
      const unseen = cell.picks[step].filter((id) => file.sheet[id] === undefined);
      const wide = widened.includes(cell.target);
      if (!wide) rows.push(...unseen.map((id) => approve(id, INTAKE, cell.part, step)));
      const own = (list: string[]): string[] => list.filter((id) => checks.get(id)?.step === step);
      const inOrder = [...own(cell.picks[step]), ...own(picked(cell)), ...own(cell.reserves[step]), ...own(reserves)];
      const open = Math.max(0, cell.quota.slots[step] - holds - unseen.length);
      const fills = [...new Set(inOrder)].slice(0, open);
      rows.push(...fills.map((id) => approve(id, OWNER, cell.part, step)));
      kept[step] = holds + (wide ? 0 : unseen.length) + fills.length;
    }
    for (const id of [...picked(cell), ...reserves].filter(dropped)) {
      rows.push(row(id, OWNER, { note: withFlag('Dropped on the review sheet.', checks.get(id)) }));
    }
    return { cell: cell.cell, slots: cell.quota.slots, kept };
  });
  // A pick or a reserve is the owner's to decide, so the code has no row for it.
  const shown = new Set(file.cells.flatMap((cell) => [...picked(cell), ...STEPS.flatMap((step) => cell.reserves[step])]));
  rows.push(...codeRows(input, row).filter((one) => !shown.has(one.candidate_id)));

  const last = lastVerdictOf(input.verdicts);
  const fresh = rows.filter((one) => {
    const before = last.get(one.candidate_id);
    if (before === undefined) return true;
    // The code never writes over a person's verdict, or over its own approve.
    if (one.checked_by === INTAKE && (before.checked_by !== INTAKE || before.verdict === 'approve')) return false;
    return !sameRow(before, one);
  });
  return { rows: fresh, widened, cells, agreement: agreementRow(input, widened) };
}

const sameRow = (a: Verdict, b: Verdict): boolean =>
  JSON.stringify({ ...a, checked_at: '' }) === JSON.stringify({ ...b, checked_at: '' });

function withFlag(note: string, check: OwnerCheck | undefined): string {
  const parts = [note];
  if (check?.flag === true) parts.push('The owner flagged the caption.');
  if (check !== undefined && check.note !== '') parts.push(`Owner: ${check.note}`);
  return parts.join(' ').trim();
}

/** The code's own rows: the judge's escalations, and the photos that the reject pass or the rule rejects. */
function codeRows(
  input: { pools: Pool[]; reject: Answers; judge: Answers; frozen: FrozenRecord },
  row: (id: string, by: string, over: Partial<Verdict>) => Verdict,
): Verdict[] {
  const { reject, judge, frozen } = input;
  const rows: Verdict[] = [];
  for (const pool of input.pools) {
    const passed = passedFilter(pool, reject, frozen);
    const first = judgeSteps(pool.target, pool.photos, reject, frozen.filter_rule);
    const second = judgeSteps(pool.target, passed, judge, frozen.rule);
    for (const { id } of pool.photos) {
      const escalation = second.has(id) ? judgeEscalation(judge[id]) : null;
      if (escalation !== null) {
        rows.push(row(id, INTAKE, { verdict: 'escalate', case: escalation, note: judge[id].note }));
        continue;
      }
      const [pass, said] = second.has(id) ? ['judge', judge] as const : ['reject', reject] as const;
      const step = second.get(id) ?? first.get(id);
      if (step === undefined || step.keep || step.line === 'no_answer') continue;
      const note = `Rejected by the code: ${step.line} (${frozen.models[pass]}). ${said[id].note}`;
      rows.push(row(id, INTAKE, { note: note.trim() }));
    }
  }
  return rows;
}

function agreementRow(input: Parameters<typeof checkResult>[0], widened: string[]): AgreementRow {
  const { file, checks, frozen } = input;
  const row: AgreementRow = {
    run: input.run, sheet: file.at, at: input.at, rung: file.rung, ladder: file.ladder, widened, checks: [], flags: [],
    answered: [...checks.keys()],
  };
  const haiku = new Map(input.pools.map((pool) =>
    [pool.target, judgeSteps(pool.target, pool.photos, input.reject, frozen.rule)]));
  for (const cell of file.cells) {
    for (const step of STEPS) {
      for (const id of cell.picks[step]) {
        const check = checks.get(id);
        if (check === undefined) continue;
        const said = haiku.get(cell.target)?.get(id);
        const same = said?.keep === true && said.cell === cellName(cell.target, cell.part);
        row.checks.push({
          candidate_id: id,
          target: cell.target,
          part: cell.part,
          step,
          thin_cell: cell.thin_cell === id,
          how: file.sheet[id],
          keep: check.keep,
          owner_step: check.step,
          haiku_keep: same,
          haiku_step: same ? said.step : null,
        });
      }
    }
  }
  for (const [id, check] of checks) if (check.flag) row.flags.push({ candidate_id: id, note: check.note });
  return row;
}
