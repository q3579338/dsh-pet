import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PetRouteDeps } from '../types.ts';
import { saveConfigRoute } from './save.ts';

test('保存纯换装只通知目标宠物，混合设置、窗口未就绪与旧宿主仍会重建', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'outfit-change-'));
  const host = globalThis as { __dshPetUpdateOutfits?: (changes: unknown) => boolean };
  const original = host.__dshPetUpdateOutfits;
  t.after(async () => {
    if (original) host.__dshPetUpdateOutfits = original;
    else delete host.__dshPetUpdateOutfits;
    await rm(root, { recursive: true, force: true });
  });
  const petDir = join(root, 'pet');
  await mkdir(petDir);
  const userFile = join(root, 'main-config.jsonc');
  const defaultFile = fileURLToPath(new URL('../../../../assets/config.jsonc', import.meta.url));
  const pet = {
    id: 'main',
    name: 'Main',
    size: 330,
    display: 'desktop',
    balanceEnabled: true,
    position: { corner: 'bottom-right', marginX: 20, marginY: 20 },
  };
  const other = { ...pet, id: 'second' };
  await writeFile(userFile, JSON.stringify({ pets: [pet, other], custom: 42 }));
  let restarts = 0;
  const deps = {
    configPaths: { defaultFile, userFile, petDir },
    ctx: {},
    userConfigPath: userFile,
    requestRestart: async () => {
      restarts++;
    },
  } as unknown as PetRouteDeps;
  const save = async (outfit: string, size = 330) => {
    const body = JSON.stringify({ pets: [pet, { ...other, size, outfit }] });
    await saveConfigRoute(deps, { method: 'PUT', rest: 'config', url: new URL('http://localhost/config'), body });
    const result = JSON.parse(await readFile(userFile, 'utf8'));
    assert.equal(result.pets[1].outfit || 'original', outfit);
    assert.equal(result.custom, 42);
  };
  const sent: unknown[] = [];
  host.__dshPetUpdateOutfits = (changes) => {
    sent.push(changes);
    return true;
  };
  await save('midnight');
  await save('original');
  assert.deepEqual(sent, [[{ id: 'second', outfit: 'midnight' }], [{ id: 'second', outfit: 'original' }]]);
  assert.equal(restarts, 0);
  await save('cafe', 350);
  assert.equal(restarts, 1);
  assert.equal(sent.length, 2);
  host.__dshPetUpdateOutfits = () => false;
  await save('moon', 350);
  assert.equal(restarts, 2);
  delete host.__dshPetUpdateOutfits;
  await save('original', 350);
  assert.equal(restarts, 3);
});
