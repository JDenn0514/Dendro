// Small helpers that the CLI commands share: paths, flags, JSON files, and the run commit.
// commands.ts and intake_commands.ts import them, so neither imports the other's code.
import fs from 'node:fs';
import path from 'node:path';

import type { Candidate } from './candidates.ts';
import type { CliDeps } from './commands.ts';
import type { ManifestRow } from './manifest.ts';
import { gitCommitPaths, readJsonFile, requireRunBranch, runPaths } from './run.ts';
import type { SpeciesRecord } from './species.ts';
import type { Verdict } from './verdicts.ts';

export const MANIFEST_NAME = path.join('images', 'manifest.json');
export const DEFAULT_BASE = 'main';

export function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

export function relative(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/');
}

export function positional(rest: string[], usage: string): string {
  const value = rest[0];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`usage: node pipeline/cli.ts ${usage}`);
  }
  return value;
}

export function isoNow(deps: CliDeps): string {
  return deps.now().toISOString().replace(/\.\d+Z$/, 'Z');
}

export function localBytes(root: string, candidate: Candidate): Uint8Array | null {
  if (candidate.local === null) return null;
  const file = path.join(root, candidate.local);
  if (!fs.existsSync(file)) return null;
  return fs.readFileSync(file);
}

/**
 * Commits the paths a run writes, only on the run's branch. `photos fetch` can run for an
 * hour, so the branch is read again here. A path that is not on disk is left out, because
 * git fails on a pathspec that matches nothing.
 */
export function commitRun(deps: CliDeps, name: string, message: string): void {
  requireRunBranch(deps.exec, name);
  const paths = runPaths(name).filter((one) => fs.existsSync(path.join(deps.root, ...one.split('/'))));
  gitCommitPaths(deps.exec, message, paths);
}

/**
 * `readPublished` reads four absent files as a first run. `gitShowOf` gives null only when
 * git says the ref does not hold a path, and it throws on a bad ref. A ref that does not
 * resolve still gets its own line here, before any read. Prints the line and returns false
 * when the ref is not a commit.
 */
export function baseResolved(deps: CliDeps, base: string): boolean {
  const result = deps.exec('git', ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]);
  if (result.code === 0) return true;
  console.error(`base ${base} does not resolve to a commit`);
  return false;
}

/**
 * The ref that holds the published content. GitHub Actions checks out a pull request
 * without a local main, so the CI step of Task 18 passes --base origin/main.
 */
export function baseRef(flags: Record<string, string>): string {
  const value = flags.base;
  return value === undefined || value === 'true' ? DEFAULT_BASE : value;
}

/** A flag with a real value. `parseFlags` gives a bare flag the value `true`. */
export function flagValue(flags: Record<string, string>, key: string): string | null {
  const value = flags[key];
  return value === undefined || value === 'true' ? null : value;
}

export function readManifest(root: string): ManifestRow[] {
  return readJsonOr<ManifestRow[]>(contentFile(root, MANIFEST_NAME), []);
}

export function readSpecies(root: string): Record<string, SpeciesRecord> {
  return readJsonOr<Record<string, SpeciesRecord>>(contentFile(root, 'species.json'), {});
}

export function contentFile(root: string, name: string): string {
  return path.join(root, 'content', name);
}

export function readJsonOr<T>(file: string, fallback: T): T {
  if (!fs.existsSync(file)) return fallback;
  return readJsonFile(file) as T;
}

/** D16: every url the run gave up on reaches the reader. */
export function printFailures(deps: CliDeps): void {
  for (const failure of deps.http.failures) {
    console.error(`fetch failed: ${failure.status} ${failure.url}: ${failure.message}`);
  }
}

export function sortKeys<T>(table: Record<string, T>): Record<string, T> {
  const sorted: Record<string, T> = {};
  for (const key of Object.keys(table).sort()) sorted[key] = table[key];
  return sorted;
}

/** The last row for a candidate id wins, so an owner decision beats an agent verdict. */
export function lastVerdicts(verdicts: Verdict[]): Verdict[] {
  const last = new Map<string, Verdict>();
  for (const one of verdicts) last.set(one.candidate_id, one);
  return [...last.values()];
}
