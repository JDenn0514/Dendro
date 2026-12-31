// The intake part of a build report: the photos of each cell against its quota, the measured cost,
// and what the owner said of the picks (plan Task 7). Pure.
import {
  PARTS,
  PASSES,
  STEPS,
  viewOf,
  type Answers,
  type CostRow,
  type Pass,
  type Quota,
  type Step,
} from './intake.ts';
import type { AgreementRow } from './intake_ladder.ts';
import type { ReportGapRow, ReportSpeciesRow } from './report.ts';
import { approvedVerdicts, type Verdict } from './verdicts.ts';

export interface IntakeCell {
  symbol: string;
  channel: string;
  quota: Quota;
  approved: Record<Step, number>;
  /** Approved by hand, with no difficulty step on the row. They count at the judge's step. */
  no_step: number;
  /** The photos at difficulty step 1 that have the usual look. */
  usual_look_step_1: number;
  /** The usual-look photos of every difficulty step, by season and by view. */
  seasons: Record<string, number>;
  views: Record<string, number>;
}

export interface PassCost {
  pass: Pass;
  agents: number;
  input: number;
  output: number;
  cache_write: number;
  cache_read: number;
  usd: number;
  /** The attempts whose answers did not count. */
  void_agents: number;
  void_usd: number;
}

export interface IntakeReport {
  cells: IntakeCell[];
  costs: PassCost[];
  usd: number;
  approved: number;
  /** The owner's answers on the picks of this run. */
  checks: { rungs: number[]; checked: number; kept: number };
  flags: { photo: string; note: string }[];
}

export function intakeReport(input: {
  species: ReportSpeciesRow[];
  channelsOf: (symbol: string) => string[];
  verdicts: Verdict[];
  targetOf: Map<string, string>;
  judge: Answers;
  costs: CostRow[];
  agreement: AgreementRow[];
  codes: Record<string, string>;
  /** The judge's difficulty step, for an approve with no photo object. */
  stepOf: (id: string) => Step;
  quota: (symbol: string, channel: string) => Quota;
}): IntakeReport {
  const approved = approvedVerdicts(input.verdicts);
  const cells = input.species.flatMap(({ symbol }) =>
    input.channelsOf(symbol).filter((channel) => PARTS.includes(channel)).map((channel): IntakeCell => {
      const own = approved.filter((one) => one.channel === channel && input.targetOf.get(one.candidate_id) === symbol);
      const usual = own.filter((one) => one.photo?.usual_look === true);
      const at = (list: Verdict[], step: Step): number => list.filter((one) => (one.photo?.step ?? input.stepOf(one.candidate_id)) === step).length;
      return {
        symbol,
        channel,
        quota: input.quota(symbol, channel),
        approved: { 1: at(own, 1), 2: at(own, 2), 3: at(own, 3) },
        no_step: own.filter((one) => one.photo === undefined).length,
        usual_look_step_1: at(usual, 1),
        seasons: tally(usual.map((one) => one.photo?.season as string)),
        views: tally(usual.map((one) => viewOf(input.judge[one.candidate_id]) ?? 'unknown view')),
      };
    }));

  const costs = PASSES.map((pass): PassCost => {
    const good = input.costs.filter((one) => one.pass === pass && one.counted);
    const bad = input.costs.filter((one) => one.pass === pass && !one.counted);
    const sum = (list: CostRow[], field: 'input' | 'output' | 'cache_write' | 'cache_read' | 'usd'): number =>
      list.reduce((total, one) => total + one[field], 0);
    return {
      pass,
      agents: good.length,
      input: sum(good, 'input'),
      output: sum(good, 'output'),
      cache_write: sum(good, 'cache_write'),
      cache_read: sum(good, 'cache_read'),
      usd: round(sum(good, 'usd')),
      void_agents: bad.length,
      void_usd: round(sum(bad, 'usd')),
    };
  });
  const checks = input.agreement.flatMap((row) => row.checks);
  return {
    cells,
    costs,
    usd: round(costs.reduce((sum, one) => sum + one.usd + one.void_usd, 0)),
    approved: approved.length,
    checks: {
      rungs: [...new Set(input.agreement.map((row) => row.rung))],
      checked: checks.length,
      kept: checks.filter((one) => one.keep).length,
    },
    flags: input.agreement.flatMap((row) => row.flags)
      .map((one) => ({ photo: input.codes[one.candidate_id] ?? one.candidate_id, note: one.note })),
  };
}

const round = (usd: number): number => Number(usd.toFixed(6));

function tally(values: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const one of [...values].sort()) out[one] = (out[one] ?? 0) + 1;
  return out;
}

/** One row for each difficulty step below its quota: the emptiest first. */
export function intakeGaps(cells: IntakeCell[]): ReportGapRow[] {
  return cells
    .flatMap((cell) => STEPS.map((step): ReportGapRow => ({
      symbol: cell.symbol,
      channel: cell.channel,
      step,
      count: cell.approved[step],
      quota: cell.quota.slots[step],
      seasons: cell.seasons,
      views: cell.views,
    })))
    .filter((gap) => gap.count < (gap.quota as number))
    .sort((a, b) => a.count - b.count || order(a.symbol, b.symbol) || order(a.channel, b.channel)
      || (a.step as number) - (b.step as number));
}

const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const dollars = (usd: number): string => usd.toFixed(2);
/** `any 2, summer 1`. */
export const tallyText = (counts: Record<string, number>): string =>
  Object.entries(counts).map(([name, n]) => `${name} ${n}`).join(', ');

/** The section "Intake" of report.md. `table` is the report's own. */
export function intakeSection(data: IntakeReport, table: (headers: string[], rows: string[][]) => string[]): string[] {
  const slots = data.cells.reduce((sum, cell) => sum + STEPS.reduce((n, step) => n + cell.quota.slots[step], 0), 0);
  const full = data.cells.reduce((sum, cell) =>
    sum + STEPS.reduce((n, step) => n + Math.min(cell.approved[step], cell.quota.slots[step]), 0), 0);
  const share = (part: number, whole: number): string => (whole === 0 ? 'none' : `${part} of ${whole} (${((100 * part) / whole).toFixed(1)}%)`);
  const facts = [
    `- Quota fill: ${share(full, slots)}`,
    `- Picks that the owner kept: ${share(data.checks.kept, data.checks.checked)}`,
    `- Rung of the sheet: ${data.checks.rungs.join(', ') || 'none'}`,
    `- USD: ${dollars(data.usd)}, or ${data.approved === 0 ? 'none approved' : `${dollars(data.usd / data.approved)} for each approved photo`}`,
  ];
  const flags = data.flags.map((one) => `- ${one.photo}${one.note === '' ? '' : `: ${one.note.replace(/[\r\n]+/g, ' ')}`}`);
  return [
    '## Intake', '',
    ...facts, '',
    ...table(
      ['Symbol', 'Part', 'Quota', 'Step 1', 'Step 2', 'Step 3', 'Usual look at step 1', 'No step'],
      data.cells.map((cell) => [
        cell.symbol, cell.channel, `${cell.quota.name} (${cell.quota.source})`,
        ...STEPS.map((step) => `${cell.approved[step]}/${cell.quota.slots[step]}`),
        `${cell.usual_look_step_1}/${cell.quota.usual_look_min}`, String(cell.no_step),
      ]),
    ), '',
    ...table(
      ['Pass', 'Agents', 'Input', 'Output', 'Cache write', 'Cache read', 'USD', 'Void agents', 'Void USD'],
      data.costs.map((one) => [
        one.pass, String(one.agents), String(one.input), String(one.output), String(one.cache_write),
        String(one.cache_read), dollars(one.usd), String(one.void_agents), dollars(one.void_usd),
      ]),
    ), '',
    ...(flags.length === 0 ? ['No caption flagged.'] : ['Captions that the owner flagged:', '', ...flags]), '',
  ];
}
