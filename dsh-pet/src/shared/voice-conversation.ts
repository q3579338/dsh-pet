/** 只用于 Codex 的自定义音色，原生语音、文字和其他来源各自保留设置。 */
export const CODEX_VOICE_MODEL = 'gpt-6.3-astra';
export const CODEX_VOICE_LABEL = 'GPT-6.3 Astra';

/** 独立于推理强度、原声和文字模型，只给当前 Codex 自定义语音通话使用。 */
export type CodexVoiceSpeed = 'fast' | 'standard';
export const DEFAULT_CODEX_VOICE_SPEED: CodexVoiceSpeed = 'fast';

export function isCodexVoiceSpeed(value: unknown): value is CodexVoiceSpeed {
  return value === 'fast' || value === 'standard';
}

/** 连续聊天的最小本地事件；音频、身份、任意上游错误都不出现在此契约中。 */
export type ConversationEvent = { utterance?: number } & (
  | { type: 'ready'; model: string; source?: string }
  | { type: 'partial' | 'user' | 'text'; text: string }
  | { type: 'model'; model: string }
  | { type: 'reply' | 'interrupted' | 'empty' | 'ping' }
  | { type: 'done'; text?: string }
  | { type: 'error'; message: string; fatal: boolean }
);

/** 本地已经开口或手动停止后，丢弃传输队列里迟到的旧字幕和播报。 */
export function acceptsVoiceEvent(event: ConversationEvent, current: number, stoppedThrough: number): boolean {
  if (event.type === 'ready' || event.type === 'ping' || (event.type === 'error' && event.fatal)) return true;
  return event.utterance === current && current > stoppedThrough;
}
