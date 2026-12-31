import fs from 'node:fs';
import path from 'node:path';

import { makeCandidate, type Candidate } from '../lib/candidates.ts';
import type {
  Answer,
  Answers,
  Decided,
  FrozenRecord,
  Groups,
  RankRow,
  Step,
} from '../lib/intake.ts';

export const REPO = path.join(import.meta.dirname, '..', '..');

export const FROZEN: FrozenRecord = JSON.parse(
  fs.readFileSync(path.join(REPO, 'pipeline', 'intake', 'frozen.json'), 'utf8'),
);

export interface Heldout {
  trees: Record<string, string>;
  candidates: Candidate[];
  reject: Answers;
  judge: Answers;
  orders: Record<string, { ran_fr: boolean; groups: Groups; orders: Groups }>;
  picks: Record<string, Record<Step, string[]>>;
}

/** The held-out set of the intake eval, with its Sonnet FR picks. pipeline/scripts/intake-fixture.ts wrote it. */
export function heldout(): Heldout {
  const file = path.join(import.meta.dirname, 'fixtures', 'intake', 'heldout-sonnet-fr.json');
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Heldout;
}

export const AT = '2026-12-01T10:00:00Z';

export function rankRow(cell: string, groups: Groups, orders: Groups = groups, over: Partial<RankRow> = {}): RankRow {
  const dash = cell.lastIndexOf('-');
  return {
    cell,
    target: cell.slice(0, dash),
    channel: cell.slice(dash + 1),
    model: FROZEN.models.rank,
    effort: FROZEN.effort,
    groups,
    orders,
    unread: [],
    note: '',
    job: `rank:${cell}`,
    wf_run: 'wf_1',
    at: AT,
    ...over,
  };
}

export const heldoutRanks = (set: Heldout): RankRow[] =>
  Object.entries(set.orders).map(([cell, one]) => rankRow(cell, one.groups, one.orders));

export const UNDECIDED: Decided = { drops: new Set(), approved: new Map() };

export function photo(target: string, n: number, over: Partial<Candidate> = {}): Candidate {
  return {
    ...makeCandidate({
      target,
      source_key: 'commons',
      origin: `https://commons.example/${target}/${n}`,
      file_url: `https://upload.example/${target}/${n}.jpg`,
      author: `Author ${n}`,
      license: 'CC BY 4.0',
      source_species: 'Quercus alba',
      file_hash: `${target}-${n}`,
    }),
    ...over,
  };
}

/** A clear photo of the part: rule P gives it difficulty step 1. */
export function answer(part: string, over: Partial<Answer> = {}): Answer {
  const features: Record<string, Record<string, string>> = {
    leaf: { shape: 'clear', margin: 'clear', venation: 'clear', arrangement: 'no', size: 'no' },
    bark: { texture: 'clear', pattern: 'clear', colour: 'clear' },
    fruit: { kind: 'clear', shape: 'clear', hang: 'no', cap: 'clear' },
    other: {},
  };
  return {
    description: '',
    part,
    photo_features: features[part],
    whole: true,
    alone: true,
    too_close: part === 'bark' ? false : null,
    side: part === 'leaf' ? 'upper' : null,
    causes: [],
    scale: 'none',
    season: part === 'bark' ? 'any' : 'summer',
    growth_stage: part === 'other' ? null : part === 'fruit' ? 'ripe' : 'mature',
    usual_look: true,
    not_for: [],
    reject: [],
    escalate: 'none',
    note: 'A clear photo.',
    ...over,
  };
}

/** The change to `answer` that gives each difficulty step. */
export const STEP_ANSWER: Record<Step, Partial<Answer>> = {
  1: {},
  2: { alone: false },
  3: { causes: ['light'] },
};
