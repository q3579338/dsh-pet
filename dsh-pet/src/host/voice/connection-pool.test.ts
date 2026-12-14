/** 连接复用不改声音或文本，并隔离旧轮帧、取消、断连和迟到的准备请求。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runSession } from '@andresaya/edge-tts/dist/core/session.js';
import { createSpeechConnectionPool, type SpeechSocket } from './connection-pool.ts';

class FakeSocket implements SpeechSocket {
  binaryType = '';
  readyState = 1;
  onopen: SpeechSocket['onopen'] = null;
  onmessage: SpeechSocket['onmessage'] = null;
  onerror: SpeechSocket['onerror'] = null;
  onclose: SpeechSocket['onclose'] = null;
  sent: string[] = [];
  closed = 0;
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed++;
    this.readyState = 3;
    queueMicrotask(() => this.onclose?.({ code: 1000 }));
  }
  receive(data: unknown): void {
    this.onmessage?.({ data });
  }
}
/** 让虚拟本段关闭事件与异步准备落地。 */
async function tick(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

/** 验证请求实际发往一次性连接，且本段结束后物理关闭。 */
function checkFallback(pool: ReturnType<typeof createSpeechConnectionPool>): void {
  const raw = new FakeSocket();
  const socket = pool.take(() => raw);
  const text = 'X-RequestId:single\r\nPath:ssml\r\n\r\n单独合成';
  socket.send(text);
  assert.deepEqual(raw.sent, [text]);
  socket.close();
  assert.equal(raw.closed, 1);
}

test('没有通话所有者时保留普通直连的原始连接', () => {
  const pool = createSpeechConnectionPool({ connect: async () => assert.fail() });
  const raw = new FakeSocket();
  assert.equal(
    pool.take(() => raw),
    raw,
  );
});

test('一个已准备的连接顺序传输两个实际 SSML，本段结束不物理断连，旧文本与二进制帧被隔离', async () => {
  const raw = new FakeSocket();
  let connects = 0;
  const pool = createSpeechConnectionPool({
    connect: async () => {
      connects++;
      return raw;
    },
  });
  await pool.prepare('call', true);
  const fallback = (): SpeechSocket => {
    assert.fail('Should reuse warm connection');
  };
  const first = pool.take(fallback);
  let opened = 0,
    ended = 0;
  first.onopen = () => opened++;
  first.onclose = () => ended++;
  first.onmessage = () => first.close();
  first.send('X-RequestId:a\r\nPath:ssml\r\n\r\n星铃 +18Hz');
  await tick();
  raw.receive('X-RequestId:a\r\nPath:turn.end\r\n\r\n');
  await tick();
  assert.equal(opened, 1);
  assert.equal(ended, 1);
  assert.equal(raw.closed, 0);
  const second = pool.take(fallback);
  let received = 0;
  second.onmessage = () => received++;
  second.send('X-RequestId:b\r\nPath:ssml\r\n\r\n团子 +48Hz');
  raw.receive('Path:turn.end\r\n\r\n');
  assert.equal(received, 0);
  raw.receive('X-RequestId:a\r\nPath:turn.end\r\n\r\n');
  const oldHead = new TextEncoder().encode('X-RequestId:a\r\nPath:audio\r\n');
  const oldFrame = new Uint8Array(2 + oldHead.length + 3);
  oldFrame[0] = oldHead.length >> 8;
  oldFrame[1] = oldHead.length & 255;
  oldFrame.set(oldHead, 2);
  raw.receive(oldFrame.buffer);
  assert.equal(received, 0);
  raw.receive('X-RequestId:b\r\nPath:turn.end\r\n\r\n');
  second.close();
  await tick();
  assert.equal(received, 1);
  assert.equal(connects, 1);
  assert.deepEqual(raw.sent, [
    'X-RequestId:a\r\nPath:ssml\r\n\r\n星铃 +18Hz',
    'X-RequestId:b\r\nPath:ssml\r\n\r\n团子 +48Hz',
  ]);
  await pool.prepare('call', false);
  assert.equal(raw.closed, 1);
});

test('未完成一段就取消必须关闭物理连接；重开连接后取消旧所有者不影响新通话', async () => {
  const raw: FakeSocket[] = [];
  const pool = createSpeechConnectionPool({
    connect: async () => {
      const socket = new FakeSocket();
      raw.push(socket);
      return socket;
    },
  });
  await pool.prepare('old', true);
  const first = pool.take(() => new FakeSocket());
  let closed = 0;
  first.onclose = () => closed++;
  first.close();
  await tick();
  assert.equal(raw[0].closed, 1);
  assert.equal(closed, 1);
  await pool.prepare('new', true);
  await pool.prepare('old', false);
  assert.equal(raw[1].closed, 0);
  assert.equal(await pool.prepare('old', true), false);
  await pool.prepare('new', false);
  assert.equal(raw[1].closed, 1);
});

test('结束发生在连接尚未创建完之前，迟到连接不保留，不重新上传或生成台词', async () => {
  const raw = new FakeSocket();
  let ready!: (socket: SpeechSocket) => void;
  const pool = createSpeechConnectionPool({
    connect: () =>
      new Promise((resolve) => {
        ready = resolve;
      }),
  });
  const pending = pool.prepare('call', true);
  await pool.prepare('call', false);
  ready(raw);
  assert.equal(await pending, false);
  assert.equal(raw.closed, 1);
  assert.deepEqual(raw.sent, []);
});

test('连接被占用时独立请求走原来的连接，不混入当前 SSML；网络错误不会留下可复用的连接', async () => {
  const raw = new FakeSocket(),
    fallback = new FakeSocket();
  const pool = createSpeechConnectionPool({ connect: async () => raw });
  await pool.prepare('call', true);
  const first = pool.take(() => fallback);
  assert.notEqual(first, fallback);
  checkFallback(pool);
  let failed = 0;
  first.onerror = () => failed++;
  raw.onerror?.({ error: new Error('closed') });
  assert.equal(failed, 1);
  assert.equal(raw.closed, 1);
  checkFallback(pool);
  await pool.prepare('call', false);
});

test('无持续请求的准备连接会自动到期关闭', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const raw = new FakeSocket();
  const pool = createSpeechConnectionPool({ connect: async () => raw, idleMs: 18000 });
  await pool.prepare('call', true);
  t.mock.timers.tick(18000);
  assert.equal(raw.closed, 1);
  await pool.prepare('call', false);
});

test('在原定过期前开口会让已准备的连接活到首句抵达', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const raw = new FakeSocket();
  const pool = createSpeechConnectionPool({ connect: async () => raw, idleMs: 1000 });
  await pool.prepare('call', true);
  t.mock.timers.tick(900);
  await pool.prepare('call', true);
  t.mock.timers.tick(200);
  assert.equal(raw.closed, 0);
  pool.take(() => assert.fail('Speech should reuse the refreshed connection'));
  await pool.prepare('call', false);
  assert.equal(raw.closed, 1);
});

test('开口打断关闭旧连接后自动补回准备；结束通话会取消补回，不在后台无限重连', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets: FakeSocket[] = [];
  const pool = createSpeechConnectionPool({
    connect: async () => {
      const raw = new FakeSocket();
      sockets.push(raw);
      return raw;
    },
  });
  await pool.prepare('call', true);
  pool.take(() => assert.fail()).close();
  t.mock.timers.tick(80);
  await tick();
  assert.equal(sockets.length, 2);
  const next = pool.take(() => assert.fail('New utterance must find a prepared connection'));
  next.close();
  await pool.prepare('call', false);
  t.mock.timers.tick(20000);
  await tick();
  assert.equal(sockets.length, 2);
  assert.ok(sockets.every((raw) => raw.closed > 0));
});

test('备用连接在首段传输时准备，打断后下一轮立即租用，结束时全部关闭', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets: FakeSocket[] = [];
  const pool = createSpeechConnectionPool({
    capacity: 2,
    connect: async () => {
      const raw = new FakeSocket();
      sockets.push(raw);
      return raw;
    },
  });
  await pool.prepare('call', true);
  const first = pool.take(() => assert.fail('First utterance should be prepared'));
  await tick();
  assert.equal(sockets.length, 2);
  first.send('X-RequestId:old\r\nPath:ssml\r\n\r\n旧回复');
  first.close();
  const next = pool.take(() => assert.fail('Barge-in must use the already prepared spare'));
  let received = 0;
  next.onmessage = () => received++;
  next.send('X-RequestId:new\r\nPath:ssml\r\n\r\n新回复');
  sockets[0].receive('X-RequestId:old\r\nPath:turn.end\r\n\r\n');
  assert.equal(received, 0);
  sockets[1].receive('X-RequestId:new\r\nPath:turn.end\r\n\r\n');
  assert.equal(received, 1);
  next.close();
  await tick();
  // 活跃连接与备用连接总数始终有界；反复准备不会继续开连接。
  for (let i = 0; i < 5; i++) await pool.prepare('call', true);
  assert.equal(sockets.filter((raw) => raw.readyState <= 1).length, 2);
  await pool.prepare('call', false);
  t.mock.timers.tick(20000);
  await tick();
  assert.ok(sockets.every((raw) => raw.closed > 0));
  assert.equal(sockets.length, 3);
});

test('备用连接准备期间不会混用已有合成，迟到连接随结束释放', async () => {
  const raw = new FakeSocket(),
    late = new FakeSocket();
  let finish!: (socket: SpeechSocket) => void;
  let connects = 0;
  const pool = createSpeechConnectionPool({
    capacity: 2,
    connect: async () =>
      ++connects === 1
        ? raw
        : new Promise((resolve) => {
            finish = resolve;
          }),
  });
  await pool.prepare('call', true);
  pool.take(() => assert.fail());
  await tick();
  checkFallback(pool);
  await pool.prepare('call', false);
  finish(late);
  await tick();
  assert.equal(connects, 2);
  assert.equal(raw.closed, 1);
  assert.equal(late.closed, 1);
});

test('两条连接同时传输时第三段不占用旧租约，反复准备也不会扩容', async () => {
  let connects = 0;
  const pool = createSpeechConnectionPool({
    capacity: 2,
    connect: async () => {
      connects++;
      return new FakeSocket();
    },
  });
  await pool.prepare('call', true);
  const first = pool.take(() => assert.fail());
  await tick();
  const second = pool.take(() => assert.fail());
  assert.notEqual(first, second);
  checkFallback(pool);
  for (let i = 0; i < 5; i++) await pool.prepare('call', true);
  assert.equal(connects, 2);
  await pool.prepare('call', false);
});

test('两条空闲连接中优先用已握手的一条，首句不等仍在连接的那条', async () => {
  const pending = new FakeSocket();
  pending.readyState = 0;
  const ready = new FakeSocket();
  const sockets = [pending, ready];
  const pool = createSpeechConnectionPool({ capacity: 2, connect: async () => sockets.shift()! });
  await pool.prepare('call', true);
  await pool.prepare('call', true);
  const lease = pool.take(() => assert.fail('应当复用已经准备好的连接'));
  lease.onopen = () => lease.send('X-RequestId:one\r\nPath:ssml\r\n\r\n首句');
  await tick();
  assert.equal(ready.sent.length, 1);
  assert.equal(pending.sent.length, 0);
  await pool.prepare('call', false);
});

test('两只宠物共用有界连接池，后一通结束不能打断前一通或触发重复预热', async () => {
  const sockets: FakeSocket[] = [];
  const pool = createSpeechConnectionPool({
    capacity: 2,
    connect: async () => {
      const raw = new FakeSocket();
      sockets.push(raw);
      return raw;
    },
  });
  await pool.prepare('a', true);
  const first = pool.take(() => assert.fail());
  await tick();
  first.send('X-RequestId:a\r\nPath:ssml\r\n\r\n星铃');
  let received = 0;
  first.onmessage = () => received++;
  await pool.prepare('b', true);
  await pool.prepare('b', false);
  assert.equal(sockets[0].closed, 0);
  assert.equal(sockets.length, 2);
  assert.equal(await pool.prepare('b', true), false);
  sockets[0].receive('X-RequestId:a\r\nPath:turn.end\r\n\r\n');
  assert.equal(received, 1);
  first.close();
  await pool.prepare('a', false);
  assert.ok(sockets.every((socket) => socket.closed === 1));
});

test('刚借出尚未发送 SSML 以及已打断的租约均不接收迟到音频', async () => {
  const raw = new FakeSocket();
  const pool = createSpeechConnectionPool({ connect: async () => raw });
  await pool.prepare('call', true);
  const first = pool.take(() => assert.fail());
  first.send('X-RequestId:old\r\nPath:ssml\r\n\r\n上一句');
  raw.receive('X-RequestId:old\r\nPath:turn.end\r\n\r\n');
  first.close();
  const second = pool.take(() => assert.fail());
  let received = 0;
  second.onmessage = () => received++;
  raw.receive('X-RequestId:old\r\nPath:turn.end\r\n\r\n');
  second.send('X-RequestId:new\r\nPath:ssml\r\n\r\n下一句');
  second.close();
  raw.receive('X-RequestId:new\r\nPath:turn.end\r\n\r\n');
  assert.equal(received, 0);
  assert.equal(raw.closed, 1);
  await pool.prepare('call', false);
});

test('主动取消握手引发的延迟错误不让下一通等待网络错误的退避时间', async () => {
  const pending = new FakeSocket();
  pending.readyState = 0;
  const ready = new FakeSocket();
  const sockets = [pending, ready];
  const pool = createSpeechConnectionPool({ connect: async () => sockets.shift()! });
  await pool.prepare('old', true);
  await pool.prepare('old', false);
  pending.onerror?.({ error: new Error('连接在握手中取消') });
  assert.equal(await pool.prepare('new', true), true);
  assert.equal(pool.take(() => assert.fail()).readyState, 1);
  await pool.prepare('new', false);
});

async function checkSdkSession(fallback: boolean): Promise<void> {
  for (const outcome of ['complete', 'abort', 'disconnect', 'unidentified-end']) {
    const raw = new FakeSocket();
    const pool = createSpeechConnectionPool({ connect: async () => (fallback ? new FakeSocket() : raw) });
    await pool.prepare('call', true);
    if (fallback) pool.take(() => assert.fail());
    const abort = new AbortController();
    const received: number[] = [];
    // 直接用 SDK 的会话解析器，唯一可能的传输对象是本地模拟连接。
    const session = runSession(() => pool.take(() => (fallback ? raw : assert.fail())), {
      configMessage: 'Path:speech.config\r\n\r\n{}',
      ssmlMessage: 'X-RequestId:test\r\nPath:ssml\r\n\r\n片段',
      signal: abort.signal,
      timeout: 2000,
      onAudio: (bytes) => received.push(...bytes),
      onBoundary: () => {},
      toError: () => new Error('模拟连接错误'),
    });
    if (fallback) raw.onopen?.({});
    await tick();
    const head = new TextEncoder().encode('X-RequestId:test\r\nPath:audio\r\n');
    raw.receive(Uint8Array.of(0, head.length, ...head, 7, 8).buffer);
    assert.deepEqual(received, [7, 8]);
    if (outcome === 'complete') {
      raw.receive('X-RequestId:test\r\nPath:turn.end\r\n\r\n');
      await session;
      assert.equal(raw.closed, fallback ? 1 : 0);
    } else if (outcome === 'abort') {
      abort.abort(new Error('主动打断'));
      await assert.rejects(session, /主动打断/u);
      assert.equal(raw.closed, 1);
    } else {
      if (outcome === 'unidentified-end') raw.receive('Path:turn.end\r\n\r\n');
      raw.readyState = 3;
      raw.onclose?.({ code: 1006 });
      await assert.rejects(session, /turn\.end/u);
    }
    await pool.prepare('call', false);
  }
}

test('SDK 预热连接正常结束可复用，打断保留取消原因，掉线不交付半截缓存', () => checkSdkSession(false));
test('SDK 通话中临时直连正常结束会关闭，打断保留取消原因，掉线不交付半截缓存', () => checkSdkSession(true));

test('短时断网后下次开口可预热，连续失败逐步退避，不自动重发语音', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const sockets: FakeSocket[] = [];
  const pool = createSpeechConnectionPool({
    connect: async () => {
      const raw = new FakeSocket();
      sockets.push(raw);
      return raw;
    },
  });
  await pool.prepare('call', true);
  sockets[0].onerror?.({});
  t.mock.timers.tick(1999);
  assert.equal(await pool.prepare('call', true), false);
  t.mock.timers.tick(1);
  assert.equal(await pool.prepare('call', true), true);
  sockets[1].onerror?.({});
  t.mock.timers.tick(3999);
  assert.equal(await pool.prepare('call', true), false);
  t.mock.timers.tick(1);
  assert.equal(await pool.prepare('call', true), true);
  sockets[2].onopen?.({});
  sockets[2].onerror?.({});
  t.mock.timers.tick(2000);
  assert.equal(await pool.prepare('call', true), true);
  assert.ok(sockets.every((raw) => !raw.sent.length));
  await pool.prepare('call', false);
});
