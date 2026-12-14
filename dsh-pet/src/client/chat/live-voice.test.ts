import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createLiveVoiceControl, usePanelLiveVoice } from './live-voice.ts';
import type { LiveData } from './live-voice-types.ts';
import type { ChatPanelRuntime } from './runtime.ts';
import type { ChatPanelState } from './types.ts';

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** 请求故意忽略取消信号并迟到，检查旧回调本身也会拒绝创建媒体和连接。 */
function setup(
  t: TestContext,
  style: 'natural' | 'moon' = 'moon',
  speed?: 'fast' | 'standard',
  confirmed?: 'fast' | 'standard',
) {
  const window = new EventTarget();
  const media: string[] = [];
  const document = Object.assign(new EventTarget(), {
    hidden: false,
    createElement: () => ({ dataset: {}, pause() {}, remove() {} }),
    body: { append: () => media.push('audio') },
  });
  const options = pending<Response>();
  const retry = pending<Response>();
  const config = pending<Response>();
  const offer = pending<object>();
  const events = pending<Response>();
  const requests: string[] = [];
  const starts: Record<string, unknown>[] = [];
  const signals: AbortSignal[] = [];
  const globals = {
    window,
    document,
    fetch: async (url: string, init: RequestInit) => {
      const path = url.slice(url.lastIndexOf('/') + 1).split('?')[0];
      requests.push(path);
      if (path === 'options') {
        signals.push(init.signal!);
        return signals.length === 1 ? options.promise : retry.promise;
      }
      if (path === 'config') return config.promise;
      if (path === 'start') {
        starts.push(JSON.parse(String(init.body)));
        return Response.json({
          sessionId: 'test-session',
          ...(confirmed
            ? { source: 'codex', model: 'gpt-6.3-astra', speed: confirmed }
            : { source: 'workbuddy', model: 'test-model' }),
        });
      }
      if (path === 'events') return events.promise;
      return Response.json({});
    },
    navigator: {
      mediaDevices: {
        getUserMedia: async () => {
          media.push('microphone');
          const track = { stop: () => media.push('stop') };
          return { getTracks: () => [track], getAudioTracks: () => [track] };
        },
      },
    },
    RTCPeerConnection: class {
      addTrack() {}
      close() {}
      createDataChannel() {
        return {};
      }
      createOffer() {
        return offer.promise;
      }
      setLocalDescription() {
        media.push('local');
      }
    },
    AudioContext: class {
      constructor() {
        media.push('context');
        throw new Error('Unexpected recording');
      }
    },
  };
  const restore: (() => void)[] = [];
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    restore.push(() => {
      if (old) Object.defineProperty(globalThis, key, old);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const states: LiveData[] = [];
  const control = createLiveVoiceControl({
    petId: 'test-pet',
    changed: (next) => states.push(next),
    canStart: () => true,
    style: () => style,
    speed: speed ? () => speed : undefined,
  });
  t.after(() => {
    control.dispose();
    for (const undo of restore) undo();
  });
  return { control, window, document, states, requests, signals, media, options, retry, config, offer, events, starts };
}

for (const event of ['pet-stop-live-voice', 'visibilitychange', 'pagehide']) {
  test('读取语音连接期间收到 ' + event + '，迟到的连接信息不能再启动麦克风', async (t) => {
    const { control, window, document, options, signals, media, states } = setup(t);
    control.toggle();
    if (event === 'visibilitychange') document.hidden = true;
    (event === 'pagehide' ? window : document).dispatchEvent(new Event(event));
    options.resolve(Response.json({ workbuddy: true }));
    await setImmediate();
    assert.deepEqual(media, []);
    assert.equal(signals[0].aborted, true);
    assert.deepEqual(
      states.map((s) => s.phase),
      ['connecting', 'idle'],
    );
    assert.equal(getEventListeners(document, 'pet-stop-live-voice').length, 0);
    assert.equal(getEventListeners(document, 'visibilitychange').length, 0);
    assert.equal(getEventListeners(window, 'pagehide').length, 0);
  });
}

for (const style of ['natural', 'moon'] as const) {
  test(style + ' 等待配置时结束，释放麦克风和预建对话且不再预热或挂载音频', async (t) => {
    const { control, media, requests, options, config, states } = setup(t, style);
    control.toggle();
    options.resolve(Response.json(style === 'natural' ? { source: 'codex' } : { workbuddy: true }));
    await setImmediate();
    assert.deepEqual(media, ['microphone']);
    control.toggle();
    config.resolve(Response.json({ main: { voiceVolume: 0.5 } }));
    await setImmediate();
    assert.deepEqual(requests, style === 'natural' ? ['options', 'config'] : ['options', 'config', 'start', 'stop']);
    assert.deepEqual(media, ['microphone', 'stop']);
    assert.equal(states[states.length - 1]?.phase, 'idle');
  });
}

test('协商后来源或模型发生变化，立即关闭迟到的通话，不开启音轨', async (t) => {
  const { control, media, requests, options, config, states } = setup(t);
  control.toggle();
  options.resolve(Response.json({ source: 'codex', conversation: true, model: 'gpt-6.3-astra' }));
  config.resolve(Response.json({}));
  await setImmediate();
  assert.deepEqual(media, ['microphone', 'stop']);
  assert.equal(requests.filter((path) => path === 'stop').length, 1);
  assert.equal(requests.includes('events'), false);
  assert.match(states[states.length - 1].message, /已切换/);
});

test('原声协商中退出，迟到的提议不写入已关闭的连接', async (t) => {
  const { control, media, requests, options, config, offer } = setup(t, 'natural');
  control.toggle();
  options.resolve(Response.json({ source: 'codex' }));
  config.resolve(Response.json({}));
  await setImmediate();
  assert.deepEqual(media, ['microphone', 'audio']);
  control.dispose();
  offer.resolve({});
  await setImmediate();
  assert.deepEqual(media, ['microphone', 'audio', 'stop']);
  assert.deepEqual(requests, ['options', 'config']);
});

test('快速取消再连接，旧请求失败不会结束新一轮检查或移除新一轮的停止监听', async (t) => {
  const { control, options, retry, states, media, document } = setup(t);
  control.toggle();
  control.toggle();
  control.toggle();
  options.resolve(new Response('invalid'));
  await setImmediate();
  assert.deepEqual(
    states.map((s) => s.phase),
    ['connecting', 'idle', 'connecting'],
  );
  assert.equal(getEventListeners(document, 'pet-stop-live-voice').length, 1);
  retry.resolve(Response.json({ source: 'codex', conversation: true }));
  await setImmediate();
  assert.deepEqual(media, ['microphone']);
  document.dispatchEvent(new Event('pet-stop-live-voice'));
  await setImmediate();
  assert.deepEqual(media, ['microphone', 'stop']);
  assert.equal(getEventListeners(document, 'pet-stop-live-voice').length, 0);
});

for (const speed of [undefined, 'standard', 'fast'] as const) {
  test('自定义音色发送本通明确速度，默认 Fast，保留音色 ' + String(speed), async (t) => {
    const { control, media, starts, requests, options, config } = setup(t, 'moon', speed, speed ?? 'fast');
    control.toggle();
    options.resolve(Response.json({ source: 'codex', model: 'gpt-6.3-astra', conversation: true }));
    config.resolve(Response.json({}));
    await setImmediate();
    assert.deepEqual(starts, [
      { petId: 'test-pet', source: 'codex', model: 'gpt-6.3-astra', styleId: 'moon', speed: speed ?? 'fast' },
    ]);
    assert.ok(requests.includes('events'));
    control.toggle();
    assert.deepEqual(media, ['microphone', 'stop']);
  });
}
test('未确认用户选的标准档时停止，不能悄悄改用两倍用量', async (t) => {
  const { control, media, requests, options, config, states } = setup(t, 'moon', 'standard', 'fast');
  control.toggle();
  options.resolve(Response.json({ source: 'codex', model: 'gpt-6.3-astra', conversation: true }));
  config.resolve(Response.json({}));
  await setImmediate();
  assert.deepEqual(media, ['microphone', 'stop']);
  assert.equal(requests.includes('events'), false);
  assert.equal(requests.filter((x) => x === 'stop').length, 1);
  assert.match(states[states.length - 1].message, /未确认所选速度/);
});
test('WorkBuddy 语音请求不附带 Codex 速度', async (t) => {
  const { control, starts, options, config } = setup(t, 'moon', 'fast');
  control.toggle();
  options.resolve(Response.json({ source: 'workbuddy', model: 'test-model', workbuddy: true }));
  config.resolve(Response.json({}));
  await setImmediate();
  assert.deepEqual(starts, [{ petId: 'test-pet', source: 'workbuddy', model: 'test-model', styleId: 'moon' }]);
  control.toggle();
});

test('自定义音色结束后才收到事件流，立即取消且不重新创建录音处理器', async (t) => {
  const { control, options, config, events, media, requests } = setup(t);
  control.toggle();
  options.resolve(Response.json({ workbuddy: true }));
  config.resolve(Response.json({}));
  await setImmediate();
  assert.deepEqual(requests, ['options', 'config', 'start', 'warm', 'events']);
  control.toggle();
  let cancelled = 0;
  const body = new ReadableStream({
    cancel() {
      cancelled++;
    },
  });
  events.resolve(new Response(body, { headers: { 'content-type': 'application/x-ndjson' } }));
  await setImmediate();
  assert.deepEqual(media, ['microphone', 'stop']);
  assert.equal(cancelled, 1);
  assert.equal(requests.filter((path) => path === 'stop').length, 1);
});

test('无语音入口不查连接，切模型后只接受最新结果，卸载取消未完成的请求', async (t) => {
  const { options, retry, requests, signals, window } = setup(t);
  const updates: unknown[] = [];
  const cleanup: (() => void)[] = [];
  const runtime: ChatPanelRuntime = {
    h: () => null,
    useState: (initial) => [initial, (next) => updates.push(next)],
    useRef: (current) => ({ current }),
    useEffect: (effect) => {
      const stop = effect();
      if (stop) cleanup.push(stop);
    },
    t: (key) => key,
  };
  const state = { petId: 'test-pet' } as ChatPanelState;
  usePanelLiveVoice(runtime, state);
  assert.equal(requests.length, 0);
  usePanelLiveVoice({ ...runtime, speechInput: true }, state);
  window.dispatchEvent(new Event('pet-ai-source-changed'));
  retry.resolve(Response.json({ source: 'codex' }));
  await setImmediate();
  options.resolve(Response.json({ source: 'workbuddy', workbuddy: true }));
  await setImmediate();
  assert.deepEqual(
    updates.filter((value) => typeof value === 'string'),
    ['codex'],
  );
  assert.equal(signals[0].aborted, true);
  window.dispatchEvent(new Event('pet-ai-source-changed'));
  for (const stop of cleanup) stop();
  assert.equal(signals[2].aborted, true);
  assert.equal(getEventListeners(window, 'pet-ai-source-changed').length, 0);
});
