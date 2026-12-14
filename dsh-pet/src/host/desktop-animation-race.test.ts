import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { releaseVideo, startDecodedVideo } from '../shared/video-start.ts';

const source = readFileSync(new URL('../../runtime/electron-helper/sprite/playback.js', import.meta.url), 'utf8');

function video() {
  const ready = new Set<() => void>();
  return {
    ready,
    src: '',
    readyState: 0,
    paused: true,
    ended: false,
    hasAttribute(key: string) {
      return key === 'src' && !!this.src;
    },
    removeAttribute(key: string) {
      if (key === 'src') this.src = '';
    },
    onerror: null as (() => void) | null,
    style: {},
    classList: { add() {}, remove() {} },
    loads: 0,
    load() {
      this.loads += 1;
    },
    addEventListener(_event: string, listener: () => void) {
      ready.add(listener);
    },
    removeEventListener(_event: string, listener: () => void) {
      ready.delete(listener);
    },
    pause() {
      this.paused = true;
    },
    async play() {
      this.paused = false;
    },
  };
}

function setup() {
  class PetSprite {
    declare switchTo: (name: string, once: boolean, id: string) => void;
    declare applyOutfit: (change: { id: string; outfit: string }) => void;
    declare clearPendingSwap: () => void;
    declare setDisplayHidden: (next: boolean) => void;
    declare activeAnim: string;
    declare animations: { idle: string[] };
    declare playback: string | null;
    declare pending: { playbackId?: string } | null;
  }
  const timers = new Set<() => void>();
  const reports: [string, string, string?][] = [];
  runInNewContext(source, {
    PetSprite,
    console: { warn() {} },
    S: {
      releaseVideo,
      startDecodedVideo,
      animationOutfitQuery: (_root: string, outfit: string) => '?outfit=' + outfit,
    },
    window: {
      setTimeout: (callback: () => void) => {
        timers.add(callback);
        return callback;
      },
      clearTimeout: (callback: () => void) => timers.delete(callback),
    },
  });
  const sprite = Object.assign(new PetSprite(), {
    pet: { id: 'main', outfit: 'moon' },
    assetRoot: 'main',
    assetBase: '/thumb/main/',
    front: 0,
    stopSquash() {},
    stopMove() {},
    videoA: video(),
    videoB: video(),
    reportPlayback: (id: string, status: string, reason?: string) => reports.push([id, status, reason]),
  });
  return { sprite, timers, reports };
}

test('换装使用新素材，已取消的回调不会接管前台或移除新请求的错误处理', async () => {
  const { sprite, timers, reports } = setup();
  const target = sprite.videoB;
  sprite.switchTo('eat', true, 'moon');
  const [staleReady] = target.ready;

  sprite.pet.outfit = 'cafe';
  sprite.switchTo('eat', true, 'cafe');
  assert.equal(target.src, '/thumb/main/eat.webm?outfit=cafe');
  assert.equal(timers.size, 1);
  assert.equal(target.ready.size, 1);
  const currentError = target.onerror;
  staleReady();
  assert.equal(sprite.front, 0);
  assert.equal(target.onerror, currentError);
  currentError?.();
  assert.equal(timers.size, 0);
  assert.deepEqual(reports, [
    ['moon', 'cancelled', 'superseded'],
    ['cafe', 'failed', 'decode-error'],
  ]);

  sprite.switchTo('eat', true, 'retry');
  sprite.switchTo('eat', true, 'latest');
  assert.equal(target.loads, 4, '解码失败会多执行一次空载释放');
  assert.deepEqual(reports[2], ['retry', 'cancelled', 'superseded']);
  target.readyState = 2;
  target.ready.values().next().value?.();
  await Promise.resolve();
  assert.deepEqual(reports[3], ['latest', 'playing', undefined]);
  assert.equal(sprite.front, 1);
});

test('仅换装复用当前窗口，最后一次选择解码完成前保留旧片', async () => {
  const { sprite, reports } = setup();
  sprite.switchTo('idle', false, '');
  sprite.videoB.readyState = 2;
  sprite.videoB.ready.values().next().value?.();
  await Promise.resolve();
  sprite.applyOutfit({ id: 'someone-else', outfit: 'cafe' });
  assert.equal(sprite.pet.outfit, 'moon');
  sprite.applyOutfit({ id: 'main', outfit: 'midnight' });
  const [stale] = sprite.videoA.ready;
  assert.match(sprite.videoA.src, /outfit=midnight$/);
  sprite.applyOutfit({ id: 'main', outfit: 'cafe' });
  assert.match(sprite.videoA.src, /outfit=cafe$/);
  stale();
  assert.equal(sprite.front, 1);
  assert.match(sprite.videoB.src, /outfit=moon$/);
  sprite.videoA.readyState = 2;
  sprite.videoA.ready.values().next().value?.();
  await Promise.resolve();
  assert.equal(sprite.front, 0);
  assert.equal(sprite.videoB.src, '');
  assert.deepEqual(reports, []);
});

test('换装不会打断或重放正在点播的动作', async () => {
  const { sprite, reports } = setup();
  sprite.switchTo('eat', true, 'chat');
  sprite.applyOutfit({ id: 'main', outfit: 'cafe' });
  assert.equal(sprite.videoB.loads, 1);
  sprite.videoB.readyState = 2;
  sprite.videoB.ready.values().next().value?.();
  await Promise.resolve();
  sprite.applyOutfit({ id: 'main', outfit: 'midnight' });
  assert.equal(sprite.videoA.loads, 0);
  assert.equal(sprite.pet.outfit, 'midnight');
  assert.deepEqual(reports, [['chat', 'playing', undefined]]);
});

test('超时或卸载后的旧首帧不能再换前台', () => {
  const { sprite, timers, reports } = setup();
  sprite.switchTo('turn', true, 'late');
  const [staleReady] = sprite.videoB.ready;
  timers.values().next().value?.();
  staleReady();
  assert.equal(sprite.front, 0);
  assert.deepEqual(reports, [['late', 'failed', 'asset-load']]);

  sprite.switchTo('turn', true, 'disposed');
  const [disposedReady] = sprite.videoB.ready;
  sprite.clearPendingSwap();
  disposedReady();
  assert.equal(sprite.front, 0);
  assert.equal(sprite.videoB.ready.size, 0);
  assert.equal(timers.size, 0);
});

test('解码失败赶上旧动画结束，接回待机并且只发送一次结束回执', async () => {
  const { sprite, timers, reports } = setup();
  sprite.animations = { idle: ['idle'] };
  sprite.switchTo('eat', true, 'old');
  sprite.videoB.readyState = 2;
  sprite.videoB.ready.values().next().value?.();
  await Promise.resolve();
  sprite.switchTo('turn', true, 'bad');
  sprite.videoB.ended = true;
  sprite.videoA.onerror?.();
  assert.equal(sprite.activeAnim, 'eat');
  assert.deepEqual(reports, [
    ['old', 'playing', undefined],
    ['bad', 'failed', 'decode-error'],
    ['old', 'ended', undefined],
  ]);
  assert.equal(timers.size, 1);
  timers.values().next().value?.();
  assert.match(sprite.videoA.src, /idle\.webm/);
});

test('隐藏期间停止自动播放，只恢复原来在播放的前台', async () => {
  const { sprite } = setup();
  sprite.switchTo('idle', false, '');
  sprite.videoB.readyState = 2;
  sprite.videoB.ready.values().next().value?.();
  await Promise.resolve();
  assert.equal(sprite.videoB.paused, false);
  sprite.setDisplayHidden(true);
  assert.equal(sprite.videoB.paused, true);
  sprite.setDisplayHidden(false);
  assert.equal(sprite.videoB.paused, false);
});

test('最后一次交接前播放器拒绝播放，旧画面继续显示且释放新槽位', async () => {
  const { sprite, reports } = setup();
  sprite.switchTo('first', true, 'first');
  sprite.videoB.readyState = 2;
  sprite.videoB.ready.values().next().value?.();
  await Promise.resolve();
  sprite.switchTo('next', true, 'next');
  sprite.videoA.play = async () => {
    throw Error('blocked');
  };
  sprite.videoA.readyState = 2;
  sprite.videoA.ready.values().next().value?.();
  await Promise.resolve();
  assert.equal(sprite.front, 1);
  assert.equal(sprite.videoB.paused, false);
  assert.equal(sprite.videoA.src, '');
  assert.deepEqual(reports[reports.length - 1], ['next', 'failed', 'play-rejected']);
});

test('入睡或起床素材损坏时，即使旧片还在循环也能接回正常动作', async () => {
  for (const phase of ['start', 'end']) {
    const { sprite, timers } = setup();
    sprite.animations = { idle: ['idle'] };
    sprite.switchTo('old-loop', false, '');
    sprite.videoB.readyState = 2;
    sprite.videoB.ready.values().next().value?.();
    await Promise.resolve();
    const sleeping = Object.assign(sprite, {
      sleeping: true,
      sleepSet: { start: 'lie', loop: 'sleep', end: 'rise' },
      sleepPhase: phase,
    });
    sleeping.switchTo(phase === 'start' ? 'lie' : 'rise', true, '');
    sprite.videoA.onerror?.();
    assert.equal(timers.size, 1);
    timers.values().next().value?.();
    assert.match(sprite.videoA.src, phase === 'start' ? /sleep\.webm/ : /idle\.webm/);
    assert.equal(sleeping.sleeping, phase === 'start');
  }
});
