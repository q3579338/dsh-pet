import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { coreScript } from './script/core.ts';
import { autosaveScript } from './script/autosave.ts';

function setup(writePets = async () => {}, writeSelectedPets = async () => {}) {
  const badge = { hidden: true };
  const context = {
    document: { getElementById: (id: string) => (id === 'dirty' ? badge : null) },
    URLSearchParams,
    history: { replaceState() {} },
    location: { hash: '', pathname: '/', search: '' },
    setTimeout() {},
    clearTimeout() {},
    editingKeys: new Set<string>(),
    writePets,
    writeSelectedPets,
    probe: undefined as unknown,
  };
  runInNewContext(
    coreScript('/pet', {
      voices: [],
      defaultVoice: '',
      fonts: [],
      displays: [],
      corners: [],
      physics: {},
      font: {},
      weights: {},
    }) +
      autosaveScript() +
      '\nglobalThis.probe={state,markDirty,flushBeforeClose,autosaveQueue};',
    context,
  );
  const api = context.probe as {
    state: { dirty: boolean };
    markDirty(value: boolean, scope?: string): void;
    flushBeforeClose(): Promise<boolean>;
    autosaveQueue: Map<string, { failed?: boolean }>;
  };
  return { api, badge };
}

test('模型保存只清除模型改动，不吞掉尚未保存的宠物设置', () => {
  const { api, badge } = setup();
  api.markDirty(true, 'ai');
  assert.equal(badge.hidden, false);
  api.markDirty(false, 'ai');
  assert.equal(api.state.dirty, false);
  assert.equal(badge.hidden, true);
  api.markDirty(true);
  api.markDirty(true, 'ai');
  api.markDirty(false, 'ai');
  assert.equal(api.state.dirty, true);
  assert.equal(badge.hidden, false);
  api.markDirty(false);
  assert.equal(api.state.dirty, false);
  api.markDirty(true, 'memory');
  api.markDirty(true, 'ai');
  api.markDirty(false, 'ai');
  api.markDirty(false, 'pets');
  assert.equal(api.state.dirty, true, '连接或桌宠保存不能吞掉长期记忆编辑草稿');
  api.markDirty(false, 'memory');
  assert.equal(api.state.dirty, false);
  api.markDirty(true, 'selection');
  api.markDirty(false, 'pets');
  api.markDirty(false, 'ai');
  assert.equal(api.state.dirty, true, '模型或桌宠保存不能吞掉未保存的宠物显示选择');
  api.markDirty(false, 'selection');
  assert.equal(api.state.dirty, false);
});

test('宠物设置保存失败后保留显示选择，重试成功后自动一起保存', async () => {
  let petWritable = false;
  let selectionWrites = 0;
  const { api } = setup(
    async () => {
      if (!petWritable) throw new Error('保存失败');
    },
    async () => {
      selectionWrites += 1;
    },
  );
  api.markDirty(true, 'selection');
  api.markDirty(true, 'pets');
  assert.equal(await api.flushBeforeClose(), false);
  assert.equal(selectionWrites, 0);
  assert.ok(api.autosaveQueue.has('selection'));
  assert.equal(api.autosaveQueue.get('selection')?.failed, undefined);

  petWritable = true;
  api.markDirty(true, 'pets');
  assert.equal(await api.flushBeforeClose(), true);
  assert.equal(selectionWrites, 1);
  assert.equal(api.autosaveQueue.size, 0);
});
