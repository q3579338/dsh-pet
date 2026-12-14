import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { AiTextMessage } from '../ai-transport.ts';
import type { CodexClient, CodexNotification } from './client.ts';
import { CodexVoiceSession } from './voice-thread.ts';
import { CODEX_VOICE_MODEL } from '../../shared/voice-conversation.ts';

function fixture(model = CODEX_VOICE_MODEL, fast = true, replyTier?: string | null) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const listeners = new Set<(event: CodexNotification) => void>();
  const close = new Set<(err: Error) => void>();
  const matching = (method: string) => calls.filter((row) => row.method === method);
  const send = (method: string, params: Record<string, unknown>) => {
    for (const fn of listeners) fn({ method, params });
  };
  let alive = true;
  const client = {
    isAlive: () => alive,
    onClose(fn: (err: Error) => void) {
      close.add(fn);
      return () => close.delete(fn);
    },
    onNotification(fn: (event: CodexNotification) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async request(method: string, params: Record<string, unknown>) {
      calls.push({ method, params });
      if (method === 'config/read') return { config: { mcp_servers: { test: { enabled: true } } } };
      if (method === 'thread/start')
        return {
          model,
          serviceTier: replyTier === undefined ? params.serviceTier : replyTier,
          thread: { id: 'thread-' + matching(method).length },
        };
      if (method !== 'turn/start') return {};
      const threadId = params.threadId,
        turnId = 'turn-' + matching(method).length;
      const base = { threadId, turnId };
      const input = (params.input as { text: string }[])[0].text;
      send('item/started', { ...base, item: { type: 'agentMessage', phase: 'commentary', id: 'thinking' } });
      const delta = '好好';
      send('item/agentMessage/delta', { ...base, itemId: 'thinking', delta: '过渡提示' });
      send('item/agentMessage/delta', { ...base, threadId: 'other', itemId: 'answer', delta: '另一只' });
      send('item/agentMessage/delta', { ...base, turnId: 'old', itemId: 'answer', delta: '过期' });
      send('item/agentMessage/delta', { ...base, itemId: 'answer', delta });
      if (!input.includes('打断我')) {
        send('item/completed', { ...base, item: { type: 'agentMessage', id: 'answer', text: delta + '呀。' } });
        send('item/agentMessage/delta', { ...base, itemId: 'answer', delta });
        send('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
      }
      return { turn: { id: turnId } };
    },
  };
  const stop = () => {
    alive = false;
    for (const fn of close) fn(Error('closed'));
  };
  const session = new CodexVoiceSession('isolated', {
    open: async () => client as unknown as CodexClient,
    models: async () => [
      { id: model, name: 'fixture', effort: 'low', isDefault: true, ...(fast ? { fast: true as const } : {}) },
    ],
    reset: stop,
    dispose: stop,
  });
  const history: AiTextMessage[] = [];
  const ask = async (content: string, system = '角色', signal = new AbortController().signal) => {
    const messages: AiTextMessage[] = [...history, { role: 'user', content }];
    let answer = '';
    for await (const item of session.stream({ system, messages }, signal)) answer += item.text;
    history.push({ role: 'user', content }, { role: 'assistant', content: answer });
    return answer;
  };
  return {
    session,
    matching,
    send,
    ask,
    history,
    listeners,
    close,
    inputs: () => matching('turn/start').map((row) => (row.params.input as { text: string }[])[0].text),
  };
}

test('语音只预建临时对话，连续两轮只发新增语句，保留叠词且不读过程说明、补发及迟到片段', async () => {
  const f = fixture();
  try {
    await f.session.prepare('角色');
    assert.equal(f.inputs().length, 0);
    f.send('account/updated', { reason: 'workspaceRoutingReady' });
    assert.equal(await f.ask('一'), '好好呀。');
    assert.equal(await f.ask('二'), '好好呀。');
    assert.deepEqual(f.inputs(), ['用户：一', '用户：二']);
    const opened = f.matching('thread/start');
    assert.equal(opened.length, 1);
    assert.equal(opened[0].params.serviceTier, 'default');
    assert.equal(opened[0].params.ephemeral, true);
    assert.equal(opened[0].params.sandbox, 'read-only');
    assert.equal((opened[0].params.config as Record<string, unknown>)['mcp_servers.test.enabled'], false);
    for (const { params } of f.matching('turn/start')) {
      assert.equal(params.model, 'gpt-6.3-astra');
      assert.equal(params.effort, 'low');
    }
    assert.equal(f.close.size, 0);
  } finally {
    f.session.dispose();
  }
  assert.equal(f.listeners.size, 0);
});

test('变更记忆或截断历史时重建，模型看不到已移出窗口的对话', async () => {
  const f = fixture();
  try {
    await f.session.prepare('角色');
    await f.ask('旧名字');
    await f.ask('新名字', '新记忆');
    assert.equal(f.inputs()[1], '用户：旧名字\n\n大肥鱼：好好呀。\n\n用户：新名字');
    f.history.splice(0, 2);
    await f.ask('你记住了吗', '新记忆');
    assert.equal(f.inputs()[2], '用户：新名字\n\n大肥鱼：好好呀。\n\n用户：你记住了吗');
    assert.equal(f.matching('thread/start').length, 3);
    assert.equal(f.matching('thread/unsubscribe').length, 2);
  } finally {
    f.session.dispose();
  }
});

test('插话精确中止对应轮，不重放、不把半句写入新一轮', async () => {
  const f = fixture(),
    controller = new AbortController();
  try {
    await f.session.prepare('角色');
    const interrupted = f.ask('打断我', '角色', controller.signal);
    await setImmediate();
    controller.abort();
    const next = f.ask('接着聊');
    await assert.rejects(interrupted);
    assert.equal(await next, '好好呀。');
    assert.deepEqual(f.inputs(), ['用户：打断我', '用户：接着聊']);
    assert.deepEqual(
      f.matching('turn/interrupt').map((call) => call.params),
      [{ threadId: 'thread-1', turnId: 'turn-1' }],
    );
    assert.equal(f.matching('thread/start').length, 2);
    assert.equal(f.matching('thread/unsubscribe').length, 1);
  } finally {
    f.session.dispose();
  }
});

test('切换账号立即结束通话，账号未提供 6.3 时不降级到其他模型', async () => {
  const f = fixture();
  let ended = 0;
  await f.session.prepare('角色', () => ended++);
  await f.ask('第一句');
  f.send('account/updated', { reason: 'login' });
  assert.equal(ended, 1);
  await assert.rejects(f.ask('第二句'), /连接已变更/);
  assert.equal(f.inputs().length, 1);
  const other = fixture('gpt-6-luna');
  try {
    await assert.rejects(other.session.prepare('角色'), /GPT-6.3 Astra/);
    assert.equal(other.matching('thread/start').length, 0);
  } finally {
    other.session.dispose();
  }
});

test('Fast 由本通线程确认，记忆变化、重连与手动切回标准时档位不串用', async () => {
  const f = fixture();
  try {
    await f.session.prepare('角色', undefined, 'fast');
    assert.equal(f.inputs().length, 0);
    await f.ask('你好');
    await f.ask('你在吗');
    await f.ask('有新的记忆', '资料更新');
    await f.session.prepare('角色', undefined, 'standard');
    await f.ask('恢复标准');
    assert.deepEqual(
      f.matching('thread/start').map((r) => r.params.serviceTier),
      ['priority', 'priority', 'default', 'default'],
    );
    assert.ok(
      f
        .matching('turn/start')
        .every(
          (entry) =>
            !('serviceTier' in entry.params) &&
            !('serviceTierForTurn' in entry.params) &&
            entry.params.effort === 'low',
        ),
    );
    assert.equal(f.inputs().length, 4);
  } finally {
    f.session.dispose();
  }
});

test('未开放 Fast、服务商档位返回不符或缺失时不发消息、不中途换档', async () => {
  const disabled = fixture(CODEX_VOICE_MODEL, false);
  try {
    await assert.rejects(disabled.session.prepare('角色', undefined, 'fast'), /没有提供/);
    assert.equal(disabled.matching('thread/start').length, 0);
    await disabled.session.prepare('角色', undefined, 'standard');
    assert.equal(disabled.matching('thread/start')[0].params.serviceTier, 'default');
  } finally {
    disabled.session.dispose();
  }
  for (const [speed, returned] of [
    ['fast', 'default'],
    ['standard', 'priority'],
    ['fast', null],
    ['standard', null],
  ] as const) {
    const f = fixture(CODEX_VOICE_MODEL, true, returned);
    try {
      await assert.rejects(f.session.prepare('角色', undefined, speed), /未确认/);
      assert.equal(f.inputs().length, 0);
      assert.equal(f.matching('thread/unsubscribe').length, 1);
    } finally {
      f.session.dispose();
    }
  }
});
