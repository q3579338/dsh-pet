/**
 * 自播动画链：A/B 双缓冲换源、blob 生命周期、点播回执，以及「这一段播完之后该做什么」的判定。
 *
 * 只碰 video 元素与自己的内部状态；React 状态（anim / once / seq / 气泡 / 朝向）不在本模块里改，
 * 需要改的地方以 {@link EndedCue} / {@link FreezeCue} 的形式返回，由组件执行。
 * 同一时刻只有一个 pending 换源，迟到的加载结果不会改动新的换源。
 * @module dsh-pet/src/client/pet/animation/animation
 */
import { isEventAnim } from '../../../shared/pickers.ts';
import { decideEndedCue, type EndedCue, type FreezeCue } from './cues.ts';
import type { ReportableStatus } from '../../../shared/playback.ts';
import type { Animations } from '../../../shared/types.ts';
import { releaseVideo, startDecodedVideo } from '../../../shared/video-start.ts';
import type { PetOutfit } from '../../../shared/wardrobe.ts';
import type { WorkStatusSnapshot } from '../../../shared/work-status.ts';
import { createAssetLoader, type AssetLoader } from './asset-loader.ts';
import { animationAssetUrl } from './assets.ts';
import { thumbExt } from './media.ts';
import { keepChatAnimation, type ChatAnimationHold } from '../../../shared/chat-animation.ts';

export type { EndedCue, FreezeCue };

/** 换源失败与打断的原因，落进回执的 `reason` 字段。 */
const REASON_ASSET_LOAD = 'asset-load';
const REASON_PLAY_REJECTED = 'play-rejected';
const REASON_DECODE = 'decode-error';
const REASON_SUPERSEDED = 'superseded';
const REASON_FROZEN = 'frozen';

/** 资源超时（ms）：DSH WebServer 偶发 stalled，超时就丢弃本次换源。 */
const ASSET_FETCH_TIMEOUT_MS = 10_000;

/** 日志时间戳：与其余宠物日志同一格式，便于对照同一次事件。 */
const stamp = (petId: string): string => new Date().toTimeString().slice(0, 8) + ' pet=' + petId;

interface PendingSwap {
  url: string;
  once: boolean;
  playbackId: string | null;
  cleanup?: () => void;
}

/** 动画链的依赖：全部用取值函数，避免捕获渲染期的快照。 */
export interface OwnAnimationDeps {
  /** A/B 双缓冲的 A 元素。 */
  videoA: () => HTMLVideoElement | null;
  /** A/B 双缓冲的 B 元素。 */
  videoB: () => HTMLVideoElement | null;
  /** 该宠物的成品配置：素材根、id 与动画池都从它取。 */
  cfg: () => { id: string; assetRoot?: string; animations: Animations; outfit?: PetOutfit };
  /** 当前动画名。 */
  currentAnim: () => string;
  /** 工作状态叶子；未启用联动时为空。 */
  workStatus: () => WorkStatusSnapshot | null | undefined;
  /** 当前朝向，决定镜像。 */
  facing: () => 'left' | 'right';
  /** 上报第三方点播的真实状态。 */
  report: (playbackId: string, status: ReportableStatus, reason?: string) => void;
  /** 消费掉点播编号（清 React 状态，避免 effect 再跑一趟）。 */
  clearCuePlayback: () => void;
  /** 新动画已就位：组件在这里补 Q 弹与走位驱动。 */
  onFrontReady: (el: HTMLVideoElement) => void;
  /** 前台播完的判定结果；组件据此改 React 状态。 */
  onEnded: (cue: EndedCue) => void;
  /** 用户是否正按着宠物（拖拽期间不推进动画链）。 */
  isDragging: () => boolean;
  /** 挂载那一刻是否已被锁冻住。 */
  initiallyFrozen: boolean;
  /** 素材加载器；缺省用带超时的默认实现。 */
  loader?: AssetLoader;
  /** 聊天气泡或朗读仍在展示；缺省只采用短片最小展示时间。 */
  chatBubbleVisible?: () => boolean;
  /** 隔离测试时钟。 */
  now?: () => number;
}

/** 动画链对外能力。 */
export interface OwnAnimation {
  /** 聊天动作保留展示；普通点播传 null 清除。 */
  setChatHold?: (hold: ChatAnimationHold | null) => void;
  /** 自动联动让位给正在展示的聊天动作。 */
  isChatHolding?: () => boolean;
  /** 换源播放；`cuePlaybackId` 非空表示这是一次第三方点播，要回执。 */
  switchTo: (next: string, once: boolean, cuePlaybackId: string | null) => void;
  /** 前台播完的判定；回执在这里上报，React 状态由组件按 cue 改。 */
  handleEnded: (event?: Event) => EndedCue;
  /** 把前台的循环关掉并挂上 ended：正在循环的档位动画靠它播完即停。 */
  stopLoopingFront: () => void;
  /** 交接下一次换源要用的完整地址（第三方点播的 url 形态）。 */
  setCueUrl: (url: string) => void;
  /** 冻结/解冻；只做播放控制与回执，气泡与动画选择交给组件。 */
  setFrozen: (next: boolean) => FreezeCue | null;
  /** 当前是否冻结（随机链与自动来源的门禁）。 */
  isFrozen: () => boolean;
  /** 前台元素；进度服务读它。 */
  frontVideo: () => HTMLVideoElement | null;
  /** 正在播的点播编号；自播动画为 `null`。 */
  playingPlayback: () => string | null;
  /** 卸载清理：中断在途请求、释放 blob，之后不可再用。 */
  dispose: () => void;
}

/**
 * 造动画链。
 *
 * @param deps - 元素、配置与回调。
 * @returns 换源、播完判定、冻结控制与清理。
 */
export function createOwnAnimation(deps: OwnAnimationDeps): OwnAnimation {
  /** 当前前台槽位：0 = A，1 = B。 */
  let front = 0;
  /** 挂起的换源；`null` = 没有换源在等首帧。 */
  let pending: PendingSwap | null = null;
  let active: PendingSwap | null = null;
  /** 待消费的点播地址，一次性取走。 */
  let cueUrl: string | null = null;
  /** 正在播的点播编号。 */
  let playing: string | null = null;
  let chatHold: ChatAnimationHold | null = null;
  const isChatHolding = (): boolean =>
    keepChatAnimation(
      chatHold,
      deps.currentAnim(),
      pending?.playbackId ?? playing,
      deps.chatBubbleVisible?.() === true,
      deps.now?.() ?? Date.now(),
    );
  /** 冻结标志：只挡自动来源，显式指令照常。 */
  let frozen = deps.initiallyFrozen;
  /** 两个槽位各自的 blob 地址，换源时先释放旧的。 */
  const blobUrl: { a: string | null; b: string | null } = { a: null, b: null };
  const loader = deps.loader ?? createAssetLoader(ASSET_FETCH_TIMEOUT_MS);
  /** 挂载标志：卸载后迟到的加载结果直接丢弃。 */
  let mounted = true;

  const slotOf = (index: number): 'a' | 'b' => (index === 0 ? 'a' : 'b');
  const elementOf = (index: number): HTMLVideoElement | null => (index === 0 ? deps.videoA() : deps.videoB());

  const frontVideo = (): HTMLVideoElement | null => elementOf(front);

  /** 上报并清掉匹配的「正在播」编号。 */
  const reportOnce = (playbackId: string, status: ReportableStatus, reason?: string): void => {
    if (playing === playbackId) playing = null;
    deps.report(playbackId, status, reason);
  };

  const releaseSlot = (index: number): void => {
    const slot = slotOf(index);
    const previous = blobUrl[slot];
    blobUrl[slot] = null;
    releaseVideo(elementOf(index));
    if (previous !== null) loader.release(previous);
  };

  const clearPending = (): void => {
    const swap = pending;
    pending = null;
    swap?.cleanup?.();
  };

  const switchTo = (next: string, nextOnce: boolean, cuePlaybackId: string | null): void => {
    if (chatHold && (next !== chatHold.name || (cuePlaybackId && cuePlaybackId !== chatHold.playbackId)))
      chatHold = null;
    // 一次性消费点播编号：清空会再跑一趟 effect，那一趟落入防重分支。
    if (cuePlaybackId !== null) deps.clearCuePlayback();
    // url 交接位同样一次性取走，且必须早于任何 return：否则防重分支提前返回时，
    // 它会留到下一次普通换源，把那个动画误播成这个地址。
    const cfg = deps.cfg();
    const url = cueUrl;
    cueUrl = null;
    if (!mounted || next === '') return;
    const assetUrl = animationAssetUrl({
      cueUrl: url ?? (pending?.url === next || active?.url === next ? next : null),
      assetRoot: cfg.assetRoot ?? '',
      id: cfg.id,
      anim: next,
      ext: thumbExt(),
      outfit: cfg.outfit,
    });
    if (pending?.url === assetUrl && pending.once === nextOnce) {
      if (cuePlaybackId !== null && pending.playbackId !== cuePlaybackId) {
        if (pending.playbackId !== null) deps.report(pending.playbackId, 'cancelled', REASON_SUPERSEDED);
        pending.playbackId = cuePlaybackId;
      }
      return;
    }
    if (pending !== null) {
      const previous = pending.playbackId;
      clearPending();
      loader.abortAll();
      releaseSlot(1 - front);
      if (previous !== null && previous !== cuePlaybackId) deps.report(previous, 'cancelled', REASON_SUPERSEDED);
    }
    if (isEventAnim(cfg.animations.events, next)) {
      console.log('[dsh-pet] ' + stamp(cfg.id) + ' switch ' + next + ' once=' + nextOnce);
    }
    const targetIndex = front === 0 ? 1 : 0;
    const el = elementOf(targetIndex);
    if (el === null) {
      if (cuePlaybackId !== null) deps.report(cuePlaybackId, 'failed', REASON_ASSET_LOAD);
      return;
    }
    const swap: PendingSwap = { url: assetUrl, once: nextOnce, playbackId: cuePlaybackId };
    pending = swap;
    el.loop = !nextOnce;
    el.muted = true;
    el.autoplay = false;
    el.preload = 'auto';
    el.playsInline = true;
    const slot = slotOf(targetIndex);
    const fail = (reason: string, error: unknown): void => {
      if (pending !== swap) return;
      clearPending();
      releaseSlot(targetIndex);
      chatHold = null;
      if (swap.playbackId !== null) deps.report(swap.playbackId, 'failed', reason);
      console.warn('[dsh-pet] 素材加载失败 pet=' + cfg.id + ' anim=' + next + '：' + String(error));
    };
    const onDecodeError = (): void => fail(REASON_DECODE, 'video error');
    const onReady = (): void => {
      if (pending !== swap) return;
      clearPending();
      const id = swap.playbackId;
      const outgoing = elementOf(front);
      el.classList.add('is-front');
      if (outgoing !== null && outgoing !== el) {
        outgoing.classList.remove('is-front');
        // 降级为背景的视频若继续播完，残留的 onended 会掐断当前前台动画：清 handler 并停播。
        releaseSlot(front);
        // 被换下的点播若没播完，如实回 cancelled（补的是点击、拖拽这类非点播打断）。
        if (playing !== null && playing !== id) reportOnce(playing, 'cancelled', REASON_SUPERSEDED);
      }
      front = targetIndex;
      active = swap;
      playing = id;
      if (chatHold && chatHold.playbackId === id) chatHold = { ...chatHold, startedAt: deps.now?.() ?? Date.now() };
      el.loop = !swap.once;
      el.onended = swap.once ? (event: Event) => deps.onEnded(handleEnded(event)) : null;
      el.onerror =
        id === null
          ? null
          : () => {
              if (active === swap && playing === id) reportOnce(id, 'failed', REASON_DECODE);
            };
      el.style.transform = deps.facing() === 'right' ? 'scaleX(-1)' : '';
      if (id !== null) deps.report(id, 'playing');
      deps.onFrontReady(el);
    };
    // fetch + blob 一次拿全文件，绕开 video 流式加载在 DSH WebServer 上偶发的 stalled。
    loader.load(assetUrl, {
      onObjectUrl: (objectUrl) => {
        if (pending !== swap) {
          loader.release(objectUrl);
          return;
        }
        blobUrl[slot] = objectUrl;
        let cancelFrame: (() => void) | undefined;
        const decoded = (): void => {
          if (pending !== swap || cancelFrame || el.readyState < 2 || (el.currentSrc && el.currentSrc !== objectUrl))
            return;
          cancelFrame = startDecodedVideo(el, onReady, () => fail(REASON_PLAY_REJECTED, 'play rejected'));
        };
        // fetch 超时只覆盖取字节，解码/播放就绪也需要独立限时。
        const timer = setTimeout(() => fail(REASON_DECODE, 'decode timeout'), ASSET_FETCH_TIMEOUT_MS);
        swap.cleanup = () => {
          clearTimeout(timer);
          cancelFrame?.();
          el.removeEventListener('loadeddata', decoded);
          if (el.onerror === onDecodeError) el.onerror = null;
        };
        el.onerror = onDecodeError;
        el.addEventListener('loadeddata', decoded);
        el.src = objectUrl;
        el.load();
      },
      onError: (error) => fail(REASON_ASSET_LOAD, error),
    });
  };

  const handleEnded = (event?: Event): EndedCue => {
    // 只认前台元素的 ended：后台即便有残留事件也丢弃，防止掐断当前动画。
    const endedOn = event === undefined ? null : (event.currentTarget as HTMLVideoElement | null);
    if (endedOn !== null && !endedOn.classList.contains('is-front')) return { kind: 'ignore' };
    if (pending !== null) return { kind: 'ignore' };
    if (!frozen && !deps.isDragging() && isChatHolding()) {
      const el = frontVideo();
      if (el) {
        el.currentTime = 0;
        void el.play().catch(() => {});
        return { kind: 'ignore' };
      }
    }
    const wasChatAction = chatHold !== null;
    chatHold = null;
    // 回执放在拖拽守卫之前：「播完」是既成事实，不该受动画链推进逻辑影响。
    const done = playing;
    if (done !== null) {
      playing = null; // 先清再上报，后续换源不会把它当成被打断。
      deps.report(done, 'ended');
    }
    if (deps.isDragging()) return { kind: 'ignore' };
    // 冻结时不推进：下面每条分支都会按当前工作状态换源，effect 的门禁拦不住。
    if (frozen) return { kind: 'ignore' };
    if (wasChatAction) return { kind: 'event-done' };
    const cue = decideEndedCue({
      animations: deps.cfg().animations,
      current: deps.currentAnim(),
      workState: deps.workStatus()?.state,
    });
    const petId = deps.cfg().id;
    if (cue.kind === 'work-rotate') {
      console.log('[dsh-pet] ' + stamp(petId) + ' workStatus 档内轮换: ' + deps.currentAnim() + ' -> ' + cue.anim);
    } else if (cue.kind === 'work-replay') {
      console.log('[dsh-pet] ' + stamp(petId) + ' workStatus 循环续播: ' + deps.currentAnim());
    } else if (cue.kind === 'event-done') {
      console.log('[dsh-pet] ' + stamp(petId) + ' 事件动画播完 ended anim=' + deps.currentAnim());
    }
    return cue;
  };

  return {
    setChatHold: (hold) => {
      chatHold = hold;
    },
    isChatHolding,
    switchTo,
    handleEnded,
    stopLoopingFront: () => {
      if (pending) {
        pending.once = true;
        return;
      }
      const el = frontVideo();
      if (el === null) return;
      el.loop = false;
      el.onended = (event: Event) => deps.onEnded(handleEnded(event));
    },
    setCueUrl: (url) => {
      cueUrl = url;
    },
    setFrozen: (next) => {
      if (frozen === next) return null;
      frozen = next;
      if (next) {
        chatHold = null;
        if (pending) {
          const id = pending.playbackId;
          clearPending();
          loader.abortAll();
          releaseSlot(1 - front);
          if (id && id !== playing) deps.report(id, 'cancelled', REASON_FROZEN);
        }
        frontVideo()?.pause();
        // 冻结打断了正在播的点播：解冻不会接回来，所以是 cancelled 而不是暂停。
        if (playing !== null) reportOnce(playing, 'cancelled', REASON_FROZEN);
        return { kind: 'frozen' };
      }
      return { kind: 'resumed' };
    },
    isFrozen: () => frozen,
    frontVideo,
    playingPlayback: () => playing,
    dispose: () => {
      mounted = false;
      clearPending();
      active = null;
      loader.abortAll();
      releaseSlot(0);
      releaseSlot(1);
    },
  };
}
