import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHttp, type Http } from '../lib/http.ts';
import { sha256Hex, type Resize } from '../lib/images.ts';
import {
  APP_PX,
  APP_QUALITY,
  appPath,
  contactSheets,
  looksLikeImage,
  makeCopies,
  sheetDir,
  type Tile,
} from '../lib/intake_images.ts';
import { photo } from './intake_helpers.ts';

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const HTML = new TextEncoder().encode('<!doctype html><title>Not found</title>');

function temp(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dendro-intake-images-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function httpOf(root: string, body: Uint8Array, status = 200): { http: Http; urls: string[] } {
  const urls: string[] = [];
  const fetchImpl = (async (url: string) => {
    urls.push(String(url));
    return new Response(status === 200 ? Buffer.from(body) : null, { status });
  }) as unknown as typeof fetch;
  return { http: createHttp({ cacheDir: path.join(root, 'pipeline', 'cache'), fetchImpl, sleep: async () => {} }), urls };
}

const calls: [number, number][] = [];
const resize: Resize = async (bytes, side, quality) => {
  calls.push([side, quality]);
  return bytes;
};

test('makeCopies writes the 440 px copy of a cached original under its code, once', async (t) => {
  const root = temp(t);
  const one = photo('QUAL', 1, { local: 'pipeline/cache/commons/a.jpg' });
  fs.mkdirSync(path.join(root, 'pipeline', 'cache', 'commons'), { recursive: true });
  fs.writeFileSync(path.join(root, 'pipeline', 'cache', 'commons', 'a.jpg'), JPEG);
  const { http, urls } = httpOf(root, JPEG);
  const input = { root, name: 'demo', photos: [one], codes: { [one.id]: 'c0001' }, http, resize };
  calls.length = 0;
  await makeCopies(input);
  await makeCopies(input);
  assert.deepEqual(calls, [[APP_PX, APP_QUALITY]]);
  assert.deepEqual(urls, []);
  assert.equal(appPath(root, 'demo', 'c0001'), path.join(root, 'pipeline', 'cache', 'intake', 'demo', 'app', 'c0001.jpg'));
  assert.ok(fs.existsSync(appPath(root, 'demo', 'c0001')));
});

test('makeCopies makes a copy again when its code now names another candidate', async (t) => {
  const root = temp(t);
  const [one, two] = [1, 2].map((i) => photo('QUAL', i, { local: `pipeline/cache/commons/${i}.jpg` }));
  fs.mkdirSync(path.join(root, 'pipeline', 'cache', 'commons'), { recursive: true });
  for (const row of [one, two]) fs.writeFileSync(path.join(root, row.local as string), row.id);
  const { http } = httpOf(root, JPEG);
  const copy = (row: typeof one) => makeCopies({ root, name: 'demo', photos: [row], codes: { [row.id]: 'c0001' }, http, resize });
  await copy(one);
  await copy(two);
  assert.equal(fs.readFileSync(appPath(root, 'demo', 'c0001'), 'utf8'), two.id);
});

test('a missing original is downloaded again and saved at its path', async (t) => {
  const root = temp(t);
  const local = 'pipeline/cache/commons/gone.jpg';
  const one = photo('QUAL', 1, { local, file_hash: sha256Hex(JPEG) });
  const { http, urls } = httpOf(root, JPEG);
  await makeCopies({ root, name: 'demo', photos: [one], codes: { [one.id]: 'c0001' }, http, resize });
  assert.deepEqual(urls, [one.file_url]);
  assert.deepEqual(new Uint8Array(fs.readFileSync(path.join(root, local))), JPEG);
});

for (const [what, body, status, wanted] of [
  ['an HTML page', HTML, 200, /no image came back.*upload\.example/],
  ['a failed download', JPEG, 404, /the download failed \(http 404\) from upload\.example/],
  ['a file that changed', JPEG, 200, /not the one that photos fetch saved.*upload\.example/],
] as const) {
  test(`${what} stops the command and names the candidate and the host`, async (t) => {
    const root = temp(t);
    const one = photo('QUAL', 1, { local: 'pipeline/cache/commons/gone.jpg', file_hash: 'other' });
    const { http } = httpOf(root, body, status);
    const run = makeCopies({ root, name: 'demo', photos: [one], codes: { [one.id]: 'c0001' }, http, resize });
    await assert.rejects(run, (error: Error) => {
      assert.match(error.message, wanted);
      assert.ok(error.message.includes(one.id));
      return true;
    });
    assert.ok(!fs.existsSync(appPath(root, 'demo', 'c0001')));
  });
}

test('a file that does not decode names the candidate', async (t) => {
  const root = temp(t);
  const one = photo('QUAL', 1, { file_hash: null });
  const { http } = httpOf(root, JPEG);
  const broken: Resize = async () => { throw new Error('bad marker'); };
  await assert.rejects(
    makeCopies({ root, name: 'demo', photos: [one], codes: { [one.id]: 'c0001' }, http, resize: broken }),
    new RegExp(`${one.id}: the image does not decode: bad marker`),
  );
});

test('a group of 11 photos makes 2 sheets with the right codes', async (t) => {
  const root = temp(t);
  const codes = Array.from({ length: 11 }, (_, i) => `c${String(i + 1).padStart(4, '0')}`);
  const drawn: { tiles: Tile[]; out: string }[] = [];
  const dir = sheetDir(root, 'demo', 'bark/plated-bark');
  assert.equal(path.basename(dir), 'bark.plated-bark');
  const sheets = await contactSheets(dir, { 1: codes, 3: ['c0099'] }, (code) => `/app/${code}.jpg`,
    async (tiles, out) => { drawn.push({ tiles, out }); });
  assert.deepEqual(sheets.map((one) => path.basename(one.file)), ['1-1.jpg', '1-2.jpg', '3-1.jpg']);
  assert.deepEqual(sheets.map((one) => one.codes), [codes.slice(0, 9), codes.slice(9), ['c0099']]);
  assert.deepEqual(drawn.map((one) => one.out), sheets.map((one) => one.file));
  assert.deepEqual(drawn[1].tiles, [
    { file: '/app/c0010.jpg', label: 'c0010' },
    { file: '/app/c0011.jpg', label: 'c0011' },
  ]);
});

test('looksLikeImage reads the first bytes', () => {
  assert.ok(looksLikeImage(JPEG));
  assert.ok(looksLikeImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47])));
  assert.ok(!looksLikeImage(HTML));
  assert.ok(!looksLikeImage(new Uint8Array()));
});
