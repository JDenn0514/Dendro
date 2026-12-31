// The trust ladder of the photo intake (plan choices 20, 21, and 23): which picks go on the owner's
// sheet, and what the owner's answers of the last runs say about the next one. Pure.
import { mulberry32, shuffle, type Step } from './intake.ts';

export type Rung = 1 | 2 | 3;
/** The words of `intake pick --check`. Rung 3 has none: only the ladder gives it. */
export const RUNG_NAMES: Record<string, Rung> = { full: 1, step1: 2 };

/** `pipeline/intake/ladder.json`. Only the owner changes it. */
export interface LadderConfig {
  bar: { step1: number | null; other: number | null };
  min_checked: number | null;
  /** How many of the last runs the ladder reads. */
  window: number;
  /** Set by hand, it wins over the computed rung. */
  rung: Rung | null;
}

/**
 * How a photo came onto the sheet. `widen` is a pick that is there on purpose, not by a draw: its
 * species has a dropped pick, or the owner answered it before and it had no slot.
 */
export type How = 'all' | 'census' | 'draw' | 'widen' | 'reserve';

/** The owner's answer on one pick, with what Haiku said of it in the reject pass. */
export interface AgreementCheck {
  candidate_id: string;
  target: string;
  part: string;
  /** The judge's difficulty step. */
  step: Step;
  thin_cell: boolean;
  how: How;
  keep: boolean;
  owner_step: Step | null;
  /** Observe only. No step of the method reads the two Haiku columns. */
  haiku_keep: boolean;
  haiku_step: Step | null;
}

/** One checked sheet, in `runs/<name>/intake/agreement.json`. */
export interface AgreementRow {
  run: string;
  /** The time of the `intake pick` that made the sheet. */
  sheet: string;
  at: string;
  /** The rung of the sheet. `--check` can put it above the computed one. */
  rung: Rung;
  /** The rung that the ladder computed. */
  ladder: Rung;
  /** The species with a dropped pick. Their unchecked picks have no verdict. */
  widened: string[];
  checks: AgreementCheck[];
  flags: { candidate_id: string; note: string }[];
  /** Every photo with an answer, the reserves too. */
  answered: string[];
}

export interface DrawItem {
  id: string;
  step: Step;
  thin_cell: boolean;
}

export const MIN_DRAW = 30;
const OTHER_PERCENT = 20;
const STEP_PERCENT: Record<Step, number> = { 1: 20, 2: 10, 3: 5 };

/** The seed of a run, from its name, so that a second `intake pick` draws the same photos. */
export function seedOf(name: string): number {
  let hash = 0x811c9dc5;
  for (const char of name) hash = Math.imul(hash ^ (char.codePointAt(0) as number), 0x01000193) >>> 0;
  return hash;
}

/** The picks that go on the sheet at a rung, with how each came onto it. */
export function drawPicks(items: DrawItem[], rung: Rung, seed: number): Map<string, How> {
  const random = mulberry32(seed);
  const out = new Map<string, How>();
  if (rung === 1) {
    for (const one of items) out.set(one.id, 'all');
    return out;
  }
  if (rung === 2) {
    const others: DrawItem[] = [];
    for (const one of items) {
      if (one.step === 1 || one.thin_cell) out.set(one.id, 'census');
      else others.push(one);
    }
    const count = Math.max(MIN_DRAW, Math.ceil((others.length * OTHER_PERCENT) / 100));
    for (const one of shuffle(others, random).slice(0, count)) out.set(one.id, 'draw');
    return out;
  }
  const strata = ([1, 2, 3] as Step[]).map((step) => {
    const own = shuffle(items.filter((one) => one.step === step), random);
    const share = (own.length * STEP_PERCENT[step]) / 100;
    return { own, share, count: Math.ceil(share) };
  });
  const total = (): number => strata.reduce((sum, one) => sum + one.count, 0);
  // A small draw grows to the minimum, and the steps keep their weights as long as they can.
  while (total() < Math.min(MIN_DRAW, items.length)) {
    const open = strata.filter((one) => one.count < one.own.length);
    open.sort((a, b) => a.count / a.share - b.count / b.share);
    open[0].count += 1;
  }
  for (const { own, count } of strata) for (const one of own.slice(0, count)) out.set(one.id, 'draw');
  return out;
}

/** The lower bound of the Wilson 95% interval of a share. */
export function wilsonLower(kept: number, checked: number): number {
  if (checked === 0) return 0;
  const z = 1.959964;
  const share = kept / checked;
  const z2 = (z * z) / checked;
  const middle = share + z2 / 2;
  const spread = z * Math.sqrt((share * (1 - share) + z2 / 4) / checked);
  return (middle - spread) / (1 + z2);
}

export type Stratum = 'step1' | 'other';
export const STRATA: Stratum[] = ['step1', 'other'];
const stratumOf = (one: AgreementCheck): Stratum => (one.step === 1 ? 'step1' : 'other');
/** A widen check is not random, so it stays out of the pooled share. */
const pooled = (one: AgreementCheck): boolean => one.how === 'all' || one.how === 'census' || one.how === 'draw';

interface RunRecord {
  run: string;
  rung: Rung;
  ladder: Rung;
  checks: AgreementCheck[];
}

/** One record for each run with a pooled check, oldest first. */
function runRecords(rows: AgreementRow[]): RunRecord[] {
  const runs = new Map<string, RunRecord>();
  for (const row of [...rows].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))) {
    const checks = row.checks.filter(pooled);
    if (checks.length === 0) continue;
    const before = runs.get(row.run);
    // A run with a later sheet takes its place in the order from the first one.
    runs.set(row.run, { run: row.run, rung: row.rung, ladder: row.ladder, checks: [...(before?.checks ?? []), ...checks] });
  }
  return [...runs.values()];
}

export interface StratumState {
  checked: number;
  kept: number;
  share: number | null;
  lower: number;
  since_down: number;
}

export interface LadderState {
  rung: Rung;
  observe: boolean;
  why: string;
  runs: string[];
  strata: Record<Stratum, StratumState>;
}

/** The rung of the next `intake pick`, and why. It moves one rung at most from the last run. */
export function ladderState(rows: AgreementRow[], config: LadderConfig): LadderState {
  const records = runRecords(rows);
  const window = records.slice(-config.window);
  const down = records.findLastIndex((one, i) => i > 0 && one.ladder > records[i - 1].ladder);
  const since = records.slice(Math.max(0, down));
  const count = (list: RunRecord[], stratum: Stratum): AgreementCheck[] =>
    list.flatMap((one) => one.checks).filter((one) => stratumOf(one) === stratum);
  const state = (stratum: Stratum): StratumState => {
    const checks = count(window, stratum);
    const kept = checks.filter((one) => one.keep).length;
    return {
      checked: checks.length,
      kept,
      share: checks.length === 0 ? null : kept / checks.length,
      lower: wilsonLower(kept, checks.length),
      since_down: count(since, stratum).length,
    };
  };
  const strata = { step1: state('step1'), other: state('other') };
  const { bar, min_checked: min } = config;
  const unset = bar.step1 === null || bar.other === null || min === null;
  const give = (rung: Rung, why: string): LadderState =>
    ({ rung, observe: unset, why, runs: window.map((one) => one.run), strata });

  if (config.rung !== null) return give(config.rung, 'the owner set the rung in ladder.json');
  if (bar.step1 === null || bar.other === null || min === null) {
    return give(1, 'observe: ladder.json has no bar or no min_checked yet');
  }
  const now = records.at(-1)?.ladder ?? 1;
  const bars: Record<Stratum, number> = { step1: bar.step1, other: bar.other };
  const low = STRATA.find((one) => strata[one].share !== null && (strata[one].share as number) < bars[one]);
  if (low !== undefined) {
    const why = `the keep share of ${low} is below its bar of ${bars[low]}`;
    return now === 1 ? give(1, why) : give((now - 1) as Rung, `${why}, so the ladder moves up one rung`);
  }
  if (now === 3) return give(3, 'the keep shares hold');
  const few = STRATA.find((one) => strata[one].since_down < min);
  if (few !== undefined) return give(now, `${few} has ${strata[few].since_down} of the ${min} checks that a move down needs`);
  const under = STRATA.find((one) => strata[one].lower < bars[one]);
  if (under !== undefined) return give(now, `the lower bound of ${under} is below its bar of ${bars[under]}`);
  return give((now + 1) as Rung, 'each lower bound is at or above its bar, so the ladder moves down one rung');
}

export interface ObserveRow {
  run: string;
  rung: Rung;
  picks: number;
  left_out: string[];
  /** The left-out picks that the owner dropped. */
  dropped: string[];
}

/** For each run on rung 1: what rungs 2 and 3 would have left off its sheet. */
export function observeReport(rows: AgreementRow[]): ObserveRow[] {
  return runRecords(rows).filter((one) => one.rung === 1).flatMap(({ run, checks }) => {
    const items = checks.map((one) => ({ id: one.candidate_id, step: one.step, thin_cell: one.thin_cell }));
    return ([2, 3] as Rung[]).map((rung): ObserveRow => {
      const drawn = drawPicks(items, rung, seedOf(run));
      const out = checks.filter((one) => !drawn.has(one.candidate_id));
      return {
        run,
        rung,
        picks: checks.length,
        left_out: out.map((one) => one.candidate_id),
        dropped: out.filter((one) => !one.keep).map((one) => one.candidate_id),
      };
    });
  });
}

export interface KeepCount {
  checked: number;
  kept: number;
}

/** The owner's keeps, split by whether Haiku gave the judge's keep and difficulty step too. */
export function haikuSplit(rows: AgreementRow[]): { agrees: KeepCount; differs: KeepCount } {
  const split = { agrees: { checked: 0, kept: 0 }, differs: { checked: 0, kept: 0 } };
  for (const one of runRecords(rows).flatMap((record) => record.checks)) {
    const side = one.haiku_keep && one.haiku_step === one.step ? split.agrees : split.differs;
    side.checked += 1;
    if (one.keep) side.kept += 1;
  }
  return split;
}
