import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { handleAssetsRoutes } from './routes/assets.ts';
import type { PetRouteDeps } from './routes/types.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const video = (file: string) => ({ kind: 'file', contentType: 'video/webm', file });

async function fixture(t: TestContext, id = 'maixiaowen') {
  const dir = await mkdtemp(join(tmpdir(), 'pet-playback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const petConfigDir = join(dir, 'local');
  const assets = join(dir, 'assets');
  const playback = join(assets, 'pet-playback');
  const folder = id + '-animation';
  const name = '点 一下.webm';
  const userFile = join(petConfigDir, folder, name);
  const updatedFile = join(playback, folder, name);
  const index = join(playback, 'index.json');
  const deps = { petConfigDir, configPaths: { defaultFile: join(assets, 'config.jsonc') } } as PetRouteDeps;
  await mkdir(join(petConfigDir, folder), { recursive: true });
  await mkdir(join(playback, folder), { recursive: true });
  await writeFile(userFile, 'old');
  const clip = { sourceBytes: 3, sourceSha256: hash('old'), playbackSha256: hash('improved') };
  await writeFile(index, JSON.stringify({ [folder + '/' + name]: clip }));
  const query = async (filename = name) => {
    const rest = 'thumb/' + id + '/' + filename;
    return handleAssetsRoutes(deps, { rest, url: new URL('http://localhost/' + rest + '?rev=7'), method: 'GET' });
  };
  return { userFile, updatedFile, index, query };
}

for (const id of ['maixiaowen', 'yellow-chick', 'dalmatian', 'optional']) {
  test('only upgrade unmodified bundled videos in place at playback: ' + id, async (t) => {
    const { userFile, updatedFile, query } = await fixture(t, id);
    assert.deepEqual(await query(), video(userFile));
    await writeFile(updatedFile, 'improved');
    const expected = id === 'optional' ? userFile : updatedFile;
    assert.deepEqual(await query(), video(expected));
    assert.deepEqual(await query('点 一下.mov'), video(expected));
    assert.equal(await readFile(userFile, 'utf8'), 'old');
    await writeFile(userFile, 'own');
    assert.deepEqual(await query(), video(userFile));
    await writeFile(userFile, 'different size');
    assert.deepEqual(await query(), video(userFile));
    await writeFile(userFile, 'old');
    await writeFile(updatedFile, 'bad-data');
    assert.deepEqual(await query(), video(userFile));
    await writeFile(updatedFile, 'improved');
    await rm(userFile);
    assert.equal((await query())?.kind, 'text');
  });
}

test('concurrent and repeated requests read each unchanged file once and skip oversized custom clips', async (t) => {
  const { userFile, updatedFile, index, query } = await fixture(t);
  await writeFile(updatedFile, 'improved');
  await delay(50); // Exercise persistent reuse after the filesystem's write tick.
  const reads = t.mock.method(fs, 'readFile');
  const batch = await Promise.all(Array.from({ length: 12 }, () => query()));
  for (const response of batch) assert.deepEqual(response, video(updatedFile));
  assert.deepEqual(await query('点 一下.mov'), video(updatedFile));
  await writeFile(userFile, 'different size');
  assert.deepEqual(await query(), video(userFile));
  assert.deepEqual(
    reads.mock.calls.map(({ arguments: [file] }) => file),
    [index, userFile, updatedFile],
  );
});

test('preserving size and mtime cannot hide a custom source or a replaced playback clip', async (t) => {
  const { userFile, updatedFile, query } = await fixture(t);
  const time = new Date('2025-01-01T00:00:00Z');
  await writeFile(updatedFile, 'improved');
  await utimes(userFile, time, time);
  await utimes(updatedFile, time, time);
  await delay(50);
  assert.deepEqual(await query(), video(updatedFile));
  await writeFile(userFile, 'own');
  await utimes(userFile, time, time);
  assert.deepEqual(await query(), video(userFile));
  assert.equal(await readFile(userFile, 'utf8'), 'own');
  await writeFile(userFile, 'old');
  assert.deepEqual(await query(), video(updatedFile));
  const replacement = updatedFile + '.tmp';
  await writeFile(replacement, 'bad-data');
  await utimes(replacement, time, time);
  await rename(replacement, updatedFile);
  assert.deepEqual(await query(), video(userFile));
  await writeFile(updatedFile, 'improved');
  assert.deepEqual(await query(), video(updatedFile));
});

test('two writes within the same filesystem timestamp cannot share a settled digest', async (t) => {
  const { userFile, updatedFile, query } = await fixture(t);
  await writeFile(updatedFile, 'improved');
  const stat = fs.stat;
  const stamp = await stat(userFile, { bigint: true });
  t.mock.method(Date, 'now', () => Number(stamp.ctimeMs) + 1);
  t.mock.method(fs, 'stat', (file: string, options: { bigint: true }) =>
    file === userFile ? Promise.resolve(stamp) : stat(file, options),
  );
  assert.deepEqual(await query(), video(updatedFile));
  await writeFile(userFile, 'own');
  assert.deepEqual(await query(), video(userFile));
  await writeFile(userFile, 'old');
  assert.deepEqual(await query(), video(updatedFile));
});

test('transient index failures are retried and changing the index invalidates its old entries', async (t) => {
  const { userFile, updatedFile, index, query } = await fixture(t);
  await writeFile(updatedFile, 'improved');
  const original = await readFile(index, 'utf8');
  t.mock.method(fs, 'readFile').mock.mockImplementationOnce(async () => {
    throw new Error('temporarily unavailable');
  });
  assert.deepEqual(await query(), video(userFile));
  assert.deepEqual(await query(), video(updatedFile));
  await writeFile(index, '{');
  assert.deepEqual(await query(), video(userFile));
  await writeFile(index, original.replace(hash('old'), hash('new')));
  assert.deepEqual(await query(), video(userFile));
  await writeFile(index, original);
  assert.deepEqual(await query(), video(updatedFile));
});

test('a source replaced during verification falls back to the local file and can recover', async (t) => {
  const { userFile, updatedFile, query } = await fixture(t);
  await writeFile(updatedFile, 'improved');
  let changed = false;
  t.mock.method(fs, 'readFile', async (file: string, encoding?: 'utf8') => {
    const bytes = await readFile(file, encoding ?? null);
    if (!changed && file === userFile) {
      changed = true;
      await writeFile(file, 'own');
      await utimes(file, 1, 1);
    }
    return bytes;
  });
  assert.deepEqual(await query(), video(userFile));
  assert.equal(changed, true);
  assert.deepEqual(await query(), video(userFile));
  await writeFile(userFile, 'old');
  assert.deepEqual(await query(), video(updatedFile));
});
