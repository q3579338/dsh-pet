/**
 * 面板的工具栏与输入区节点：孤儿提示、多选开关、待发送预览、输入框与发送键。
 *
 * 消息与轮在 ./view-message；这里只放「面板外壳」的交互，`confirm` 留在此处描述点击语义。
 * @module dsh-pet/src/client/chat/view-node
 */
import { CODEX_VOICE_LABEL } from '../../shared/voice-conversation.ts';
import { claimFileDragOver, claimFileDrop, markDropTarget, unmarkDropTarget } from '../file-drop.ts';
import type { DragLike, DropTargetLike } from '../file-drop.ts';
import type { Key } from './locales/index.ts';
import type { ChatPanelRuntime } from './runtime.ts';
import type { ChatPanelState, ConfirmKind, DraftKeyEvent } from './types.ts';
import type { LiveVoiceView } from './live-voice.ts';
import { LIVE_VOICE_STYLES, liveVoiceStyle } from '../../shared/live-voice-style.ts';

/**
 * 已删宠物残留历史的提示条：显示数量并给一个「清理」。
 *
 * 这类宠物已不在配置里，面板列表里根本看不到它——不在这里提示，用户就没有任何入口清掉。
 */
export function orphansNode(h: ChatPanelRuntime['h'], t: ChatPanelRuntime['t'], state: ChatPanelState): unknown {
  if (state.orphans.length === 0) return null;
  const messages = state.orphans.reduce((sum, one) => sum + one.messages, 0);
  return h('div', {
    className: 'pet-chat-orphans',
    children: [
      h('span', { children: t('orphansSummary', { pets: state.orphans.length, messages }) }),
      h('span', { className: 'pet-chat-composer-spacer' }),
      h('button', {
        type: 'button',
        className: 'pet-chat-tool',
        onClick: () => state.ask('clear-orphans'),
        children: t('orphansClear'),
      }),
    ],
  });
}

/** 卷帘块与按钮共用的 id：`aria-controls` 要指向它。 */
const PERSONA_PANEL_ID = 'pet-chat-persona';

/** 「人设」按钮：点一下展开 / 收起工具栏下方那块卷帘。 */
function personaButton(h: ChatPanelRuntime['h'], t: ChatPanelRuntime['t'], state: ChatPanelState): unknown {
  return h('button', {
    type: 'button',
    className: 'pet-chat-tool',
    'aria-expanded': String(state.personaOpen),
    'aria-controls': PERSONA_PANEL_ID,
    onClick: () => state.togglePersona(),
    children: t('toolsPersona'),
  });
}

/**
 * 人设卷帘：当前这只宠物实际在用的那段正文。
 *
 * 在正常流里展开，把消息列表顶下去——人设可以很长，浮在对话上会挡住内容。
 * 收起时保留 DOM 只把高度归零，否则没有展开过渡可播。
 */
export function personaNode(h: ChatPanelRuntime['h'], state: ChatPanelState): unknown {
  return h('div', {
    id: PERSONA_PANEL_ID,
    className: 'pet-chat-persona' + (state.personaOpen ? ' is-open' : ''),
    'aria-hidden': String(!state.personaOpen),
    children: [
      h('div', {
        className: 'pet-chat-persona-clip',
        children: [h('div', { className: 'pet-chat-persona-body', children: state.persona })],
      }),
    ],
  });
}

/** 工具栏：多选开关、删除选中（带数量）、记忆线定位、刷新与清空历史；删除都先走面板内确认条。 */
export function toolsNode(h: ChatPanelRuntime['h'], t: ChatPanelRuntime['t'], state: ChatPanelState): unknown {
  return h('div', {
    className: 'pet-chat-tools',
    children: [
      personaButton(h, t, state),
      h('button', {
        type: 'button',
        className: 'pet-chat-tool',
        'aria-pressed': String(state.selecting),
        onClick: () => state.toggleSelecting(),
        children: state.selecting ? t('toolsCancelSelect') : t('toolsSelect'),
      }),
      state.selecting
        ? h('button', {
            type: 'button',
            className: 'pet-chat-tool',
            disabled: state.selected.length === 0,
            onClick: () => state.ask('delete-selected'),
            children:
              state.selected.length === 0
                ? t('toolsDeleteSelected')
                : t('toolsDeleteSelectedN', { n: state.selected.length }),
          })
        : null,
      // 配置里没有 chatMemoryRounds 时不画线，这个入口也就不该出现
      state.memoryRounds === undefined
        ? null
        : h('button', {
            type: 'button',
            className: 'pet-chat-tool',
            disabled: !state.hasMemoryLine,
            // 置灰时的原因只给读屏：可见文案与其它工具栏按钮一样保持干净
            ...(state.hasMemoryLine ? {} : { 'aria-label': t('toolsMemoryLineHint') }),
            onClick: () => state.jumpToMemory(),
            children: t('toolsMemoryLine'),
          }),
      h('button', {
        type: 'button',
        className: 'pet-chat-tool',
        onClick: () => state.refresh(),
        children: t('toolsRefresh'),
      }),
      h('button', {
        type: 'button',
        className: 'pet-chat-tool',
        onClick: () => state.ask('clear-all'),
        children: t('toolsClearAll'),
      }),
    ],
  });
}

/** 待确认操作的文案键：每条都说清「删什么、不可恢复」。 */
const CONFIRM_TEXT: Record<ConfirmKind, Key> = {
  'delete-selected': 'confirmDeleteSelected',
  'clear-all': 'confirmClearAll',
  'clear-orphans': 'confirmClearOrphans',
};

/**
 * 面板内的确认条：代替浏览器原生 `confirm`，样子跟面板一致。
 *
 * @returns 没有待确认操作时是 null。
 */
export function confirmNode(rt: ChatPanelRuntime, state: ChatPanelState): unknown {
  if (state.pending === null) return null;
  const { h, ui, t } = rt;
  const count =
    state.pending === 'delete-selected'
      ? t('confirmCountRounds', { n: state.selected.length })
      : state.pending === 'clear-orphans'
        ? t('confirmCountOrphans', { n: state.orphans.length })
        : '';
  const description = t(CONFIRM_TEXT[state.pending]) + count + t('confirmIrreversible');
  // 平台原语缺失（旧宿主）时退化为内联确认条，功能不丢、样式差一点
  if (ui === undefined) {
    return h('div', {
      className: 'pet-chat-confirm',
      role: 'alertdialog',
      children: [
        h('span', { children: description }),
        h('span', { className: 'pet-chat-composer-spacer' }),
        h('button', {
          type: 'button',
          className: 'pet-chat-danger',
          onClick: () => state.confirmAsk(),
          children: t('confirmDelete'),
        }),
        h('button', {
          type: 'button',
          className: 'pet-chat-tool',
          onClick: () => state.cancelAsk(),
          children: t('confirmCancel'),
        }),
      ],
    });
  }
  const { Button, Modal } = ui;
  return h(Modal, {
    open: true,
    title: t('confirmTitle'),
    closeLabel: t('close'),
    description,
    onClose: () => state.cancelAsk(),
    footer: h('div', {
      className: 'pet-chat-confirm-actions',
      children: [
        h(Button, { variant: 'ghost', type: 'button', onClick: () => state.cancelAsk(), children: t('confirmCancel') }),
        h(Button, {
          variant: 'primary',
          type: 'button',
          onClick: () => state.confirmAsk(),
          children: t('confirmDelete'),
        }),
      ],
    }),
  });
}

/** 待发送图片的预览条。 */
function previewNode(h: ChatPanelRuntime['h'], t: ChatPanelRuntime['t'], state: ChatPanelState): unknown {
  if (state.attachment === undefined) return null;
  return h('div', {
    className: 'pet-chat-preview',
    children: [
      h('img', { className: 'pet-chat-preview-img', src: state.attachment.previewUrl, alt: t('composerImageAlt') }),
      h('span', {
        className: 'pet-chat-preview-meta',
        children: state.attachment.width + '×' + state.attachment.height,
      }),
      h('button', {
        type: 'button',
        className: 'pet-chat-tool',
        onClick: () => state.clearAttachment(),
        children: t('composerRemove'),
      }),
    ],
  });
}

/** 发送键里的箭头：与 DSH 输入框一致的圆形按钮造型。 */
function sendIcon(h: ChatPanelRuntime['h']): unknown {
  return h('svg', {
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    'aria-hidden': 'true',
    children: [
      h('path', {
        d: 'M12 19V6M6 12l6-6 6 6',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }),
    ],
  });
}

/**
 * 输入区：一体化圆角容器 —— 上面输入框，下面工具行（附图 / 发送）。
 *
 * 造型对齐 DSH 自己的输入框；`focus-within` 让整个容器而不是内层框变色，
 * 因为内层 textarea 已经没有边框了。
 */
export function composerNode(
  h: ChatPanelRuntime['h'],
  t: ChatPanelRuntime['t'],
  state: ChatPanelState,
  speechInput = false,
  live?: LiveVoiceView,
): unknown {
  return h('div', {
    className: 'pet-chat-composer' + (state.busy ? ' is-busy' : ''),
    // 生成中整块压灰：读屏与视觉都据此说明「这条已经发出去了」
    'aria-busy': state.busy ? 'true' : undefined,
    onDragEnter: markDropTarget,
    onDragLeave: unmarkDropTarget,
    onDragOver: (event: DragLike) => {
      claimFileDragOver(event);
    },
    onDrop: (event: DropTargetLike) => {
      const file = claimFileDrop(event);
      if (file !== undefined) state.pickFile(file);
      // 放下之后不会再收到 dragleave，这里主动撤高亮，否则边框一直亮着。
      unmarkDropTarget(event);
    },
    children: [
      previewNode(h, t, state),
      h('textarea', {
        className: 'pet-chat-input',
        ref: state.draftRef,
        value: state.draft,
        rows: 2,
        placeholder: t('composerPlaceholder'),
        onChange: (event: { target: { value: string } }) => state.setDraft(event.target.value),
        onPaste: (event: { clipboardData: DataTransfer | null; preventDefault: () => void }) => {
          const file = event.clipboardData?.files?.[0];
          if (file === undefined) return; // 纯文本粘贴照旧
          event.preventDefault();
          state.pickFile(file);
        },
        onKeyDown: (event: DraftKeyEvent) => {
          if (live?.active && event.key === 'Enter' && !event.shiftKey) event.preventDefault();
          else state.onDraftKeyDown(event);
        },
        onCompositionStart: () => state.onDraftCompositionStart(),
        onCompositionEnd: () => state.onDraftCompositionEnd(),
      }),
      live
        ? h('div', {
            className: 'pet-chat-voice-prefs',
            role: 'group',
            'aria-label': '语音聊天设置',
            children: [
              h('label', {
                className: 'pet-chat-live-style pet-chat-live-mode',
                children: [
                  h('span', { children: '模式' }),
                  h('select', {
                    'aria-label': '语音聊天模式',
                    title: `自定义语音是测试功能。Codex 使用 ${CODEX_VOICE_LABEL}，WorkBuddy 使用所选内置模型。结束当前通话后可切换。`,
                    value: live.mode,
                    disabled: live.active,
                    onChange: (event: { target: { value: string } }) => live.chooseMode(event.target.value),
                    children: [
                      h('option', { value: 'natural', disabled: live.source !== 'codex', children: 'Codex 原声' }),
                      h('option', { value: 'custom', children: '自定义语音（测试功能）' }),
                    ],
                  }),
                ],
              }),
              live.mode === 'custom'
                ? h('label', {
                    className: 'pet-chat-live-style pet-chat-live-tone',
                    children: [
                      h('span', { children: '音色' }),
                      h('select', {
                        'aria-label': '语音聊天音色',
                        title: '选择朗读音色，切换模式和速度时保留当前选择。',
                        value: live.styleId,
                        disabled: live.active,
                        onChange: (event: { target: { value: string } }) => live.chooseStyle(event.target.value),
                        children: LIVE_VOICE_STYLES.filter((style) => style.synthesisVoice).map((style) =>
                          h('option', { key: style.id, value: style.id, children: style.name }),
                        ),
                      }),
                    ],
                  })
                : null,

              live.mode === 'custom' && live.source === 'codex'
                ? h('label', {
                    className: 'pet-chat-live-style pet-chat-live-speed' + (live.speed === 'fast' ? ' is-fast' : ''),
                    children: [
                      h('span', { children: '速度' }),
                      h('select', {
                        'aria-label': 'GPT-6.3 自定义语音速度',
                        title:
                          '只影响 Codex 自定义语音。Fast 通常消耗两倍账号额度，实际接话速度取决于网络、模型和音色合成。结束通话后可更改。',
                        value: live.speed,
                        disabled: live.active,
                        onChange: (event: { target: { value: string } }) => live.chooseSpeed(event.target.value),
                        children: [
                          h('option', { value: 'fast', children: 'Fast · 约 2 倍用量' }),
                          h('option', { value: 'standard', children: '标准 · 常规用量' }),
                        ],
                      }),
                    ],
                  })
                : null,
            ],
          })
        : null,
      h('div', {
        className: 'pet-chat-composer-bar',
        children: [
          h('label', {
            className: 'pet-chat-attach',
            title: t('composerAttachTip'),
            children: [
              t('composerAttach'),
              h('input', {
                className: 'pet-chat-file',
                type: 'file',
                accept: 'image/png,image/jpeg,image/webp,image/gif',
                disabled: live?.active,
                onChange: (event: { target: { files: FileList | null; value: string } }) => {
                  const file = event.target.files?.[0];
                  if (file !== undefined) state.pickFile(file);
                  event.target.value = '';
                },
              }),
            ],
          }),
          h('span', { className: 'pet-chat-composer-spacer' }),
          live
            ? h('button', {
                type: 'button',
                className: 'pet-chat-tool pet-chat-live-button',
                onClick: live.toggle,
                disabled: !live.active && (state.busy || !state.petId || live.checkingSource),
                'aria-pressed': String(live.active),
                children:
                  live.phase === 'connecting'
                    ? '取消连接'
                    : live.active
                      ? '结束语音'
                      : live.checkingSource
                        ? '检查连接…'
                        : '语音聊天',
              })
            : null,
          live?.active && liveVoiceStyle(live.styleId)?.synthesisVoice
            ? h('button', {
                type: 'button',
                className: 'pet-chat-tool pet-chat-live-interrupt',
                onClick: live.interrupt,
                children: '打断',
              })
            : null,
          speechInput
            ? h('button', {
                type: 'button',
                className: 'pet-chat-tool pet-chat-mic',
                title: '按住说话',
                'aria-label': '按住说话',
                disabled: state.busy || live?.active === true,
                children: '按住说话',
              })
            : null,
          h('button', {
            type: 'button',
            className: 'pet-chat-send' + (state.busy ? ' is-busy' : ''),
            'aria-label': state.busy ? t('composerSending') : t('composerSend'),
            onClick: () => state.send(),
            disabled: state.busy || live?.active === true,
            // 生成中换转圈：箭头留着会让人以为还能点（按钮此时是 disabled）
            children: state.busy
              ? h('span', { className: 'pet-chat-send-spinner', 'aria-hidden': 'true' })
              : sendIcon(h),
          }),
        ],
      }),
      speechInput ? h('div', { className: 'pet-chat-hear-hint', role: 'status', 'aria-live': 'polite' }) : null,
      live && live.message
        ? h('div', {
            className: 'pet-chat-live',
            role: 'status',
            'aria-live': 'polite',
            children: [
              h('div', { className: 'pet-chat-live-status', children: live.message }),
              live.active
                ? h('div', {
                    className: 'pet-chat-live-note',
                    children: liveVoiceStyle(live.styleId)?.synthesisVoice
                      ? (live.source === 'workbuddy'
                          ? 'WorkBuddy 识别并回答。'
                          : `Codex 识别，${CODEX_VOICE_LABEL} ${live.speed === 'fast' ? 'Fast' : '标准档'} 回答。`) +
                        '回复同步气泡和动作，通话不写入普通聊天记录。'
                      : '语音发送至 Codex/OpenAI，直接播放 Codex 原声；回复同步到头顶气泡，可说“吃个西瓜给我看”。字幕不写入普通聊天记忆。',
                  })
                : null,
              live.user ? h('div', { className: 'pet-chat-live-user', children: '你：' + live.user }) : null,
              live.pet ? h('div', { className: 'pet-chat-live-pet', children: state.petName + '：' + live.pet }) : null,
            ],
          })
        : null,
    ],
  });
}
