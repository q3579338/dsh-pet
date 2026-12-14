import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PetRouteDeps } from './types.ts';
import { handleConversationRoutes } from './voice-conversation.ts';

test('连续语音只接受指定方法和本通编号，事件流断开必须释放会话', async () => {
  const calls: unknown[] = [];
  const deps = {
    voiceConversation: {
      options: () => ({ workbuddy: true, source: 'workbuddy', model: 'deepseek-v4-flash' }),
      start: async (...args: unknown[]) => {
        calls.push(args);
        return { ok: true, sessionId: 'test-session', model: 'deepseek-v4-flash' };
      },
      touch: (id: string) => id === 'test-session',
      stop: (id: string) => calls.push(id),
      events: () => ({
        async *[Symbol.asyncIterator]() {
          yield new TextEncoder().encode('{"type":"ping"}\n');
        },
      }),
      audio: async (...args: unknown[]) => calls.push(args),
      end: (...args: unknown[]) => calls.push(args),
    },
  } as unknown as PetRouteDeps;
  const route = (action: string, method: string, body?: string) =>
    handleConversationRoutes(deps, {
      url: new URL('http://localhost/dsh-pet-7340/voice/conversation/' + action),
      rest: 'voice/conversation/' + action.split('?')[0],
      method,
      body,
    });
  assert.equal((await route('options', 'POST'))?.kind, 'json');
  const badJson = await route('start', 'POST', '{');
  assert.ok(badJson?.kind === 'json' && badJson.status === 400);
  for (const expected of [{ source: 'codex' }, { source: 'workbuddy', model: 'changed' }]) {
    const stale = await route('start', 'POST', JSON.stringify({ petId: 'fish', styleId: 'dango', ...expected }));
    assert.ok(stale?.kind === 'json' && stale.status === 200);
    assert.deepEqual(stale.obj, {
      ok: false,
      reason: 'bad-request',
      message: '连接来源或语音模型已切换，请重新开始语音。',
    });
  }
  assert.equal(calls.length, 0);
  const start = await route('start', 'POST', '{"petId":"fish","styleId":"starbell"}');
  assert.ok(start?.kind === 'json' && (start.obj as { ok: boolean }).ok);
  const unknown = await route('events?sessionId=other', 'GET');
  assert.ok(unknown?.kind === 'json' && !(unknown.obj as { ok: boolean }).ok);
  const events = await route('events?sessionId=test-session', 'GET');
  assert.equal(events?.kind, 'stream');
  if (events?.kind === 'stream') {
    assert.equal(events.contentType, 'application/x-ndjson');
    events.dispose();
  }
  assert.ok(calls.includes('test-session'));
  await route('audio', 'POST', '{"sessionId":"test-session","utterance":1,"sequence":0,"audio":"AAECAw=="}');
  assert.deepEqual(calls[calls.length - 1], ['test-session', 1, 0, 'AAECAw==']);
  await route('end', 'POST', '{"sessionId":"test-session","utterance":1,"sequence":1,"audio":"AgM="}');
  assert.deepEqual(calls.slice(-2), [
    ['test-session', 1, 1, 'AgM='],
    ['test-session', 1],
  ]);
  const count = calls.length;
  await route('end', 'POST', '{"sessionId":"test-session","utterance":2,"sequence":0,"audio":42}');
  assert.equal(calls.length, count);
  await route('end', 'POST', '{"sessionId":"test-session","utterance":3}');
  assert.deepEqual(calls[calls.length - 1], ['test-session', 3]);
  for (const body of ['null', '[]', '{}', '{"sessionId":"../private"}']) {
    const result = await route('audio', 'POST', body);
    assert.ok(result?.kind === 'json' && !(result.obj as { ok: boolean }).ok);
  }
});

test('服务端只接受来自当前 Codex 自定义通话的指定档位，防止错误用量', async () => {
  const speeds: unknown[] = [];
  const deps = {
    voiceConversation: {
      options: () => ({ source: 'codex', model: 'gpt-6.3-astra' }),
      start: async (...args: unknown[]) => {
        speeds.push(args[3]);
        return { ok: true };
      },
    },
  } as unknown as PetRouteDeps;
  const route = async (source: string, speed: unknown) =>
    handleConversationRoutes(deps, {
      url: new URL('http://localhost/dsh-pet-7340/voice/conversation/start'),
      method: 'POST',
      rest: 'voice/conversation/start',
      body: JSON.stringify({ source, speed, petId: 'test', styleId: 'starbell' }),
    });
  for (const invalid of ['priority', 'ultrafast', '', false, null, {}, ['fast']]) await route('codex', invalid);
  await route('workbuddy', 'fast');
  await route('codex', 'fast');
  await route('codex', 'standard');
  assert.deepEqual(speeds, ['fast', 'standard']);
});
