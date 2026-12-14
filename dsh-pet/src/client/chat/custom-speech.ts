/** 连续聊天的实际音色播放器：首个短句尽早合成，最多预取两段，打断立即取消旧轮。 */
import { ROUTE_SEGMENT } from '../../shared/constants.ts';
import { canStreamSpeech, playSpeechAudio, type SpeechAudio } from '../../shared/stream-audio.ts';

/** 只有完成真实播放才进入 idle；调用方据此显示准备／朗读状态。 */
export type CustomSpeechPhase = 'preparing' | 'playing' | 'idle';
/** 合成与播放分离，队列测试不需要网络、扬声器或真实麦克风。 */
export interface CustomSpeechSink {
  synthesize(text: string, signal: AbortSignal): Promise<SpeechAudio>;
  play(audio: SpeechAudio, signal: AbortSignal, started: () => void): Promise<void>;
}
/** 每通只持有一个队列；旧轮的网络和播放不能写入新轮。 */
export interface CustomSpeechQueue {
  begin(): void;
  append(text: string): void;
  finish(fullText?: string): void;
  interrupt(): void;
  busy(): boolean;
  dispose(): void;
  prime?(): void;
}

const SHORT_WAIT_MS = 160;

/** 只在明确停顿时提前交付短句，不把正在生成的数字、英文单词或代理对切成两段。 */
function boundary(text: string, first: boolean, due: boolean, final: boolean): number {
  let end = 0,
    letters = 0,
    complete = 0;
  const limit = first ? 48 : 96;
  for (const char of text) {
    if (end + char.length > limit) {
      if (/[a-zA-Z0-9.,:/-]/u.test(char)) {
        const token = /[a-zA-Z0-9.,:/-]+$/u.exec(text.slice(0, end));
        if (token?.index) return token.index;
      }
      return end;
    }
    end += char.length;
    if (/[\p{L}\p{N}]/u.test(char)) letters++;
    if (/[。！？!?；;\n]/u.test(char)) {
      // 明确的句尾能让四字回答直接开口，短问候仍等后文一起念。
      const firstMin = due || /[。！？!?]/u.test(char) ? 4 : 5;
      if (first ? letters >= firstMin : end >= 24) return end;
      if (letters >= 4) complete = end;
    }
    if (first && due && char === '，' && letters >= 6 && !/\d/u.test(text[end - 2])) return end;
    if (/[，,、]/u.test(char) && end >= (first ? 12 : 24)) {
      if (char === ',' && /\d/u.test(text[end - 2]) && (end === text.length || /\d/u.test(text[end]))) continue;
      return end;
    }
  }
  if (final) return end;
  if (!due) return 0;
  if (complete) return complete;
  if (end < (first ? 16 : 40) || /(?:[a-zA-Z]-?|\p{N}[.,:/-]?|[\uD800-\uDBFF])$/u.test(text)) return 0;
  return end;
}

/** 未交给播放器的预取流，即使在取消请求后才返回，也必须主动归还。 */
function discard(audio?: SpeechAudio): void {
  if (audio instanceof Response && !audio.bodyUsed && !audio.body?.locked) void audio.body?.cancel().catch(() => {});
}

/** 字幕流抵达就准备首句，声音严格按顺序播放，完整句结束前不等待整轮生成。 */
export function createCustomSpeechQueue(options: {
  sink: CustomSpeechSink;
  phase?(phase: CustomSpeechPhase): void;
  failure(): void;
}): CustomSpeechQueue {
  type Job = { text: string; end: number; abort?: AbortController; audio?: SpeechAudio; failed?: boolean };
  type Turn = {
    received: string;
    sent: number;
    committed: number;
    buffer: string;
    first: boolean;
    final: boolean;
    jobs: Job[];
    playing: boolean;
    firstDue: boolean;
    timer?: ReturnType<typeof setTimeout>;
  };
  let current: Turn | undefined;
  let disposed = false;
  const valid = (turn: Turn): boolean => current === turn && !disposed;
  const cancelFrom = (turn: Turn, index: number): void => {
    for (const job of turn.jobs.splice(index)) {
      job.abort?.abort();
      discard(job.audio);
    }
  };
  const interrupt = (): void => {
    const old = current;
    current = undefined;
    if (old) {
      clearTimeout(old.timer);
      cancelFrom(old, 0);
      old.buffer = '';
    }
  };
  const fail = (turn: Turn): void => {
    if (valid(turn)) {
      interrupt();
      options.failure();
    }
  };
  const prepare = async (turn: Turn, job: Job, signal: AbortSignal): Promise<void> => {
    try {
      const audio = await options.sink.synthesize(job.text, signal);
      if (signal.aborted) return discard(audio);
      job.audio = audio;
    } catch {
      if (signal.aborted) return;
      job.failed = true;
    }
    if (turn.jobs[0] === job) advance(turn);
  };
  const play = async (turn: Turn, job: Job, audio: SpeechAudio): Promise<void> => {
    turn.playing = true;
    turn.committed = job.end;
    try {
      await options.sink.play(audio, job.abort!.signal, () => {
        if (valid(turn) && turn.jobs[0] === job) options.phase?.('playing');
      });
    } catch {
      fail(turn);
      return;
    }
    if (!valid(turn)) return;
    turn.playing = false;
    turn.jobs.shift();
    advance(turn);
  };
  // 只准备队首两段。预取先完成时不能越过队首，已撤回的合成也不能阻塞新正文。
  const advance = (turn: Turn): void => {
    if (!valid(turn)) return;
    const head = turn.jobs[0];
    if (!head) {
      if (turn.final) options.phase?.('idle');
      return;
    }
    if (head.failed) return fail(turn);
    for (const job of turn.jobs.slice(0, 2)) {
      if (!valid(turn)) return;
      if (job.abort) continue;
      job.abort = new AbortController();
      void prepare(turn, job, job.abort.signal);
    }
    if (!turn.playing && head.audio) void play(turn, head, head.audio);
  };
  const flush = (turn: Turn, paused = false): void => {
    if (!valid(turn)) return;
    const before = turn.sent;
    for (;;) {
      const end = boundary(turn.buffer, turn.first, turn.first ? turn.firstDue : paused, turn.final);
      if (!end) break;
      paused = false;
      const part = turn.buffer.slice(0, end);
      turn.buffer = turn.buffer.slice(end);
      turn.sent += end;
      if (!/[\p{L}\p{N}]/u.test(part)) continue;
      turn.first = false;
      // 6000 字符上限也可能恰好落在代理对中间。
      turn.jobs.push({ text: part.trim().replace(/[\uD800-\uDBFF]$/u, ''), end: turn.sent });
      if (turn.jobs.length === 1) options.phase?.('preparing');
    }
    if (before !== turn.sent || turn.final) advance(turn);
  };
  // 终稿可以撤回尚未播放的重复预取。已经交给播放器的正文不可逆，允许修订停顿标点。
  const confirm = (turn: Turn, text: string): void => {
    let end = turn.committed;
    let keep = turn.playing ? 1 : 0;
    const spoken = turn.received.slice(0, end);
    if (!text.startsWith(spoken)) {
      const pause = /[\s，。！？!?；;]/u;
      end = 0;
      for (const char of spoken) {
        if (pause.test(char)) continue;
        while (end < text.length && pause.test(text[end])) end++;
        if (!text.startsWith(char, end)) return;
        end += char.length;
      }
      while (end < text.length && pause.test(text[end])) end++;
    } else {
      for (; keep < turn.jobs.length; keep++) {
        const next = turn.jobs[keep].end;
        if (!text.startsWith(turn.received.slice(end, next), end)) break;
        end = next;
      }
    }
    cancelFrom(turn, keep);
    turn.sent = end;
    turn.first = end === 0;
    turn.buffer = text.slice(end);
  };
  return {
    begin() {
      interrupt();
      if (!disposed)
        current = {
          received: '',
          sent: 0,
          committed: 0,
          buffer: '',
          first: true,
          final: false,
          jobs: [],
          playing: false,
          firstDue: false,
        };
    },
    append(text) {
      const turn = current;
      if (!turn || !valid(turn) || turn.final) return;
      const part = text.slice(0, 6000 - turn.received.length);
      if (!part) return;
      turn.received += part;
      turn.buffer += part;
      const before = turn.sent;
      flush(turn);
      if (turn.sent !== before) {
        clearTimeout(turn.timer);
        turn.timer = undefined;
      }
      if (!valid(turn) || !turn.buffer || turn.timer || (turn.first && turn.firstDue)) return;
      const short = turn.first || /[。！？!?；;\n]/u.test(turn.buffer);
      if (!short && turn.buffer.length < 40) return;
      turn.timer = setTimeout(
        () => {
          turn.timer = undefined;
          if (!valid(turn) || turn.final) return;
          if (turn.first) turn.firstDue = true;
          flush(turn, true);
        },
        short ? SHORT_WAIT_MS : 650,
      );
    },
    finish(fullText) {
      const turn = current;
      if (!turn || !valid(turn) || turn.final) return;
      clearTimeout(turn.timer);
      if (fullText && fullText !== turn.received) confirm(turn, fullText.slice(0, 6000));
      turn.final = true;
      flush(turn);
    },
    interrupt,
    busy() {
      return !!current && (current.jobs.length > 0 || current.buffer.length > 0);
    },
    dispose() {
      disposed = true;
      interrupt();
    },
  };
}

/** 只请求明确选中的音色，失败不改用 Codex 原声；所有音频 URL 和媒体在取消时释放。 */
export function createCustomSpeechOutput(options: {
  voice: string;
  volume: number;
  phase?(phase: CustomSpeechPhase): void;
  failure(): void;
}): CustomSpeechQueue {
  const owner = crypto.randomUUID();
  const warmAbort = new AbortController();
  let disposed = false;
  let lastPrime = 0;
  const prime = (): void => {
    if (disposed || Date.now() - lastPrime < 700) return;
    lastPrime = Date.now();
    void fetch(ROUTE_SEGMENT + '/voice/warm', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ voice: options.voice, owner, active: true }),
      signal: AbortSignal.any([warmAbort.signal, AbortSignal.timeout(6000)]),
    }).catch(() => {});
  };
  prime();
  const queue = createCustomSpeechQueue({
    ...options,
    sink: {
      async synthesize(text, signal) {
        const streaming = canStreamSpeech();
        const response = await fetch(ROUTE_SEGMENT + (streaming ? '/voice/stream' : '/voice/speak'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ voice: options.voice, text }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
        });
        if (!response.ok || !(response.headers.get('content-type') ?? '').includes('audio')) {
          discard(response);
          throw new Error('Selected voice unavailable');
        }
        return streaming ? response : response.blob();
      },
      play(audio, signal, started) {
        return playSpeechAudio(audio, { signal, volume: options.volume, voice: options.voice, started });
      },
    },
  });
  return {
    ...queue,
    prime,
    begin() {
      prime();
      queue.begin();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      warmAbort.abort();
      queue.dispose();
      void fetch(ROUTE_SEGMENT + '/voice/warm', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ voice: options.voice, owner, active: false }),
        keepalive: true,
      }).catch(() => {});
    },
  };
}
