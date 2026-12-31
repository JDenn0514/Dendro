import type { TestContext } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { validateContent } from '../../app/logic/content.js';
import type { Candidate } from '../lib/candidates.ts';
import type { CliDeps } from '../lib/commands.ts';
import type { Http } from '../lib/http.ts';
import type { Answer, AnswerRow, Answers, Job, Pass } from '../lib/intake.ts';
import type { LadderConfig } from '../lib/intake_ladder.ts';
import { writeJsonl } from '../lib/jsonl.ts';
import { newScope, runDir, writeRun } from '../lib/run.ts';
import { memoryStorage } from '../lib/storage.ts';
import { captureConsole, fakeExec } from './helpers.ts';
import { AT, FROZEN, REPO } from './intake_helpers.ts';

export const NAMES: Record<string, string> = {
  QUAL: 'Quercus alba',
  QURU: 'Quercus rubra',
  PLRA: 'Platanus racemosa',
  QULA: 'Quercus laceyi',
  QUAU: 'Quercus austrina',
};

export const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);

/** A root with one intake run named demo, and every original in the cache. */
export function setupIntake(t: TestContext, species: string[], candidates: Candidate[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dendro-intake-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const file of ['pipeline/intake/frozen.json', ...Object.keys(FROZEN.sha256)]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(path.join(REPO, file), path.join(root, file));
  }
  fs.mkdirSync(path.join(root, 'pipeline', 'data'), { recursive: true });
  const ids = Object.fromEntries(Object.entries(NAMES).map(([symbol, scientific], id) => [symbol, { id, scientific }]));
  fs.writeFileSync(path.join(root, 'pipeline', 'data', 'plants_ids.json'), JSON.stringify(ids));

  setLadder(root, {});
  const { out, err } = captureConsole(t);
  const exec = fakeExec();
  const fetched: string[] = [];
  const http: Http = {
    failures: [],
    async getText() { throw new Error('no text in this test'); },
    async postJson() { throw new Error('no post in this test'); },
    async getBytes(url: string) {
      fetched.push(url);
      return { ok: true, status: 200, bytes: JPEG, error: null, fromCache: false };
    },
  };
  const projectsDir = path.join(root, 'home', 'projects');
  const deps: CliDeps = {
    root,
    exec,
    http,
    storage: memoryStorage(),
    resize: async (bytes) => bytes,
    chroma: async () => 100,
    compose: async (_tiles, file) => fs.writeFileSync(file, 'sheet'),
    projectsDir,
    validate: validateContent,
    cdnBase: 'https://images.dendro.test/',
    now: () => new Date(AT),
  };
  const scope = newScope('demo', { bucket: 'simple_lobed', channels: 'leaf,bark,fruit' }, AT);
  scope.species = species;
  writeRun(root, scope);
  const dir = runDir(root, 'demo');
  // The fake download gives the same bytes each time, so the rows carry no hash to check it by.
  writeJsonl(path.join(dir, 'candidates.jsonl'), candidates.map((one) => ({ ...one, file_hash: null })));
  return { root, dir, deps, exec, out, err, fetched, projectsDir, outDir: path.join(root, 'out') };
}

/** The committed ladder.json, with the owner's values of a test. */
export function setLadder(root: string, over: Partial<LadderConfig>): void {
  const file = path.join('pipeline', 'intake', 'ladder.json');
  const config = JSON.parse(fs.readFileSync(path.join(REPO, file), 'utf8')) as LadderConfig;
  fs.writeFileSync(path.join(root, file), JSON.stringify({ ...config, ...over }));
}

export type Harness = ReturnType<typeof setupIntake>;

/** Writes the answers of a pass as `intake collect` stores them. */
export function writeAnswers(h: Harness, reject: Answers, judge: Answers): void {
  const codes = Object.keys(reject).map((id, i) => [id, `c${String(i + 1).padStart(4, '0')}`]);
  fs.mkdirSync(path.join(h.dir, 'intake'), { recursive: true });
  fs.writeFileSync(path.join(h.dir, 'intake', 'codes.json'), JSON.stringify(Object.fromEntries(codes)));
  const rows = (pass: 'reject' | 'judge', answers: Answers): AnswerRow[] =>
    Object.entries(answers).map(([id, one]) => ({
      candidate_id: id,
      pass,
      model: FROZEN.models[pass],
      effort: FROZEN.effort,
      brief_sha256: FROZEN.sha256['pipeline/intake/judge-V1.md'],
      schema_sha256: FROZEN.sha256['pipeline/intake/schemas.mjs'],
      job: `${pass}:x:b01`,
      wf_run: 'wf_0',
      answers: one,
      at: AT,
    }));
  writeJsonl(path.join(h.dir, 'intake', 'answers.jsonl'), [...rows('reject', reject), ...rows('judge', judge)]);
}

export interface FakeAgent {
  model?: string;
  tools?: string[];
  /** Changes the result that the agent gives. */
  result?: (result: Record<string, unknown>) => unknown;
}

export function jobsIn(h: Harness, pass: Pass): Job[] {
  return JSON.parse(fs.readFileSync(path.join(h.outDir, `demo-${pass}.jobs.json`), 'utf8')) as Job[];
}

/**
 * Plays the workflow of the last `intake jobs`: writes the run record and one transcript for each
 * job, as Claude Code does. `agents` changes one agent, by job label. Null leaves the job out.
 */
export function playWorkflow(
  h: Harness,
  pass: Pass,
  runId: string,
  answerOf: (candidateId: string) => Answer,
  agents: Record<string, FakeAgent | null> = {},
): void {
  const session = path.join(h.projectsDir, '-repo', 'session-1');
  const transcripts = path.join(session, 'subagents', 'workflows', runId);
  fs.mkdirSync(transcripts, { recursive: true });
  const jobs = jobsIn(h, pass).filter((job) => agents[job.label] !== null);
  const result = jobs.map((job, i) => {
    const fake = agents[job.label] ?? {};
    const model = fake.model ?? job.model;
    const line = (second: number, id: string, output: number, tool: string) => ({
      type: 'assistant',
      timestamp: `2026-12-01T10:00:0${second}.000Z`,
      message: {
        id,
        model,
        usage: { input_tokens: 1000, output_tokens: output, cache_read_input_tokens: 10000,
          cache_creation_input_tokens: 2000 },
        content: [{ type: 'tool_use', name: tool }],
      },
    });
    const tools = fake.tools ?? ['Read', 'StructuredOutput'];
    // Two lines of the first message: the one with the most output counts.
    const lines = [line(0, 'm0', 1, tools[0]), ...tools.map((tool, n) => line(n + 1, `m${n}`, 500, tool))];
    writeJsonl(path.join(transcripts, `agent-a${i}.jsonl`), lines);
    const plain = job.pass === 'rank'
      ? { orders: job.groups, unread: [], note: '' }
      : { results: Object.entries(job.codes).map(([key, id]) => ({ key, ...answerOf(id) })) };
    return { label: job.label, result: fake.result === undefined ? plain : fake.result(plain) };
  });
  const progress = jobs.map((job, i) => ({
    type: 'workflow_agent', label: job.label, agentId: `a${i}`, model: agents[job.label]?.model ?? job.model,
  }));
  fs.mkdirSync(path.join(session, 'workflows'), { recursive: true });
  fs.writeFileSync(
    path.join(session, 'workflows', `${runId}.json`),
    JSON.stringify({ runId, workflowProgress: progress, result }),
  );
}
