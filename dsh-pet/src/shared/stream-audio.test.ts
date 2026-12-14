/** 用内存流和虚拟媒体事件验证起播与回收，全程不访问音频设备。 */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { playSpeechAudio } from './stream-audio.ts';

/** 每个模拟包的字节数代表可播放毫秒数，包到达的间隔由测试独立控制。 */
function player(t: TestContext) {
  const abort = new AbortController();
  const requests: number[] = [];
  const events = { started: 0, waiting: 0, cancelled: 0, revoked: 0, removed: 0 };
  let clockMs = 0;
  let bufferedMs = 0;
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const payload = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
      },
      cancel() {
        events.cancelled++;
      },
    }),
  );
  const audio = {
    dataset: {},
    currentTime: 0,
    onplaying: null as (() => void) | null,
    onwaiting: null as (() => void) | null,
    onended: null as (() => void) | null,
    async play() {
      requests.push(bufferedMs);
    },
    pause() {},
    load() {},
    removeAttribute() {},
    remove() {
      events.removed++;
    },
  };
  class Source extends EventTarget {
    static isTypeSupported(mime: string) {
      return mime === 'audio/mpeg';
    }
    readyState = 'open';
    constructor() {
      super();
      queueMicrotask(() => this.dispatchEvent(new Event('sourceopen')));
    }
    addSourceBuffer() {
      const buffer = new EventTarget();
      return Object.assign(buffer, {
        buffered: { length: 1, end: () => bufferedMs / 1000 },
        appendBuffer(packet: Uint8Array) {
          bufferedMs += packet.length;
          queueMicrotask(() => buffer.dispatchEvent(new Event('updateend')));
        },
      });
    }
    endOfStream() {
      this.readyState = 'ended';
    }
  }
  const document = Object.assign(new EventTarget(), { createElement: () => audio, body: { append() {} } });
  document.addEventListener('pet-voice-buffering', () => events.waiting++);
  for (const [key, value] of Object.entries({ document, MediaSource: Source })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  t.mock.method(performance, 'now', () => clockMs);
  t.mock.method(URL, 'createObjectURL', () => 'blob:test');
  t.mock.method(URL, 'revokeObjectURL', () => events.revoked++);
  const playback = playSpeechAudio(payload, {
    voice: 'bigfish-cute/starbell-v1',
    volume: 0,
    signal: abort.signal,
    started: () => events.started++,
  });
  t.after(async () => {
    abort.abort();
    await playback.catch(() => {});
  });
  async function packet(durationMs: number, intervalMs = 0) {
    clockMs += intervalMs;
    stream.enqueue(new Uint8Array(durationMs));
    await setImmediate();
  }
  return { audio, abort, events, packet, playback, requests, stream };
}

test('连续快速到包可以提前起播，只在真正播放时通知一次', async (t) => {
  const { audio, events, packet, playback, requests, stream } = player(t);
  await packet(80);
  await packet(80, 20);
  assert.deepEqual(requests, []);
  await packet(80, 20);
  assert.deepEqual(requests, [240]);
  assert.equal(events.started, 0);
  audio.onplaying?.();
  await packet(80, 20);
  stream.close();
  await setImmediate();
  assert.deepEqual(requests, [240]);
  assert.equal(events.started, 1);
  audio.onended?.();
  await playback;
  assert.equal(events.revoked, 1);
  assert.equal(events.removed, 1);
});

test('慢包后仍等足首播缓冲，播空时重复等待只通知一次并补足缓冲再继续', async (t) => {
  const { audio, events, packet, playback, requests, stream } = player(t);
  await packet(80);
  await packet(80, 120);
  await packet(80, 20);
  await packet(40, 10);
  assert.deepEqual(requests, []);
  await packet(40, 10);
  assert.deepEqual(requests, [320]);
  audio.onplaying?.();
  audio.currentTime = 0.32;
  audio.onwaiting?.();
  audio.onwaiting?.();
  assert.equal(events.waiting, 1);
  await packet(320, 100);
  await packet(220, 20);
  assert.deepEqual(requests, [320]);
  await packet(20, 10);
  assert.deepEqual(requests, [320, 880]);
  audio.onplaying?.();
  assert.equal(events.started, 1);
  stream.close();
  await setImmediate();
  audio.onended?.();
  await playback;
});

test('单包不能说明网络稳定，完整短音频收完后无需再攒缓冲', async (t) => {
  const { audio, packet, playback, requests, stream } = player(t);
  await packet(240);
  assert.deepEqual(requests, []);
  stream.close();
  await setImmediate();
  assert.deepEqual(requests, [240]);
  audio.onended?.();
  await playback;
});

test('媒体源还没打开就打断，归还流和媒体资源，迟到的事件不能启动播放', async (t) => {
  const { abort, events, playback, requests } = player(t);
  abort.abort();
  await assert.rejects(playback, /cancelled/u);
  await setImmediate();
  assert.deepEqual(events, { started: 0, waiting: 0, cancelled: 1, revoked: 1, removed: 1 });
  assert.deepEqual(requests, []);
});

test('提前起播后打断立即停读，旧回调不能重播或重复报开始', async (t) => {
  const { abort, audio, events, packet, playback, requests } = player(t);
  await packet(80);
  await packet(80, 20);
  await packet(80, 20);
  const playing = audio.onplaying;
  playing?.();
  abort.abort();
  await assert.rejects(playback, /cancelled/u);
  playing?.();
  assert.deepEqual(events, { started: 1, waiting: 0, cancelled: 1, revoked: 1, removed: 1 });
  assert.deepEqual(requests, [240]);
});

test('空流结束时报告播放失败且释放对象地址，不冒报开口', async (t) => {
  const { events, playback, requests, stream } = player(t);
  stream.close();
  await assert.rejects(playback, /cancelled/u);
  assert.equal(events.started, 0);
  assert.equal(events.revoked, 1);
  assert.deepEqual(requests, []);
});
