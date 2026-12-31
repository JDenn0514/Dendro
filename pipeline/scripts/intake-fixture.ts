// Writes pipeline/tests/fixtures/intake/heldout-sonnet-fr.json from the held-out set of the intake
// eval: the candidates in fetch order, the Haiku and Sonnet answers, the Sonnet FR orders, and the
// 51 picks of Sonnet FR at quota Q332. It ran once. The eval is a closed record, so a second run
// writes the same file.
//
//   node pipeline/scripts/intake-fixture.ts
import fs from 'node:fs';
import path from 'node:path';

import { makeCandidate, type SourceKey } from '../lib/candidates.ts';

const ROOT = path.join(import.meta.dirname, '..', '..');
const EVAL = path.join(ROOT, 'evals', '2026-10-14-intake-eval');
const OUT = path.join(ROOT, 'pipeline', 'tests', 'fixtures', 'intake', 'heldout-sonnet-fr.json');
const METHOD = 'FR/sonnet:high:V1:n20/P/Q332';

interface PoolPhoto {
  key: string;
  id: string;
  target: string;
  source_key: SourceKey;
  source: string;
  url: string;
  credit: { author: string; license: string; origin: string };
  source_species: string;
}
interface EvalJob {
  label: string;
  model: string;
  method: string | null;
  cell: string | null;
  groups: Record<string, string[]> | null;
  result: { results: ({ key: string } & Record<string, unknown>)[]; orders: Record<string, string[]>; unread: string[] };
}

const read = <T>(...parts: string[]): T =>
  JSON.parse(fs.readFileSync(path.join(EVAL, ...parts), 'utf8')) as T;

const pool = read<{ cells: { target: string; species: string; photos: PoolPhoto[] }[] }>('heldout', 'pools.json');
const judges = read<{ jobs: EvalJob[] }>('runs', 'heldout-judge', 'results.json').jobs;
const ranks = read<{ jobs: EvalJob[] }>('runs', 'heldout-rank', 'results.json').jobs;
const table = read<{ methods: { id: string; cells: Record<string, Record<string, string[]>> }[] }>(
  'tables', 'heldout', 'table.json');

const photos = pool.cells.flatMap((cell) => cell.photos);
const idOf = new Map(photos.map((one) => [one.key, one.id]));
const ids = (keys: string[]): string[] => keys.map((key) => idOf.get(key) as string);
const groupIds = (groups: Record<string, string[]>): Record<string, string[]> =>
  Object.fromEntries(Object.entries(groups).map(([group, keys]) => [group, ids(keys)]));

const answersOf = (model: string): Record<string, unknown> =>
  Object.fromEntries(
    judges
      .filter((job) => job.model === model)
      .flatMap((job) => job.result.results)
      .map(({ key, ...answer }) => [idOf.get(key) as string, answer]),
  );

// The eval ran an FR ranking only where its set differs from the ranking of all photos. Elsewhere
// the replay read the other ranking of the same photos.
const cells = [...new Set(ranks.filter((job) => job.model === 'sonnet').map((job) => job.cell as string))];
const orders = Object.fromEntries(cells.map((cell) => {
  const own = ranks.filter((job) => job.model === 'sonnet' && job.cell === cell);
  const job = own.find((one) => one.method === 'FR') ?? own[0];
  return [cell, {
    ran_fr: job.method === 'FR',
    groups: groupIds(job.groups ?? {}),
    orders: groupIds(job.result.orders),
  }];
}));

const method = table.methods.find((one) => one.id === METHOD);
if (method === undefined) throw new Error(`no method ${METHOD} in table.json`);

const fixture = {
  trees: Object.fromEntries(pool.cells.map((cell) => [cell.target, cell.species])),
  candidates: photos.map((one) => {
    const row = makeCandidate({
      target: one.target,
      source_key: one.source_key,
      source: one.source,
      origin: one.credit.origin,
      file_url: one.url,
      author: one.credit.author,
      license: one.credit.license,
      source_species: one.source_species,
    });
    if (row.id !== one.id) throw new Error(`${one.key}: the id is not the candidate id`);
    return row;
  }),
  reject: answersOf('haiku'),
  judge: answersOf('sonnet'),
  orders,
  picks: Object.fromEntries(Object.entries(method.cells).map(([cell, steps]) => [cell, groupIds(steps)])),
};
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, `${JSON.stringify(fixture, null, 1)}\n`, 'utf8');
console.log(`${fixture.candidates.length} candidates written to ${path.relative(ROOT, OUT)}`);
