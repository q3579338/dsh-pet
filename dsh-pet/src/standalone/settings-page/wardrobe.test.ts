import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { readJsonc } from '../../host/config/jsonc.ts';
import { wardrobeScript } from './script/wardrobe.ts';

const menu = runInNewContext(wardrobeScript() + '\nwardrobeGroups') as (
  pool: unknown,
) => Array<{ title: string; names: string[] }>;
test('换衣间列出每个原版动作一次，每套服装都能找到对应片段', () => {
  const root = new URL('../../../assets/', import.meta.url);
  const pool = readJsonc(fileURLToPath(new URL('config.jsonc', root)))?.animations;
  assert.ok(pool);
  const names = Array.from(menu(pool))
    .flatMap((group) => group.names)
    .sort();
  assert.ok(names.length > 100);
  assert.equal(names.length, new Set(names).size);
  for (const dir of ['webm', 'wardrobe/actions/midnight', 'wardrobe/actions/cafe', 'wardrobe/actions/moon']) {
    const clips = readdirSync(new URL(dir + '/', root))
      .filter((file) => file.endsWith('.webm'))
      .map((file) => file.slice(0, -5))
      .sort();
    assert.deepEqual(names, clips);
  }
});

test('自定义动作类型不全时按实际动作去重，没有名称的候选不进预览', () => {
  const groups = menu({
    idle: ['呼吸'],
    moves: { actions: [{ name: '跑步' }] },
    categories: [{ id: '互动', actions: ['呼吸', '吃西瓜'] }],
    events: { whisper: [['吃西瓜', '说话']] },
  });
  assert.deepEqual(
    Array.from(groups).flatMap((group) => group.names),
    ['呼吸', '跑步', '吃西瓜', '说话'],
  );
});
