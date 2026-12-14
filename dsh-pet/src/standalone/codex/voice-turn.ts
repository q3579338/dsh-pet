/** 一次语音回答只接收指定对话和本轮的最终答复，过程说明不交给朗读。 */
import { codexRecord, type CodexClient, type CodexNotification } from './client.ts';
import type { ChatModel } from './chat-policy.ts';
import { CodexQueue } from './events.ts';
import { codexFailure, CodexFailure } from './errors.ts';

/** 打断只停止这轮生成，未完成的线程由通话方丢弃，绝不自动重发。 */
export async function* codexVoiceTurn(
  client: CodexClient,
  threadId: string,
  model: ChatModel,
  text: string,
  signal: AbortSignal,
): AsyncGenerator<string> {
  signal.throwIfAborted();
  const queue = new CodexQueue<string>();
  const early: CodexNotification[] = [];
  const ignored = new Set<string>();
  let turnId = '',
    answer = '',
    finished = false,
    interrupted = false;
  const interrupt = (): void => {
    queue.fail(new CodexFailure('Codex 回复已停止。'));
    if (!finished && turnId && !interrupted) {
      interrupted = true;
      void client.request('turn/interrupt', { threadId, turnId }, 2000).catch(() => {});
    }
  };
  const accept = ({ method, params }: CodexNotification): void => {
    const turn = codexRecord(params.turn);
    if (finished || (params.turnId ?? turn.id) !== turnId) return;
    const item = codexRecord(params.item);
    if (
      method === 'item/started' &&
      item.type === 'agentMessage' &&
      item.phase === 'commentary' &&
      typeof item.id === 'string'
    )
      ignored.add(item.id);
    if (
      method === 'item/agentMessage/delta' &&
      typeof params.delta === 'string' &&
      !ignored.has(String(params.itemId))
    ) {
      answer += params.delta;
      queue.push(params.delta);
    }
    if (
      method === 'item/completed' &&
      item.type === 'agentMessage' &&
      item.phase !== 'commentary' &&
      !ignored.has(String(item.id)) &&
      typeof item.text === 'string' &&
      item.text.startsWith(answer)
    ) {
      // 某些版本在 completed 才补上结尾，绝不重发已收到的前缀。
      const suffix = item.text.slice(answer.length);
      if (suffix) {
        answer = item.text;
        queue.push(suffix);
      }
    }
    if (method === 'item/completed' && typeof item.id === 'string') ignored.add(item.id);
    if (method === 'turn/completed') {
      finished = true;
      if (turn.status === 'completed' && answer.trim()) queue.end();
      else queue.fail(turn.error ? codexFailure(turn.error) : new CodexFailure('Codex 没有返回语音答复，请重试。'));
    }
    if (method === 'error' && params.willRetry === false) queue.fail(codexFailure(params.error));
  };
  const offClose = client.onClose((error) => queue.fail(error));
  const off = client.onNotification((event) => {
    if (event.params.threadId !== threadId || signal.aborted) return;
    if (turnId) accept(event);
    else if (early.length < 256) early.push(event);
    else queue.fail(new CodexFailure('语音通知过多，请重试。'));
  });
  signal.addEventListener('abort', interrupt, { once: true });
  try {
    const response = codexRecord(
      await client.request('turn/start', {
        threadId,
        model: model.id,
        effort: model.effort,
        input: [{ type: 'text', text }],
      }),
    );
    const id = codexRecord(response.turn).id;
    if (typeof id !== 'string' || !id) throw new CodexFailure('Codex 没有返回本轮编号，请更新后重试。');
    turnId = id;
    signal.throwIfAborted();
    for (const event of early) accept(event);
    early.length = 0;
    for await (const delta of queue.read()) {
      signal.throwIfAborted();
      yield delta;
    }
  } finally {
    signal.removeEventListener('abort', interrupt);
    off();
    offClose();
    if (!finished) interrupt();
  }
}
