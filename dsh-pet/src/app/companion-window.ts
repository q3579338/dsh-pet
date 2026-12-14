/** 原生对话窗口：普通可输入窗口承载既有聊天页，显示由用户的聊天入口触发。 */

/** 窗口控制只使用这些 Electron 能力，测试可在无桌面环境替换。 */
export interface CompanionWindow {
  readonly webContents?: {
    on(event: 'will-prevent-unload', callback: (event: { preventDefault(): void }) => void): void;
    executeJavaScript?(script: string): Promise<unknown>;
  };
  isDestroyed(): boolean;
  close?(): void;
  showInactive(): void;
  focus(): void;
  loadURL(url: string): Promise<void>;
  once(event: 'ready-to-show' | 'closed', callback: () => void): void;
}

/** 聊天与设置共用一个普通窗口，重复打开保留聊天草稿。 */
export function createCompanionWindow(deps: {
  create: (options: Record<string, unknown>) => CompanionWindow;
  settingsUrl: string;
  log: (message: string) => void;
  confirmDiscard?: (window: CompanionWindow) => boolean;
}): { open: (view?: 'chat' | 'config', activate?: boolean, petId?: string) => void } {
  let window: CompanionWindow | undefined;
  let ready = false;
  let currentView = 'chat';
  let focusWhenReady = true;
  const reveal = (): void => {
    if (!window || window.isDestroyed() || !ready) return;
    window.showInactive();
    if (focusWhenReady) window.focus();
  };
  return {
    open(view = 'chat', activate = true, petId) {
      focusWhenReady = activate;
      if (window && !window.isDestroyed() && ready && window.webContents?.executeJavaScript) {
        const detail = JSON.stringify({ view, petId });
        void window.webContents
          .executeJavaScript(
            'window.dispatchEvent(new CustomEvent("pet-open-view",{detail:' +
              detail +
              '}));' +
              (petId ? 'window.dispatchEvent(new CustomEvent("pet-chat-target",{detail:' + detail + '}));' : ''),
          )
          .catch(() => deps.log('聊天窗口切换失败，请在顶部选择分区与宠物。'));
        currentView = view;
        reveal();
        return;
      }
      if (window && !window.isDestroyed() && currentView === view) {
        if (petId)
          void window.webContents
            ?.executeJavaScript?.(
              'window.dispatchEvent(new CustomEvent("pet-chat-target",{detail:{petId:' + JSON.stringify(petId) + '}}))',
            )
            .catch(() => deps.log('聊天对象切换失败，请在对话顶部选择宠物。'));
        reveal();
        return;
      }
      const address = new URL(deps.settingsUrl);
      address.searchParams.set('view', view);
      if (petId) address.searchParams.set('pet', petId);
      if (!window || window.isDestroyed()) {
        ready = false;
        const next = deps.create({
          title: '大肥鱼 · Codex 文字与语音',
          width: 680,
          height: 800,
          minWidth: 380,
          minHeight: 480,
          show: false,
          autoHideMenuBar: true,
          backgroundColor: '#fffafa',
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            autoplayPolicy: 'no-user-gesture-required',
          },
        });
        window = next;
        let finishingClose = false;
        let discardOnce = false;
        next.webContents?.on('will-prevent-unload', (event) => {
          if (discardOnce) {
            discardOnce = false;
            event.preventDefault();
            return;
          }
          const contents = next.webContents;
          if (!next.close || !contents?.executeJavaScript) {
            if (deps.confirmDiscard?.(next)) event.preventDefault();
            return;
          }
          if (finishingClose) return;
          finishingClose = true;
          void contents
            .executeJavaScript('window.dshPetFlushSettings?.()')
            .catch(() => false)
            .then((saved) => {
              finishingClose = false;
              if (next.isDestroyed() || window !== next) return;
              if (saved !== true && !deps.confirmDiscard?.(next)) return;
              discardOnce = saved !== true;
              next.close?.();
            });
        });
        next.once('ready-to-show', () => {
          if (window === next) {
            ready = true;
            reveal();
          }
        });
        next.once('closed', () => {
          if (window === next) {
            window = undefined;
            ready = false;
          }
        });
      }
      const target = window;
      void target
        .loadURL(address.href)
        .then(() => {
          if (window !== target || target.isDestroyed()) return;
          currentView = view;
          reveal();
        })
        .catch(() => deps.log('聊天窗口加载失败，请从托盘重新打开聊天。'));
    },
  };
}
