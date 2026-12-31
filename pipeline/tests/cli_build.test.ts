import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadContent, validateContent } from '../../app/logic/content.js';
import {
  CHECK_AGENT,
  MAX_COMMONS_PAGES,
  NO_PROFILE,
  runCommand,
  type CliDeps,
} from '../lib/commands.ts';
import { SOURCE_NAMES, makeCandidate, type Candidate } from '../lib/candidates.ts';
import type { BytesResult, Http, HttpFailure, TextResult } from '../lib/http.ts';
import {
  JPEG_QUALITY,
  MAX_SIDE,
  objectKey,
  reviewKey,
  sha256Hex,
  type Resize,
} from '../lib/images.ts';
import { taxaUrl } from '../lib/inat.ts';
import { readJsonl, writeJsonl } from '../lib/jsonl.ts';
import { HELD_BACK } from '../lib/hold_back.ts';
import type { ManifestRow } from '../lib/manifest.ts';
import { DISTRIBUTION_URL, profileUrl, subordinateTaxaUrl } from '../lib/plants.ts';
import { newScope, runDir, writeRun, type Exec } from '../lib/run.ts';
import type { ReportData } from '../lib/report.ts';
import { deferredStorage, memoryStorage } from '../lib/storage.ts';
import type { Verdict } from '../lib/verdicts.ts';
import type { CostRow } from '../lib/intake.ts';
import { captureConsole, photoFields } from './helpers.ts';
import { answer, FROZEN, REPO, STEP_ANSWER } from './intake_helpers.ts';

const NOW = '2026-09-22T15:04:00Z';
const TODAY = '2026-09-22';
const SCIENTIFIC = 'Quercus gambelii';
const QUGA_ID = 70265;
const INAT_TAXON_ID = 116377;
const CDN = 'https://images.dendro.test/';
/** git exits 128 when a ref or a path is not there. The first run reads that as "no past". */
const GIT_BAD_REVISION = 128;

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);
const HASH_D = 'd'.repeat(64);

// Four rows from content/concepts.json, verbatim.
const CONCEPTS = [
  {
    key: 'needles',
    channel: 'leaf',
    name: 'Needles',
    accept: ['needles', 'needle', 'needle like', 'conifer needles'],
    description: 'Narrow stiff leaves, in bundles, single along the twig, or in clusters.',
  },
  {
    key: 'simple_lobed',
    channel: 'leaf',
    name: 'Simple, lobed',
    accept: ['lobed', 'simple lobed', 'lobes'],
    description: 'One blade per stalk cut into lobes by sinuses.',
  },
  {
    key: 'furrowed',
    channel: 'bark',
    name: 'Furrowed / ridged',
    accept: ['furrowed', 'ridged', 'furrowed ridged', 'ridges'],
    description: 'Long ridges separated by deep vertical grooves.',
  },
  {
    key: 'acorn',
    channel: 'fruit',
    name: 'Acorn',
    accept: ['acorn', 'acorns'],
    description: 'A single nut seated in a scaly cup.',
  },
];

const STATES = ['CO', 'UT', 'NM', 'WY', 'NE', 'KS'];

// The three level-1 rows of content/units.json, then a level-2 and a level-3 row of
// content_dev/units.json. The copied rows carry an empty include: PLOC is not in the pool.
const UNITS: Record<string, unknown>[] = [
  { key: 'leaf_types', name: 'Leaf types', channel: 'leaf', level: 1, parent: null },
  { key: 'bark_types', name: 'Bark types', channel: 'bark', level: 1, parent: null },
  { key: 'fruit_types', name: 'Fruit types', channel: 'fruit', level: 1, parent: null },
  {
    key: 'simple_lobed_genus',
    name: 'Simple lobed leaves',
    channel: 'leaf',
    level: 2,
    parent: 'leaf_types',
    bucket: 'simple_lobed',
    states: STATES,
    include: [],
    exclude: [],
  },
  {
    key: 'simple_lobed_white_oaks_co',
    name: 'White oaks',
    channel: 'leaf',
    level: 3,
    parent: 'simple_lobed_genus',
    bucket: 'simple_lobed',
    genera: ['Quercus'],
    section: 'Quercus',
    states: STATES,
    include: [],
    exclude: [],
  },
];

const LEVEL_ONE_UNITS = UNITS.slice(0, 3);

const AUTHORED = {
  concepts: { leaf: 'simple_lobed', bark: 'furrowed', fruit: 'acorn' },
  common_extra: ['Rocky Mountain white oak'],
  range: { text: 'Colorado Plateau and southern Rockies' },
  elevation_ft: [5000, 9000],
  height_ft: [15, 30],
  habitat: 'Dry slopes and foothills with pinyon and juniper',
  ref: ['FNA vol. 3, Quercus gambelii'],
};

const LEAF = makeCandidate({
  target: 'QUGA',
  source_key: 'commons',
  origin: 'https://commons.wikimedia.org/wiki/File:Quercus_gambelii_leaf.jpg',
  file_url: 'https://upload.wikimedia.org/wikipedia/commons/8/88/Quercus_gambelii_leaf.jpg',
  author: 'A Hiker',
  license: 'CC BY-SA 4.0',
  local: 'pipeline/cache/commons/leaf.jpg',
  fetched_at: NOW,
});

const BARK = makeCandidate({
  target: 'QUGA',
  source_key: 'plants',
  origin: `https://plants.usda.gov/plant-profile/QUGA#image=quga_002_bkp.jpg`,
  file_url: 'https://plants.sc.egov.usda.gov/ImageLibrary/original/quga_002_bkp.jpg',
  author: 'USDA NRCS',
  license: 'public domain (US government work)',
  local: 'pipeline/cache/plants/bark.jpg',
  fetched_at: NOW,
});

const MYSTERY = makeCandidate({
  target: 'QUGA',
  source_key: 'inat',
  origin: 'https://www.inaturalist.org/observations/999001#photo=1',
  file_url: 'https://inaturalist-open-data.s3.amazonaws.com/photos/999001/original.jpg',
  author: 'observer_one',
  license: 'CC BY 4.0',
  source_species: 'Quercus turbinella',
  identity_match: false,
  local: 'pipeline/cache/inat/mystery.jpg',
  fetched_at: NOW,
});

const BLUR = makeCandidate({
  target: 'QUGA',
  source_key: 'inat',
  origin: 'https://www.inaturalist.org/observations/999002#photo=2',
  file_url: 'https://inaturalist-open-data.s3.amazonaws.com/photos/999002/original.jpg',
  author: 'observer_two',
  license: 'CC BY 4.0',
  local: 'pipeline/cache/inat/blur.jpg',
  fetched_at: NOW,
});

const CONCEPT_LEAF = makeCandidate({
  target: 'leaf/simple_lobed',
  source_key: 'commons',
  origin: 'https://commons.wikimedia.org/wiki/File:Lobed_leaf_plate.jpg',
  file_url: 'https://upload.wikimedia.org/wikipedia/commons/1/11/Lobed_leaf_plate.jpg',
  author: 'A Botanist',
  license: 'CC BY 4.0',
  local: 'pipeline/cache/commons/plate.jpg',
  fetched_at: NOW,
});

const CONCEPT_BARK = makeCandidate({
  target: 'bark/furrowed',
  source_key: 'commons',
  origin: 'https://commons.wikimedia.org/wiki/File:Furrowed_bark_plate.jpg',
  file_url: 'https://upload.wikimedia.org/wikipedia/commons/2/22/Furrowed_bark_plate.jpg',
  author: 'A Botanist',
  license: 'CC BY 4.0',
  local: 'pipeline/cache/commons/bark_plate.jpg',
  fetched_at: NOW,
});

const CANDIDATES: Candidate[] = [LEAF, BARK, MYSTERY];

const VERDICTS: Verdict[] = [
  verdict(LEAF.id, 'approve', { channel: 'leaf', tags: ['summer'], note: 'Leaf fills the frame.' }),
  verdict(BARK.id, 'approve', { channel: 'bark', note: 'Bark is sharp.' }),
  verdict(MYSTERY.id, 'escalate', {
    case: 'mismatch',
    note: 'The source page names Quercus turbinella.',
  }),
];

interface Route {
  status?: number;
  body?: string;
}

interface ExecCall {
  command: string;
  args: string[];
}

type FakeExec = Exec & {
  calls: ExecCall[];
  /** Keyed by the first argument, so a test makes one subcommand fail. */
  codes: Map<string, { code: number; out: string }>;
  shows: Map<string, string>;
  /** What `git symbolic-ref` answers. Null is a detached HEAD. */
  branch: string | null;
};

type BuildReport = Omit<ReportData, 'escalations'>;

function verdict(id: string, kind: Verdict['verdict'], extra: Partial<Verdict> = {}): Verdict {
  return {
    candidate_id: id,
    verdict: kind,
    channel: null,
    tags: [],
    case: null,
    note: '',
    checked_by: CHECK_AGENT,
    checked_at: TODAY,
    ...extra,
  };
}

/** A species record with every field the app validator requires. */
function record(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scientific: SCIENTIFIC,
    common: ['Gambel oak'],
    genus: 'Quercus',
    family: 'Fagaceae',
    section: 'Quercus',
    concepts: { leaf: 'simple_lobed', bark: 'furrowed', fruit: 'acorn' },
    varieties: [],
    ...fields,
  };
}

/** A live manifest row with every field the app validator requires. */
function row(
  fields: Partial<ManifestRow> & { hash: string; target: string; channel: string },
): ManifestRow {
  return {
    source: SOURCE_NAMES.commons,
    author: 'A Hiker',
    license: 'CC BY-SA 4.0',
    origin: LEAF.origin,
    tags: [],
    checked_by: CHECK_AGENT,
    checked_at: TODAY,
    note: '',
    ...fields,
  } as ManifestRow;
}

function fixture(name: string): string {
  return fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

function fakeExec(): FakeExec {
  const calls: ExecCall[] = [];
  const codes = new Map<string, { code: number; out: string }>();
  const shows = new Map<string, string>();
  const exec = (command: string, args: string[]): { code: number; out: string } => {
    calls.push({ command, args });
    if (command === 'git' && args[0] === 'symbolic-ref') {
      return fake.branch === null ? { code: 1, out: '' } : { code: 0, out: fake.branch };
    }
    if (command === 'git' && args[0] === 'show') {
      const forced = codes.get('show');
      if (forced !== undefined) return forced;
      const text = shows.get(args[1]);
      if (text === undefined) {
        const colon = args[1].indexOf(':');
        const ref = args[1].slice(0, colon);
        const file = args[1].slice(colon + 1);
        return { code: GIT_BAD_REVISION, out: `fatal: path '${file}' does not exist in '${ref}'` };
      }
      return { code: 0, out: text };
    }
    return codes.get(args[0]) ?? { code: 0, out: '' };
  };
  const fake: FakeExec = Object.assign(exec, {
    calls,
    codes,
    shows,
    branch: 'content/demo' as string | null,
  });
  return fake;
}

/** Seeds what `git show <base>:content/...` returns, so the append-only check has a past. */
function fakeGitShow(
  exec: FakeExec,
  base: string,
  content: {
    species?: Record<string, unknown>;
    concepts?: unknown[];
    units?: unknown[];
    confusion?: unknown[];
    manifest?: unknown[];
  },
): void {
  const files: Record<string, unknown> = {
    'species.json': content.species ?? {},
    'concepts.json': content.concepts ?? CONCEPTS,
    'units.json': content.units ?? UNITS,
    'confusion.json': content.confusion ?? [],
    'images/manifest.json': content.manifest ?? [],
  };
  for (const [name, value] of Object.entries(files)) {
    exec.shows.set(`${base}:content/${name}`, JSON.stringify(value));
  }
}

function fakeHttp(routes: Map<string, Route>): Http & { urls: string[] } {
  const urls: string[] = [];
  const failures: HttpFailure[] = [];

  function text(key: string, url: string): TextResult {
    const route = routes.get(key);
    if (route === undefined || route.body === undefined) {
      failures.push({ url, status: 0, message: 'the fake has no route for this url', at: NOW });
      return { ok: false, status: 0, body: '', fromCache: false, error: 'no route' };
    }
    const status = route.status ?? 200;
    if (status >= 400) {
      return { ok: false, status, body: '', fromCache: false, error: `status ${status}` };
    }
    return { ok: true, status, body: route.body, fromCache: false, error: null };
  }

  return {
    failures,
    urls,
    async getText(url: string): Promise<TextResult> {
      urls.push(url);
      return text(url, url);
    },
    async postJson(url: string, body: unknown): Promise<TextResult> {
      const key = `${url} ${JSON.stringify(body)}`;
      urls.push(key);
      return text(key, url);
    },
    async getBytes(url: string): Promise<BytesResult> {
      urls.push(url);
      return { ok: false, status: 0, bytes: null, fromCache: false, error: 'no bytes route' };
    },
  };
}

/** Marks the bytes it returns, so a test tells a resized object from the original. */
function fakeResize(): Resize & { calls: { maxSide: number; quality: number }[] } {
  const calls: { maxSide: number; quality: number }[] = [];
  const resize = async (
    bytes: Uint8Array,
    maxSide: number,
    quality: number,
  ): Promise<Uint8Array> => {
    calls.push({ maxSide, quality });
    const out = new Uint8Array(bytes.length + 1);
    out.set(bytes, 0);
    out[bytes.length] = 0x52;
    return out;
  };
  return Object.assign(resize, { calls });
}

function defaultRoutes(): Map<string, Route> {
  const routes = new Map<string, Route>();
  routes.set(profileUrl('QUGA'), { body: fixture('plants_profile_quga.json') });
  routes.set(subordinateTaxaUrl(QUGA_ID, 0), { body: fixture('plants_subordinate_quga.json') });
  routes.set(`${DISTRIBUTION_URL} {"MasterId":${QUGA_ID}}`, {
    body: fixture('plants_distribution_quga.csv'),
  });
  routes.set(taxaUrl(SCIENTIFIC), { body: fixture('inat_taxa_quga.json') });
  return routes;
}

function setup(t: TestContext, routes: Map<string, Route> = defaultRoutes()) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dendro-build-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const { out, err } = captureConsole(t);

  const exec = fakeExec();
  const storage = memoryStorage();
  const resize = fakeResize();
  const http = fakeHttp(routes);
  const deps: CliDeps = {
    root,
    exec,
    http,
    storage,
    resize,
    // No build test measures colour. Every row scores as colour here.
    chroma: async () => 100,
    compose: async () => {},
    projectsDir: '',
    cdnBase: CDN,
    validate: validateContent,
    now: () => new Date(NOW),
  };
  return { root, deps, exec, http, storage, resize, out, err };
}

function write(root: string, rel: string, text: string): void {
  const file = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function writeJson(root: string, rel: string, value: unknown): void {
  write(root, rel, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson<T>(root: string, rel: string): T {
  return JSON.parse(fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8')) as T;
}

function readText(root: string, rel: string): string {
  return fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
}

function exists(root: string, rel: string): boolean {
  return fs.existsSync(path.join(root, ...rel.split('/')));
}

function remove(root: string, rel: string): void {
  fs.rmSync(path.join(root, ...rel.split('/')));
}

interface SeedOptions {
  candidates?: Candidate[];
  verdicts?: Verdict[];
  manifest?: ManifestRow[];
  confusion?: Record<string, unknown>[];
  authored?: Record<string, unknown>;
  species?: string[];
  units?: Record<string, unknown>[];
  channels?: string;
  conceptRun?: string[];
  fetchFailures?: number;
  capped?: string[];
  /** A run of the photo intake. The other runs here keep the old photo check. */
  intake?: boolean;
}

function seed(root: string, options: SeedOptions = {}): void {
  writeJson(root, 'pipeline/data/quercus_sections.json', { [SCIENTIFIC]: 'Quercus' });
  writeJson(root, 'content/concepts.json', CONCEPTS);
  writeJson(root, 'content/units.json', options.units ?? UNITS);
  if (options.confusion !== undefined) writeJson(root, 'content/confusion.json', options.confusion);
  if (options.manifest !== undefined) {
    writeJson(root, 'content/images/manifest.json', options.manifest);
  }
  writeJson(root, 'content_src/species/QUGA.json', options.authored ?? AUTHORED);

  // A bucket run names its channels. A concept run derives them from the key prefixes.
  const flags: Record<string, string> =
    options.conceptRun === undefined
      ? { bucket: 'simple_lobed', channels: options.channels ?? 'leaf,bark' }
      : { concepts: options.conceptRun.join(',') };
  const scope = newScope('demo', flags, NOW);
  if (options.intake !== true) delete scope.intake;
  scope.species = options.conceptRun === undefined ? (options.species ?? ['QUGA']) : [];
  scope.dropped = [{ symbol: 'QUUN', reason: 'hybrid' }];
  scope.fetch_failures = options.fetchFailures ?? 0;
  scope.capped = options.capped ?? [];
  writeRun(root, scope);

  const candidates = options.candidates ?? CANDIDATES;
  const dir = runDir(root, 'demo');
  writeJsonl(path.join(dir, 'candidates.jsonl'), candidates);
  writeJsonl(path.join(dir, 'verdicts.jsonl'), options.verdicts ?? VERDICTS);

  candidates.forEach((candidate, index) => {
    if (candidate.local === null) return;
    write(root, candidate.local, '');
    fs.writeFileSync(
      path.join(root, ...candidate.local.split('/')),
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, index]),
    );
  });
}

function manifestOf(root: string): ManifestRow[] {
  return readJson<ManifestRow[]>(root, 'content/images/manifest.json');
}

function speciesOf(root: string): Record<string, Record<string, unknown>> {
  return readJson<Record<string, Record<string, unknown>>>(root, 'content/species.json');
}

function buildOf(root: string): BuildReport {
  return readJson<BuildReport>(root, 'pipeline/runs/demo/build.json');
}

function called(exec: FakeExec, command: string, first: string): ExecCall | undefined {
  return exec.calls.find((call) => call.command === command && call.args[0] === first);
}

function shown(exec: FakeExec): string[] {
  return exec.calls
    .filter((call) => call.command === 'git' && call.args[0] === 'show')
    .map((call) => call.args[1]);
}

function keysOf(storage: { puts: { key: string; contentType: string }[] }): string[] {
  return storage.puts.map((put) => put.key);
}

test('build writes species.json and the manifest, uploads the resized bytes, and commits', async (t) => {
  const { root, deps, exec, storage, resize, out, err } = setup(t);
  seed(root);

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  const species = speciesOf(root);
  assert.deepEqual(Object.keys(species), ['QUGA']);
  assert.equal(species.QUGA.scientific, SCIENTIFIC);
  assert.equal(species.QUGA.section, 'Quercus');
  assert.equal(species.QUGA.inat_taxon_id, INAT_TAXON_ID);
  assert.deepEqual(species.QUGA.common, ['Gambel oak', 'Rocky Mountain white oak']);
  assert.deepEqual(species.QUGA.range, {
    text: 'Colorado Plateau and southern Rockies',
    states: ['AZ', 'CO', 'NM', 'UT'],
  });

  const rows = manifestOf(root);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.channel).sort(), ['bark', 'leaf']);
  assert.equal(rows[0].source, SOURCE_NAMES.commons);
  for (const one of rows) assert.match(one.hash, /^[0-9a-f]{64}$/);

  // The build owns two files. The other three are authored inputs.
  assert.equal(exists(root, 'content/confusion.json'), false);
  assert.deepEqual(readJson<unknown[]>(root, 'content/units.json'), UNITS);

  assert.equal(storage.puts.length, 2);
  for (const put of storage.puts) {
    assert.match(put.key, /^img\/[0-9a-f]{64}\.jpg$/);
    assert.equal(put.contentType, 'image/jpeg');
  }
  assert.deepEqual(resize.calls, [
    { maxSide: MAX_SIDE, quality: JPEG_QUALITY },
    { maxSide: MAX_SIDE, quality: JPEG_QUALITY },
  ]);

  const commit = called(exec, 'git', 'commit');
  assert.ok(commit !== undefined);
  assert.ok(commit.args.includes('content: build demo'));
  assert.ok(out.join('\n').includes('1 species'));

  const text = readText(root, 'content/species.json');
  assert.ok(text.endsWith('}\n'));
  assert.ok(text.includes('\n  "QUGA"'));
});

test('build commits the run paths and no other path', async (t) => {
  const { root, deps, exec, err } = setup(t);
  seed(root);

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  const paths = ['pipeline/runs/demo', 'content', 'content_src', 'pipeline/data'];
  assert.deepEqual(called(exec, 'git', 'add')?.args, ['add', '-A', '--', ...paths]);
  assert.deepEqual(called(exec, 'git', 'commit')?.args.slice(-5), ['--', ...paths]);
});

test('build on main writes nothing, uploads nothing, and commits nothing', async (t) => {
  const { root, deps, exec, storage, err } = setup(t);
  seed(root);
  exec.branch = 'main';

  assert.equal(await runCommand(['build', 'demo'], deps), 1);

  assert.match(err.join('\n'), /run demo needs branch content\/demo, and HEAD is on main/);
  assert.equal(exists(root, 'content/species.json'), false);
  assert.equal(exists(root, 'pipeline/runs/demo/build.json'), false);
  assert.deepEqual(storage.puts, []);
  assert.equal(called(exec, 'git', 'commit'), undefined);
});

test('build stops before its commit when another session switches the branch during the upload', async (t) => {
  const { root, deps, exec, storage, err } = setup(t);
  seed(root);
  const put = storage.put;
  storage.put = async (key, bytes, contentType) => {
    exec.branch = 'main';
    await put(key, bytes, contentType);
  };

  assert.equal(await runCommand(['build', 'demo'], deps), 1);

  assert.ok(storage.puts.length > 0);
  assert.match(err.join('\n'), /run demo needs branch content\/demo, and HEAD is on main/);
  assert.equal(called(exec, 'git', 'add'), undefined);
  assert.equal(called(exec, 'git', 'commit'), undefined);
});

test('a validator error writes no content file and uploads nothing', async (t) => {
  const { root, deps, storage, err } = setup(t);
  seed(root);
  deps.validate = () => ({
    errors: [{ file: 'species.json', message: 'QUGA has no habitat' }],
    warnings: [],
  });

  assert.equal(await runCommand(['build', 'demo'], deps), 1);

  assert.deepEqual(storage.puts, []);
  assert.equal(exists(root, 'content/species.json'), false);
  assert.equal(exists(root, 'content/images/manifest.json'), false);
  assert.equal(exists(root, 'pipeline/runs/demo/build.json'), false);
  assert.ok(err.includes('error species.json: QUGA has no habitat'));
});

test('an unknown species in a confusion edge fails the build with the validator message', async (t) => {
  const { root, deps, storage, err } = setup(t);
  seed(root, {
    confusion: [
      {
        a: 'QUGA',
        b: 'QUTU',
        channel: 'leaf',
        a_not_b: 'Lobes are rounded.',
        b_not_a: 'Leaves are holly like.',
        ref: 'FNA vol. 3',
      },
    ],
  });

  assert.equal(await runCommand(['build', 'demo'], deps), 1);

  assert.ok(err.includes('error confusion.json: unknown species QUTU'));
  assert.deepEqual(storage.puts, []);
  assert.equal(exists(root, 'content/species.json'), false);
});

test('a verdict on a channel outside the run stops the build before it uploads', async (t) => {
  const { root, deps, storage, err } = setup(t);
  seed(root, {
    verdicts: [verdict(LEAF.id, 'approve', { channel: 'twig', note: 'Wrong channel.' })],
  });

  assert.equal(await runCommand(['build', 'demo'], deps), 1);

  assert.deepEqual(storage.puts, []);
  assert.equal(exists(root, 'content/species.json'), false);
  assert.ok(err.join('\n').includes('twig'));
});

test('a failed append-only check writes nothing and names the missing id', async (t) => {
  const { root, deps, exec, storage, err } = setup(t);
  seed(root);
  fakeGitShow(exec, 'main', { manifest: [{ hash: HASH_A, target: 'QUGA', channel: 'leaf' }] });

  assert.equal(await runCommand(['build', 'demo'], deps), 1);

  assert.deepEqual(storage.puts, []);
  assert.equal(exists(root, 'content/species.json'), false);
  assert.ok(err.join('\n').includes(`image:${HASH_A}|QUGA|leaf`));
  assert.ok(err.join('\n').includes('images/manifest.json'));
});

test('a first run with no published content succeeds', async (t) => {
  const { root, deps, exec, err } = setup(t);
  seed(root);

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  // Every git show answered 128, so readPublished reported no past.
  assert.ok(shown(exec).includes('main:content/species.json'));
  assert.deepEqual(Object.keys(speciesOf(root)), ['QUGA']);
});

test('a published species the run does not rebuild is copied verbatim', async (t) => {
  const { root, deps, exec, err } = setup(t);
  const qual = record({
    scientific: 'Quercus alba',
    common: ['white oak'],
    section: null,
    concepts: { leaf: 'simple_lobed' },
  });
  const qualRow = row({ hash: HASH_B, target: 'QUAL', channel: 'leaf' });
  seed(root, { manifest: [qualRow] });
  fakeGitShow(exec, 'main', { species: { QUAL: qual }, manifest: [qualRow] });

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  const species = speciesOf(root);
  assert.deepEqual(Object.keys(species), ['QUAL', 'QUGA']);
  assert.deepEqual(species.QUAL, qual);
  assert.equal(species.QUAL.retired, undefined);
  assert.equal(species.QUGA.retired, undefined);
});

test('a species whose every manifest row is retired gains retired true', async (t) => {
  const { root, deps, err } = setup(t);
  seed(root, {
    manifest: [
      row({
        hash: HASH_B,
        target: 'QUGA',
        channel: 'leaf',
        retired: true,
        retired_reason: 'takedown request',
        retired_at: '2026-09-01',
      }),
    ],
    verdicts: [verdict(MYSTERY.id, 'escalate', { case: 'quality', note: 'Blurred.' })],
  });

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  const species = speciesOf(root);
  assert.equal(species.QUGA.retired, true);
  assert.equal(species.QUGA.retired_reason, 'every approved image was retired');
  assert.equal(species.QUGA.retired_at, TODAY);
  assert.equal(manifestOf(root).length, 1);
  assert.equal(buildOf(root).species[0].status, 'no_photos');
});

test('a rebuild keeps the reason and the date the owner retired a species with', async (t) => {
  const { root, deps, exec, err } = setup(t);
  seed(root);
  fakeGitShow(exec, 'main', {
    species: {
      QUGA: record({
        retired: true,
        retired_reason: 'misidentified',
        retired_at: '2026-09-01',
      }),
    },
  });

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  const species = speciesOf(root);
  assert.equal(species.QUGA.retired, true);
  assert.equal(species.QUGA.retired_reason, 'misidentified');
  assert.equal(species.QUGA.retired_at, '2026-09-01');
  // The run rebuilt the record. Only the three retirement fields come from the past.
  assert.equal(species.QUGA.inat_taxon_id, INAT_TAXON_ID);
});

test('a retired species with no manifest row stays retired after a rebuild', async (t) => {
  const { root, deps, exec, err } = setup(t);
  seed(root, {
    verdicts: [verdict(MYSTERY.id, 'escalate', { case: 'quality', note: 'Blurred.' })],
  });
  fakeGitShow(exec, 'main', {
    species: {
      QUGA: record({
        retired: true,
        retired_reason: 'misidentified',
        retired_at: '2026-09-01',
      }),
    },
  });

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  assert.equal(manifestOf(root).length, 0);
  const species = speciesOf(root);
  assert.equal(species.QUGA.retired, true);
  assert.equal(species.QUGA.retired_reason, 'misidentified');
  assert.equal(species.QUGA.retired_at, '2026-09-01');
});

test('a new approved photo does not un-retire a species the owner retired', async (t) => {
  const { root, deps, exec, err } = setup(t);
  const retiredRow = row({
    hash: HASH_B,
    target: 'QUGA',
    channel: 'leaf',
    retired: true,
    retired_reason: 'takedown request',
    retired_at: '2026-09-01',
  });
  seed(root, { manifest: [retiredRow] });
  fakeGitShow(exec, 'main', {
    species: {
      QUGA: record({
        retired: true,
        retired_reason: 'misidentified',
        retired_at: '2026-09-01',
      }),
    },
    manifest: [retiredRow],
  });

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  // The run approved two photos, so the species has live rows again.
  assert.equal(manifestOf(root).filter((one) => one.retired !== true).length, 2);
  const species = speciesOf(root);
  assert.equal(species.QUGA.retired, true);
  assert.equal(species.QUGA.retired_reason, 'misidentified');
  assert.equal(species.QUGA.retired_at, '2026-09-01');
});

test('an authored file with a missing required field stops the build', async (t) => {
  const { root, deps, storage, err } = setup(t);
  const broken: Record<string, unknown> = { ...AUTHORED };
  delete broken.habitat;
  seed(root, { authored: broken });

  assert.equal(await runCommand(['build', 'demo'], deps), 1);

  assert.deepEqual(err, ['QUGA: missing required field habitat']);
  assert.deepEqual(storage.puts, []);
  assert.equal(exists(root, 'content/species.json'), false);
});

test('a species with no authored file is reported not_authored and is not written', async (t) => {
  const { root, deps, http, err } = setup(t);
  seed(root, { species: ['QUGA', 'QUAL'] });

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  assert.deepEqual(Object.keys(speciesOf(root)), ['QUGA']);
  const rows = buildOf(root).species;
  assert.deepEqual(
    rows.map((one) => [one.symbol, one.status]),
    [
      ['QUGA', 'included'],
      ['QUAL', 'not_authored'],
      ['QUUN', 'dropped'],
    ],
  );
  // No authored file means no fetch, so nothing asked PLANTS about QUAL.
  assert.equal(
    http.urls.some((url) => url.includes('QUAL')),
    false,
  );
});

test('a species whose profile fetch fails stops the build', async (t) => {
  const { root, deps, storage, err } = setup(t);
  seed(root, { species: ['QUGA', 'QUAL'] });
  writeJson(root, 'content_src/species/QUAL.json', AUTHORED);

  assert.equal(await runCommand(['build', 'demo'], deps), 1);

  assert.ok(err.includes(`QUAL: ${NO_PROFILE}. The build stopped.`));
  assert.deepEqual(storage.puts, []);
  assert.equal(exists(root, 'content/species.json'), false);
});

test('a failed distribution fetch stops the build before it writes or uploads', async (t) => {
  const routes = defaultRoutes();
  routes.set(`${DISTRIBUTION_URL} {"MasterId":${QUGA_ID}}`, { status: 500 });
  const { root, deps, storage, err } = setup(t, routes);
  seed(root);

  assert.equal(await runCommand(['build', 'demo'], deps), 1);

  assert.ok(err.includes('QUGA: distribution fetch failed, build stopped'));
  assert.deepEqual(storage.puts, []);
  assert.equal(exists(root, 'content/species.json'), false);
  assert.equal(exists(root, 'content/images/manifest.json'), false);
});

test('a missing content/units.json is an error that names the file', async (t) => {
  const { root, deps, err } = setup(t);
  seed(root);
  remove(root, 'content/units.json');

  assert.equal(await runCommand(['build', 'demo'], deps), 1);

  assert.deepEqual(err, ['content/units.json is missing']);
  assert.equal(exists(root, 'content/species.json'), false);
});

test('build.json holds one row per run target with per-channel counts', async (t) => {
  const { root, deps, out, err } = setup(t);
  const cap = `QUGA: commons listing capped at ${MAX_COMMONS_PAGES} pages`;
  seed(root, { fetchFailures: 2, capped: [cap] });

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  // photos fetch recorded the cap in run.json. The build says it again.
  assert.ok(out.includes(`capped: ${cap}`));

  const data = buildOf(root);
  assert.equal(data.run, 'demo');
  assert.deepEqual(data.channels, ['leaf', 'bark']);
  assert.deepEqual(data.species, [
    { symbol: 'QUGA', status: 'included', reason: null, counts: { leaf: 1, bark: 1 } },
    { symbol: 'QUUN', status: 'dropped', reason: 'hybrid', counts: {} },
  ]);
  assert.deepEqual(data.gaps, [
    { symbol: 'QUGA', channel: 'bark', count: 1 },
    { symbol: 'QUGA', channel: 'leaf', count: 1 },
  ]);
  assert.deepEqual(data.counts.candidates_by_source, { commons: 1, inat: 1, plants: 1 });
  assert.deepEqual(data.counts.verdicts_by_kind, { approve: 2, escalate: 1 });
  // The count belongs to the fetch step. A rebuild reads it and never changes it.
  assert.equal(data.counts.fetch_failures, 2);
  assert.equal(data.counts.stop_rule_fired, false);
});

test('every unit gets a row, and the card count is the one the app derives', async (t) => {
  const { root, deps, out, err } = setup(t);
  seed(root);

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  const raw = {
    species: speciesOf(root),
    concepts: CONCEPTS,
    units: UNITS,
    confusion: [],
    manifest: manifestOf(root),
  };
  const loaded = loadContent(raw);
  assert.equal(loaded.ok, true);
  assert.ok(loaded.content !== null);
  const unitCards = loaded.content.unit_cards as Record<string, unknown[]>;

  const rows = buildOf(root).units;
  assert.deepEqual(
    rows.map((one) => one.key),
    UNITS.map((unit) => unit.key),
  );
  for (const one of rows) {
    assert.equal(one.cards, unitCards[one.key].length);
    assert.ok(one.warning !== null && one.warning.startsWith(`${one.key} holds `));
  }
  assert.equal(rows.find((one) => one.key === 'fruit_types')?.cards, 0);
  assert.equal(rows.find((one) => one.key === 'leaf_types')?.cards, 1);
  // The band lives in the app. The build prints what the validator said.
  assert.ok(out.join('\n').includes('warning units.json: leaf_types holds 1 cards'));
});

test('a unit row carries a null warning when the validator warns about nothing', async (t) => {
  const { root, deps, err } = setup(t);
  seed(root);
  deps.validate = () => ({ errors: [], warnings: [] });

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  const rows = buildOf(root).units;
  assert.equal(rows.length, UNITS.length);
  for (const one of rows) assert.equal(one.warning, null);
  assert.equal(rows.find((one) => one.key === 'leaf_types')?.cards, 1);
});

test('an iNat taxon miss prints a line and the species row names it', async (t) => {
  const routes = defaultRoutes();
  routes.set(taxaUrl(SCIENTIFIC), { status: 404 });
  const { root, deps, err } = setup(t, routes);
  seed(root);

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  assert.ok(err.includes('QUGA: no iNat taxon'));
  assert.equal(speciesOf(root).QUGA.inat_taxon_id, null);
  assert.equal(buildOf(root).species[0].reason, 'no iNat taxon');
});

test('a second build over the same verdicts uploads nothing new', async (t) => {
  const { root, deps, storage, err } = setup(t);
  seed(root);

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));
  const first = keysOf(storage);
  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  assert.deepEqual(keysOf(storage), first);
  assert.equal(manifestOf(root).length, 2);
});

test('a concept run writes manifest rows whose target is the qualified key', async (t) => {
  const { root, deps, err } = setup(t);
  seed(root, {
    conceptRun: ['leaf/simple_lobed', 'bark/furrowed'],
    units: LEVEL_ONE_UNITS,
    candidates: [CONCEPT_LEAF, CONCEPT_BARK],
    verdicts: [
      verdict(CONCEPT_LEAF.id, 'approve', { channel: 'leaf', note: 'A clean plate.' }),
      verdict(CONCEPT_BARK.id, 'approve', { channel: 'bark', note: 'Ridges are sharp.' }),
    ],
  });

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  assert.deepEqual(speciesOf(root), {});
  const rows = manifestOf(root);
  assert.deepEqual(
    rows.map((one) => [one.target, one.channel]),
    [
      ['leaf/simple_lobed', 'leaf'],
      ['bark/furrowed', 'bark'],
    ],
  );
  const data = buildOf(root);
  // The run named no channel. The two key prefixes are the whole list.
  assert.deepEqual(data.channels, ['leaf', 'bark']);
  assert.deepEqual(data.species.slice(0, 2), [
    { symbol: 'leaf/simple_lobed', status: 'included', reason: null, counts: { leaf: 1 } },
    { symbol: 'bark/furrowed', status: 'included', reason: null, counts: { bark: 1 } },
  ]);
  // Each concept target gets one gap row, on the channel of its own prefix.
  assert.deepEqual(data.gaps, [
    { symbol: 'bark/furrowed', channel: 'bark', count: 1 },
    { symbol: 'leaf/simple_lobed', channel: 'leaf', count: 1 },
  ]);
});

test('report writes report.md, uploads each escalated candidate, and links it through cdnBase', async (t) => {
  const { root, deps, storage, exec, err } = setup(t);
  seed(root, {
    candidates: [...CANDIDATES, BLUR],
    verdicts: [...VERDICTS, verdict(BLUR.id, 'escalate', { case: 'quality', note: 'Blurred.' })],
  });

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));
  assert.equal(await runCommand(['report', 'demo'], deps), 0, err.join(' | '));

  assert.ok(keysOf(storage).includes(reviewKey(MYSTERY.id)));
  assert.ok(keysOf(storage).includes(reviewKey(BLUR.id)));

  const text = readText(root, 'pipeline/runs/demo/report.md');
  assert.ok(text.startsWith('# Content run: demo'));
  assert.ok(text.includes(`${CDN}${reviewKey(MYSTERY.id)}`));
  assert.ok(text.includes(`${CDN}${reviewKey(BLUR.id)}`));
  assert.equal(text.split(`${CDN}review/`).length - 1, 2);
  assert.ok(text.includes('The source page names Quercus turbinella.'));
  assert.ok(text.includes(MYSTERY.origin));
  assert.ok(text.includes('mismatch'));
  for (const unit of UNITS) assert.ok(text.includes(String(unit.key)));
  assert.equal(exec.calls.filter((call) => call.args[0] === 'commit').length, 2);
});

test('report without a build.json says to run build first', async (t) => {
  const { root, deps, err } = setup(t);
  seed(root);

  assert.equal(await runCommand(['report', 'demo'], deps), 1);
  writeJson(root, 'pipeline/runs/demo/build.json', null);
  assert.equal(await runCommand(['report', 'demo'], deps), 1);

  assert.deepEqual(err, [
    'run demo has no build.json; run build first',
    'run demo has no build.json; run build first',
  ]);
});

test('run pr pushes and opens a draft pull request', async (t) => {
  const { root, deps, exec, err } = setup(t);
  seed(root);

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));
  assert.equal(await runCommand(['report', 'demo'], deps), 0, err.join(' | '));
  assert.equal(await runCommand(['run', 'pr', 'demo'], deps), 0, err.join(' | '));

  const push = called(exec, 'git', 'push');
  assert.ok(push !== undefined);
  assert.deepEqual(push.args, ['push', '-u', 'origin', 'content/demo']);

  const pr = called(exec, 'gh', 'pr');
  assert.ok(pr !== undefined);
  assert.deepEqual(pr.args.slice(0, 5), ['pr', 'create', '--draft', '--title', 'content: demo']);
  assert.ok(pr.args.includes(path.join(runDir(root, 'demo'), 'report.md')));
});

test('run pr without a report says to run report first', async (t) => {
  const { root, deps, exec, err } = setup(t);
  seed(root);

  assert.equal(await runCommand(['run', 'pr', 'demo'], deps), 1);

  assert.equal(called(exec, 'git', 'push'), undefined);
  assert.deepEqual(err, ['run demo has no report.md; run report first']);
});

test('run pr exits 1 when git push fails', async (t) => {
  const { root, deps, exec, err } = setup(t);
  seed(root);
  write(root, 'pipeline/runs/demo/report.md', '# Content run: demo\n');
  exec.codes.set('push', { code: 1, out: 'fatal: no upstream' });

  assert.equal(await runCommand(['run', 'pr', 'demo'], deps), 1);

  assert.ok(err.join('\n').includes('git push failed with code 1'));
  assert.equal(called(exec, 'gh', 'pr'), undefined);
});

test('run finish turns decisions into owner verdicts and rebuilds', async (t) => {
  const { root, deps, exec, out, err } = setup(t);
  seed(root);
  writeJson(root, 'pipeline/runs/demo/decisions.json', {
    [MYSTERY.id]: { decision: 'approve', channel: 'bark', note: 'The tagged tree.' },
  });

  assert.equal(await runCommand(['run', 'finish', 'demo'], deps), 0, err.join(' | '));

  const verdicts = readJsonl<Verdict>(path.join(runDir(root, 'demo'), 'verdicts.jsonl'));
  assert.equal(verdicts.length, 4);
  assert.equal(verdicts[3].candidate_id, MYSTERY.id);
  assert.equal(verdicts[3].verdict, 'approve');
  assert.equal(verdicts[3].channel, 'bark');
  assert.equal(verdicts[3].checked_by, 'owner');
  assert.equal(verdicts[3].checked_at, TODAY);

  const rows = manifestOf(root);
  assert.equal(rows.length, 3);
  assert.equal(rows[2].channel, 'bark');
  assert.equal(rows[2].checked_by, 'owner');

  const text = readText(root, 'pipeline/runs/demo/report.md');
  assert.ok(text.includes('No escalations.'));
  assert.ok(called(exec, 'git', 'push') !== undefined);
  assert.ok(out.join('\n').includes('1 decision'));
});

test('run finish rejects a decision on a candidate the run does not hold', async (t) => {
  const { root, deps, exec, err } = setup(t);
  seed(root);
  writeJson(root, 'pipeline/runs/demo/decisions.json', {
    nosuchid: { decision: 'approve', channel: 'leaf' },
  });

  assert.equal(await runCommand(['run', 'finish', 'demo'], deps), 1);

  assert.ok(err.join('\n').includes('nosuchid'));
  // The file is append-only, so a rejected decision must not reach it.
  assert.equal(readJsonl<Verdict>(path.join(runDir(root, 'demo'), 'verdicts.jsonl')).length, 3);
  assert.equal(called(exec, 'git', 'push'), undefined);
});

test('run finish with no decisions.json returns 0 and changes nothing in git', async (t) => {
  const { root, deps, exec, out } = setup(t);
  seed(root);

  assert.equal(await runCommand(['run', 'finish', 'demo'], deps), 0);

  assert.deepEqual(out, ['no decisions to apply']);
  // The branch read is the only git call.
  assert.deepEqual(exec.calls.map((call) => call.args[0]), ['symbolic-ref']);
});

test('images retire retires the row, removes the object, and keeps the other row', async (t) => {
  const { root, deps, exec, storage, out, err } = setup(t);
  seed(root, {
    manifest: [
      row({ hash: HASH_C, target: 'QUGA', channel: 'leaf' }),
      row({ hash: HASH_D, target: 'QUGA', channel: 'bark' }),
    ],
  });
  writeJson(root, 'content/species.json', { QUGA: record() });
  await storage.put(objectKey(HASH_C), new Uint8Array([1]), 'image/jpeg');
  await storage.put(objectKey(HASH_D), new Uint8Array([2]), 'image/jpeg');

  const code = await runCommand(
    ['images', 'retire', HASH_C, '--reason', 'Takedown email.'],
    deps,
  );
  assert.equal(code, 0, err.join(' | '));

  assert.equal(storage.objects.has(objectKey(HASH_C)), false);
  assert.equal(storage.objects.has(objectKey(HASH_D)), true);
  const rows = manifestOf(root);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].retired, true);
  assert.equal(rows[0].retired_reason, 'Takedown email.');
  assert.equal(rows[0].retired_at, TODAY);
  assert.equal(rows[1].retired, undefined);
  assert.equal(speciesOf(root).QUGA.retired, undefined);
  const commit = called(exec, 'git', 'commit');
  assert.ok(commit !== undefined);
  assert.ok(commit.args.includes(`content: retire image ${HASH_C}`));
  assert.ok(out.join('\n').includes('1 manifest row retired'));
});

test('images retire without a reason, and on an unknown hash, changes nothing', async (t) => {
  const { root, deps, exec, storage, err } = setup(t);
  seed(root, { manifest: [row({ hash: HASH_C, target: 'QUGA', channel: 'leaf' })] });
  writeJson(root, 'content/species.json', { QUGA: record() });
  await storage.put(objectKey(HASH_C), new Uint8Array([1]), 'image/jpeg');

  assert.equal(await runCommand(['images', 'retire', HASH_C], deps), 1);
  assert.equal(
    await runCommand(['images', 'retire', HASH_A, '--reason', 'Takedown email.'], deps),
    1,
  );

  assert.deepEqual(err, [
    'images retire needs --reason "<text>"',
    `no manifest row carries hash ${HASH_A}`,
  ]);
  assert.equal(manifestOf(root)[0].retired, undefined);
  assert.equal(storage.objects.has(objectKey(HASH_C)), true);
  assert.equal(called(exec, 'git', 'commit'), undefined);
});

test('images retire of the last live image retires the species too', async (t) => {
  const { root, deps, storage, err } = setup(t);
  seed(root, { manifest: [row({ hash: HASH_C, target: 'QUGA', channel: 'leaf' })] });
  writeJson(root, 'content/species.json', { QUGA: record() });
  await storage.put(objectKey(HASH_C), new Uint8Array([1]), 'image/jpeg');

  const code = await runCommand(
    ['images', 'retire', HASH_C, '--reason', 'Takedown email.'],
    deps,
  );
  assert.equal(code, 0, err.join(' | '));

  const species = speciesOf(root);
  assert.equal(species.QUGA.retired, true);
  assert.equal(species.QUGA.retired_reason, 'every approved image was retired');
  assert.equal(species.QUGA.retired_at, TODAY);
  assert.equal(manifestOf(root)[0].retired_reason, 'Takedown email.');
  assert.equal(storage.objects.has(objectKey(HASH_C)), false);
});

test('images difficulty --set hard marks the row and keeps the object', async (t) => {
  const { root, deps, exec, storage, out, err } = setup(t);
  seed(root, {
    manifest: [
      row({ hash: HASH_C, target: 'QUGA', channel: 'leaf' }),
      row({ hash: HASH_D, target: 'QUGA', channel: 'bark' }),
    ],
  });
  writeJson(root, 'content/species.json', { QUGA: record() });
  await storage.put(objectKey(HASH_C), new Uint8Array([1]), 'image/jpeg');

  const code = await runCommand(['images', 'difficulty', HASH_C, '--set', 'hard'], deps);
  assert.equal(code, 0, err.join(' | '));

  const rows = manifestOf(root);
  assert.equal(rows[0].difficulty, 'hard');
  assert.equal(rows[1].difficulty, undefined);
  assert.equal(storage.objects.has(objectKey(HASH_C)), true);
  const commit = called(exec, 'git', 'commit');
  assert.ok(commit !== undefined);
  assert.ok(commit.args.includes(`content: mark image ${HASH_C} hard`));
  assert.ok(out.join('\n').includes(`1 manifest row set to hard for ${HASH_C}`));
});

test('images difficulty --clear takes the field off, and a second clear changes nothing', async (t) => {
  const { root, deps, exec, out, err } = setup(t);
  seed(root, {
    manifest: [
      row({ hash: HASH_C, target: 'QUGA', channel: 'leaf', difficulty: 'hard' }),
      row({ hash: HASH_D, target: 'QUGA', channel: 'bark' }),
    ],
  });
  writeJson(root, 'content/species.json', { QUGA: record() });

  assert.equal(await runCommand(['images', 'difficulty', HASH_C, '--clear'], deps), 0, err.join(' | '));
  assert.equal('difficulty' in manifestOf(root)[0], false);
  assert.ok(out.join('\n').includes(`1 manifest row cleared for ${HASH_C}`));

  assert.equal(await runCommand(['images', 'difficulty', HASH_C, '--clear'], deps), 0);
  assert.ok(out.join('\n').includes(`no manifest row changed for ${HASH_C}`));
  const commits = exec.calls.filter((call) => call.command === 'git' && call.args[0] === 'commit');
  assert.equal(commits.length, 1);
});

test('images difficulty needs one of --set or --clear, takes only hard, and needs a known hash', async (t) => {
  const { root, deps, exec, err } = setup(t);
  seed(root, { manifest: [row({ hash: HASH_C, target: 'QUGA', channel: 'leaf' })] });
  writeJson(root, 'content/species.json', { QUGA: record() });

  assert.equal(await runCommand(['images', 'difficulty', HASH_C], deps), 1);
  assert.equal(
    await runCommand(['images', 'difficulty', HASH_C, '--set', 'hard', '--clear'], deps),
    1,
  );
  assert.equal(await runCommand(['images', 'difficulty', HASH_C, '--set', 'easy'], deps), 1);
  assert.equal(await runCommand(['images', 'difficulty', HASH_A, '--set', 'hard'], deps), 1);

  assert.deepEqual(err, [
    'images difficulty needs one of --set hard or --clear',
    'images difficulty needs one of --set hard or --clear',
    'images difficulty --set takes hard, not easy',
    `no manifest row carries hash ${HASH_A}`,
  ]);
  assert.equal(manifestOf(root)[0].difficulty, undefined);
  assert.equal(called(exec, 'git', 'commit'), undefined);
});

test('images difficulty will not hide the last photo of a species no edge names', async (t) => {
  const { root, deps, exec, storage, err } = setup(t);
  seed(root, { manifest: [row({ hash: HASH_C, target: 'QUGA', channel: 'leaf' })] });
  writeJson(root, 'content/species.json', { QUGA: record() });
  await storage.put(objectKey(HASH_C), new Uint8Array([1]), 'image/jpeg');

  assert.equal(await runCommand(['images', 'difficulty', HASH_C, '--set', 'hard'], deps), 1);

  assert.ok(
    err.includes('error species.json: QUGA has no manifest image and no confusion edge'),
    err.join(' | '),
  );
  assert.equal(manifestOf(root)[0].difficulty, undefined);
  assert.equal(storage.objects.has(objectKey(HASH_C)), true);
  assert.equal(called(exec, 'git', 'commit'), undefined);
});

// ---- A run of the photo intake.

test('a build of an intake run writes the photo fields, the quota gaps, and the cost', async (t) => {
  const { root, deps, err } = setup(t);
  const [leaf, bark] = CANDIDATES;
  const approve = (one: Candidate, channel: string, over: Parameters<typeof photoFields>[0]): Verdict => ({
    candidate_id: one.id, verdict: 'approve', channel, tags: [], case: null, note: 'Clear.',
    checked_by: 'owner', checked_at: NOW, photo: photoFields(over),
  });
  seed(root, {
    intake: true,
    verdicts: [
      approve(leaf, 'leaf', { step: 1 }),
      approve(bark, 'bark', { step: 3, side: null, photo_features: ['texture'], usual_look: false }),
    ],
  });
  fs.mkdirSync(path.join(root, 'pipeline/intake'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'pipeline/intake/frozen.json'), path.join(root, 'pipeline/intake/frozen.json'));
  const cost = (over: Partial<CostRow>): CostRow => ({
    wf_run: 'wf_1', job: 'reject:QUGA:b01', pass: 'reject', model: 'claude-haiku-5-5', effort: 'high', photos: 2,
    candidate_ids: [], agent: 'a1', input: 100, output: 10, cache_write: 20, cache_read: 30, usd: 0.5, seconds: 1,
    counted: true, reason: null, at: NOW, ...over,
  });
  const dir = path.join(runDir(root, 'demo'), 'intake');
  writeJsonl(path.join(dir, 'costs.jsonl'), [
    cost({}), cost({ agent: 'a2', usd: 0.25 }), cost({ agent: 'a3', usd: 0.13, counted: false, reason: 'no result' }),
    cost({ agent: 'a4', pass: 'judge', usd: 1 }),
  ]);
  writeJsonl(path.join(dir, 'answers.jsonl'), [{
    candidate_id: leaf.id, pass: 'judge', model: '', effort: '', job: '', wf_run: '', at: NOW, answers: answer('leaf'),
    brief_sha256: FROZEN.sha256['pipeline/intake/judge-V1.md'], schema_sha256: FROZEN.sha256['pipeline/intake/schemas.mjs'],
  }]);
  const checked = { target: 'QUGA', part: 'leaf', step: 1, thin_cell: false, how: 'all', owner_step: 1, haiku_keep: true, haiku_step: 1 };
  writeJson(root, 'pipeline/runs/demo/intake/codes.json', { [leaf.id]: 'c0001' });
  writeJson(root, 'pipeline/runs/demo/intake/agreement.json', [{
    run: 'demo', sheet: NOW, at: NOW, rung: 1, ladder: 1, widened: [],
    checks: [{ ...checked, candidate_id: leaf.id, keep: true }, { ...checked, candidate_id: bark.id, keep: false }],
    answered: [],
    flags: [{ candidate_id: leaf.id, note: 'The season is wrong.' }],
  }]);

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));
  const [first, second] = manifestOf(root);
  assert.deepEqual([first.step, first.season, first.rules, 'difficulty' in first], [1, 'summer', '2026-10', false]);
  assert.deepEqual([second.step, second.difficulty], [3, 'hard']);

  const built = buildOf(root);
  const looks = { seasons: { summer: 1 }, views: { 'one leaf, upper side': 1 } };
  assert.deepEqual(built.gaps, [
    { symbol: 'QUGA', channel: 'bark', step: 1, count: 0, quota: 3, seasons: {}, views: {} },
    { symbol: 'QUGA', channel: 'bark', step: 2, count: 0, quota: 3, seasons: {}, views: {} },
    { symbol: 'QUGA', channel: 'leaf', step: 2, count: 0, quota: 3, ...looks },
    { symbol: 'QUGA', channel: 'leaf', step: 3, count: 0, quota: 2, ...looks },
    { symbol: 'QUGA', channel: 'bark', step: 3, count: 1, quota: 2, seasons: {}, views: {} },
    { symbol: 'QUGA', channel: 'leaf', step: 1, count: 1, quota: 3, ...looks },
  ]);
  const [reject] = built.intake?.costs ?? [];
  assert.deepEqual([reject.agents, reject.input, reject.usd, reject.void_agents, reject.void_usd], [2, 200, 0.75, 1, 0.13]);

  assert.equal(await runCommand(['report', 'demo'], deps), 0, err.join(' | '));
  const text = readText(root, 'pipeline/runs/demo/report.md');
  for (const line of [
    '- Quota fill: 2 of 16 (12.5%)',
    '- Picks that the owner kept: 1 of 2 (50.0%)',
    '- USD: 1.88, or 0.94 for each approved photo',
    '| QUGA | bark | Q332 (default) | 0/3 | 0/3 | 1/2 | 0/2 | 0 |',
    '| reject | 2 | 200 | 20 | 40 | 60 | 0.75 | 1 | 0.13 |',
    '| QUGA | leaf | 1 | 1 | 3 | summer 1 | one leaf, upper side 1 |',
    '- c0001: The season is wrong.',
  ]) assert.ok(text.includes(line), line);
});

test('an approve by hand with no difficulty step counts at the step of the judge', async (t) => {
  const { root, deps, err } = setup(t);
  const [leaf] = CANDIDATES;
  seed(root, {
    intake: true,
    verdicts: [{ candidate_id: leaf.id, verdict: 'approve', channel: 'leaf', tags: [], case: null, note: 'Clear.', checked_by: 'owner', checked_at: NOW }],
  });
  fs.mkdirSync(path.join(root, 'pipeline/intake'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'pipeline/intake/frozen.json'), path.join(root, 'pipeline/intake/frozen.json'));
  writeJsonl(path.join(runDir(root, 'demo'), 'intake', 'answers.jsonl'), [{
    candidate_id: leaf.id, pass: 'judge', model: FROZEN.models.judge, effort: FROZEN.effort, job: '', wf_run: '', at: NOW,
    answers: answer('leaf', STEP_ANSWER[3]),
    brief_sha256: FROZEN.sha256['pipeline/intake/judge-V1.md'], schema_sha256: FROZEN.sha256['pipeline/intake/schemas.mjs'],
  }]);
  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));
  const gap = buildOf(root).gaps.find((one) => one.channel === 'leaf' && one.step === 3);
  assert.deepEqual([gap?.count, gap?.quota], [1, 2]);
});

// ---- The audit files.

const commitsOf = (exec: { calls: { command: string; args: string[] }[] }): number =>
  exec.calls.filter((call) => call.command === 'git' && call.args[0] === 'commit').length;

test('images fields sets step 3 and hard together, and step 2 clears hard', async (t) => {
  const { root, deps, exec, out, err } = setup(t);
  seed(root, {
    manifest: [
      row({ hash: HASH_A, target: 'QUGA', channel: 'leaf' }),
      row({ hash: HASH_C, target: 'QUGA', channel: 'leaf' }),
      row({ hash: HASH_D, target: 'QUGA', channel: 'leaf', difficulty: 'hard' }),
    ],
  });
  writeJson(root, 'content/species.json', { QUGA: record() });
  const list = [{ hash: HASH_C, ...photoFields({ step: 3 }) }, { hash: HASH_D, ...photoFields({ step: 2 }) }];
  writeJson(root, 'audit.json', list);

  assert.equal(await runCommand(['images', 'fields', '--from', 'audit.json'], deps), 0, err.join(' | '));
  const [first, hard, clear] = manifestOf(root);
  assert.equal('step' in first, false);
  assert.deepEqual([hard.step, hard.difficulty], [3, 'hard']);
  assert.deepEqual([clear.step, 'difficulty' in clear], [2, false]);
  assert.deepEqual(clear.photo_features, ['shape', 'margin']);
  assert.equal(commitsOf(exec), 1);
  assert.ok(out.includes('photo fields set on 2 manifest rows for 2 hashes'));

  assert.equal(await runCommand(['images', 'fields', '--from', 'audit.json'], deps), 0);
  assert.equal(commitsOf(exec), 1);
});

test('images fields writes nothing on a bad value, a missing field, or an unknown hash', async (t) => {
  const { root, deps, exec, err } = setup(t);
  seed(root, { manifest: [row({ hash: HASH_C, target: 'QUGA', channel: 'leaf' })] });
  writeJson(root, 'content/species.json', { QUGA: record() });
  const { season: _season, ...short } = photoFields();
  const cases: [unknown, RegExp][] = [
    [[{ hash: HASH_C, ...photoFields({ season: 'monsoon' }) }], /season "monsoon" is not one of/],
    [[{ hash: HASH_C, ...short }], /has no season/],
    [[{ hash: HASH_A, ...photoFields() }], /no manifest row carries hash/],
    [[{ hash: HASH_C, ...photoFields(), colour: 'red' }], /unknown field colour/],
    [[{ hash: HASH_C, ...photoFields() }, { hash: HASH_C, ...photoFields() }], /comes twice/],
    [[], /is empty/],
  ];
  for (const [list, message] of cases) {
    err.length = 0;
    writeJson(root, 'audit.json', list);
    assert.equal(await runCommand(['images', 'fields', '--from', 'audit.json'], deps), 1);
    assert.match(err.join('\n'), message);
  }
  assert.equal('step' in manifestOf(root)[0], false);
  assert.equal(commitsOf(exec), 0);
});

test('images retire --from retires 3 hashes in one commit and removes their objects', async (t) => {
  const { root, deps, exec, storage, err } = setup(t);
  const gone = [HASH_A, HASH_C, HASH_D];
  const stays = 'e'.repeat(64);
  seed(root, { manifest: [...gone, stays].map((hash) => row({ hash, target: 'QUGA', channel: 'leaf' })) });
  writeJson(root, 'content/species.json', { QUGA: record() });
  for (const hash of [...gone, stays]) await storage.put(objectKey(hash), new Uint8Array([1]), 'image/jpeg');
  writeJson(root, 'audit.json', gone.map((hash, i) => ({ hash, reason: `Reason ${i}.` })));

  assert.equal(await runCommand(['images', 'retire', '--from', 'audit.json'], deps), 0, err.join(' | '));
  assert.deepEqual(manifestOf(root).map((one) => one.retired_reason), ['Reason 0.', 'Reason 1.', 'Reason 2.', undefined]);
  assert.deepEqual([...storage.objects.keys()], [objectKey(stays)]);
  assert.equal(commitsOf(exec), 1);
});

test('images retire --from keeps every species unless the owner names it', async (t) => {
  const { root, deps, exec, storage, out, err } = setup(t);
  seed(root, { manifest: [row({ hash: HASH_C, target: 'QUGA', channel: 'leaf' })] });
  writeJson(root, 'content/species.json', { QUGA: record() });
  await storage.put(objectKey(HASH_C), new Uint8Array([1]), 'image/jpeg');
  writeJson(root, 'audit.json', [{ hash: HASH_C, reason: 'Blurred.' }]);
  const retire = ['images', 'retire', '--from', 'audit.json'];

  assert.equal(await runCommand(retire, deps), 1);
  assert.match(err.join('\n'), /QUGA would lose every photo and retire/);
  assert.equal(storage.objects.size, 1);
  assert.equal(commitsOf(exec), 0);

  assert.equal(await runCommand([...retire, '--allow-species', 'QUGA'], deps), 0, err.join(' | '));
  assert.equal(speciesOf(root).QUGA.retired, true);
  assert.ok(out.includes('species retired: QUGA'));
});

test('images retire --from refuses the last shown row of a species no edge names', async (t) => {
  const { root, deps, exec, err } = setup(t);
  seed(root, {
    manifest: [
      row({ hash: HASH_C, target: 'QUGA', channel: 'leaf' }),
      row({ hash: HASH_D, target: 'QUGA', channel: 'leaf', difficulty: 'hard' }),
    ],
  });
  writeJson(root, 'content/species.json', { QUGA: record() });
  writeJson(root, 'audit.json', [{ hash: HASH_C, reason: 'Blurred.' }]);
  const retire = ['images', 'retire', '--from', 'audit.json', '--allow-species', 'QUGA'];
  assert.equal(await runCommand(retire, deps), 1);
  assert.ok(err.includes('error species.json: QUGA has no manifest image and no confusion edge'), err.join(' | '));
  assert.equal(manifestOf(root)[0].retired, undefined);
  assert.equal(commitsOf(exec), 0);
});

test('images difficulty on a content/ branch commits only the two content files', async (t) => {
  const { root, deps, exec, err } = setup(t);
  seed(root, {
    manifest: [
      row({ hash: HASH_C, target: 'QUGA', channel: 'leaf' }),
      row({ hash: HASH_D, target: 'QUGA', channel: 'leaf' }),
    ],
  });
  writeJson(root, 'content/species.json', { QUGA: record() });
  exec.branch = 'content/fixes';

  assert.equal(await runCommand(['images', 'difficulty', HASH_C, '--set', 'hard'], deps), 0, err.join(' | '));

  const paths = ['content/species.json', 'content/images/manifest.json'];
  assert.deepEqual(called(exec, 'git', 'add')?.args, ['add', '-A', '--', ...paths]);
  assert.deepEqual(called(exec, 'git', 'commit')?.args.slice(-3), ['--', ...paths]);
});

test('images difficulty on main writes nothing and commits nothing', async (t) => {
  const { root, deps, exec, err } = setup(t);
  seed(root, {
    manifest: [
      row({ hash: HASH_C, target: 'QUGA', channel: 'leaf' }),
      row({ hash: HASH_D, target: 'QUGA', channel: 'leaf' }),
    ],
  });
  writeJson(root, 'content/species.json', { QUGA: record() });
  exec.branch = 'main';

  assert.equal(await runCommand(['images', 'difficulty', HASH_C, '--set', 'hard'], deps), 1);

  assert.match(err.join('\n'), /only on a content\/ branch, and HEAD is on main/);
  assert.equal(manifestOf(root)[0].difficulty, undefined);
  assert.equal(called(exec, 'git', 'commit'), undefined);
});

test('images retire stops before its commit when the branch changes while it removes objects', async (t) => {
  const { root, deps, exec, storage, err } = setup(t);
  seed(root, {
    manifest: [
      row({ hash: HASH_C, target: 'QUGA', channel: 'leaf' }),
      row({ hash: HASH_D, target: 'QUGA', channel: 'bark' }),
    ],
  });
  writeJson(root, 'content/species.json', { QUGA: record() });
  await storage.put(objectKey(HASH_C), new Uint8Array([1]), 'image/jpeg');
  const remove = storage.remove;
  storage.remove = async (key) => {
    exec.branch = 'main';
    await remove(key);
  };

  const code = await runCommand(['images', 'retire', HASH_C, '--reason', 'Takedown email.'], deps);
  assert.equal(code, 1);

  assert.equal(storage.objects.has(objectKey(HASH_C)), false);
  assert.match(err.join('\n'), /only on a content\/ branch, and HEAD is on main/);
  assert.equal(called(exec, 'git', 'add'), undefined);
  assert.equal(called(exec, 'git', 'commit'), undefined);
});

test('images difficulty stops before its commit when the branch changes after the first check', async (t) => {
  const { root, deps, exec, err } = setup(t);
  seed(root, {
    manifest: [
      row({ hash: HASH_C, target: 'QUGA', channel: 'leaf' }),
      row({ hash: HASH_D, target: 'QUGA', channel: 'leaf' }),
    ],
  });
  writeJson(root, 'content/species.json', { QUGA: record() });
  deps.validate = (raw) => {
    exec.branch = 'main';
    return validateContent(raw);
  };

  assert.equal(await runCommand(['images', 'difficulty', HASH_C, '--set', 'hard'], deps), 1);

  assert.match(err.join('\n'), /only on a content\/ branch, and HEAD is on main/);
  assert.equal(called(exec, 'git', 'add'), undefined);
  assert.equal(called(exec, 'git', 'commit'), undefined);
});

test('a build keeps the difficulty on a published row', async (t) => {
  const { root, deps, err } = setup(t);
  seed(root, {
    manifest: [row({ hash: HASH_C, target: 'QUGA', channel: 'leaf', difficulty: 'hard' })],
  });

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  const kept = manifestOf(root).find((one) => one.hash === HASH_C);
  assert.equal(kept?.difficulty, 'hard');
});

test('a build leaves a hard photo out of the counts and the gaps', async (t) => {
  const { root, deps, err } = setup(t);
  seed(root);
  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));
  const rows = manifestOf(root).map((one) =>
    one.channel === 'leaf' ? { ...one, difficulty: 'hard' as const } : one,
  );
  writeJson(root, 'content/images/manifest.json', rows);

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  const data = buildOf(root);
  assert.deepEqual(data.species[0], {
    symbol: 'QUGA', status: 'included', reason: null, counts: { bark: 1 },
  });
  assert.deepEqual(data.gaps, [
    { symbol: 'QUGA', channel: 'leaf', count: 0 },
    { symbol: 'QUGA', channel: 'bark', count: 1 },
  ]);
  assert.equal(manifestOf(root).find((one) => one.channel === 'leaf')?.difficulty, 'hard');
});

test('a build marks the row of an approve tagged hard, and leaves it out of the counts', async (t) => {
  const { root, deps, storage, err } = setup(t);
  seed(root, {
    verdicts: [
      verdict(LEAF.id, 'approve', { channel: 'leaf', tags: ['hard', 'summer'] }),
      verdict(BARK.id, 'approve', { channel: 'bark' }),
    ],
  });

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  const leaf = manifestOf(root).find((one) => one.channel === 'leaf');
  const bark = manifestOf(root).find((one) => one.channel === 'bark');
  assert.equal(leaf?.difficulty, 'hard');
  assert.deepEqual(leaf?.tags, ['hard', 'summer']);
  assert.equal(bark !== undefined && 'difficulty' in bark, false);
  // The file of a hard photo still goes to the bucket.
  assert.equal(storage.puts.length, 2);

  const data = buildOf(root);
  assert.deepEqual(data.species[0].counts, { bark: 1 });
  assert.deepEqual(data.gaps, [
    { symbol: 'QUGA', channel: 'leaf', count: 0 },
    { symbol: 'QUGA', channel: 'bark', count: 1 },
  ]);
});

test('a rebuild with a hard tag leaves the difficulty of a row already in the manifest', async (t) => {
  const { root, deps, err } = setup(t);
  seed(root, {
    verdicts: [
      verdict(LEAF.id, 'approve', { channel: 'leaf' }),
      verdict(BARK.id, 'approve', { channel: 'bark' }),
    ],
  });
  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  // The last row wins, so the leaf approve now carries the hard tag.
  const verdicts = readJsonl<Verdict>(path.join(runDir(root, 'demo'), 'verdicts.jsonl'));
  verdicts.push(verdict(LEAF.id, 'approve', { channel: 'leaf', tags: ['hard'] }));
  writeJsonl(path.join(runDir(root, 'demo'), 'verdicts.jsonl'), verdicts);

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  const rows = manifestOf(root);
  assert.equal(rows.length, 2);
  assert.equal(rows.some((one) => 'difficulty' in one), false);
});

// Owner ruling of 2026-10-09: a hard photo does not keep a new species in. The build drops
// its new rows and does not upload their files.
test('a new species whose every photo is tagged hard is held back and its rows are dropped', async (t) => {
  const { root, deps, exec, storage, out, err } = setup(t);
  const qual = record({
    scientific: 'Quercus alba',
    common: ['white oak'],
    section: 'Quercus',
    concepts: { leaf: 'simple_lobed' },
  });
  const qualRow = row({ hash: HASH_B, target: 'QUAL', channel: 'leaf' });
  seed(root, {
    manifest: [qualRow],
    verdicts: [
      verdict(LEAF.id, 'approve', { channel: 'leaf', tags: ['hard'] }),
      verdict(BARK.id, 'approve', { channel: 'bark', tags: ['hard'] }),
    ],
  });
  fakeGitShow(exec, 'main', { species: { QUAL: qual }, manifest: [qualRow] });

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  assert.deepEqual(Object.keys(speciesOf(root)), ['QUAL']);
  assert.deepEqual(manifestOf(root), [qualRow]);
  assert.deepEqual(storage.puts, []);
  const status = buildOf(root).species.find((one) => one.symbol === 'QUGA');
  assert.equal(status?.status, 'no_photos');
  assert.equal(status?.reason, HELD_BACK);
  assert.ok(out.includes(`QUGA: ${HELD_BACK}`), out.join(' | '));
});

test('a held-back species does not upload a file that a retired row on another target names', async (t) => {
  const { root, deps, exec, storage, err } = setup(t);
  // seed writes LEAF as these four bytes and its index 0. fakeResize adds 0x52.
  const leafHash = sha256Hex(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x52]));
  const qual = record({
    scientific: 'Quercus alba',
    common: ['white oak'],
    section: 'Quercus',
    concepts: { leaf: 'simple_lobed' },
  });
  const qualRow = row({ hash: HASH_B, target: 'QUAL', channel: 'leaf' });
  const takedown = row({
    hash: leafHash,
    target: 'QUAL',
    channel: 'leaf',
    retired: true,
    retired_reason: 'takedown request',
    retired_at: '2026-09-01',
  });
  seed(root, {
    manifest: [qualRow, takedown],
    verdicts: [verdict(LEAF.id, 'approve', { channel: 'leaf', tags: ['hard'] })],
  });
  fakeGitShow(exec, 'main', { species: { QUAL: qual }, manifest: [qualRow, takedown] });

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  assert.deepEqual(manifestOf(root), [qualRow, takedown]);
  assert.equal(storage.puts.some((one) => one.key === objectKey(leafHash)), false);
});

// A retired row stops a later build from uploading a taken-down file again, so the build
// never drops it. The build stops instead, and the run owner fixes the row by hand.
test('a held-back species with a retired row the base does not hold stops the build', async (t) => {
  const { root, deps, exec, storage, err } = setup(t);
  const qual = record({
    scientific: 'Quercus alba',
    common: ['white oak'],
    section: 'Quercus',
    concepts: { leaf: 'simple_lobed' },
  });
  const qualRow = row({ hash: HASH_B, target: 'QUAL', channel: 'leaf' });
  const retiredRow = row({
    hash: HASH_C,
    target: 'QUGA',
    channel: 'leaf',
    retired: true,
    retired_reason: 'takedown request',
    retired_at: '2026-09-01',
  });
  seed(root, {
    manifest: [qualRow, retiredRow],
    verdicts: [
      verdict(LEAF.id, 'approve', { channel: 'leaf', tags: ['hard'] }),
      verdict(BARK.id, 'approve', { channel: 'bark', tags: ['hard'] }),
    ],
  });
  fakeGitShow(exec, 'main', { species: { QUAL: qual }, manifest: [qualRow] });

  assert.equal(await runCommand(['build', 'demo'], deps), 1);

  assert.ok(err.includes('error images/manifest.json: unknown target QUGA'), err.join(' | '));
  assert.deepEqual(storage.puts, []);
  assert.deepEqual(manifestOf(root), [qualRow, retiredRow]);
  assert.equal(exists(root, 'content/species.json'), false);
});

test('a new species whose only photo is on a variety key is held back and the row is dropped', async (t) => {
  const { root, deps, storage, out, err } = setup(t);
  seed(root, {
    units: LEVEL_ONE_UNITS,
    candidates: [{ ...LEAF, target: 'QUGAG' }, BARK, MYSTERY],
    verdicts: [verdict(LEAF.id, 'approve', { channel: 'leaf' })],
  });

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  assert.deepEqual(speciesOf(root), {});
  assert.deepEqual(manifestOf(root), []);
  assert.deepEqual(storage.puts, []);
  assert.ok(out.includes(`QUGA: ${HELD_BACK}`), out.join(' | '));
});

test('a new species with no photo and no edge is held back and listed as no_photos', async (t) => {
  const { root, deps, out, err } = setup(t);
  // The level-3 unit names the genus Quercus. With no species that fails the validator, so
  // this test keeps the three level-1 units only.
  seed(root, {
    units: LEVEL_ONE_UNITS,
    verdicts: [verdict(MYSTERY.id, 'escalate', { case: 'mismatch', note: 'Another oak.' })],
  });

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  assert.deepEqual(speciesOf(root), {});
  const row = buildOf(root).species.find((one) => one.symbol === 'QUGA');
  assert.deepEqual(row, { symbol: 'QUGA', status: 'no_photos', reason: HELD_BACK, counts: {} });
  assert.ok(out.includes(`QUGA: ${HELD_BACK}`), out.join(' | '));

  assert.equal(await runCommand(['report', 'demo'], deps), 0, err.join(' | '));
  assert.ok(readText(root, 'pipeline/runs/demo/report.md').includes(`| QUGA | no_photos | ${HELD_BACK} |`));
});

test('a published species with no photo and no edge still fails the build', async (t) => {
  const { root, deps, exec, err } = setup(t);
  seed(root, {
    verdicts: [verdict(MYSTERY.id, 'escalate', { case: 'mismatch', note: 'Another oak.' })],
  });
  fakeGitShow(exec, 'main', { species: { QUGA: record() } });

  assert.equal(await runCommand(['build', 'demo'], deps), 1);

  assert.ok(
    err.includes('error species.json: QUGA has no manifest image and no confusion edge'),
    err.join(' | '),
  );
  assert.equal(exists(root, 'content/species.json'), false);
});

test('a confusion edge brings a new species with no photo into the build', async (t) => {
  const { root, deps, exec, err } = setup(t);
  seed(root, {
    verdicts: [verdict(MYSTERY.id, 'escalate', { case: 'mismatch', note: 'Another oak.' })],
    confusion: [
      {
        a: 'QUAL',
        b: 'QUGA',
        channel: 'leaf',
        a_not_b: 'White oak has rounded lobes.',
        b_not_a: 'Gambel oak has deeper sinuses.',
        ref: 'FNA vol. 3',
      },
    ],
  });
  fakeGitShow(exec, 'main', {
    species: { QUAL: record({ scientific: 'Quercus alba', common: ['white oak'] }) },
  });

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  assert.deepEqual(Object.keys(speciesOf(root)), ['QUAL', 'QUGA']);
  const row = buildOf(root).species.find((one) => one.symbol === 'QUGA');
  assert.equal(row?.status, 'no_photos');
  assert.equal(row?.reason, null);
});

test('species retire marks the record, retires its rows, and removes the objects', async (t) => {
  const { root, deps, exec, storage, out, err } = setup(t);
  seed(root, {
    manifest: [
      row({ hash: HASH_C, target: 'QUGA', channel: 'leaf' }),
      row({ hash: HASH_D, target: 'QUGA', channel: 'bark' }),
    ],
  });
  writeJson(root, 'content/species.json', { QUGA: record() });
  await storage.put(objectKey(HASH_C), new Uint8Array([1]), 'image/jpeg');
  await storage.put(objectKey(HASH_D), new Uint8Array([2]), 'image/jpeg');

  const code = await runCommand(
    ['species', 'retire', 'QUGA', '--reason', 'The record duplicates QUGAX.'],
    deps,
  );
  assert.equal(code, 0, err.join(' | '));

  const species = speciesOf(root);
  assert.equal(species.QUGA.retired, true);
  assert.equal(species.QUGA.retired_reason, 'The record duplicates QUGAX.');
  assert.equal(species.QUGA.retired_at, TODAY);
  assert.equal(species.QUGA.scientific, SCIENTIFIC);
  for (const one of manifestOf(root)) {
    assert.equal(one.retired, true);
    assert.equal(one.retired_reason, 'The record duplicates QUGAX.');
  }
  assert.equal(storage.objects.size, 0);
  const commit = called(exec, 'git', 'commit');
  assert.ok(commit !== undefined);
  assert.ok(commit.args.includes('content: retire species QUGA'));
  assert.ok(out.join('\n').includes('QUGA retired'));
});

test('species retire on an unknown symbol exits 1', async (t) => {
  const { root, deps, exec, err } = setup(t);
  seed(root, { manifest: [row({ hash: HASH_C, target: 'QUGA', channel: 'leaf' })] });
  writeJson(root, 'content/species.json', { QUGA: record() });

  assert.equal(
    await runCommand(['species', 'retire', 'QUAL', '--reason', 'Wrong symbol.'], deps),
    1,
  );

  assert.deepEqual(err, ['species.json has no record QUAL']);
  assert.equal(manifestOf(root)[0].retired, undefined);
  assert.equal(called(exec, 'git', 'commit'), undefined);
});

test('ids check passes on append-only content and fails on a missing id', async (t) => {
  const { root, deps, exec, out, err } = setup(t);
  seed(root);
  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  fakeGitShow(exec, 'main', { species: {} });
  assert.equal(await runCommand(['ids', 'check'], deps), 0, err.join(' | '));
  assert.ok(out.join('\n').includes('content ids are append-only'));

  fakeGitShow(exec, 'main', { species: { QUAL: record({ scientific: 'Quercus alba' }) } });
  assert.equal(await runCommand(['ids', 'check'], deps), 1);
  assert.ok(err.join('\n').includes('species:QUAL'));
  assert.ok(err.join('\n').includes('species.json'));
});

test('ids check reads main by default and the --base ref when it is given', async (t) => {
  const { root, deps, exec, err } = setup(t);
  seed(root);
  fakeGitShow(exec, 'main', { species: {} });
  fakeGitShow(exec, 'origin/main', { species: {} });

  assert.equal(await runCommand(['ids', 'check'], deps), 0, err.join(' | '));
  assert.ok(shown(exec).includes('main:content/species.json'));
  assert.equal(
    shown(exec).some((arg) => arg.startsWith('origin/main:')),
    false,
  );

  assert.equal(await runCommand(['ids', 'check', '--base', 'origin/main'], deps), 0);
  assert.ok(shown(exec).includes('origin/main:content/species.json'));
});

test('ids check on a base that does not resolve exits 1 and says so', async (t) => {
  const { root, deps, exec, out, err } = setup(t);
  seed(root);
  exec.codes.set('rev-parse', { code: 128, out: '' });

  assert.equal(await runCommand(['ids', 'check', '--base', 'no-such-ref'], deps), 1);

  assert.deepEqual(err, ['base no-such-ref does not resolve to a commit']);
  assert.deepEqual(out, []);
  // The check stops before the read, so nothing asked that ref for a file.
  assert.deepEqual(shown(exec), []);
});

test('build on a base that does not resolve writes nothing and uploads nothing', async (t) => {
  const { root, deps, exec, storage, err } = setup(t);
  seed(root);
  exec.codes.set('rev-parse', { code: 128, out: '' });

  assert.equal(await runCommand(['build', 'demo', '--base', 'no-such-ref'], deps), 1);

  assert.deepEqual(err, ['base no-such-ref does not resolve to a commit']);
  assert.deepEqual(storage.puts, []);
  assert.equal(exists(root, 'content/species.json'), false);
  assert.equal(exists(root, 'content/images/manifest.json'), false);
  assert.equal(called(exec, 'git', 'commit'), undefined);
});

test('build --base reads the published content from that ref', async (t) => {
  const { root, deps, exec, err } = setup(t);
  seed(root);
  fakeGitShow(exec, 'origin/main', { species: {} });

  assert.equal(await runCommand(['build', 'demo', '--base', 'origin/main'], deps), 0, err.join(' | '));

  assert.ok(shown(exec).includes('origin/main:content/species.json'));
  assert.equal(
    shown(exec).some((arg) => arg.startsWith('main:')),
    false,
  );
});

test('build stops when git show fails for a reason other than a missing path', async (t) => {
  const { root, deps, exec, storage, err } = setup(t);
  seed(root);
  exec.codes.set('show', { code: 1, out: 'spawnSync git ENOBUFS' });

  assert.equal(await runCommand(['build', 'demo'], deps), 1);

  assert.match(err.join('\n'), /git show main:content\/species\.json failed with code 1: spawnSync git ENOBUFS/);
  assert.equal(exists(root, 'content/species.json'), false);
  assert.deepEqual(storage.puts, []);
  assert.equal(called(exec, 'git', 'commit'), undefined);
});

test('ids check exits 1 when git show names a bad ref', async (t) => {
  const { root, deps, exec, err } = setup(t);
  seed(root);
  exec.codes.set('show', { code: 128, out: "fatal: invalid object name 'main'." });

  assert.equal(await runCommand(['ids', 'check'], deps), 1);

  assert.match(err.join('\n'), /invalid object name 'main'/);
});

test('deferredStorage queues, answers head, drops a removed put, and flushes in order', async (t) => {
  void t;
  const inner = memoryStorage();
  const deferred = deferredStorage(inner);

  await deferred.put('img/one.jpg', new Uint8Array([1]), 'image/jpeg');
  await deferred.put('img/two.jpg', new Uint8Array([2]), 'image/jpeg');
  await deferred.put('img/three.jpg', new Uint8Array([3]), 'image/jpeg');

  assert.deepEqual(deferred.pending, ['img/one.jpg', 'img/two.jpg', 'img/three.jpg']);
  assert.deepEqual(inner.puts, []);
  assert.equal(await deferred.head('img/one.jpg'), true);
  assert.equal(await deferred.head('img/four.jpg'), false);

  // A remove inside the same build drops the queued put, so the flush never revives it.
  await deferred.remove('img/three.jpg');
  assert.deepEqual(deferred.pending, ['img/one.jpg', 'img/two.jpg']);
  assert.equal(await deferred.head('img/three.jpg'), false);

  await deferred.flush();

  assert.deepEqual(
    inner.puts.map((put: { key: string }) => put.key),
    ['img/one.jpg', 'img/two.jpg'],
  );
  assert.deepEqual([...inner.objects.get('img/two.jpg')!], [2]);
  assert.deepEqual(deferred.pending, []);

  await deferred.flush();
  assert.equal(inner.puts.length, 2);
});

test('build.json counts a retried candidate once, by its last row', async (t) => {
  const { root, deps, err } = setup(t);
  // photos fetch appends a second row for an id when a failed download later works.
  const failed: Candidate = { ...BLUR, local: null, fetch_error: 'status 404' };
  seed(root, { candidates: [failed, ...CANDIDATES, BLUR] });

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));

  assert.deepEqual(buildOf(root).counts.candidates_by_source, { commons: 1, inat: 2, plants: 1 });
});

// A differential test: the second build of a run with no new rows must not
// change the published content. A byte that moves (an order, a date, a field)
// would show in every content diff and could hide a real change. The first
// build is then published (main holds it), and the second build runs a day
// later, so a date that a rebuild stamps again shows here.
async function buildTwice(t: TestContext, options: SeedOptions = {}): Promise<{ first: string[]; second: string[] }> {
  const { root, deps, exec, err } = setup(t);
  seed(root, options);
  const files = ['content/species.json', 'content/images/manifest.json'];

  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));
  const first = files.map((file) => readText(root, file));

  fakeGitShow(exec, 'main', { species: speciesOf(root), manifest: manifestOf(root) });
  deps.now = () => new Date(Date.parse(NOW) + 86400000);
  assert.equal(await runCommand(['build', 'demo'], deps), 0, err.join(' | '));
  return { first, second: files.map((file) => readText(root, file)) };
}

test('a second build with no new rows writes species.json and the manifest byte for byte the same', async (t) => {
  const { first, second } = await buildTwice(t);
  assert.deepEqual(second, first);
});

test('a rebuild a day after publishing keeps the date a species was retired on', async (t) => {
  const { first, second } = await buildTwice(t, {
    manifest: [
      row({
        hash: HASH_B,
        target: 'QUGA',
        channel: 'leaf',
        retired: true,
        retired_reason: 'takedown request',
        retired_at: '2026-09-01',
      }),
    ],
    verdicts: [verdict(MYSTERY.id, 'escalate', { case: 'quality', note: 'Blurred.' })],
  });
  assert.match(first[0], /"retired_at": "2026-09-22"/);
  assert.deepEqual(second, first);
});
