import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startDecodedVideo, releaseVideo } from './video-start.ts';

function harness() {
  let paint = () => {};
  let cancelled = 0;
  let started = 0;
  let rejected = 0;
  let resolve!: () => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  const play = { resolve, reject, promise };
  const el = {
    style: { opacity: '' },
    play: () => play.promise,
    requestVideoFrameCallback(cb: () => void) {
      paint = cb;
      return 5;
    },
    cancelVideoFrameCallback(id: number) {
      assert.equal(id, 5);
      cancelled++;
    },
  };
  const stop = startDecodedVideo(
    el as unknown as HTMLVideoElement,
    () => started++,
    () => rejected++,
  );
  return { play, stop, paint, style: el.style, counts: () => [started, rejected, cancelled] };
}

test('合成器与播放都就绪才交接，两个顺序都只触发一次', async () => {
  for (const painted of [true, false]) {
    const h = harness();
    if (painted) h.paint();
    assert.deepEqual(h.counts(), [0, 0, 0]);
    h.play.resolve();
    await Promise.resolve();
    if (!painted) assert.deepEqual(h.counts(), [0, 0, 0]);
    h.paint();
    assert.deepEqual(h.counts(), [1, 0, 0]);
  }
});

test('快速切换后弃用的帧、计时器和拒绝回调均不接管新动作', async () => {
  const h = harness();
  h.stop();
  h.paint();
  h.play.resolve();
  await Promise.resolve();
  assert.deepEqual(h.counts(), [0, 0, 1]);
  const f = harness();
  f.play.reject(Error('blocked'));
  await Promise.resolve();
  f.paint();
  assert.deepEqual(f.counts(), [0, 1, 1]);
});

test('没有帧回调时有界等待，重复回调不重播', async () => {
  const h = harness();
  h.play.resolve();
  await new Promise((resolve) => setTimeout(resolve, 120));
  h.paint();
  assert.deepEqual(h.counts(), [1, 0, 1]);
});

test('退到后台的影片释放源和回调，重复清理不再 load', () => {
  let source = true,
    loads = 0;
  const el = {
    onended: () => {},
    onerror: () => {},
    pause() {},
    hasAttribute: () => source,
    removeAttribute() {
      source = false;
    },
    load() {
      loads++;
    },
  };
  for (let i = 0; i < 2; i++) releaseVideo(el as unknown as HTMLVideoElement);
  assert.equal(el.onended, null);
  assert.equal(el.onerror, null);
  assert.equal(loads, 1);
});

test('后台首帧参与合成，交接、失败或取消后恢复样式，旧清理不影响下一次预热', async () => {
  for (const result of ['ok', 'error', 'cancel']) {
    const h = harness();
    const opacity = Number(h.style.opacity);
    assert.ok(opacity > 0 && opacity * 255 < 0.5);
    if (result === 'cancel') h.stop();
    else if (result === 'error') h.play.reject(new Error('blocked'));
    else {
      h.paint();
      h.play.resolve();
    }
    await Promise.resolve();
    assert.equal(h.style.opacity, '');
    h.style.opacity = String(opacity);
    h.stop();
    assert.equal(h.style.opacity, String(opacity));
  }
});
