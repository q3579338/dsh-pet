/**
 * 面板的副作用：首次装配、贴底滚动、输入框自动长高、跟着桌宠的说话刷新。
 *
 * 四件事都绑 DOM / 外部数据源与生命周期，与状态归约分开放；数据由 ./state 传入，这里不持状态。
 * @module dsh-pet/src/client/chat/effects
 */
import { getStateSnapshot, subscribeStateSnapshot } from '../state-service.ts';
import { fetchChatConfig } from './api.ts';
import type { ShellDeps } from './actions.ts';
import { INPUT_MAX_HEIGHT } from './metrics.ts';
import type { ChatPanelRuntime } from './runtime.ts';
import type { PanelData } from './types.ts';
import { chatPetsForSurface, chooseChatPetId } from './pet-target.ts';

/** 副作用需要的状态与句柄。 */
export interface ChatEffectsInput {
  readonly orphanReads: ShellDeps['orphanReads'];
  readonly data: PanelData;
  readonly patch: (next: Partial<PanelData>) => void;
  readonly fail: (error: unknown) => void;
  readonly reload: (petId: string) => Promise<void>;
  readonly listRef: { current: HTMLDivElement | null };
  readonly draftRef: { current: HTMLTextAreaElement | null };
  /** 已贴到底的那条消息 `ts`：只有它变化时才自动滚底。 */
  readonly newestTs: { current: number };
}

/**
 * 造副作用 hook。
 *
 * @param rt - 注入的 react 能力。
 * @returns 接收状态与句柄的 hook，返回与首次加载共用请求序号的刷新操作。
 */
export function createChatEffects(rt: ChatPanelRuntime): (input: ChatEffectsInput) => () => void {
  const { useEffect } = rt;

  return function useChatEffects(input: ChatEffectsInput): () => void {
    const { data, listRef, draftRef, newestTs, reload } = input;
    const latest = rt.useRef(input);
    const refresh = rt.useRef<(() => void) | null>(null);
    latest.current = input;

    // 首次装配：宠物列表 + 孤儿提示 + 第一只宠物的历史。只跑一次，所以依赖留空。
    useEffect(() => {
      let live = true;
      let version = 0;
      let retryId = '';
      const load = async (requestedId = '', manual = false): Promise<void> => {
        const request = ++version;
        retryId = requestedId;
        if (manual && !latest.current.data.petId) latest.current.patch({ loading: true, error: '' });
        try {
          // 未关联的旧聊天仅用于清理提示，不能挡住当前宠物的历史和输入框。
          latest.current.orphanReads.refresh();
          const config = await fetchChatConfig();
          if (!live || request !== version) return;
          const current = latest.current;
          const desktop = rt.speechInput === true;
          const pets = chatPetsForSurface(config.pets, desktop);
          const first = pets.some((pet) => pet.id === requestedId)
            ? requestedId
            : chooseChatPetId(pets, current.data.petId, desktop);
          const switched = first !== current.data.petId;
          current.patch({
            pets,
            roundsByEntry: config.roundsByEntry,
            personas: config.personaByPet,
            petId: first,
            ...(manual ? { avatarVersion: Date.now(), error: '' } : {}),
            ...(switched
              ? { messages: [], selected: [], selecting: false, pending: null, busy: false, error: '' }
              : {}),
          });
          await current.reload(first);
        } catch (error) {
          if (live && request === version) latest.current.fail(error);
        } finally {
          if (live && request === version) latest.current.patch({ loading: false });
        }
      };
      const selectionChanged = (): void => {
        void load();
      };
      const targetRequested = (event: Event): void => {
        const id = (event as CustomEvent<{ petId?: unknown }>).detail?.petId;
        if (typeof id === 'string') void load(id);
      };
      if (rt.speechInput) {
        window.addEventListener('pet-selection-changed', selectionChanged);
        window.addEventListener('pet-chat-target', targetRequested);
      }
      const host = rt.speechInput && typeof document !== 'undefined' ? document.getElementById('pet-chat-root') : null;
      const requested = rt.speechInput
        ? (host?.dataset.pendingPet ?? new URLSearchParams(location.search).get('pet') ?? '')
        : '';
      if (host) {
        host.dataset.chatReady = 'true';
        delete host.dataset.pendingPet;
      }
      refresh.current = () => void load(latest.current.data.petId ? '' : retryId, true);
      void load(requested);
      return () => {
        live = false;
        version++;
        refresh.current = null;
        latest.current.orphanReads.cancel();
        if (host) delete host.dataset.chatReady;
        if (rt.speechInput) {
          window.removeEventListener('pet-selection-changed', selectionChanged);
          window.removeEventListener('pet-chat-target', targetRequested);
        }
      };
      // reload/fail/patch 每次渲染都会重建，放进依赖会让这个效应反复重跑。
      // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在挂载时执行一次，见上
    }, []);

    // 只有「有更新的一条」时才贴底：向前加载更早的轮不该把视线拽走
    useEffect(() => {
      const el = listRef.current;
      if (el === null) return;
      const newest = data.messages[data.messages.length - 1]?.ts ?? 0;
      if (newest === newestTs.current) return;
      newestTs.current = newest;
      el.scrollTop = el.scrollHeight;
      // 只看消息列表本身，其余句柄是稳定引用
      // eslint-disable-next-line react-hooks/exhaustive-deps -- 依赖见上一行
    }, [data.messages]);

    // 输入框随内容长高：先归零再加回 scrollHeight，否则删字时高度不会缩回去
    useEffect(() => {
      const el = draftRef.current;
      if (el === null) return;
      el.style.height = 'auto';
      el.style.height = Math.min(el.scrollHeight, INPUT_MAX_HEIGHT) + 'px';
      // eslint-disable-next-line react-hooks/exhaustive-deps -- 句柄是稳定引用
    }, [data.draft]);

    // 桌宠在自己那边说完话也会写 pets.<id>.say：跟着这一拍刷新历史，
    // 否则面板开着时看不到新对话。只认 counter 变化，避免每拍都重读文件。
    useEffect(() => {
      const petId = data.petId;
      if (petId === '') return;
      let last = getStateSnapshot()?.pets[petId]?.say?.counter ?? 0;
      return subscribeStateSnapshot((snapshot) => {
        const counter = snapshot.pets[petId]?.say?.counter ?? 0;
        if (counter === last) return;
        last = counter;
        void reload(petId);
      });
      // 只在切换宠物时重订阅；reload 每次渲染重建，不该进依赖
      // eslint-disable-next-line react-hooks/exhaustive-deps -- 依赖见上一行
    }, [data.petId]);
    return () => refresh.current?.();
  };
}
