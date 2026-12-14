/** 流式服务实际交付首字节，不提前发布半截缓存，多个订阅者各自拥有取消权。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerVoiceProvider, resetVoiceProviders } from './registry.ts';
import { createVoiceService, type VoiceService } from './speak.ts';
import type { SynthInput } from './types.ts';

/** 人工闸门使“首字节早于完成”的断言不依赖机器速度。 */
function gate() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { ready, open };
}
/** 完全隔离的数据目录与上游生成器。 */
async function withStream(
  render: (input: SynthInput) => AsyncIterable<Uint8Array>,
  run: (service: VoiceService) => Promise<void>,
  prune?: Parameters<typeof createVoiceService>[0]['prune'],
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'bigfish-stream-'));
  registerVoiceProvider({
    id: 'stream',
    name: 'Test',
    voices: [{ id: 'a', name: 'A' }],
    stream: render,
    synthesize: async () => {
      throw new Error('Must use the same streaming synthesis');
    },
  });
  try {
    await run(createVoiceService({ userRoot: root, configuredVoice: () => 'stream/a', prune }));
  } finally {
    resetVoiceProviders();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
}

test('首字节可在上游完成前读取；完整请求与多个流订阅只合成一次，缓存字节完全相同', async () => {
  const last = gate();
  let calls = 0;
  await withStream(
    async function* () {
      calls++;
      yield new Uint8Array([1, 2]);
      await last.ready;
      yield new Uint8Array([3]);
    },
    async (service) => {
      const first = await service.stream!({ text: '第一批声音' });
      assert.ok(first.ok && 'stream' in first);
      const reader = first.stream[Symbol.asyncIterator]();
      assert.deepEqual((await reader.next()).value, new Uint8Array([1, 2]));
      const whole = service.speak({ text: '第一批声音' });
      const second = await service.stream!({ text: '第一批声音' });
      assert.ok(second.ok && 'stream' in second);
      last.open();
      const chunks: number[] = [];
      for await (const chunk of second.stream) chunks.push(...chunk);
      assert.deepEqual(chunks, [1, 2, 3]);
      assert.deepEqual((await reader.next()).value, new Uint8Array([3]));
      assert.equal((await reader.next()).done, true);
      const result = await whole;
      assert.ok(result.ok);
      assert.deepEqual([...(await readFile(result.file))], [1, 2, 3]);
      assert.equal(calls, 1);
      const cached = await service.stream!({ text: '第一批声音' });
      assert.ok(cached.ok && 'file' in cached);
      assert.equal(calls, 1);
    },
  );
});

test('关闭一个流不取消另一订阅；最后一个订阅取消立即中止上游', async () => {
  const final = gate();
  let upstream: AbortSignal | undefined;
  await withStream(
    async function* ({ signal }) {
      upstream = signal;
      yield new Uint8Array([1]);
      await final.ready;
    },
    async (service) => {
      const a = new AbortController();
      const first = await service.stream!({ text: '共享取消' }, a.signal);
      const second = await service.stream!({ text: '共享取消' });
      assert.ok(first.ok && 'stream' in first && second.ok && 'stream' in second);
      a.abort();
      assert.equal(upstream?.aborted, false);
      second.dispose();
      assert.equal(upstream?.aborted, true);
      final.open();
    },
  );
});

test('缓存逐文件清理不拖住流的末尾或下一句，连续落盘合并补扫并容忍清理失败', async () => {
  const release = gate();
  const retried = gate();
  let scans = 0;
  await withStream(
    async function* () {
      yield new Uint8Array([1]);
    },
    async (service) => {
      const abort = new AbortController();
      const timeout = setTimeout(() => abort.abort(), 2000);
      try {
        const first = await service.stream!({ text: '首句' }, abort.signal);
        assert.ok(first.ok && 'stream' in first);
        for await (const chunk of first.stream) assert.equal(chunk.length, 1);
        for (const text of ['下一句', '第三句']) {
          const next = await service.speak({ text }, abort.signal);
          assert.ok(next.ok);
          assert.deepEqual([...(await readFile(next.file))], [1]);
        }
        assert.equal(scans, 1);
        release.open();
        await retried.ready;
        assert.equal(scans, 2);
      } finally {
        clearTimeout(timeout);
        release.open();
      }
    },
    async () => {
      scans++;
      if (scans === 1) {
        await release.ready;
        throw new Error('磁盘忙');
      }
      retried.open();
      return 0;
    },
  );
});

test('即时语音在普通播报结束前收到首包，普通播报仍串行且全局有界', async () => {
  const firstStarted = gate();
  const firstDone = gate();
  const started: string[] = [];
  await withStream(
    async function* ({ text }) {
      started.push(text);
      if (text === '正在播报') {
        firstStarted.open();
        await firstDone.ready;
      }
      yield new Uint8Array([1]);
    },
    async (service) => {
      const first = service.speak({ text: '正在播报' });
      let next: ReturnType<VoiceService['speak']> | undefined;
      try {
        await firstStarted.ready;
        next = service.speak({ text: '等待播报' });
        const live = await service.stream!({ text: '现在就回答' }, AbortSignal.timeout(1000));
        assert.ok(live.ok && 'stream' in live);
        for await (const chunk of live.stream) assert.deepEqual(chunk, new Uint8Array([1]));
        assert.deepEqual(started, ['正在播报', '现在就回答']);
      } finally {
        firstDone.open();
        await Promise.all([first, next]);
      }
      assert.deepEqual(started, ['正在播报', '现在就回答', '等待播报']);
    },
  );
});

test('两路都忙时下一段交给先空出的连接，不等仍在合成的长句', async () => {
  const long = gate();
  const short = gate();
  const started: string[] = [];
  await withStream(
    async function* ({ text }) {
      started.push(text);
      yield new Uint8Array([1]);
      if (text === '长句') await long.ready;
      if (text === '短句') await short.ready;
    },
    async (service) => {
      const first = await service.stream!({ text: '长句' });
      const second = await service.stream!({ text: '短句' });
      assert.ok(first.ok && 'stream' in first && second.ok && 'stream' in second);
      const abort = new AbortController();
      const timeout = setTimeout(() => abort.abort(), 2000);
      try {
        // 先观察到一个请求因限额被拒绝，就能确定另一个确实已排队。
        const pending = ['下句甲', '下句乙'].map((text) => service.stream!({ text }, abort.signal));
        const busy = await Promise.race(pending);
        assert.ok(!busy.ok && busy.reason === 'voice-busy');
        assert.deepEqual(started, ['长句', '短句']);
        short.open();
        const next = (await Promise.all(pending)).find((result) => result.ok);
        assert.ok(next?.ok && 'stream' in next);
        for await (const chunk of next.stream) assert.deepEqual(chunk, new Uint8Array([1]));
        assert.equal(started.length, 3);
      } finally {
        clearTimeout(timeout);
        long.open();
        short.open();
        for await (const chunk of first.stream) assert.equal(chunk.length, 1);
        for await (const chunk of second.stream) assert.equal(chunk.length, 1);
      }
    },
  );
});

test('打断尚在排队的旧段立即归还名额，新回复能在两条连接仍忙时入队', async () => {
  const finish = gate();
  const started: string[] = [];
  await withStream(
    async function* ({ text }) {
      started.push(text);
      yield new Uint8Array([1]);
      await finish.ready;
    },
    async (service) => {
      const first = await service.stream!({ text: '在播甲' });
      const second = await service.stream!({ text: '在播乙' });
      assert.ok(first.ok && 'stream' in first && second.ok && 'stream' in second);
      try {
        const abort = new AbortController();
        const stale = ['旧段甲', '旧段乙'].map((text) => service.stream!({ text }, abort.signal));
        const busy = await Promise.race(stale);
        assert.ok(!busy.ok && busy.reason === 'voice-busy');
        abort.abort();
        assert.ok((await Promise.all(stale)).every((result) => !result.ok));
        const fresh = ['新段甲', '新段乙'].map((text) => service.stream!({ text }));
        const full = await Promise.race(fresh);
        assert.ok(!full.ok && full.reason === 'voice-busy');
        finish.open();
        const next = (await Promise.all(fresh)).find((result) => result.ok);
        assert.ok(next?.ok && 'stream' in next);
        for await (const chunk of next.stream) assert.equal(chunk.length, 1);
        assert.equal(started.length, 3);
        assert.match(started[2], /^新段/u);
      } finally {
        finish.open();
        for await (const chunk of first.stream) assert.equal(chunk.length, 1);
        for await (const chunk of second.stream) assert.equal(chunk.length, 1);
      }
    },
  );
});

test('首字节前错误返回受控失败；已经交付字节的错误终止流且不缓存半截', async () => {
  let calls = 0;
  await withStream(
    async function* ({ text }) {
      calls++;
      if (text === '部分失败') yield new Uint8Array([1]);
      throw new Error('private upstream detail');
    },
    async (service) => {
      const failed = await service.stream!({ text: '初始失败' });
      assert.ok(!failed.ok);
      assert.equal(failed.reason, 'generate-error');
      assert.doesNotMatch(failed.message, /private/);
      for (let repeat = 0; repeat < 2; repeat++) {
        const partial = await service.stream!({ text: '部分失败' });
        assert.ok(partial.ok && 'stream' in partial);
        await assert.rejects(async () => {
          for await (const chunk of partial.stream) {
            assert.ok(chunk.length);
          }
        }, /stream failed/);
        partial.dispose();
      }
      assert.equal(calls, 3);
    },
  );
});
