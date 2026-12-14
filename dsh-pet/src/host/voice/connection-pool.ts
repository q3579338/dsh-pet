/** 连续聊天专用的有界连接租用器：只复用已完整结束的一段，取消或出错立即丢弃连接。 */
export interface SpeechSocket {
  binaryType: string;
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

/** 每一租用的结束事件只交付一次，旧轮事件不得进入新轮。 */
type Lease = SpeechSocket & { requestId?: string; ended: boolean; complete: boolean };
type Slot = { raw: SpeechSocket; lease?: Lease; timer?: ReturnType<typeof setTimeout> };
interface SpeechConnectionPool {
  prepare(owner: string, active: boolean): Promise<boolean>;
  take(fallback: () => SpeechSocket): SpeechSocket;
}

/** 窗口异常退出可能丢失结束通知，只保留最近的通话编号。 */
const MAX_OWNERS = 64;

/** 仅解析帧头来核对请求编号；正文与实际音频继续由原 SDK 处理。 */
function headers(data: unknown): string {
  if (typeof data === 'string') return data.split('\r\n\r\n', 1)[0];
  const bytes =
    data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : undefined;
  if (!bytes || bytes.length < 2) return '';
  return new TextDecoder().decode(bytes.subarray(2, Math.min(bytes.length, 2 + ((bytes[0] << 8) | bytes[1]))));
}

/** 临时直连和预热连接共用帧校验，避免备用连接尚未就绪时漏掉结束标记。 */
function deliver(lease: Lease | undefined, event: { data: unknown }): void {
  if (!lease?.requestId || lease.ended) return;
  const head = headers(event.data);
  const requestId = /(?:^|\r\n)X-RequestId:([^\r\n]+)/iu.exec(head)?.[1]?.trim();
  if (requestId && requestId !== lease.requestId) return;
  if (/(?:^|\r\n)Path:turn\.end(?:\r\n|$)/iu.test(head)) {
    // 来历不明的结束帧不能截断当前语句，也不能使半段语音进入缓存。
    if (!requestId) return;
    lease.complete = true;
  }
  lease.onmessage?.(event);
}

/** 没有通话所有者时完全沿用一次性连接；空闲连接有界，到期后下一次开口再准备。 */
export function createSpeechConnectionPool(options: {
  connect(): Promise<SpeechSocket>;
  idleMs?: number;
  /** 连续语音可留一条备用连接，供打断后的下一轮或第二段预取；默认仍只保留一条。 */
  capacity?: number;
}): SpeechConnectionPool {
  const owners = new Set<string>();
  const slots = new Set<Slot>();
  const capacity = options.capacity === 2 ? 2 : 1;
  let opening: Promise<boolean> | undefined;
  let generation = 0;
  let warmRetryAt = 0,
    warmDelay = 2000;
  // 一次握手失败不应让后面几轮都等冷连接。仅在下一次主动预热时尝试，持续失败再逐步退避。
  const postpone = (): void => {
    warmRetryAt = Date.now() + warmDelay;
    warmDelay = Math.min(15000, warmDelay * 2);
  };
  let replenish: ReturnType<typeof setTimeout> | undefined;
  const retired = new Set<string>();
  const drop = (entry: Slot, replace = false): void => {
    if (!slots.delete(entry)) return;
    clearTimeout(entry.timer);
    entry.raw.close();
    if (replace && owners.size && slots.size < capacity) {
      clearTimeout(replenish);
      const attempt = generation;
      replenish = setTimeout(() => {
        replenish = undefined;
        const owner = owners.values().next().value;
        if (owner && generation === attempt) void pool.prepare(owner, true);
      }, 80);
      replenish.unref?.();
    }
  };
  const idle = (entry: Slot): void => {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (!entry.lease) drop(entry);
    }, options.idleMs ?? 18000);
    entry.timer.unref?.();
  };
  const end = (lease: Lease | undefined, event: unknown): void => {
    if (!lease || lease.ended) return;
    lease.ended = true;
    // SDK 将 1006 等掉线也视为成功。请求已发出却没收到 turn.end 时，不能把半句当作完整缓存。
    const code = event && typeof event === 'object' && 'code' in event ? event.code : undefined;
    if (lease.requestId && !lease.complete && (typeof code !== 'number' || [1000, 1005, 1006].includes(code))) {
      lease.onclose?.({ code: 1002, reason: 'Speech connection closed before turn.end' });
      return;
    }
    lease.onclose?.(event);
  };
  const pool: SpeechConnectionPool = {
    /** 只建连接，不上传预设台词或生成垫话；迟到的已结束通话不能重新占用连接。 */
    async prepare(id: string, active: boolean): Promise<boolean> {
      if (!active) {
        retired.add(id);
        if (retired.size > MAX_OWNERS) retired.delete(retired.values().next().value!);
        // 每次合成由订阅者的信号取消。共用的连接只在最后一通退出时整体释放。
        if (owners.delete(id) && !owners.size) {
          clearTimeout(replenish);
          generation++;
          opening = undefined;
          for (const entry of slots) drop(entry);
        }
        return false;
      }
      if (retired.has(id)) return false;
      owners.delete(id);
      owners.add(id);
      if (owners.size > MAX_OWNERS) owners.delete(owners.values().next().value!);
      // 开口和开始出字都能续期已有的空闲连接，避免它在本轮首句到达前到期。
      for (const entry of slots) if (!entry.lease) idle(entry);
      if (slots.size >= capacity) return true;
      if (opening) return opening;
      if (Date.now() < warmRetryAt) return false;
      const attempt = generation;
      const work = (async () => {
        try {
          const raw = await options.connect();
          if (attempt !== generation || !owners.size) {
            raw.onerror = () => {};
            raw.close();
            return false;
          }
          const entry: Slot = { raw };
          slots.add(entry);
          raw.binaryType = 'arraybuffer';
          raw.onopen = (event) => {
            if (!slots.has(entry)) return;
            warmRetryAt = 0;
            warmDelay = 2000;
            entry.lease?.onopen?.(event);
          };
          raw.onmessage = (event) => {
            if (slots.has(entry)) deliver(entry.lease, event);
          };
          raw.onerror = (event) => {
            // 主动取消仍在握手的连接也会触发 error，不能让新一轮预热因此退避。
            if (!slots.delete(entry)) return;
            postpone();
            clearTimeout(entry.timer);
            entry.lease?.onerror?.(event);
            raw.close();
          };
          raw.onclose = (event) => {
            slots.delete(entry);
            clearTimeout(entry.timer);
            end(entry.lease, event);
          };
          idle(entry);
          return true;
        } catch {
          if (attempt === generation) postpone();
          return false;
        } finally {
          if (attempt === generation) opening = undefined;
        }
      })();
      opening = work;
      return work;
    },
    /** SDK 仍负责 SSML、声音参数与协议；只把“本段结束”与“物理断连”分开。 */
    take(fallback: () => SpeechSocket): SpeechSocket {
      const owner = owners.values().next().value;
      if (!owner) return fallback();
      const idleSlots = [...slots].filter((item) => !item.lease);
      const prepared =
        idleSlots.find((item) => item.raw.readyState === 1) ?? idleSlots.find((item) => item.raw.readyState === 0);
      const entry: Slot = prepared ?? { raw: fallback() };
      clearTimeout(entry.timer);
      const current = (): boolean => entry.lease === lease && !lease.ended && (!prepared || slots.has(entry));
      const lease: Lease = {
        binaryType: 'arraybuffer',
        ended: false,
        complete: false,
        get readyState() {
          return entry.raw.readyState;
        },
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send(data) {
          if (!current()) return;
          if (/(?:^|\r\n)Path:ssml(?:\r\n|$)/iu.test(data))
            lease.requestId = /(?:^|\r\n)X-RequestId:([^\r\n]+)/iu.exec(data)?.[1]?.trim();
          try {
            entry.raw.send(data);
          } catch (error) {
            lease.onerror?.({ error });
            if (prepared) drop(entry);
            else if (current()) lease.close();
          }
        },
        close() {
          if (!current()) return;
          if (!prepared) {
            entry.lease = undefined;
            entry.raw.close();
            return;
          }
          if (lease.complete && owners.size && entry.raw.readyState === 1) {
            entry.lease = undefined;
            idle(entry);
            queueMicrotask(() => end(lease, { code: 1000 }));
          } else drop(entry, true);
        },
      };
      entry.lease = lease;
      // 一次性连接也要区分掉线和完整结束，但不计入预热池、不复用、不补连。
      if (!prepared) {
        const { raw } = entry;
        raw.binaryType = lease.binaryType;
        raw.onopen = (event) => entry.lease?.onopen?.(event);
        raw.onmessage = (event) => deliver(entry.lease, event);
        raw.onerror = (event) => entry.lease?.onerror?.(event);
        raw.onclose = (event) => end(lease, event);
        return lease;
      }
      // 第一段开始后准备备用连接，第二段或打断后的新轮无需再等一次握手。
      if (slots.size < capacity) void pool.prepare(owner, true);
      if (entry.raw.readyState === 1)
        queueMicrotask(() => {
          if (!current()) return;
          if (entry.raw.readyState === 1) lease.onopen?.({});
          else end(lease, { code: 1006 });
        });
      return lease;
    },
  };
  return pool;
}
