import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { CANVAS_H, FEET_Y } from '../shared/constants.ts';
import { SQ_DURATION_MS, SQ_SQUASH } from '../shared/physics/constants.ts';
import { landingSquash, squashScale } from '../shared/physics/squash.ts';

const source = readFileSync(new URL('../../runtime/electron-helper/sprite/motion.js', import.meta.url), 'utf8');

function fixture(reduced = false) {
  const video = { style: { transformOrigin: '', transform: '' } };
  class PetSprite {
    declare startSquash: (el: typeof video, depth?: number) => void;
    declare stopSquash: () => void;
    squashToken = 0;
    squashRef = null;
    facing = 'right';
  }
  let now = 0;
  const frames = new Set<() => void>();
  runInNewContext(source, {
    PetSprite,
    S: { CANVAS_H, FEET_Y, SQ_DURATION_MS, SQ_SQUASH, squashScale },
    window: { matchMedia: () => ({ matches: reduced }) },
    performance: { now: () => now },
    requestAnimationFrame: (frame: () => void) => {
      frames.add(frame);
      return frame;
    },
    cancelAnimationFrame: (frame: () => void) => frames.delete(frame),
  });
  function tick(progress: number) {
    now = progress * SQ_DURATION_MS;
    const [frame] = frames;
    assert.ok(frame);
    frames.delete(frame);
    frame();
  }
  return { sprite: new PetSprite(), video, frames, tick };
}

test('点击和落地按脚底线缩放，压缩及回弹都保留朝向，结束恢复原点', () => {
  for (const depth of [undefined, landingSquash(400)]) {
    const { sprite, video, frames, tick } = fixture();
    sprite.startSquash(video, depth);
    for (const progress of [0.45, 0.8]) {
      tick(progress);
      const [x, y] = video.style.transformOrigin.split(' ');
      assert.equal(x, '50%');
      assert.ok(Math.abs((parseFloat(y) / 100) * CANVAS_H - FEET_Y) < 1e-6);
      assert.equal(video.style.transform, 'scaleX(-1) scaleY(' + squashScale(progress, depth) + ')');
    }
    tick(1);
    assert.deepEqual(video.style, { transformOrigin: '', transform: 'scaleX(-1)' });
    assert.equal(frames.size, 0);
  }
});

test('换片中断或减少动效时不残留缩放和帧回调', () => {
  for (const reduced of [false, true]) {
    const { sprite, video, frames } = fixture(reduced);
    sprite.facing = 'left';
    sprite.startSquash(video);
    if (!reduced) {
      const [late] = frames;
      sprite.stopSquash();
      late();
    }
    assert.deepEqual(video.style, { transformOrigin: '', transform: '' });
    assert.equal(frames.size, 0);
  }
});
