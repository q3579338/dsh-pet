import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCustomSpeechQueue, type CustomSpeechPhase, type CustomSpeechSink } from './custom-speech.ts';

/** 只替换音频端，用文字 Blob 记录实际交给播放器的分段和次序。 */
function recorder(overrides: Partial<CustomSpeechSink> = {}) {
  const requested: string[] = [],
    played: string[] = [],
    phases: CustomSpeechPhase[] = [];
  const queue = createCustomSpeechQueue({
    failure: () => assert.fail('unexpected speech failure'),
    phase: (phase) => phases.push(phase),
    sink: {
      synthesize: async (text) => {
        requested.push(text);
        return new Blob([text]);
      },
      play: async (audio, _signal, started) => {
        started();
        played.push(await audio.text());
      },
      ...overrides,
    },
  });
  queue.begin();
  return { queue, requested, played, phases };
}

const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

test('五个正文汉字并有明确句尾时立即合成，短问候继续等待', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { queue, requested, played } = recorder();
  t.after(queue.dispose);
  queue.append('我来陪你呀。');
  assert.deepEqual(requested, ['我来陪你呀。']);
  queue.finish();
  await settled();
  queue.begin();
  queue.append('嗨，你好！');
  t.mock.timers.tick(160);
  assert.deepEqual(requested, ['我来陪你呀。']);
  queue.append('今天是个好日子。');
  queue.finish();
  await settled();
  assert.deepEqual(played, ['我来陪你呀。', '嗨，你好！今天是个好日子。']);
});

test('缓慢出字时完整的中文短分句提前开口，停顿后接续但不拆开问候语', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { queue, requested, played } = recorder();
  t.after(queue.dispose);
  queue.append('今天是晴天呀，');
  t.mock.timers.tick(159);
  assert.deepEqual(requested, []);
  t.mock.timers.tick(1);
  assert.deepEqual(requested, ['今天是晴天呀，']);
  queue.append('一起出去玩吧！');
  queue.finish('今天是晴天呀，一起出去玩吧！');
  await settled();
  assert.deepEqual(played, ['今天是晴天呀，', '一起出去玩吧！']);
});

test('短后句在首段播放期间提前准备，合并连续短句并保留未完成尾巴', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = '我已经听到你的话啦。';
  let release!: () => void;
  const { queue, requested, played } = recorder({
    async play(audio) {
      played.push(await audio.text());
      if (played.length === 1) await new Promise<void>((resolve) => (release = resolve));
    },
  });
  t.after(queue.dispose);
  queue.append(first);
  await settled();
  queue.append('别紧张。');
  t.mock.timers.tick(80);
  queue.append('慢慢说就好。我还');
  t.mock.timers.tick(160);
  assert.deepEqual(requested, [first, '别紧张。慢慢说就好。']);
  assert.deepEqual(played, [first]);
  queue.append('在听呢。');
  queue.finish(first + '别紧张。慢慢说就好。我还在听呢。');
  assert.equal(requested.length, 2);
  release();
  await settled();
  assert.deepEqual(played, [first, '别紧张。慢慢说就好。', '我还在听呢。']);
});

test('最终字幕撤回预取的重复句，保留正在播放的首句和真实叠词', async (t) => {
  const first = '哈哈，今天我来陪着你聊聊最近碰到的那些好玩的事情吧。';
  const tail = '好呀好呀！';
  const signals: AbortSignal[] = [];
  let release!: () => void;
  const { queue, played } = recorder({
    async synthesize(text, signal) {
      signals.push(signal);
      return new Blob([text]);
    },
    async play(audio) {
      played.push(await audio.text());
      if (played.length === 1) await new Promise<void>((resolve) => (release = resolve));
    },
  });
  t.after(queue.dispose);
  queue.append(first);
  await settled();
  queue.append(first);
  await settled();
  assert.equal(signals.length, 2);
  queue.finish(first + tail);
  assert.equal(signals[0].aborted, false);
  assert.equal(signals[1].aborted, true);
  release();
  await settled();
  assert.deepEqual(played, [first, tail]);
});

test('最终字幕校正已读句的停顿时，接上尚未朗读的正文，不重放首句', async (t) => {
  const { queue, played } = recorder();
  t.after(queue.dispose);
  queue.append('我呀，已经准备好啦。');
  await settled();
  queue.finish('我呀！已经准备好啦！我们一起出发。');
  await settled();
  assert.deepEqual(played, ['我呀，已经准备好啦。', '我们一起出发。']);
});

test('终稿替换尚未返回的首段不等待旧请求，迟到的流会被释放', async (t) => {
  let late!: (audio: Response) => void;
  let cancelled = 0;
  const { queue, played, phases } = recorder({
    async synthesize(text) {
      if (text.startsWith('旧')) return new Promise<Response>((resolve) => (late = resolve));
      return new Blob([text]);
    },
  });
  t.after(queue.dispose);
  queue.append('旧稿里多说了一句。');
  queue.finish('最终只说这一句。');
  await settled();
  assert.deepEqual(played, ['最终只说这一句。']);
  late(
    new Response(
      new ReadableStream({
        cancel: () => {
          cancelled++;
        },
      }),
    ),
  );
  await settled();
  assert.equal(cancelled, 1);
  assert.equal(queue.busy(), false);
  assert.equal(phases[phases.length - 1], 'idle');
});

test('打断时释放已返回的预取流和迟到流，延迟的起播回调不污染新一轮或完成状态', async (t) => {
  let release!: (audio: Response) => void;
  const old = '这是之前那一段还没返回的合成结果。';
  const next = '新的一轮可以播放。';
  let cancelled = 0;
  const stream = () =>
    new Response(
      new ReadableStream({
        cancel: () => {
          cancelled++;
        },
      }),
    );
  let lateStart!: () => void;
  const { queue, phases, played } = recorder({
    async synthesize(text) {
      if (text === old) return new Promise<Response>((resolve) => (release = resolve));
      return text === next ? new Blob([text]) : stream();
    },
    async play(audio, _signal, started) {
      played.push(await audio.text());
      lateStart = started;
    },
  });
  t.after(queue.dispose);
  queue.append(old);
  queue.finish(old + '这是被打断的预取。');
  await settled();
  queue.interrupt();
  queue.begin();
  queue.finish(next);
  release(stream());
  await settled();
  assert.equal(cancelled, 2);
  assert.deepEqual(played, [next]);
  lateStart();
  assert.equal(phases[phases.length - 1], 'idle');
});

test('首段等待和长度上限不会拆开英文、千分位和小数，也不拆开代理对', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [head, tail, token] of [
    ['屏幕上这行是你刚刚输入的 Work', 'Buddy 名字。', 'WorkBuddy'],
    ['屏幕上显示的模型版本就是 GPT-', '6.3 这个型号。', 'GPT-6.3'],
    ['今天结算单的实际总价是一共 12,', '345.67 元。', '12,345.67'],
    ['这张结算单上写的今天的总价是 12.', '38 元。', '12.38'],
    ['鱼'.repeat(46) + '20', '26年12月。', '2026'],
    ['鱼'.repeat(16) + '\ud83d', '\udc33好可爱。', '🐳'],
  ]) {
    const { queue, requested, played } = recorder();
    t.after(queue.dispose);
    queue.append(head);
    t.mock.timers.tick(160);
    queue.append(tail);
    queue.finish();
    await settled();
    assert.ok(
      requested.some((text) => text.includes(token)),
      JSON.stringify(requested),
    );
    assert.equal(played.join('').replace(/ /gu, ''), (head + tail).replace(/ /gu, ''));
  }
});

test('整轮长度上限恰好落在代理对中间时不合成半个字符，也不重复前文', async (t) => {
  const { queue, requested, played } = recorder();
  t.after(queue.dispose);
  const prefix = '鱼'.repeat(5999);
  queue.append(prefix + '🐳');
  queue.finish(prefix + '🐳');
  await settled();
  assert.equal(requested.join(''), prefix);
  assert.equal(played.join(''), prefix);
});
