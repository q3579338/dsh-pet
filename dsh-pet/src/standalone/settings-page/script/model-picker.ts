/**
 * 模型字段的可手填下拉：输入框持有值，右侧箭头拉取候选并弹出菜单。
 *
 * 拉到的列表只留在内存，地址或协议一改就作废，避免拿 A 家的模型去配 B 家。
 * @module dsh-pet/src/standalone/settings-page/script/model-picker
 */

/** 生成模型选择片段。 */
export function modelPickerScript(): string {
  return `
const AI_MODELS_URL = '/standalone-ai/models';

/** 上一次拉到的候选；null 表示还没拉过，需要先请求。 */
let modelOptions = null;
let modelOptionsAt = 0;
let modelRequest = 0;

function modelLabel(model) {
  const title = model.name && model.name !== model.id ? model.name + '（' + model.id + '）' : model.id;
  return typeof model.creditMultiplier === 'number'
    ? title + ' · ×' + model.creditMultiplier.toFixed(2)
    : title;
}

function openModelMenu(trigger) {
  if (!modelOptions) return;
  openSelectMenu(
    trigger,
    modelOptions,
    byId('model').value.trim(),
    (picked) => {
      byId('model').value = picked;
      if (isChatgptSelected())
        fillEfforts(modelOptions.find(option => option.value === picked));
      markDirty(true, 'ai');
      setStatus(byId('model-result'), '已选模型，正在自动保存。');
    },
    byId('model-combo'),
  );
}

function forgetModelOptions() {
  modelRequest++;
  modelOptions = null;
  const trigger = byId('model-toggle');
  if (trigger) trigger.disabled = false;
  setStatus(byId('model-result'), '');
}

async function fetchModelOptions(trigger, showMenu = true) {
  const result = byId('model-result');
  const requestId = ++modelRequest;
  trigger.disabled = true;
  setStatus(result, '正在向端点请求模型列表…');
  try {
    const response = await fetch(AI_MODELS_URL, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'X-DSH-Pet-Token': TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        protocol: protocolSelect ? protocolSelect.getValue() : 'openai-compatible',
        baseUrl: byId('baseUrl').value.trim(),
        apiKey: byId('apiKey').value,
      }),
    });
    if (response.status === 403) throw new Error('打开凭据已失效。请从桌宠菜单重新打开设置。');
    const data = await response.json().catch(() => null);
    if (requestId !== modelRequest) return;
    if (!data) throw new Error('本机接口没有返回结果，请重试。');
    if (!data.ok) throw new Error(data.message || '拉取失败');
    const models = data.models || [];
    if (!models.length) {
      setStatus(result, '端点没有返回任何模型，请手动填写。', 'error');
      return;
    }
    modelOptions = models.map((model) => ({ value: model.id, label: modelLabel(model), efforts: model.efforts }));
    if (isChatgptSelected())
      fillEfforts(modelOptions.find(option => option.value === byId('model').value.trim()));
    modelOptionsAt = Date.now();
    setStatus(result, '已拉取 ' + models.length + ' 个模型，选中即可填入。', 'ok');
    if (showMenu) openModelMenu(trigger);
  } catch (error) {
    if (requestId === modelRequest)
      setStatus(result, error && error.message ? error.message : String(error), 'error');
  } finally {
    if (requestId === modelRequest) trigger.disabled = false;
  }
}

function wireModelPicker() {
  const toggle = byId('model-toggle');
  if (!toggle) return;
  toggle.append(chevron());
  toggle.addEventListener('click', () => {
    if (modelOptions && Date.now() - modelOptionsAt < 60000) openModelMenu(toggle);
    else void fetchModelOptions(toggle);
  });
  byId('baseUrl').addEventListener('input', forgetModelOptions);
  byId('model').addEventListener('input', () => {
    if (isChatgptSelected()) fillEfforts(modelOptions?.find(option => option.value === byId('model').value.trim()));
  });
}
`;
}
