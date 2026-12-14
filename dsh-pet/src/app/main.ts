/**
 * dsh-pet 独立应用主进程：同一个 Electron 进程里装本机 HTTP 服务、插件宿主半侧与桌面 Helper。
 * 只做启动装配与日志落盘：不实现路由（见 router.ts），不实现窗口/托盘/物理（复用桌面 Helper）。
 * 依赖宿主半侧的 apply()、standalone 的配置与安全模块，以及 runtime/electron-helper/main.js。
 * 始终成立：端口先于 Helper 就位（它在 ready 前就要用配置地址），令牌只经请求头与环境变量传递。
 * @module dsh-pet/src/app/main
 */

import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { flattenPetList, readAllConfig } from '../host/config.ts';
import { dshHomeDir } from '../host/helper-process.ts';
import { apply } from '../host/index.ts';
import { createFileLogger, setDefaultLogger } from '../host/log-file.ts';
import { createStandaloneAi } from '../standalone/ai-provider.ts';
import { packageVersion } from '../standalone/check.ts';
import { createStandaloneContext, type RegisteredRoute } from '../standalone/context.ts';
import { configPathsFor } from '../standalone/options.ts';
import { createRequestSecurity } from '../standalone/request-security.ts';

import { installDesktopAuth, type DesktopSession } from './desktop-auth.ts';
import { startRouter } from './router.ts';
import { ROUTE_SEGMENT } from '../shared/constants.ts';
import { seedCodexProfile, useCodexProfile } from '../standalone/codex/profile.ts';
import { createCodexAttachments } from '../standalone/codex/attachments.ts';
import { startDesktopEntry, revealExistingWindows, type StartupApp, type DpiScreen } from './startup.ts';
import { writeStandaloneRuntime } from '../standalone/runtime-state.ts';
import { createCompanionWindow, type CompanionWindow } from './companion-window.ts';
import { createChatGPTAccount } from '../standalone/chatgpt/account.ts';

useCodexProfile();

/**
 * `electron` 由 Electron 运行时提供，不是本包依赖；只声明实际用到的成员。
 * 静态 `import 'electron'` 会让 `tsc --noEmit` 找不到类型而整仓变红。
 */
interface WebContentsLike {
  on(
    event: 'console-message',
    listener: (event: unknown, level: number, message: string, line: number, sourceId: string) => void,
  ): void;
}
interface ElectronApp extends StartupApp {
  quit(): void;
  on(event: 'web-contents-created', listener: (event: unknown, contents: WebContentsLike) => void): void;
  on(event: 'second-instance', listener: (event: unknown, args: string[]) => void): void;
  on(event: 'codex-bigfish:chat', listener: (view?: 'chat' | 'config') => void): void;
  on(event: 'will-quit', listener: () => void): void;
}
const { app, session, nativeImage, screen, BrowserWindow, ipcMain, dialog, safeStorage, shell } = createRequire(
  import.meta.url,
)('electron') as {
  app: ElectronApp;
  safeStorage?: {
    isEncryptionAvailable(): boolean;
    encryptString(value: string): Buffer;
    decryptString(value: Buffer): string;
  };
  shell?: { openExternal(url: string): Promise<void> };
  screen: DpiScreen;
  BrowserWindow: {
    new (options: Record<string, unknown>): CompanionWindow;
    getAllWindows(): Array<{ isDestroyed(): boolean; isVisible(): boolean; showInactive(): void }>;
  };
  ipcMain: { on(event: 'codex-bigfish:chat', listener: (event: unknown, petId?: unknown) => void): void };
  dialog: { showMessageBoxSync(window: CompanionWindow, options: Record<string, unknown>): number };
  session: { defaultSession: DesktopSession };
  nativeImage: {
    createFromBuffer(buffer: Buffer): { isEmpty(): boolean; getSize(): { width: number; height: number } };
  };
};

/** 包根目录：与 helper-process.ts 的 packageRoot 同一口径（模块所在目录的上一级） */
const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, '..');
const helperMain = join(packageRoot, 'runtime', 'electron-helper', 'main.js');

const log = (message: string): void => console.log(`[dsh-pet-app] ${message}`);

const probe = process.env.DSH_PET_DPI_PROBE === '1';
const startup = startDesktopEntry({ app, screen, home: dshHomeDir(), probe, boot });
// Electron 的 ready 等入口模块执行完；探测分支不能用顶层 await 再等 ready。
if (!probe) await startup;

/**
 * 启动应用。
 *
 * 外层必须 `await`：端口要在 `require(helperMain)` 之前确定（Helper 在 ready 回调里就要用配置地址），
 * 而 Helper 又必须在 ready 之前被 require（内部有 `app.commandLine.appendSwitch`，ready 后再加不生效）。
 */
async function boot(): Promise<void> {
  seedCodexProfile(configPathsFor(packageRoot, dshHomeDir()));
  // 独立应用没有控制台：插件日志、standalone 日志与同进程 Helper/渲染端的 console 全部落盘。
  // 原始 console 方法要先快照——包装后的 console 会转给文件 logger，logger 的 base 必须指向原始方法，
  // 否则 logger → console → logger 无限递归。
  const logFile = join(dshHomeDir(), 'dsh-pet', 'logs.txt');
  const rawConsole = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
    debug: console.debug.bind(console),
  };
  const logger = createFileLogger({
    file: logFile,
    base: rawConsole,
    debugEnabled: process.env.DSH_PET_LOG_DEBUG === '1',
  });
  const toLine = (args: unknown[]): string => args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ');
  for (const level of ['info', 'warn', 'error', 'debug'] as const) {
    console[level] = (...args: unknown[]): void => {
      rawConsole[level](...args);
      logger[level](toLine(args));
    };
  }
  console.log = (...args: unknown[]): void => {
    rawConsole.log(...args);
    logger.info(toLine(args));
  };
  // 纯模块（config/chat/whisper）没有 ctx.logger，靠默认出口落盘
  setDefaultLogger(logger);

  const routes: RegisteredRoute[] = [];
  let port = 0;

  // 与 CLI 同一套安全模型：令牌只经「配置页地址的 #token=」递给浏览器，不进日志
  const security = createRequestSecurity();
  const chatgpt =
    safeStorage && shell && process.platform === 'win32'
      ? createChatGPTAccount({
          home: dshHomeDir(),
          storageAvailable: () => safeStorage.isEncryptionAvailable(),
          encrypt: (value) => safeStorage.encryptString(value),
          decrypt: (value) => safeStorage.decryptString(value),
          openBrowser: (url) => shell.openExternal(url),
        })
      : undefined;
  const ai = createStandaloneAi(dshHomeDir(), logger, { chatgpt });
  const context = createStandaloneContext({
    port: () => port,
    logger,
    routes,
    ai,
    attachments: createCodexAttachments(dshHomeDir(), (bytes) => {
      const image = nativeImage.createFromBuffer(Buffer.from(bytes));
      return image.isEmpty() ? undefined : image.getSize();
    }),
    authenticatedUrl: security.authenticatedUrl,
    shutdown: () => app.quit(),
  });

  const server = await startRouter(routes, {
    security,
    ai,
    log,
    status,
    landingPage,
    chatgpt,
    chatgptUsage: shell ? () => shell.openExternal('https://chatgpt.com/settings/usage') : undefined,
  });
  port = server.port;
  const origin = `http://127.0.0.1:${port}`;
  const companion = createCompanionWindow({
    create: (options) => new BrowserWindow(options),
    settingsUrl: security.authenticatedUrl(origin),
    log,
    confirmDiscard: (window) =>
      dialog.showMessageBoxSync(window, {
        type: 'question',
        title: '有未保存的改动',
        message: '要放弃尚未保存的设置吗？',
        detail: '选择“返回编辑”可继续保存。放弃后将继续关闭或切换窗口，已保存的设置和聊天记忆会保留。',
        buttons: ['返回编辑', '放弃改动'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      }) === 1,
  });
  const openCompanion = (view: 'chat' | 'config' = 'chat', activate = true, requested?: unknown): void => {
    if (view === 'config') return companion.open(view, activate);
    const active = desktopPets();
    if (typeof requested === 'string') {
      if (active.some((pet) => pet.id === requested)) companion.open('chat', activate, requested);
      return;
    }
    companion.open(active.length ? 'chat' : 'config', activate);
  };
  ipcMain.on('codex-bigfish:chat', (_event, requested) => openCompanion('chat', true, requested));
  app.on('codex-bigfish:chat', (view) => openCompanion(view));
  log(`本机服务 ${origin}`);
  const releaseRuntime = writeStandaloneRuntime(dshHomeDir(), {
    name: 'dsh-pet-app',
    version: packageVersion(packageRoot),
    port,
    token: security.token,
    settingsUrl: security.authenticatedUrl(origin),
    pluginRoot: packageRoot,
  });

  // 先把「我自己就是应用」告诉插件，再 apply：apply 内部据此短路 spawn 与下载
  process.env.DSH_PET_IN_PROCESS = '1';
  process.env.DSH_PET_APP_MODE = '1';
  process.env.DSH_PET_NATIVE_CHAT = '1';
  // 独立模式点首项打开的是本机 AI 设置页，不是 DSH 站点：形态必须显式标成 standalone。
  process.env.DSH_PET_OPEN_TARGET = 'standalone';
  // 不注入宿主 PID：helper 的「宿主没了就退出」只对双进程有意义，同进程里设了会自己杀自己
  delete process.env.DSH_PET_HOST_PID;
  process.env.DSH_PET_CONFIG_URL = `${origin}${ROUTE_SEGMENT}/config`;
  // 右键「打开 AI 设置」用它：带令牌的配置页（与 CLI 行为一致）。裸 origin 在应用里没有页面可看。
  process.env.DSH_PET_SITE_URL = security.authenticatedUrl(origin);
  if (!process.env.DSH_PET_SCALE) process.env.DSH_PET_SCALE = '1';

  apply(context.ctx);
  log(`apply() 完成：routes=${routes.length} 失败=${context.failures.length}`);

  // helper 读它决定建几个窗口；读不到时它会回落到单个默认窗口，首帧再由渲染端自校正
  process.env.DSH_PET_PETS = JSON.stringify(desktopPets());

  // 同进程跑 Helper：建窗、托盘、IPC、碰撞都在它内部完成（CJS，需要 require）。
  // 渲染端日志必须转出来——打包后的应用没有控制台，渲染端报错只会表现成「窗口透明」。
  app.on('web-contents-created', (_event, contents) => {
    contents.on('console-message', (_e, level, message, line, source) => {
      log(`渲染端[${level}] ${message} (${source}:${line})`);
    });
  });
  // 必须早于 Helper 的 whenReady 回调建出 file 渲染页。
  void app.whenReady().then(() => {
    installDesktopAuth(
      session.defaultSession,
      origin,
      join(packageRoot, 'runtime/electron-helper/index.html'),
      security.token,
    );
    if (process.argv.includes('--chat') || process.argv.includes('--chat-no-focus'))
      openCompanion('chat', !process.argv.includes('--chat-no-focus'));
  });
  process.env.DSH_PET_APP_TOKEN = security.token;
  try {
    createRequire(import.meta.url)(helperMain);
  } finally {
    delete process.env.DSH_PET_APP_TOKEN;
  }

  app.on('second-instance', (_event, args) => {
    if (args.includes('--chat')) {
      companion.open();
      return;
    }
    revealExistingWindows(BrowserWindow.getAllWindows());
    log('已显示正在运行的大肥鱼');
  });
  app.on('will-quit', () => {
    // 退出前把最后一批日志刷出去（定时器最多 1s，这里显式补一次）
    void logger.flush();
    logger.dispose();
    releaseRuntime();
    void ai.dispose();
    void context.dispose().catch(() => undefined);
    void server.close().catch(() => undefined);
  });
}

/**
 * 桌面可见宠物清单（[{id,size}]）。
 * 与 `src/host/index.ts` 的 isDesktopVisible 同口径：display 含 desktop/both 才建窗。
 */
function desktopPets(): Array<{ id: string; size: number }> {
  try {
    const pets = flattenPetList(readAllConfig(configPathsFor(packageRoot, dshHomeDir())));
    const desktop = pets
      .filter((pet) => pet.display === 'desktop' || pet.display === 'both')
      .map((pet) => ({ id: String(pet.id), size: Number(pet.size) }));
    log(`桌面宠物 ${JSON.stringify(desktop)}`);
    return desktop;
  } catch (error) {
    log(`读配置失败（回落单窗）：${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

/** 状态接口与落地页共用的数据源；配置读不出来时如实显示 0 只，不让页面 500。 */
function status(port: number): Record<string, unknown> {
  const paths = configPathsFor(packageRoot, dshHomeDir());
  let pets: Array<Record<string, unknown>> = [];
  try {
    pets = flattenPetList(readAllConfig(paths));
  } catch {
    /* 落地页/状态接口不该因配置坏掉而 500：下面如实显示 0 只 */
  }
  return {
    name: 'dsh-pet-app',
    version: packageVersion(packageRoot),
    pid: process.pid,
    port,
    windows: BrowserWindow.getAllWindows()
      .filter((window) => !window.isDestroyed())
      .map((window) => ({ visible: window.isVisible() })),
    pluginRoot: packageRoot,
    configFile: paths.userFile,
    pets: pets.map((pet) => ({ id: pet.id, name: pet.name, display: pet.display })),
  };
}

/** 落地页：配置项只能改文件，可视化配置在 /standalone-ai/（需令牌）。 */
function landingPage(port: number): string {
  const info = status(port);
  const pets = (info.pets as Array<Record<string, unknown>>) ?? [];
  const petLines = pets.length
    ? pets
        .map((pet) => `<li>${escapeHtml(String(pet.name ?? pet.id))}（${escapeHtml(String(pet.display))}）</li>`)
        .join('')
    : '<li>（未读到宠物，检查配置文件）</li>';
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>dsh-pet</title>
<style>
  body{font:14px/1.7 "Segoe UI",system-ui,sans-serif;margin:0;padding:32px;background:#f6f8fa;color:#1f2328}
  main{max-width:720px;margin:0 auto;background:#fff;border:1px solid #d0d7de;border-radius:12px;padding:28px 32px}
  h1{font-size:20px;margin:0 0 4px} .sub{color:#656d76;margin-bottom:20px}
  h2{font-size:14px;margin:22px 0 6px} code{background:#f6f8fa;border:1px solid #d0d7de;border-radius:6px;padding:1px 6px;font-size:12px}
  ul{margin:6px 0;padding-left:20px} a{color:#0969da}
</style></head>
<body><main>
  <h1>dsh-pet 桌宠</h1>
  <div class="sub">版本 ${escapeHtml(String(info.version))} · 端口 ${port}</div>
  <h2>宠物</h2><ul>${petLines}</ul>
  <h2>配置文件</h2>
  <p><code>${escapeHtml(String(info.configFile))}</code></p>
  <p>改完配置后从托盘退出、重新打开应用即可生效（本模式没有「重载配置」菜单）。</p>
  <h2>AI 设置</h2>
  <p>AI 模型与密钥的配置页需要令牌，请<strong>右键桌宠 →「打开 AI 设置」</strong>，会直接打开已授权的页面。</p>
  <h2>状态</h2>
  <p><a href="/health">/health</a> · <a href="/standalone-ai/">配置页（未授权时读写会返回 403）</a></p>
</main></body></html>`;
}

/** HTML 转义：落地页拼字符串用。 */
function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] ?? ch,
  );
}
