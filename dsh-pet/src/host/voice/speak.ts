/**
 * 语音服务：校验输入、解析音色、有界排队、查缓存、调实现，把结果收敛成「文件路径或失败原因」。
 *
 * 普通播报串行。持续语音可以借用第二个合成位置，客户端按句子的原顺序播放。
 * 不负责把音频交给客户端：那是路由与 bridge 的事。
 * @module dsh-pet/src/host/voice/speak
 */
import { randomUUID } from 'node:crypto';
import { rename, rm, stat, writeFile } from 'node:fs/promises';
import { FORMAT_INFO, cacheKey, cachePath, ensureCacheDir, pruneCache } from './cache.ts';
import { listCatalog, resolveVoice } from './registry.ts';
import { DEFAULT_PROVIDER_TIMEOUT_MS, type ResolvedVoice, type VoiceCatalog, type VoiceFormat } from './types.ts';
import { SpeechStreamHub } from './stream-hub.ts';

/** 单次请求允许的最大文本长度（字符，按 UTF-16 计）。 */
export const MAX_TEXT_CHARS = 500;
/** 同时排队的合成上限（含正在跑的那个）；超出直接拒绝，不无限堆积。 */
export const MAX_QUEUE = 3;

/** 语速表达式：`+N%` 或 `-N%`。 */
const RATE_PATTERN = /^[+-]\d{1,3}%$/;
/** 语速下界（百分比）。 */
const RATE_MIN_PERCENT = -50;
/** 语速上界（百分比）。 */
const RATE_MAX_PERCENT = 100;
/** 排队超过这么久还没轮到就丢弃（ms）：比客户端等合成结果的上限（30s）略短，超了它早已放弃。 */
const STALE_WAIT_MS = 28_000;

/** 一次合成的输入（已校验）。 */
interface SpeakInput {
  readonly text: string;
  readonly voice?: string;
  readonly rate: number;
}

/** 失败原因；路由层原样映射成 `result.ts` 的 reason。 */
export type SpeakFailure = 'bad-request' | 'voice-busy' | 'generate-error';

/** 合成结果：成功时给出最终音频的绝对路径与应答 MIME。 */
export type SpeakResult =
  { ok: true; file: string; contentType: string } | { ok: false; reason: SpeakFailure; message: string };

/** 流式订阅与完整请求共享合成、缓存及取消所有权。 */
export type SpeechStreamResult =
  SpeakResult | { ok: true; contentType: string; stream: AsyncIterable<Uint8Array>; dispose(): void };

/** 语音服务：路由层只依赖这两个方法。 */
export interface VoiceService {
  /** 合成一段文本；同一输入命中缓存时不再调用实现。 */
  speak(raw: unknown, signal?: AbortSignal): Promise<SpeakResult>;
  stream?(raw: unknown, signal?: AbortSignal): Promise<SpeechStreamResult>;
  warm?(voice: string, owner: string, active: boolean): Promise<boolean>;
  /** 当前音色目录（由注册表提供）。 */
  list(): VoiceCatalog;
}

/** 解析结论：成功给已校验输入，失败给一句可直接回给调用方的说明。 */
type ParseResult = { ok: true; value: SpeakInput } | { ok: false; message: string };

/** 一次请求解析完毕后的结果：要么能合成，要么已经是可直接回给调用方的失败。 */
type PreparedCall =
  | {
      ok: true;
      text: string;
      rate: number;
      resolved: ResolvedVoice;
      format: VoiceFormat;
      target: string;
      contentType: string;
    }
  | { ok: false; result: SpeakResult };

/** 校验请求体；只认 `text` / `voice` / `rate` 三个字段，其余忽略。 */
function parseSpeakInput(raw: unknown): ParseResult {
  const body = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) return { ok: false, message: 'text is required' };
  if (text.length > MAX_TEXT_CHARS) return { ok: false, message: `text too long (max ${MAX_TEXT_CHARS} chars)` };
  // 音色的存在性不在这一层判：它只在注册表里有答案，这里只管类型。
  const voice = body.voice;
  if (voice !== undefined && typeof voice !== 'string') {
    return { ok: false, message: 'voice must be a string' };
  }
  const rate = body.rate === undefined ? '+0%' : body.rate;
  if (typeof rate !== 'string' || !RATE_PATTERN.test(rate)) {
    return { ok: false, message: 'rate must look like +0% or -10%' };
  }
  const percent = Number(rate.slice(0, -1));
  if (!Number.isFinite(percent) || percent < RATE_MIN_PERCENT || percent > RATE_MAX_PERCENT) {
    return { ok: false, message: `rate out of range (${RATE_MIN_PERCENT}%..+${RATE_MAX_PERCENT}%)` };
  }
  // `-0%` 与 `+0%` 是同一个语义：归一成正零，免得 -0 一路传到实现与日志里
  const ratePercent = percent === 0 ? 0 : percent;
  return { ok: true, value: { text, rate: ratePercent, ...(voice === undefined ? {} : { voice }) } };
}

/** 断言用：丢弃分支只经这里构造，避免各处手写同一句文案。 */
function dropped(): SpeakResult {
  return { ok: false, reason: 'voice-busy', message: 'queued too long, dropped' };
}

/**
 * 这一条排队等得太久了吗。
 *
 * 等得比客户端愿意等的还久，那边早已超时放弃：再合成只是白烧上游，
 * 而且声音出来时说的已经是上一件事。
 *
 * @param queuedMs - 入队时刻。
 * @param nowMs - 轮到自己时的时刻。
 * @param waitMs - 容许的最长排队时间；缺省用 {@link STALE_WAIT_MS}，测试注入更短的值。
 * @returns 应该丢弃时为 true。
 * @internal
 */
export function isQueueStale(queuedMs: number, nowMs: number, waitMs: number = STALE_WAIT_MS): boolean {
  return nowMs - queuedMs > waitMs;
}

/** 给一个 Promise 套超时；超时 reject，原 Promise 不被取消（实现自己该处理放弃）。 */
function withTimeout<T>(task: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    };
    const abort = (): void => {
      cleanup();
      reject(new Error('voice synthesis cancelled'));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('voice provider timed out'));
    }, timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    task.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * 先写独立的临时文件再改名：`target` 一旦出现就是完整文件。
 *
 * 不这样做的话，写盘中途失败会留下非空半截文件，而缓存命中只判「文件存在且非空」，
 * 那半截音频会被当成有效结果一直命中。
 */
async function writeAtomically(target: string, bytes: Uint8Array): Promise<void> {
  const staging = `${target}.${randomUUID()}.part`;
  try {
    await writeFile(staging, bytes);
    await rename(staging, target);
  } catch (error) {
    await rm(staging, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** 下一段等最先释放的合成位置。只有普通播报之间必须互相等候。 */
function createSpeechQueue() {
  const pending: { live: boolean; start(): void }[] = [];
  let running = 0;
  let ordinaryRunning = false;

  function dispatch(): void {
    while (running < 2) {
      const index = pending.findIndex((request) => request.live || !ordinaryRunning);
      if (index < 0) return;
      const [request] = pending.splice(index, 1);
      running++;
      if (!request.live) ordinaryRunning = true;
      request.start();
    }
  }

  return {
    get full() {
      return running + pending.length >= MAX_QUEUE;
    },
    enqueue(live: boolean, signal: AbortSignal, task: () => Promise<void>): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        const cancel = (): void => {
          const index = pending.indexOf(request);
          if (index >= 0) pending.splice(index, 1);
          resolve();
        };
        const request = {
          live,
          start() {
            signal.removeEventListener('abort', cancel);
            void task()
              .finally(() => {
                running--;
                if (!live) ordinaryRunning = false;
                dispatch();
              })
              .then(resolve, reject);
          },
        };
        pending.push(request);
        signal.addEventListener('abort', cancel, { once: true });
        dispatch();
      });
    },
  };
}

/** 造语音服务。 */
export function createVoiceService(options: {
  /** 用户数据根；缓存落在 `<userRoot>/voice-cache/`。 */
  userRoot: string;
  /** 留痕用；不传则静默。只记字数与结果，不记正文（用户内容不进日志）。 */
  log?: { info?(message: string): void; warn?(message: string): void };
  /** 请求没带 `voice` 时用的音色；缺省视为没有配置。 */
  configuredVoice?: () => string | undefined;
  /** 容许的最长排队时间（ms）；缺省 {@link STALE_WAIT_MS}，测试用它把丢弃分支逼出来。 */
  staleWaitMs?: number;
  /** 缓存清理独立于音频交付，测试可模拟繁忙的磁盘。 */
  prune?: typeof pruneCache;
}): VoiceService {
  const { userRoot, log, configuredVoice } = options;
  type Job = {
    promise: Promise<SpeakResult>;
    abort: AbortController;
    users: number;
    settled: boolean;
    hub: SpeechStreamHub;
  };
  const inFlight = new Map<string, Job>();
  const cancelled = (): SpeakResult => ({ ok: false, reason: 'generate-error', message: 'voice synthesis cancelled' });
  const joinJob = (job: Job, signal?: AbortSignal): Promise<SpeakResult> =>
    new Promise((resolve) => {
      job.users++;
      let done = false;
      const finish = (result: SpeakResult): void => {
        if (done) return;
        done = true;
        signal?.removeEventListener('abort', abort);
        job.users--;
        resolve(result);
      };
      const abort = (): void => {
        finish(cancelled());
        if (!job.users && !job.settled) job.abort.abort();
      };
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      void job.promise.then(finish);
    });
  const staleWaitMs = options.staleWaitMs ?? STALE_WAIT_MS;
  const synthesisQueue = createSpeechQueue();
  const prune = options.prune ?? pruneCache;
  let cleaning = false;
  let cleanAgain = false;

  /** 逐文件统计可能比短句收尾还久。多段同时落盘时只补扫一次，避免并发重复遍历。 */
  async function cleanCache(dir: string): Promise<void> {
    if (cleaning) {
      cleanAgain = true;
      return;
    }
    cleaning = true;
    do {
      cleanAgain = false;
      try {
        await prune(dir);
      } catch {
        // 音频已经原子落盘，清理失败留给下一次写入处理。
      }
    } while (cleanAgain);
    cleaning = false;
  }

  /** 缓存命中返回文件路径；不存在或空文件返回 undefined。 */
  async function findCached(target: string): Promise<string | undefined> {
    try {
      const info = await stat(target);
      return info.isFile() && info.size > 0 ? target : undefined;
    } catch {
      return undefined;
    }
  }

  /** 校验请求、解析音色、算出落盘目标；任何一步不成立都直接给出可回给调用方的结论。 */
  function prepareCall(raw: unknown): PreparedCall {
    const parsed = parseSpeakInput(raw);
    if (!parsed.ok) return { ok: false, result: { ok: false, reason: 'bad-request', message: parsed.message } };
    const { text, rate } = parsed.value;
    // 唯一的「默认」来源：调用方显式给的，或者用户配置里那个值。查不到就是查不到，不替他挑。
    const limitedId = parsed.value.voice ?? configuredVoice?.();
    if (!limitedId) return { ok: false, result: { ok: false, reason: 'bad-request', message: 'voice is required' } };
    const resolved = resolveVoice(limitedId);
    if (!resolved) {
      return { ok: false, result: { ok: false, reason: 'bad-request', message: `voice not found: ${limitedId}` } };
    }
    const format = resolved.provider.format ?? 'mp3';
    return {
      ok: true,
      text,
      rate,
      resolved,
      format,
      target: cachePath(userRoot, cacheKey(limitedId, rate, text), format),
      contentType: FORMAT_INFO[format].mime,
    };
  }

  /** 排队、合成、原子落盘；失败已归一成结论，不向外抛。 */
  async function runSynthesis(
    call: Extract<PreparedCall, { ok: true }>,
    signal: AbortSignal,
    hub: SpeechStreamHub,
    live: boolean,
  ): Promise<SpeakResult> {
    const { text, rate, resolved, target } = call;
    const { provider, voice } = resolved;
    const queue = { dropped: false };
    const queuedMs = Date.now();
    let startedMs = queuedMs;
    try {
      await synthesisQueue.enqueue(live && !!provider.stream, signal, async () => {
        if (signal.aborted) return;
        startedMs = Date.now();
        if (isQueueStale(queuedMs, startedMs, staleWaitMs)) {
          queue.dropped = true;
          return;
        }
        const dir = await ensureCacheDir(userRoot);
        if (signal.aborted) return;
        const timeoutMs = provider.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
        // signal 让实现能提前收手；withTimeout 兜住「它根本不理这个 signal」的情况
        const input = {
          text,
          voice: voice.id,
          rate,
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        };
        const synthesize = async (): Promise<Uint8Array> => {
          if (provider.stream) {
            let first = true;
            for await (const chunk of provider.stream(input)) {
              if (signal.aborted) throw new Error('voice synthesis cancelled');
              hub.push(chunk);
              if (first && chunk.length) {
                first = false;
                log?.info?.(
                  `[dsh-pet] voice stream: first-byte chars=${text.length} voice=${resolved.limitedId} ` +
                    `ms=${Date.now() - queuedMs} queued=${startedMs - queuedMs}ms`,
                );
              }
            }
            return hub.bytes();
          }
          const bytes = await provider.synthesize(input);
          if (!signal.aborted) hub.push(bytes);
          return bytes;
        };
        const bytes = await withTimeout(synthesize(), timeoutMs, signal);
        if (signal.aborted) return;
        // 空字节按失败处理：0 字节文件会被缓存命中逻辑反复重合成，白烧上游
        if (bytes.length === 0) throw new Error('voice provider returned empty audio');
        await writeAtomically(target, bytes);
        // 淘汰放在成功之后：失败时不该为腾地方而删掉还能用的缓存
        void cleanCache(dir);
      });
    } catch (error) {
      if (signal.aborted) return cancelled();
      // 上游细节（含 URL、状态码）不外泄，只留在日志里
      log?.warn?.(
        `[dsh-pet] voice speak: failed chars=${text.length} voice=${resolved.limitedId} ` +
          `ms=${Date.now() - startedMs} reason=${error instanceof Error ? error.message : String(error)}`,
      );
      return { ok: false, reason: 'generate-error', message: 'voice synthesis failed' };
    }
    if (signal.aborted) return cancelled();
    if (queue.dropped) {
      log?.warn?.(
        `[dsh-pet] voice speak: dropped chars=${text.length} voice=${resolved.limitedId} ` +
          `queued=${Date.now() - queuedMs}ms`,
      );
      return dropped();
    }
    log?.info?.(
      `[dsh-pet] voice speak: cache=miss chars=${text.length} voice=${resolved.limitedId} ` +
        `ms=${Date.now() - startedMs}`,
    );
    return { ok: true, file: target, contentType: call.contentType };
  }

  async function jobFor(
    raw: unknown,
    signal?: AbortSignal,
    live = false,
  ): Promise<{ result: SpeakResult } | { job: Job; contentType: string }> {
    if (signal?.aborted) return { result: cancelled() };
    const call = prepareCall(raw);
    if (!call.ok) return { result: call.result };

    const cached = await findCached(call.target);
    if (signal?.aborted) return { result: cancelled() };
    if (cached) {
      log?.info?.(`[dsh-pet] voice speak: cache=hit chars=${call.text.length} voice=${call.resolved.limitedId}`);
      return { result: { ok: true, file: cached, contentType: call.contentType } };
    }
    const existing = inFlight.get(call.target);
    if (existing && !existing.abort.signal.aborted) return { job: existing, contentType: call.contentType };
    if (synthesisQueue.full) {
      log?.warn?.(
        `[dsh-pet] voice speak: queue full (max ${MAX_QUEUE}) chars=${call.text.length} ` +
          `voice=${call.resolved.limitedId}`,
      );
      return { result: { ok: false, reason: 'voice-busy', message: 'voice queue is full, retry later' } };
    }
    const abort = new AbortController();
    const job: Job = {
      abort,
      users: 0,
      settled: false,
      promise: Promise.resolve(cancelled()),
      hub: new SpeechStreamHub(),
    };
    job.promise = runSynthesis(call, abort.signal, job.hub, live).then((result) => {
      job.settled = true;
      job.hub.end(result.ok);
      if (inFlight.get(call.target) === job) inFlight.delete(call.target);
      return result;
    });
    inFlight.set(call.target, job);
    return { job, contentType: call.contentType };
  }

  async function speak(raw: unknown, signal?: AbortSignal): Promise<SpeakResult> {
    const selected = await jobFor(raw, signal);
    return 'result' in selected ? selected.result : joinJob(selected.job, signal);
  }
  async function stream(raw: unknown, signal?: AbortSignal): Promise<SpeechStreamResult> {
    const selected = await jobFor(raw, signal, true);
    if ('result' in selected) return selected.result;
    const { job } = selected;
    job.users++;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      signal?.removeEventListener('abort', release);
      job.users--;
      if (!job.users && !job.settled) job.abort.abort();
    };
    signal?.addEventListener('abort', release, { once: true });
    try {
      await job.hub.first(signal);
      return {
        ok: true,
        contentType: selected.contentType,
        dispose: release,
        stream: (async function* () {
          try {
            yield* job.hub.read(signal);
          } finally {
            release();
          }
        })(),
      };
    } catch {
      release();
      return signal?.aborted ? cancelled() : job.promise;
    }
  }
  return {
    list: listCatalog,
    speak,
    stream,
    async warm(voiceId, owner, active) {
      const provider = resolveVoice(voiceId)?.provider;
      if (!provider?.prepare) return false;
      return (await provider.prepare(owner, active)) !== false;
    },
  };
}
