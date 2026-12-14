/** 原生语音与 WorkBuddy 连续语音共享界面，不共享身份或上游连接。 */
import type { CodexVoiceSpeed } from '../../shared/voice-conversation.ts';
import type { LiveVoiceStyleId } from '../../shared/live-voice-style.ts';

export interface LiveData {
  active: boolean;
  phase: 'idle' | 'connecting' | 'live';
  message: string;
  user: string;
  pet: string;
}
export interface LiveControlOptions {
  source?: string;
  model?: string;
  petId: string;
  changed(state: LiveData): void;
  canStart(): boolean;
  style?(): LiveVoiceStyleId;
  speed?(): CodexVoiceSpeed;
  /** 面板确认展示的来源仍与服务相同，避免以隐藏的速度选项启动。 */
  matchesSelection?(source: string, model?: string): boolean;
}
