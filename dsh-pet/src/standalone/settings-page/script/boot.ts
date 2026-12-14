/**
 * 设置页启动：分区切换、初次加载与保存按钮接线。
 *
 * 配置页把桌宠与 AI 两块放在同一个面板里，各自加载各自的接口：桌宠读 /config，
 * AI 读 /standalone-ai/settings，两套保存互不影响。
 * 缺令牌时只提示、不发任何请求——本页所有写操作都依赖那次运行有效的凭证。
 * @module dsh-pet/src/standalone/settings-page/script/boot
 */

/** 生成启动片段。 */
export function bootScript(): string {
  return `
let protocolSelect = null;
let balanceSelect = null;

function mountProtocolSelect() {
  const host = byId('protocol-host');
  if (!host) return;
  protocolSelect = createSelect(
    [
      { value: 'codex', label: '本机 Codex（沿用已有登录）' },
      { value: 'workbuddy', label: '国内版 WorkBuddy' },
      { value: 'chatgpt', label: 'ChatGPT 账号' },
      { value: 'openai-compatible', label: 'OpenAI 兼容' },
      { value: 'anthropic', label: 'Anthropic' },
    ],
    'openai-compatible',
    () => { forgetModelOptions(); syncProtocolFields(); markDirty(true, 'ai'); },
  );
  protocolSelect.root.firstElementChild.setAttribute('aria-labelledby', 'protocol-label');
  host.append(protocolSelect.root);
}

function mountBalanceSelect() {
  const host = byId('balance-provider-host');
  if (!host) return;
  balanceSelect = createSelect(
    [
      { value: '', label: '不查询余额' },
      { value: 'deepseek-official', label: 'DeepSeek 官方' },
      { value: 'opencode-go', label: 'opencode Go' },
      { value: 'commandcode', label: 'commandcode' },
    ],
    '',
    (picked) => {
      markDirty(true, 'ai');
      const button = byId('balance-btn');
      if (button) button.disabled = picked === '';
      const result = byId('balance-result');
      if (result) {
        result.textContent = '';
        result.dataset.ok = '';
        result.dataset.error = '';
      }
    },
  );
  balanceSelect.root.firstElementChild.setAttribute('aria-labelledby', 'balance-provider-label');
  host.append(balanceSelect.root);
}

// 首次进入分区才拉取附加资源。切页保留已挂载的会话和未保存的设置。
let chatRequested = false;
let petsLoading = false;
let catalogRequested = false;
let detailsRequested = false;
let aiLoading = false;
let aiReady = false;

function retryMessage(host, message, retry) {
  host.replaceChildren(make('p', { class: 'empty', role: 'alert' }, [
    message + ' ', make('button', { class: 'btn', type: 'button', text: '重试', onclick: retry }),
  ]));
}

function ensureChat() {
  if (chatRequested) return;
  chatRequested = true;
  const host = byId('pet-chat-root');
  host.replaceChildren(make('p', { class: 'empty', role: 'status', text: '正在打开对话…' }));
  const script = document.createElement('script');
  script.src = '/standalone-ai/chat-panel.js';
  script.onerror = () => {
    chatRequested = false;
    script.remove();
    retryMessage(host, '对话面板加载失败。', ensureChat);
  };
  document.head.append(script);
}

function showPetSection() {
  if (state.activeTab === 'wardrobe') renderWardrobe();
  if (state.activeTab === 'config' && !byId('pet-cards').querySelector('.card')) renderPetsPanel();
  if (state.activeTab === 'pets' && !catalogRequested) {
    catalogRequested = true;
    void loadPetCatalog();
  }
}

function ensurePetSection() {
  if (state.config) showPetSection();
  else if (!petsLoading) void loadPets();
}

function ensureSettings() {
  if (!detailsRequested) {
    detailsRequested = true;
    void loadVoiceCatalog();
    void callApi('GET', '/config/meta').then(meta => {
      state.meta = meta;
      byId('config-paths')?.replaceChildren(...pathRows());
    }).catch(() => {});
  }
  if (!aiReady) {
    if (!aiLoading) void loadAi();
    return;
  }
  refreshWorkBuddySettings();
  void refreshChatgpt();
}

function selectTab(name) {
  if (state.activeTab === name && name === 'wardrobe' && state.config) return;
  closeMenu();
  state.activeTab = name;
  stopVoicePreview();
  if (name === 'memory') loadLongTermMemory();
  if (name !== 'chat') document.dispatchEvent(new Event('pet-stop-live-voice'));
  for (const cell of document.querySelectorAll('[data-tab]')) {
    const active = cell.dataset.tab === name;
    cell.setAttribute('aria-selected', active ? 'true' : 'false');
    const panel = byId('panel-' + cell.dataset.tab);
    if (panel) panel.hidden = !active;
    if (active && cell.dataset.title) {
      const title = byId('page-title');
      if (title) title.textContent = cell.dataset.title;
    }
  }
  if (name !== 'wardrobe') stopWardrobePreview();
  if (name === 'chat') ensureChat();
  if (name === 'config' || name === 'pets' || name === 'wardrobe') ensurePetSection();
  if (name === 'config') ensureSettings();
}

function wireTabs() {
  const cells = Array.prototype.slice.call(document.querySelectorAll('.navCell'));
  cells.forEach((cell, index) => {
    cell.addEventListener('click', () => selectTab(cell.dataset.tab));
    cell.addEventListener('keydown', (event) => {
      const forward = event.key === 'ArrowDown' || event.key === 'ArrowRight';
      const backward = event.key === 'ArrowUp' || event.key === 'ArrowLeft';
      if (!forward && !backward) return;
      event.preventDefault();
      const step = forward ? 1 : -1;
      const next = cells[(index + step + cells.length) % cells.length];
      next.focus();
      selectTab(next.dataset.tab);
    });
  });
}

async function loadVoiceCatalog() {
  // 语音识别跟随连接来源，这里只请求界面实际显示的朗读音色。
  // 拉不到就回落构建期注入的内置清单，至少内置实现还能选。
  try {
    const body = await callApi('GET', '/voice/voices');
    if (body && Array.isArray(body.providers)) {
      state.voiceOptions = body.providers.flatMap((group) =>
        (group.voices || []).map((voice) => ({
          id: voice.id,
          name: voice.name,
          tag: voice.tag || '',
          provider: group.name,
        })),
      );
      if (voicePicker?.root.isConnected) voicePicker.setOptions(voiceMenuOptions());
    }
  } catch {
    /* 保留内置清单 */
  }
}

async function loadPets() {
  petsLoading = true;
  for (const id of ['pet-cards', 'pet-selection', 'wardrobe']) {
    byId(id).replaceChildren(make('p', { class: 'empty', role: 'status', text: '正在读取本机配置…' }));
  }
  const status = byId('pet-status');
  setStatus(status, '正在读取本机配置…');
  try {
    const config = await callApi('GET', '/config');
    if (!config || config.ok === false || !config.main) throw new Error('读取配置失败：宿主没有返回可用的配置。');
    initDrafts(config);
    showPetSection();
    byId('pet-save').disabled = false;
    setStatus(status, '');
  } catch (error) {
    state.config = null;
    setStatus(status, '');
    for (const id of ['pet-cards', 'pet-selection', 'wardrobe']) {
      retryMessage(byId(id), (error && error.message) || '读取配置失败。', ensurePetSection);
    }
  } finally {
    petsLoading = false;
  }
}

async function loadAi() {
  aiLoading = true;
  const status = byId('status');
  const form = byId('settings');
  form.inert = true;
  byId('settings-retry')?.remove();
  setStatus(status, '正在读取本机设置…');
  try {
    populateAi(await aiRequest('GET'), false);
    aiReady = true;
    form.inert = false;
    byId('save').disabled = false;
    setStatus(status, '设置只在本机保存。');
  } catch (error) {
    setStatus(status, (error && error.message) || String(error), 'error');
    const retry = make('div', { id: 'settings-retry' });
    retryMessage(retry, '连接设置读取失败。', ensureSettings);
    form.before(retry);
  } finally {
    aiLoading = false;
  }
}

function boot() {
  // 桌面双击可能在对话脚本或 React effect 就绪前连续指定宠物，只保留最后一次。
  const chat = byId('pet-chat-root');
  window.addEventListener('pet-chat-target', event => {
    const id = event.detail?.petId;
    if (!chat.dataset.chatReady && typeof id === 'string') chat.dataset.pendingPet = id;
  });
  window.addEventListener('pet-open-view', event => {
    const view = event.detail && event.detail.view;
    if (['chat', 'config', 'pets', 'memory', 'wardrobe'].includes(view)) selectTab(view);
  });
  window.addEventListener('pagehide', stopVoicePreview);
  window.addEventListener('pagehide', stopWardrobePreview);
  wireTabs();
  wireMemory();
  // 刷新后地址栏里的令牌已被清掉，此时靠首次访问换来的 HttpOnly cookie 继续；
  // cookie 也没了的时候，各面板自己的请求会失败并显示重新打开设置的提示。
  mountProtocolSelect();
  mountBalanceSelect();
  wireAiPanel();
  wireChatgpt();
  byId('pet-save').addEventListener('click', savePets);
  window.dshPetFlushSettings = flushBeforeClose;
  window.addEventListener('beforeunload', (event) => {
    if (!state.dirty && !editingKeys.size) return;
    event.preventDefault();
    event.returnValue = '';
  });
  const view = new URLSearchParams(location.search).get('view');
  selectTab(['config', 'memory', 'pets', 'wardrobe'].includes(view) ? view : 'chat');
  fetch('/health', { method: 'GET', credentials: 'same-origin', cache: 'no-store', headers: { 'X-DSH-Pet-Token': TOKEN } })
    .then((response) => response.ok ? response.json() : null)
    .then((data) => {
      if (data && typeof data.version === 'string' && /^[0-9][0-9A-Za-z.+-]{0,39}$/.test(data.version))
        byId('app-version').textContent = ' · ' + data.version;
    }).catch(() => {});
}
`;
}
