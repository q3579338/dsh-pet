/** 连续语音保留当前连接的身份，并独立选择语音回复模型。 */
import type { AiRuntime } from './types.ts';
import type { AiRequest } from '../ai-transport.ts';
import type { WorkBuddyEvent } from '../workbuddy/connection.ts';
import { WorkBuddyFailure } from '../workbuddy/executable.ts';
import { CODEX_VOICE_MODEL } from '../../shared/voice-conversation.ts';
import { CodexFailure } from '../codex/errors.ts';

/** Codex 自定义音色的测试模型，普通对话和原声继续沿用原设置。 */
export function customVoiceSelection(settings: { protocol: string; model: string }): {
  protocol: string;
  model: string;
} {
  return {
    protocol: settings.protocol,
    model: settings.protocol === 'codex' ? CODEX_VOICE_MODEL : settings.model,
  };
}

/** 不带任务包装或工具，较短的回复尽早交给所选音色。 */
export async function* workBuddyVoiceStream(
  runtime: AiRuntime,
  model: string,
  request: AiRequest,
  signal: AbortSignal,
): AsyncIterable<WorkBuddyEvent> {
  const settings = runtime.store.current();
  if (
    !runtime.ready() ||
    !['codex', 'workbuddy'].includes(settings.protocol) ||
    customVoiceSelection(settings).model !== model
  )
    throw new WorkBuddyFailure('语音模型设置已变化，请结束后重新开始。');
  if (runtime.active) throw new WorkBuddyFailure('模型正在回复，请稍后继续说话。');
  const abort = new AbortController();
  runtime.active = abort;
  const combined = AbortSignal.any([signal, abort.signal, AbortSignal.timeout(30000)]);
  const release = (): void => {
    if (runtime.active === abort) runtime.active = undefined;
  };
  combined.addEventListener('abort', release, { once: true });
  const label = settings.protocol === 'codex' ? 'Codex' : 'WorkBuddy';
  try {
    combined.throwIfAborted();
    if (settings.protocol === 'codex' && !runtime.voiceSession) throw new CodexFailure('语音连接已关闭，请重新开始。');
    const transport =
      settings.protocol === 'codex'
        ? runtime.voiceSession!.stream(request, combined)
        : runtime.workbuddy!.stream(model, request, combined, 256);
    if (settings.protocol === 'codex') yield { modelUsed: model };
    for await (const event of transport) {
      combined.throwIfAborted();
      if (
        !runtime.ready() ||
        customVoiceSelection(runtime.store.current()).model !== model ||
        runtime.store.current().protocol !== settings.protocol
      )
        throw new WorkBuddyFailure('语音模型设置已变化，请重新开始。');
      if ('refusal' in event && event.refusal) throw new WorkBuddyFailure(label + ' 暂未能回答，请换个问题。');
      yield event;
    }
  } catch (error) {
    if (combined.aborted) throw new WorkBuddyFailure(label + ' 回复已停止或超时，请继续说话重试。');
    throw error instanceof WorkBuddyFailure || error instanceof CodexFailure
      ? error
      : new WorkBuddyFailure(label + ' 暂未能回复，请检查登录和网络。');
  } finally {
    combined.removeEventListener('abort', release);
    release();
    abort.abort();
  }
}
