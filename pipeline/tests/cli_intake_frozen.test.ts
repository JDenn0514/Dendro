import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runCommand, type CliDeps } from '../lib/commands.ts';
import { sha256Hex } from '../lib/hash.ts';
import type { Exec } from '../lib/run.ts';
import { captureConsole } from './helpers.ts';

const RECORD = 'pipeline/intake/frozen.json';
const RULE = 'app/logic/step.js';
const BRIEF = 'pipeline/intake/judge-V1.md';

/** A git repo in a temporary folder, with one commit on main. `record: false` leaves out frozen.json. */
function repo(t: TestContext, record = true): { root: string; deps: CliDeps } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dendro-frozen-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const exec: Exec = (command, args) => {
    const result = spawnSync(command, args, { cwd: root, encoding: 'utf8' });
    return { code: result.status ?? 1, out: `${result.stdout}${result.stderr}`.trim() };
  };
  write(root, RULE, 'export const rule = 1;\n');
  write(root, BRIEF, '# Brief\n');
  if (record) writeRecord(root);
  for (const args of [
    ['init', '-q', '-b', 'main'],
    ['config', 'user.name', 'test'],
    ['config', 'user.email', 'test@example.com'],
    ['config', 'commit.gpgsign', 'false'],
    ['config', 'core.autocrlf', 'false'],
    ['add', '-A'],
    ['commit', '-q', '-m', 'base'],
  ]) {
    const result = exec('git', args);
    assert.equal(result.code, 0, result.out);
  }
  // `intake frozen` reads only root and exec.
  return { root, deps: { root, exec } as CliDeps };
}

function write(root: string, file: string, text: string): void {
  const full = path.join(root, ...file.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
}

function writeRecord(root: string): void {
  const sha256 = Object.fromEntries(
    [RULE, BRIEF].map((file) => [file, sha256Hex(fs.readFileSync(path.join(root, file)))]),
  );
  write(root, RECORD, `${JSON.stringify({ sha256 }, null, 2)}\n`);
}

const check = (deps: CliDeps): Promise<number> =>
  runCommand(['intake', 'frozen', '--base', 'main'], deps);

test('intake frozen passes when the base has no record', async (t) => {
  const { root, deps } = repo(t, false);
  writeRecord(root);
  captureConsole(t);
  assert.equal(await check(deps), 0);
});

test('intake frozen passes when nothing changed, and with a new file that is not in the map', async (t) => {
  const { root, deps } = repo(t);
  captureConsole(t);
  assert.equal(await check(deps), 0);
  write(root, 'pipeline/intake/ladder.json', '{}\n');
  assert.equal(await check(deps), 0);
});

test('intake frozen fails on a one-byte change and names the file', async (t) => {
  const { root, deps } = repo(t);
  write(root, BRIEF, '# Brief \n');
  const { err } = captureConsole(t);
  assert.equal(await check(deps), 1);
  assert.match(err[0], /pipeline\/intake\/judge-V1\.md/);
  assert.ok(!err.some((line) => line.startsWith(RULE)));
});

test('intake frozen fails when a frozen file and its hash change together, and names both', async (t) => {
  const { root, deps } = repo(t);
  write(root, RULE, 'export const rule = 2;\n');
  writeRecord(root);
  const { err } = captureConsole(t);
  assert.equal(await check(deps), 1);
  assert.ok(err.some((line) => line.startsWith(RULE)));
  assert.ok(err.some((line) => line.startsWith(RECORD)));
});

test('intake frozen fails when only the last newline of the record goes', async (t) => {
  const { root, deps } = repo(t);
  const text = fs.readFileSync(path.join(root, RECORD), 'utf8');
  write(root, RECORD, text.trimEnd());
  const { err } = captureConsole(t);
  assert.equal(await check(deps), 1);
  assert.ok(err.some((line) => line.startsWith(RECORD)));
});

test('intake frozen fails when a frozen file is deleted', async (t) => {
  const { root, deps } = repo(t);
  fs.rmSync(path.join(root, RULE));
  const { err } = captureConsole(t);
  assert.equal(await check(deps), 1);
  assert.match(err[0], /app\/logic\/step\.js .*missing/);
});

test('intake frozen fails on a base that does not resolve', async (t) => {
  const { deps } = repo(t);
  captureConsole(t);
  assert.equal(await runCommand(['intake', 'frozen', '--base', 'nope'], deps), 1);
});
