// Reads the records of an intake workflow run: the answers, and what each agent did and cost. The
// record and the transcripts are under $HOME/.claude/projects/ and go away with the container, so
// `intake collect` runs in the session of the workflow. Ported from the intake eval
// (evals/2026-10-14-intake-eval/lib/journal.mjs, tokens.mjs, coverage.mjs, and collect.mjs).
import fs from 'node:fs';
import path from 'node:path';

import type { Job } from './intake.ts';
import { asArray, asNumber, asRecord, asString } from './json_fields.ts';
import { readJsonl } from './jsonl.ts';
import { readJsonFile } from './run.ts';

type Entry = Record<string, unknown>;

/** An agent of an intake pass uses these two tools and no other (choice 15). */
export const ALLOWED_TOOLS = ['Read', 'StructuredOutput'];

/**
 * The run record `<run id>.json`, in a session folder under `projectsDir`. It looks three levels
 * down, and not in the subagents folders, which hold the transcripts.
 */
export function findRecord(projectsDir: string, runId: string): string {
  const wanted = `${runId}.json`;
  const walk = (dir: string, depth: number): string | null => {
    if (depth > 3 || !fs.existsSync(dir)) return null;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    if (depth > 0 && entries.some((one) => one.isFile() && one.name === wanted)) {
      return path.join(dir, wanted);
    }
    for (const one of entries) {
      if (!one.isDirectory() || one.name === 'subagents') continue;
      const found = walk(path.join(dir, one.name), depth + 1);
      if (found !== null) return found;
    }
    return null;
  };
  const file = walk(projectsDir, 0);
  if (file === null) {
    throw new Error(`no run record ${wanted} under ${projectsDir}. Collect in the session that ran the workflow.`);
  }
  return file;
}

/**
 * The agents with a `failed` line in the journal of a run, once each. The run record does not list
 * a failed attempt, but its tokens cost money.
 */
export function failedAgents(entries: Entry[]): { agentId: string; label: string | null }[] {
  const labelOf = new Map<string, string | null>();
  const failed = new Set<string>();
  for (const one of entries) {
    const id = asString(one.agentId);
    if (id === null) continue;
    if (one.type === 'started') labelOf.set(id, asString(one.label));
    if (one.type === 'failed') failed.add(id);
  }
  return [...failed].map((agentId) => ({ agentId, label: labelOf.get(agentId) ?? null }));
}

/** The seconds from the first to the last timestamp of a transcript, or null when it has none. */
export function secondsOf(entries: Entry[]): number | null {
  const times = entries.map((one) => asString(one.timestamp)).filter((one) => one !== null).sort();
  if (times.length === 0) return null;
  return (Date.parse(times[times.length - 1]) - Date.parse(times[0])) / 1000;
}

interface Rate {
  /** The card holds for a prompt of at most this many tokens. */
  upTo: number;
  input: number;
  output: number;
  cw5m: number;
  cw1h: number;
  cread: number;
}

/** USD per 1M tokens, the rates of the eval (2026-10-06). Haiku 5.5 has two cards, by prompt length. */
export const RATES: Record<string, Rate[]> = {
  'claude-opus-5-5': [{ upTo: Infinity, input: 4, output: 20, cw5m: 5, cw1h: 8, cread: 0.2 }],
  'claude-sonnet-5-5': [{ upTo: Infinity, input: 2, output: 10, cw5m: 2.5, cw1h: 4, cread: 0.2 }],
  'claude-haiku-5-5': [
    { upTo: 100000, input: 0.1, output: 0.5, cw5m: 0.125, cw1h: 0.2, cread: 0.01 },
    { upTo: Infinity, input: 0.5, output: 2.5, cw5m: 0.625, cw1h: 1, cread: 0.05 },
  ],
};

export interface Usage {
  models: string[];
  input: number;
  output: number;
  cache_write: number;
  cache_read: number;
  usd: number;
  /** Messages of a model that RATES does not name. */
  unpriced: number;
}

/**
 * The tokens and the USD of a transcript. One API message is split over several lines with the
 * same id, so the line with the most output counts, and the others do not.
 */
export function usageOf(entries: Entry[]): Usage {
  const byId = new Map<string, { model: string; usage: Entry }>();
  const output = (usage: Entry): number => asNumber(usage.output_tokens) ?? 0;
  for (const one of entries) {
    const message = one.type === 'assistant' ? asRecord(one.message) : null;
    const usage = asRecord(message?.usage);
    if (message === null || usage === null || message.model === '<synthetic>') continue;
    const id = String(message.id);
    const before = byId.get(id);
    if (before === undefined || output(usage) >= output(before.usage)) {
      byId.set(id, { model: String(message.model), usage });
    }
  }
  const sum: Usage = { models: [], input: 0, output: 0, cache_write: 0, cache_read: 0, usd: 0, unpriced: 0 };
  for (const { model, usage } of byId.values()) {
    const split = asRecord(usage.cache_creation);
    const written = asNumber(usage.cache_creation_input_tokens) ?? 0;
    const cw5m = split === null ? written : asNumber(split.ephemeral_5m_input_tokens) ?? 0;
    const cw1h = split === null ? 0 : asNumber(split.ephemeral_1h_input_tokens) ?? 0;
    const input = asNumber(usage.input_tokens) ?? 0;
    const cread = asNumber(usage.cache_read_input_tokens) ?? 0;
    const out = output(usage);
    if (!sum.models.includes(model)) sum.models.push(model);
    sum.input += input;
    sum.output += out;
    sum.cache_write += cw5m + cw1h;
    sum.cache_read += cread;
    const rate = RATES[model]?.find((one) => input + cw5m + cw1h + cread <= one.upTo);
    if (rate === undefined) {
      sum.unpriced += 1;
      continue;
    }
    sum.usd += (input * rate.input + out * rate.output + cw5m * rate.cw5m + cw1h * rate.cw1h
      + cread * rate.cread) / 1e6;
  }
  return sum;
}

/** The names of the tools that the agent called, once each. */
export function toolsOf(entries: Entry[]): string[] {
  const names = new Set<string>();
  for (const one of entries) {
    if (one.type !== 'assistant') continue;
    for (const block of asArray(asRecord(one.message)?.content) ?? []) {
      const call = asRecord(block);
      if (call?.type === 'tool_use') names.add(String(call.name));
    }
  }
  return [...names];
}

/**
 * What is wrong with the result of a job, or an empty list. Each photo of the job comes back once,
 * and no other does. A ranked photo stays in its group. A ranker can name a photo in `unread`. A
 * judge that could not open a photo gives no answer for it: the CLI made each copy, so the fault
 * is not the photo's.
 */
export function resultProblems(job: Job, result: unknown): string[] {
  const body = asRecord(result);
  if (body === null) return ['no result'];
  const problems: string[] = [];
  const got: string[] = [];
  if (job.pass === 'rank') {
    const groupOf = new Map(
      Object.entries(job.groups ?? {}).flatMap(([group, codes]) => codes.map((code) => [code, group])),
    );
    got.push(...(asArray(body.unread) ?? []).map(String));
    for (const [group, codes] of Object.entries(asRecord(body.orders) ?? {})) {
      for (const code of (asArray(codes) ?? []).map(String)) {
        got.push(code);
        const own = groupOf.get(code);
        if (own !== undefined && own !== group) problems.push(`${code} is in group ${group}, not in ${own}`);
      }
    }
  } else {
    for (const item of asArray(body.results) ?? []) {
      const answer = asRecord(item);
      const code = String(answer?.key);
      got.push(code);
      if ((asArray(answer?.reject) ?? []).includes('unread')) problems.push(`${code} was not read`);
    }
  }
  const count = new Map<string, number>();
  for (const code of got) count.set(code, (count.get(code) ?? 0) + 1);
  for (const code of Object.keys(job.codes)) {
    const n = count.get(code) ?? 0;
    if (n === 0) problems.push(`${code} is left out`);
    if (n > 1) problems.push(`${code} came back ${n} times`);
  }
  for (const code of count.keys()) if (job.codes[code] === undefined) problems.push(`unknown photo ${code}`);
  return problems;
}

/** One agent of a run, for one job. */
export interface Attempt {
  job: Job;
  runId: string;
  agentId: string;
  usage: Usage;
  seconds: number | null;
  /** The result, or null on a void attempt. */
  result: Record<string, unknown> | null;
  /** Why the attempt is void, or null. */
  reason: string | null;
}

/** Every attempt that a run record holds for the jobs, and the labels that no job has. */
export function readAttempts(recordFile: string, jobs: Job[]): { attempts: Attempt[]; unknown: string[] } {
  const record = asRecord(readJsonFile(recordFile));
  const runId = asString(record?.runId);
  if (record === null || runId === null) throw new Error(`${recordFile} is not a workflow run record.`);
  const transcripts = path.join(path.dirname(path.dirname(recordFile)), 'subagents', 'workflows', runId);
  const failed = failedAgents(readJsonl<Entry>(path.join(transcripts, 'journal.jsonl')));
  const failedIds = new Set(failed.map((one) => one.agentId));
  const progress = Object.values(asRecord(record.workflowProgress) ?? asArray(record.workflowProgress) ?? {})
    .map(asRecord)
    .filter((one) => one !== null && one.type === 'workflow_agent') as Entry[];
  const results = new Map(
    (asArray(record.result) ?? []).map(asRecord).map((one) => [String(one?.label), one?.result]),
  );

  const attempts: Attempt[] = [];
  const known = new Set(jobs.map((job) => job.label));
  for (const job of jobs) {
    const own = progress.filter((one) => one.label === job.label);
    const ids = [...new Set([
      ...failed.filter((one) => one.label === job.label).map((one) => one.agentId),
      ...own.map((one) => String(one.agentId)),
    ])];
    // The workflow starts a new agent for one that failed, so the last good agent gave the result.
    const good = ids.filter((id) => !failedIds.has(id)).at(-1);
    for (const agentId of ids) {
      const file = path.join(transcripts, `agent-${agentId}.jsonl`);
      const entries = fs.existsSync(file) ? readJsonl<Entry>(file) : null;
      const usage = usageOf(entries ?? []);
      const said = own.filter((one) => String(one.agentId) === agentId).map((one) => asString(one.model));
      const result = results.get(job.label);
      const reason = agentId !== good
        ? 'the agent failed'
        : faultOf(job, entries, usage, said.filter((one) => one !== null), result);
      attempts.push({
        job,
        runId,
        agentId,
        usage,
        seconds: secondsOf(entries ?? []),
        result: reason === null ? asRecord(result) : null,
        reason,
      });
    }
  }
  const labels = [...new Set(progress.map((one) => String(one.label)))];
  return { attempts, unknown: labels.filter((label) => !known.has(label)) };
}

/** The checks of choice 15, in order. The first fault is the reason. */
function faultOf(
  job: Job,
  entries: Entry[] | null,
  usage: Usage,
  recorded: string[],
  result: unknown,
): string | null {
  if (entries === null) return 'no transcript';
  const wrong = [...new Set([...usage.models, ...recorded])].filter((model) => model !== job.model);
  if (wrong.length > 0) return `ran ${wrong.join(', ')}, not ${job.model}`;
  if (usage.models.length === 0) return 'the transcript names no model';
  const tools = toolsOf(entries).filter((name) => !ALLOWED_TOOLS.includes(name));
  if (tools.length > 0) return `used the tool ${tools.join(', ')}`;
  const problems = resultProblems(job, result);
  return problems.length > 0 ? problems.join('; ') : null;
}
