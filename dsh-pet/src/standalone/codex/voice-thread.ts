/** 自定义音色的热会话。只复用本通内已完整提交、上下文逐字相符的临时线程。 */
import { CODEX_VOICE_MODEL, CODEX_VOICE_LABEL, type CodexVoiceSpeed } from '../../shared/voice-conversation.ts';
import type { AiRequest, AiTransportEvent } from '../ai-transport.ts';
import { createCodexChatConnection, type CodexChatConnection } from './chat-connection.ts';
import { companionThreadOptions, selectChatModel, type ChatModel } from './chat-policy.ts';
import { codexRecord, type CodexClient } from './client.ts';
import { CodexFailure } from './errors.ts';
import { codexVoiceTurn } from './voice-turn.ts';

type VoiceThread = {
  client: CodexClient;
  id: string;
  model: ChatModel;
  tier: 'priority' | 'default';
  system: string;
  history: string;
};

/** 一次通话独享一个连接，文字聊天、宠物和账号之间不共享语音上下文。 */
export class CodexVoiceSession {
  private readonly connection: CodexChatConnection;
  private readonly cwd: string;
  private idle?: VoiceThread;
  private tier: VoiceThread['tier'] = 'default';
  private stopped = false;
  private onAccountChange?: () => void;
  private generation = 0;
  private observed?: CodexClient;
  private detach?: () => void;

  constructor(cwd: string, connection = createCodexChatConnection(cwd)) {
    this.connection = connection;
    this.cwd = cwd;
  }

  private check(generation: number): void {
    if (this.stopped || generation !== this.generation) throw new CodexFailure('Codex 语音连接已变更，请重试。');
  }

  private discard(thread?: VoiceThread): void {
    if (!thread?.client.isAlive()) return;
    void thread.client.request('thread/unsubscribe', { threadId: thread.id }, 2000).catch(() => {});
  }

  private async open(system: string, history: string, generation: number, signal?: AbortSignal): Promise<VoiceThread> {
    this.check(generation);
    const client = await this.connection.open();
    this.check(generation);
    signal?.throwIfAborted();
    if (client !== this.observed) {
      this.detach?.();
      this.observed = client;
      this.detach = client.onNotification(({ method, params }) => {
        // app-server 在初始化后异步通知路由就绪，常恰好落在第一句生成中。
        if (method !== 'account/updated' || params.reason === 'workspaceRoutingReady') return;
        const stopCall = this.onAccountChange;
        this.dispose();
        stopCall?.();
      });
    }
    const previous = this.idle;
    this.idle = undefined;
    if (
      previous &&
      previous.client === client &&
      previous.tier === this.tier &&
      previous.system === system &&
      previous.history === history
    )
      return previous;
    this.discard(previous);
    const [models, config] = await Promise.all([this.connection.models(), client.request('config/read', {})]);
    this.check(generation);
    signal?.throwIfAborted();
    if (!models.some((entry) => entry.id === CODEX_VOICE_MODEL))
      throw new CodexFailure('当前 Codex 账号未提供 ' + CODEX_VOICE_LABEL + '，请检查登录或更新 Codex。');
    const model = selectChatModel(models, CODEX_VOICE_MODEL);
    if (this.tier === 'priority' && !model.fast)
      throw new CodexFailure('当前账号没有提供 GPT-6.3 Fast，请切到标准档后再试。');
    // 每通单独指定档位，后续轮次继承该临时线程。标准也显式指定，避免继承全局快速设置。
    const result = codexRecord(
      await client.request('thread/start', {
        ...companionThreadOptions(this.cwd, model.id, codexRecord(config).config, system),
        serviceTier: this.tier,
      }),
    );
    const id = codexRecord(result.thread).id;
    if (typeof id !== 'string' || !id) throw new CodexFailure('无法创建 Codex 临时语音对话。');
    const thread = { client, id, model, system, history: '[]', tier: this.tier };
    if (result.serviceTier !== this.tier || result.model !== model.id) {
      this.discard(thread);
      throw new CodexFailure(
        this.tier === 'priority'
          ? 'Codex 未确认 GPT-6.3 Fast，未发送消息。请更新 Codex 或切到标准档。'
          : 'Codex 未确认 GPT-6.3 标准档，未发送消息。请检查当前账号与客户端。',
      );
    }
    if (signal?.aborted || generation !== this.generation || this.stopped) {
      this.discard(thread);
      throw new CodexFailure('Codex 语音连接或模型已变更，请重试。');
    }
    return thread;
  }

  /** 与语音识别并行，仅建立空对话，不代替用户发问。 */
  async prepare(system: string, onAccountChange?: () => void, speed: CodexVoiceSpeed = 'standard'): Promise<void> {
    this.tier = speed === 'fast' ? 'priority' : 'default';
    this.onAccountChange = onAccountChange;
    const generation = ++this.generation;
    const thread = await this.open(system, '[]', generation);
    this.check(generation);
    this.idle = thread;
  }

  /** 连续对话只发最新一句。记忆、角色、动作或历史窗口变动时，按当前窗口重建。 */
  async *stream(request: AiRequest, signal: AbortSignal): AsyncGenerator<AiTransportEvent> {
    signal.throwIfAborted();
    const messages = request.messages;
    const last = messages[messages.length - 1];
    if (!last || last.role !== 'user') throw new CodexFailure('缺少语音识别结果。');
    const history = JSON.stringify(messages.slice(0, -1));
    const generation = ++this.generation;
    const thread = await this.open(request.system, history, generation, signal);
    let committed = false;
    try {
      this.check(generation);
      signal.throwIfAborted();
      const prompt = (thread.history === '[]' ? messages : [last])
        .map((entry) => (entry.role === 'assistant' ? '大肥鱼：' : '用户：') + entry.content)
        .join('\n\n');
      let answer = '';
      for await (const text of codexVoiceTurn(thread.client, thread.id, thread.model, prompt, signal)) {
        this.check(generation);
        answer += text;
        yield { text };
      }
      signal.throwIfAborted();
      this.check(generation);
      thread.history = JSON.stringify([...messages, { role: 'assistant', content: answer }]);
      this.idle = thread;
      committed = true;
    } finally {
      if (!committed) this.discard(thread);
    }
  }

  /** 挂断、切换来源或退出时关闭专属连接，释放临时上下文。 */
  dispose(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.onAccountChange = undefined;
    this.generation++;
    this.detach?.();
    this.observed = undefined;
    this.idle = undefined;
    this.connection.dispose();
  }
}
