import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../../runtime/electron-helper/events.js', import.meta.url), 'utf8');
function fixture() {
  class PetSprite {
    declare onWorkTick: (snap: { state: string | null; task?: string }, tick: number) => void;
    declare popWhisper: () => void;
    declare showWhisper: (text: string, image: undefined, url: undefined, duration: number, anim: boolean) => void;
    declare workText: string;
    declare whisperText: string;
    declare pending: { once: boolean } | null;
    declare anim: string;
    declare chatActionHolding: () => boolean;
  }
  const timers = new Set<() => void>();
  const plays: string[] = [];
  const S = {
    WORK_STATUS_INDEX: { working: 0 },
    pickSlot: () => '点按',
    speakDesktopWorkStatus() {},
    poolIncludes: () => true,
    whisperBubbleView: ({ text }: { text: string }) => ({ text }),
  };
  runInNewContext(source, {
    PetSprite,
    WHISPER_POP_MS: 180,
    S,
    console: { log() {} },
    window: {
      setTimeout: (f: () => void) => {
        timers.add(f);
        return f;
      },
      clearTimeout: (f: () => void) => timers.delete(f),
    },
  });
  const sprite = Object.assign(new PetSprite(), {
    pet: { id: 'test', workStatusEnabled: true },
    animations: { events: { workStatus: ['点按'] } },
    bubble: { classList: { add() {}, remove() {} } },
    whisperClickable: () => true,
    chatActionHolding: () => false,
    applyWhisperHold() {},
    renderBubble() {},
    stopMove() {},
    switchTo: (name: string) => plays.push(name),
  });
  return { sprite, plays, timers };
}

test('同一工作档位连续更新只更新气泡，准备中的循环也能平滑退出', () => {
  const { sprite, plays } = fixture();
  sprite.onWorkTick({ state: 'working', task: '第一步' }, 1);
  sprite.onWorkTick({ state: 'working', task: '第二步' }, 2);
  assert.deepEqual(plays, ['点按']);
  assert.equal(sprite.workText, '第二步');
  sprite.anim = '点按';
  sprite.pending = { once: false };
  sprite.onWorkTick({ state: null }, 3);
  assert.equal(sprite.pending.once, true);
});

test('戳破旧气泡的延迟回调不会清除新消息', () => {
  const { sprite, timers } = fixture();
  sprite.popWhisper();
  assert.equal(timers.size, 1);
  sprite.showWhisper('新回答', undefined, undefined, 1200, false);
  assert.equal(timers.size, 0);
  assert.equal(sprite.whisperText, '新回答');
});

test('隐藏时更新任务文字但不反复唤起视频解码', () => {
  const { sprite, plays } = fixture();
  const hidden = Object.assign(sprite, { displayHidden: true, workChangedWhileHidden: false });
  hidden.onWorkTick({ state: 'working', task: '准备' }, 1);
  hidden.onWorkTick({ state: 'working', task: '完成一半' }, 2);
  assert.deepEqual(plays, []);
  assert.equal(hidden.workText, '完成一半');
  assert.equal(hidden.workChangedWhileHidden, true);
});
