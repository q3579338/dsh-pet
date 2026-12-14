import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSpeechSegmenter } from './continuous-microphone.ts';

function fixture(blockSize = 1024) {
  const events: string[] = [],
    ends: number[] = [],
    chunks: Uint8Array[] = [];
  const feed = createSpeechSegmenter({
    begin: () => events.push('begin'),
    chunk: (pcm) => chunks.push(pcm),
    end(quiet) {
      events.push('end');
      ends.push(quiet);
    },
  });
  return {
    events,
    ends,
    chunks,
    samples: feed,
    feed: (rms: number, frames = 1) => {
      for (let i = 0; i < frames; i++) feed(new Float32Array(blockSize).fill(rms));
    },
  };
}
test('短促点击与背景底噪不送去识别，开口后保留前256ms且不重复当前块', () => {
  const f = fixture();
  f.feed(0.005, 10);
  f.feed(0.1);
  f.feed(0, 6);
  assert.deepEqual(f.events, []);
  f.feed(0.03, 2);
  assert.deepEqual(f.events, ['begin']);
  assert.equal(f.chunks.length, 4);
  assert.equal(f.chunks[0].length, 2048);
  const pcm = new DataView(f.chunks[f.chunks.length - 1].buffer);
  assert.ok(Math.abs(pcm.getInt16(0, true) / 32767 - 0.03) < 0.001);
});
test('256ms短暂停顿不截句，320ms后恰好结束，下一句可以继续', () => {
  const f = fixture();
  f.feed(0.02, 4);
  f.feed(0, 4);
  assert.deepEqual(f.events, ['begin']);
  f.feed(0.02, 2);
  f.feed(0, 5);
  assert.deepEqual(f.events, ['begin', 'end']);
  const count = f.chunks.length;
  f.feed(0, 20);
  assert.equal(f.chunks.length, count);
  f.feed(0.04, 2);
  f.feed(0, 5);
  assert.deepEqual(f.events, ['begin', 'end', 'begin', 'end']);
});
test('长句在官方30秒上限前分段，PCM字节数量有界', () => {
  const f = fixture();
  f.feed(0.02, 438);
  assert.deepEqual(f.events, ['begin', 'end']);
  assert.ok(f.chunks.reduce((n, bytes) => n + bytes.length, 0) <= 900000);
});

test('32ms 采集保留开头，连贯短句收尾 256ms，思考停顿与长句保留气口', () => {
  const ends: number[] = [];
  let bytes = 0,
    starts = 0;
  const feed = createSpeechSegmenter({
    begin() {
      starts++;
    },
    chunk(pcm) {
      bytes += pcm.length;
    },
    end(quiet) {
      ends.push(quiet);
    },
  });
  function send(rms: number, count: number) {
    const block = new Float32Array(512).fill(rms);
    for (let i = 0; i < count; i++) feed(block);
  }
  send(0, 20);
  send(0.05, 3);
  assert.equal(bytes, 8192);
  send(0.05, 14);
  send(0, 7);
  assert.deepEqual(ends, []);
  send(0, 1);
  send(0.05, 22);
  send(0, 6);
  send(0.04, 7);
  send(0, 8);
  assert.deepEqual(ends, [256]);
  send(0, 2);
  send(0.04, 130);
  send(0, 10);
  assert.deepEqual(ends, [256, 320, 320]);
  assert.equal(starts, 3);
});

test('短语后“西”的轻起音跨过 320ms，整句只开口一次，恢复连贯且安静后 256ms 收尾', () => {
  const f = fixture(512);
  f.feed(0.001, 8);
  f.feed(0.08, 12);
  f.feed(0.0002, 8);
  f.feed(0.0037);
  f.feed(0.0072);
  assert.deepEqual(f.events, ['begin']);
  f.feed(0.013, 4);
  f.feed(0.09, 23);
  f.feed(0.002, 2);
  f.feed(0, 5);
  assert.deepEqual(f.ends, []);
  f.feed(0, 20);
  assert.deepEqual(f.events, ['begin', 'end']);
  assert.deepEqual(f.ends, [256]);
  assert.equal(f.chunks.length, 8 + 9 + 10 + 27 + 8);
});

test('句中思考、反复停顿或底噪明显时，恢复连贯也保留 320ms 气口', () => {
  for (const [opening, repeats, noise] of [
    [22, 1, 0],
    [6, 2, 0],
    [11, 1, 0.005],
  ]) {
    const f = fixture(512);
    for (let i = 0; i < repeats; i++) {
      f.feed(0.04, opening);
      f.feed(0, 6);
    }
    f.feed(0.04, 30);
    f.feed(noise, 9);
    assert.deepEqual(f.events, ['begin']);
    f.feed(noise);
    assert.deepEqual(f.ends, [320]);
  }
});

test('弱起音被底噪掩盖时给短语多一块时间，持续的低音量杂音不能无限拖尾或重启', () => {
  const f = fixture(512);
  f.feed(0.04, 12);
  f.feed(0.005, 10);
  assert.deepEqual(f.ends, []);
  f.feed(0.005, 8);
  assert.deepEqual(f.ends, [352]);
  f.feed(0.04, 12);
  f.feed(0, 9);
  f.feed(0.006, 25);
  assert.deepEqual(f.ends, [352, 480]);
  f.feed(0.03, 2);
  f.feed(0, 20);
  assert.deepEqual(f.events, ['begin', 'end', 'begin', 'end']);
});

test('空块与不同长度采样块混用，开头恰好保留 4096 个采样，按实际静音时长回报', () => {
  const f = fixture();
  f.feed(0.001, 6);
  f.samples(new Float32Array());
  f.samples(new Float32Array(480).fill(0.02));
  f.samples(new Float32Array(496).fill(-0.04));
  f.samples(new Float32Array(560).fill(0.06));
  const bytes = Buffer.concat(f.chunks);
  assert.equal(bytes.length, 4096 * 2);
  assert.equal(bytes.readInt16LE(2559 * 2), 32);
  assert.equal(bytes.readInt16LE(2560 * 2), 655);
  assert.equal(bytes.readInt16LE(3040 * 2), -1310);
  assert.equal(bytes.readInt16LE(3536 * 2), 1966);
  f.samples(new Float32Array(5119));
  assert.deepEqual(f.ends, []);
  f.samples(new Float32Array(3));
  assert.deepEqual(f.ends, [320.125]);
});

test('确认开口时有声采样已超过 256ms，起音不被前缀上限截掉', () => {
  const f = fixture();
  f.feed(0, 2);
  f.feed(-0.04);
  f.samples(new Float32Array(4800).fill(0.02));
  const bytes = Buffer.concat(f.chunks);
  assert.equal(bytes.length, (1024 + 4800) * 2);
  assert.equal(bytes.readInt16LE(0), -1310);
  assert.equal(bytes.readInt16LE(1024 * 2), 655);
});
