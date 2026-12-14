import { CHATGPT_EFFORTS } from '../../chatgpt/effort.ts';

export function chatgptScript(): string {
  return `
const CHATGPT_URL = '/standalone-ai/chatgpt';
const CHATGPT_EFFORTS = ${JSON.stringify(CHATGPT_EFFORTS)};
const EFFORT_LABELS = { default: '跟随模型默认', none: '即时（不额外推理）', minimal: '最少',
  low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高' };
let chatgptTimer;
let chatgptInFlight = false;
let chatgptActive = '';

function isChatgptSelected() { return protocolSelect?.getValue() === 'chatgpt'; }

function fillEfforts(model) {
  const element = byId('chatgpt-effort');
  if (!element || !isChatgptSelected()) return;
  const choice = element.value || 'default';
  const available = model?.efforts ? ['default', ...model.efforts] : CHATGPT_EFFORTS;
  element.textContent = '';
  for (const effort of CHATGPT_EFFORTS) {
    if (available.includes(effort)) element.append(make('option', { value: effort, text: EFFORT_LABELS[effort] }));
  }
  element.value = available.includes(choice) ? choice : 'default';
}

async function refreshChatgpt(action) {
  if (!isChatgptSelected() || byId('panel-config')?.hidden !== false || chatgptInFlight) return;
  clearTimeout(chatgptTimer);
  chatgptInFlight = true;
  const picker = byId('chatgpt-account');
  const connect = byId('chatgpt-connect');
  const disconnect = byId('chatgpt-disconnect');
  const result = byId('chatgpt-status');
  const previousChoice = picker.value || '';
  connect.disabled = disconnect.disabled = true;
  try {
    const body = action ? {
      action,
      ...(action === 'connect' && previousChoice ? { account: previousChoice } : {}),
    } : undefined;
    const response = await fetch(CHATGPT_URL, {
      method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: body ? { 'X-DSH-Pet-Token': TOKEN, 'Content-Type': 'application/json' } : { 'X-DSH-Pet-Token': TOKEN },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '无法读取 ChatGPT 授权。');
    if (!isChatgptSelected()) return;
    picker.textContent = '';
    picker.append(make('option', { value: '', text: '登录新账号或工作区' }));
    for (const account of data.accounts || [])
      picker.append(make('option', { value: account.id, text: account.label }));
    picker.value = data.accounts?.some(account => account.id === previousChoice)
      ? previousChoice : data.active || '';
    if (data.connected && data.active !== chatgptActive) {
      picker.value = data.active;
      forgetModelOptions();
      void fetchModelOptions(byId('model-toggle'), false);
    } else if (!data.connected && chatgptActive) forgetModelOptions();
    chatgptActive = data.connected ? data.active : '';
    picker.disabled = !data.available || data.pending === true;
    connect.disabled = picker.disabled;
    disconnect.disabled = !data.connected || data.pending === true;
    setStatus(result, data.message || (data.connected ? 'ChatGPT 套餐授权已连接。' : '请登录并授权使用 ChatGPT 套餐。'), data.connected ? 'ok' : undefined);
    if (data.pending) chatgptTimer = setTimeout(() => void refreshChatgpt(), 1200);
  } catch (error) {
    connect.disabled = false;
    setStatus(result, error.message, 'error');
  } finally { chatgptInFlight = false; }
}

function wireChatgpt() {
  byId('chatgpt-connect')?.addEventListener('click', () => void refreshChatgpt('connect'));
  byId('chatgpt-disconnect')?.addEventListener('click', () => void refreshChatgpt('disconnect'));
  byId('chatgpt-usage')?.addEventListener('click', () => void refreshChatgpt('usage'));
  byId('chatgpt-account')?.addEventListener('change', event => event.stopPropagation());
  byId('chatgpt-account')?.addEventListener('input', event => event.stopPropagation());
}
`;
}
