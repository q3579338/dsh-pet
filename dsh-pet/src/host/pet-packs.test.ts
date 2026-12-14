import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { zipSync } from 'fflate';
import { downloadPetPack, installPetPack, petPackInstalled, type PetCatalog, type PetPack } from './pet-packs.ts';

function packData(extra: Record<string, Uint8Array> = {}) {
  const id = 'test-pet';
  const files = {
    [id + '-config.json']: Buffer.from(JSON.stringify({ pets: [{ id, name: '角色', display: 'none' }] })),
    [id + '-avatar.png']: Uint8Array.of(1),
    [id + '-character.png']: Uint8Array.of(2),
    [id + '-animation/待机.webm']: Uint8Array.of(3),
    ...extra,
  };
  const archive = zipSync(files);
  const pack: PetPack = {
    id,
    name: '角色',
    bundled: false,
    file: id + '-v1.zip',
    bytes: archive.length,
    sha256: createHash('sha256').update(archive).digest('hex'),
    mediaBytes: Object.values(files).reduce((sum, bytes) => sum + bytes.length, 0),
    files: Object.keys(files).length,
  };
  const catalog: PetCatalog = { version: 1, tag: 'pet-packs-v1', packs: [pack] };
  return { pack, catalog, archive };
}

function fixture(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), 'bigfish-pack-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const petDir = join(root, 'pet');
  mkdirSync(petDir);
  return { petDir, userFile: join(root, 'main-config.jsonc'), defaultFile: join(root, 'config.jsonc') };
}

test('下载选中的角色，安装后再次启用沿用原资料且不重复访问服务器', async (t) => {
  const paths = fixture(t);
  const { pack, catalog, archive } = packData();
  let downloads = 0;
  const fetcher = async () => {
    downloads++;
    return new Response(Buffer.from(archive));
  };
  assert.equal(petPackInstalled(paths, pack.id), false);
  await downloadPetPack(paths, catalog, pack, undefined, fetcher);
  assert.equal(petPackInstalled(paths, pack.id), true);
  assert.equal(readFileSync(join(paths.petDir, pack.id + '-animation/待机.webm'))[0], 3);
  const config = join(paths.petDir, pack.id + '-config.json');
  const alreadyEdited = JSON.stringify({ pets: [{ id: pack.id, name: '我的名字', display: 'desktop' }] });
  writeFileSync(config, alreadyEdited);
  await downloadPetPack(paths, catalog, pack, undefined, fetcher);
  assert.equal(downloads, 1);
  assert.equal(readFileSync(config, 'utf8'), alreadyEdited);
});

test('下载不完整、校验失败和包内其他角色素材均不会留下可加载的配置', async (t) => {
  const paths = fixture(t);
  const { pack, catalog, archive } = packData();
  await assert.rejects(
    downloadPetPack(paths, catalog, pack, undefined, async () => new Response(Buffer.from(archive.subarray(0, -1)))),
    /下载失败/,
  );
  const wrong = archive.slice();
  wrong[0] ^= 1;
  assert.throws(() => installPetPack(paths, pack, wrong), /校验失败/);
  const invalid = packData({ 'other-pet-config.json': Uint8Array.of(5) });
  assert.throws(() => installPetPack(paths, invalid.pack, invalid.archive), /不受支持/);
  assert.deepEqual(readdirSync(paths.petDir), []);
});

test('本机媒体文件同名时保留原文件，未完成安装不会出现于选择列表', (t) => {
  const paths = fixture(t);
  const { pack, archive } = packData();
  const existing = join(paths.petDir, pack.id + '-avatar.png');
  writeFileSync(existing, 'keep local avatar');
  assert.throws(() => installPetPack(paths, pack, archive), /同名角色文件/);
  assert.equal(readFileSync(existing, 'utf8'), 'keep local avatar');
  assert.deepEqual(readdirSync(paths.petDir), [pack.id + '-avatar.png']);
});

test('可选离线包按需安装，校验失败或取消后不写入也不请求网络', async (t) => {
  const paths = fixture(t);
  const { pack, catalog, archive } = packData();
  const dir = join(paths.petDir, '..', 'desktop');
  const target = join(dir, catalog.tag, pack.file);
  mkdirSync(join(dir, catalog.tag), { recursive: true });
  let network = 0;
  const fetcher = async () => {
    network++;
    return new Response(Buffer.from(archive));
  };
  writeFileSync(target, archive.subarray(0, -1));
  await assert.rejects(downloadPetPack(paths, catalog, pack, undefined, fetcher, dir), /大小不符/);
  const bad = archive.slice();
  bad[0] ^= 1;
  writeFileSync(target, bad);
  await assert.rejects(downloadPetPack(paths, catalog, pack, undefined, fetcher, dir), /校验失败/);
  writeFileSync(target, archive);
  await assert.rejects(downloadPetPack(paths, catalog, pack, AbortSignal.abort(), fetcher, dir), /已取消/);
  assert.deepEqual(readdirSync(paths.petDir), []);
  await downloadPetPack(paths, catalog, pack, undefined, fetcher, dir);
  assert.equal(petPackInstalled(paths, pack.id), true);
  assert.equal(network, 0);
});
