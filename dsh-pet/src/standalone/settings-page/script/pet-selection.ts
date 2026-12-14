/** 设置页的跨角色桌面显示选择；独立草稿和保存，不改变对话目标或清空其它草稿。 */
export function petSelectionScript(): string {
  return `
let petSelection = { mode: 'single', ids: [] };
let petSelectionBusy = false;
const commonPetEntries = ['main', 'maixiaowen', 'yellow-chick', 'dalmatian'];
let morePetsOpen = false;
let petCatalog = [];
async function loadPetCatalog() {
  try {
    const result = await callApi('GET', '/pet-catalog');
    if (Array.isArray(result && result.packs)) {
      petCatalog = result.packs;
      renderPetSelection();
    }
  } catch { /* 本地角色仍可正常切换。 */ }
}
function selectionButton(text, action, attrs) {
  return make('button', { ...attrs, type: 'button', class: 'btn', text, onclick: action });
}
function selectablePets(config = state.config) {
  return Object.entries(config || {}).flatMap(([entry, conf]) =>
    (conf.pets || []).map(pet => ({ ...pet, entry })));
}
function initPetSelection(config) {
  const visible = selectablePets(config).filter(pet => pet.display === 'desktop' || pet.display === 'both').map(pet => pet.id);
  const storedMode = config.main && config.main.desktopPetMode;
  petSelection = { mode: storedMode === 'multiple' || visible.length > 1 ? 'multiple' : 'single', ids: visible };
  renderPetSelection();
}
function changePetSelectionMode(mode) {
  if (petSelectionBusy) return;
  petSelection.mode = mode;
  if (mode === 'single') petSelection.ids = petSelection.ids.slice(0, 1);
  if (!petSelection.ids.length && selectablePets().length) petSelection.ids = [selectablePets()[0].id];
  renderPetSelection(); markDirty(true, 'selection');
}
function installedPetChoice(pet) {
    const input = make('input', { type: petSelection.mode === 'single' ? 'radio' : 'checkbox', name: 'desktop-pet-choice',
      value: pet.id, checked: petSelection.ids.includes(pet.id), disabled: petSelectionBusy,
      onchange: () => {
        if (petSelectionBusy) return;
        petSelection.ids = petSelection.mode === 'single' ? [pet.id] :
          (input.checked ? [...new Set([...petSelection.ids, pet.id])] : petSelection.ids.filter(id => id !== pet.id));
        renderPetSelection(); markDirty(true, 'selection');
      } });
    return make('label', { class: 'pet-choice' }, [input,
      make('img', { src: API + '/logo?root=' + encodeURIComponent(pet.entry), alt: '', loading: 'lazy' }),
      make('span', { text: pet.name || pet.id })]);
}
function downloadPetChoice(pack) {
  return make('div', { class: 'pet-choice pet-download', 'data-pack-id': pack.id }, [
    make('img', { src: API + '/pet-catalog/preview?id=' + encodeURIComponent(pack.id), alt: '', loading: 'lazy' }),
    make('div', { class: 'pet-download-info' }, [
      make('span', { text: pack.name }),
      make('small', { text: (pack.bytes / 1048576).toFixed(1) + ' MiB' }),
    ]),
    selectionButton('下载并启用', () => saveSelectedPets(pack.id), { disabled: petSelectionBusy }),
  ]);
}
function renderPetSelection() {
  const host = byId('pet-selection');
  if (!host) return;
  host.textContent = '';
  const choices = selectablePets();
  const entries = new Set(choices.map(pet => pet.entry));
  const missing = petCatalog.filter(pack => !entries.has(pack.id) && !pack.installed);
  const common = commonPetEntries.flatMap(entry =>
    choices.filter(pet => pet.entry === entry).map(installedPetChoice).concat(
      missing.filter(pack => pack.id === entry).map(downloadPetChoice)));
  const other = choices.filter(pet => !commonPetEntries.includes(pet.entry));
  const optional = missing.filter(pack => !commonPetEntries.includes(pack.id));
  const selectedOther = other.filter(pet => petSelection.ids.includes(pet.id)).length;
  const buttons = make('div', { class: 'pet-mode-buttons' }, ['single', 'multiple'].map(mode =>
    selectionButton(mode === 'single' ? '单宠 · 只显示一只' : '多宠 · 同时显示多只', () => changePetSelectionMode(mode),
      { disabled: petSelectionBusy, 'aria-pressed': String(petSelection.mode === mode), 'data-pet-mode': mode })));
  const more = other.length || optional.length
    ? make('details', { class: 'pet-more', open: morePetsOpen, ontoggle: event => {
      if (event.currentTarget.isConnected) morePetsOpen = event.currentTarget.open;
    } }, [
      make('summary', { text: '更多角色（' + (other.length + optional.length) + '）' + (selectedOther ? ' · 已选 ' + selectedOther : '') }),
      other.length ? make('p', { class: 'fieldHint', text: '已安装' }) : null,
      other.length ? make('div', { class: 'pet-choice-list' }, other.map(installedPetChoice)) : null,
      optional.length ? make('p', { class: 'fieldHint', text: '可下载' }) : null,
      optional.length ? make('div', { class: 'pet-choice-list' }, optional.map(downloadPetChoice)) : null,
    ]) : null;
  const valid = petSelection.ids.length > 0 && (petSelection.mode === 'multiple' || petSelection.ids.length === 1);
  host.append(card('桌面宠物选择', '默认只显示一只；也可以选择多宠一起陪伴。每只宠物的聊天和长期记忆独立保留。', [
    buttons, make('p', { class: 'fieldHint', text: '常用角色' }), make('div', { class: 'pet-choice-list' }, common), more,
    make('p', { class: 'fieldHint', text: '已选 ' + petSelection.ids.length + ' 只。选择后自动保存。' }),
    make('div', { class: 'testRow' }, [
      selectionButton(petSelectionBusy ? '正在处理…' : '立即保存宠物选择', () => saveNow('selection'),
        { id: 'pet-selection-save', disabled: petSelectionBusy || !valid }),
      selectionButton('恢复已保存选择', () => { markDirty(false, 'selection'); initPetSelection(state.config); },
        { disabled: petSelectionBusy }),
      selectionButton('管理同款与更多设置', () => { selectTab('config'); byId('pet-cards').scrollIntoView({ block: 'start' }); },
        { disabled: petSelectionBusy }),
      selectionButton('大肥鱼换衣间', () => selectTab('wardrobe'),
        { disabled: petSelectionBusy || !state.pets.main?.length }),
    ]), make('p', { class: 'status', id: 'pet-selection-status', role: 'status', 'aria-live': 'polite' }),
  ]));
}
async function writeSelectedPets() {
  if (petSelectionBusy) throw new Error('正在安装或保存角色，请稍后重试。');
  if (state.dirtyPets) throw new Error('有宠物设置尚未保存。修正后再保存显示选择。');
  if (!petSelection.ids.length) throw new Error('请至少保留一只桌面宠物。');
  await applyPetSelection();
}

async function saveSelectedPets(packId) {
  if (petSelectionBusy) return;
  for (const job of autosaveQueue.values()) if (!job.failed) job.due = 0;
  await flushAutosave();
  if (petSelectionBusy) return;
  if (state.dirtyPets || state.dirtySelection) {
    setStatus(byId('pet-selection-status'), '请先修正尚未保存的宠物设置，再安装角色。', 'error');
    return;
  }
  try {
    await applyPetSelection(packId);
    setStatus(byId('pet-selection-status'), '已下载并启用角色。', 'ok');
  } catch (error) {
    setStatus(byId('pet-selection-status'), error.message || '保存失败，请重试。', 'error');
  }
}

async function applyPetSelection(packId) {
  petSelectionBusy = true; renderPetSelection();
  if (state.activeTab === 'wardrobe') renderWardrobe();
  if (packId) setStatus(byId('pet-selection-status'), '正在下载并校验角色资源…');
  const editor = byId('pet-cards'), editorSave = byId('pet-save');
  const editorSaveDisabled = editorSave && editorSave.disabled;
  if (editor) editor.inert = true;
  if (editorSave) editorSave.disabled = true;
  let installed = false;
  try {
    if (packId) {
      const result = await callApi('POST', '/pet-catalog/install', { id: packId });
      const pet = result && result.config && result.config[packId] && result.config[packId].pets[0];
      if (!result || result.ok !== true || !pet) throw new Error((result && result.message) || '角色安装失败。');
      installed = true;
      initDrafts(result.config);
      petSelection.ids = petSelection.mode === 'single' ? [pet.id] : [...new Set([...petSelection.ids, pet.id])];
      renderPetsPanel();
      setStatus(byId('pet-selection-status'), '已安装，正在启用角色…');
    }
    const merged = await callApi('POST', '/pet-selection', { mode: petSelection.mode, ids: petSelection.ids.slice() });
    if (!merged || merged.ok === false) throw new Error((merged && (merged.message || merged.reason)) || '保存失败，请重试。');
    state.dirtySelection = false;
    initDrafts(merged);
    renderPetsPanel();
    window.dispatchEvent(new Event('pet-selection-changed'));
  } catch (error) {
    if (installed) throw new Error('角色已安装。启用失败，请重新选择后保存。');
    throw error;
  } finally {
    petSelectionBusy = false; renderPetSelection();
    if (editor) editor.inert = false;
    if (editorSave) editorSave.disabled = editorSaveDisabled;
    if (state.activeTab === 'wardrobe') renderWardrobe();
  }
}
`;
}
