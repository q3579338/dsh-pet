import { animationOutfitQuery, WARDROBE } from '../../../shared/wardrobe.ts';

export function wardrobeScript(): string {
  return `
const WARDROBE = ${JSON.stringify(WARDROBE.map((style) => ({ ...style, query: animationOutfitQuery('main', style.id) })))};
let wardrobePetId;
let wardrobeMotion = '待机呼吸休闲';
let wardrobeCleanup;
let wardrobeDark = false;
let wardrobeZoom = false;

// 与桌宠复用同一份动作表。多处引用同名动作只展示一次，不预取任何影片。
function wardrobeGroups(pool) {
  const used = new Set();
  const groups = [];
  const add = (title, actions) => {
    const names = [];
    for (const item of (actions || []).flat(Infinity)) {
      const name = typeof item === 'string' ? item : item?.name;
      if (typeof name !== 'string' || !name.trim() || used.has(name)) continue;
      used.add(name);
      names.push(name);
    }
    if (names.length) groups.push({ title, names });
  };
  add('待机与移动', [pool.idle, pool.turn, pool.moves?.actions]);
  add('互动', [pool.clicks, pool.drag]);
  for (const category of pool.categories || []) add(category.id, category.actions);
  add('睡觉', (pool.sleep || []).flatMap(set => [set.start, set.loop, set.end]));
  add('吃白饭玩法', pool.baifan);
  add('工作状态', pool.events?.workStatus);
  add('碎碎念', pool.events?.whisper);
  add('额度提示', pool.events?.balance);
  return groups;
}

function stopWardrobePreview() {
  wardrobeCleanup?.();
  wardrobeCleanup = undefined;
}

function renderWardrobe() {
  const host = byId('wardrobe');
  if (!host || !state.config) return;
  stopWardrobePreview();
  const saveStatus = byId('wardrobe-status');
  // 切宠成功会替换整份草稿。等待结果再绑定换装控件，避免旧对象覆盖刚保存的显示选择。
  if (petSelectionBusy) {
    host.replaceChildren(make('p', { class: 'empty', role: 'status', text: '正在更新宠物，完成后会自动打开换衣间…' }), saveStatus);
    return;
  }
  const pets = state.pets.main || [];
  const pet = pets.find(item => item.id === wardrobePetId) || pets[0];
  if (!pet) {
    host.replaceChildren(make('p', { class: 'empty', text: '添加一只蓝毛小女仆后，就能在这里换装。' }), saveStatus);
    return;
  }
  wardrobePetId = pet.id;
  const petSelect = make('select', { id: 'wardrobe-pet', onchange: event => {
    wardrobePetId = event.currentTarget.value;
    renderWardrobe();
    byId('wardrobe-pet')?.focus();
  } }, pets.map(item => make('option', { value: item.id, text: item.name || item.id })));
  petSelect.value = pet.id;
  const groups = wardrobeGroups(state.config.main.animations || {});
  const motions = groups.flatMap(group => group.names);
  if (!motions.includes(wardrobeMotion)) wardrobeMotion = motions[0] || '';
  const portrait = make('img', { id: 'wardrobe-portrait', alt: '' });
  const stage = make('div', { class: 'wardrobe-stage' }, [portrait]);
  const selection = make('p', { class: 'wardrobe-current' });
  const counter = make('span', { class: 'wardrobe-count' });
  const status = make('p', { id: 'wardrobe-preview-status', class: 'status', role: 'status' });
  const selectedOutfit = () => WARDROBE.find(item => item.id === pet.outfit) || WARDROBE[0];
  const updatePortrait = () => {
    const style = selectedOutfit();
    portrait.src = API + '/wardrobe?style=' + style.id;
    portrait.alt = style.name;
    selection.textContent = style.name;
  };
  const motionSelect = make('select', { id: 'wardrobe-motion', disabled: !motions.length,
    onchange: event => changeMotion(event.currentTarget.value) },
    groups.map(group => make('optgroup', { label: group.title },
      group.names.map(name => make('option', { value: name, text: name })))));
  const syncMotion = () => {
    motionSelect.value = wardrobeMotion;
    counter.textContent = (motions.indexOf(wardrobeMotion) + 1) + ' / ' + motions.length;
  };
  syncMotion();
  updatePortrait();
  let active = null;
  let pending = null;
  let paused = false;
  let timer;
  const toggle = make('button', { type: 'button', class: 'btn primary', text: '播放动作',
    disabled: !motions.length, onclick: togglePlay });
  const slider = make('input', { type: 'range', min: '0', max: '1000', step: '1', value: '0',
    disabled: true, 'aria-label': '动作进度', oninput: event => {
      if (!active || pending || !Number.isFinite(active.duration)) return;
      paused = true;
      active.pause();
      active.currentTime = Math.min(active.duration - .001, active.duration * Number(event.target.value) / 1000);
      syncControls();
    } });
  const time = make('output', { class: 'wardrobe-time', text: '0.0 s' });
  function syncControls() {
    toggle.textContent = pending ? '加载中…' : !active ? '播放动作' : paused ? '继续播放' : '暂停';
    toggle.disabled = !!pending || !motions.length;
    slider.disabled = !active || !!pending;
    const seconds = active?.currentTime || 0;
    time.textContent = seconds.toFixed(1) + ' s';
    slider.value = active?.duration ? Math.round(seconds / active.duration * 1000) : 0;
    slider.setAttribute('aria-valuetext', seconds.toFixed(1) + ' 秒');
  }
  function release(clip) {
    if (!clip) return;
    clip.onloadeddata = clip.onseeked = clip.onerror = clip.ontimeupdate = null;
    clip.pause();
    clip.removeAttribute('src');
    clip.load();
    clip.remove();
  }
  function stop() {
    clearTimeout(timer);
    release(pending);
    release(active);
    pending = active = null;
    paused = false;
    portrait.hidden = false;
    syncControls();
    setStatus(status, '');
  }
  wardrobeCleanup = stop;
  function failed(clip) {
    if (clip !== pending && clip !== active) return;
    if (clip === active && pending) {
      release(active);
      active = null;
      portrait.hidden = false;
      return;
    }
    stop();
    setStatus(status, '动作加载失败，点击「播放动作」重试。', 'error');
  }
  function loadMotion() {
    if (!wardrobeMotion) return;
    clearTimeout(timer);
    release(pending);
    // 换衣时冻结旧画面，让新衣从同一时间点接上。快速点击只保留最新一次请求。
    const position = active?.dataset.motion === wardrobeMotion ? active.currentTime : 0;
    active?.pause();
    const clip = make('video', { loop: true, playsinline: true, preload: 'auto', hidden: true,
      'aria-label': wardrobeMotion + ' · ' + selectedOutfit().name, 'data-motion': wardrobeMotion });
    pending = clip;
    clip.muted = true;
    stage.append(clip);
    syncControls();
    setStatus(status, '');
    timer = setTimeout(() => failed(clip), 8500);
    const commit = () => {
      if (clip !== pending || !clip.isConnected) return;
      clearTimeout(timer);
      release(active);
      active = clip;
      pending = null;
      clip.id = 'wardrobe-video';
      clip.hidden = false;
      portrait.hidden = true;
      clip.ontimeupdate = syncControls;
      syncControls();
    };
    const ready = () => {
      if (clip !== pending) return;
      clip.onseeked = null;
      if (paused) commit();
      else clip.play().then(commit, () => failed(clip));
    };
    clip.onerror = () => failed(clip);
    clip.onloadeddata = () => {
      if (clip !== pending) return;
      clip.onloadeddata = null;
      if (position > 0 && Number.isFinite(clip.duration)) {
        clip.onseeked = ready;
        clip.currentTime = Math.min(position, clip.duration - .001);
      } else ready();
    };
    clip.src = API + '/thumb/main/' + encodeURIComponent(wardrobeMotion) + '.webm' + selectedOutfit().query;
  }
  function togglePlay() {
    if (pending) return;
    if (!active) return loadMotion();
    paused = !paused;
    const clip = active;
    if (paused) clip.pause();
    else clip.play().catch(() => { if (active === clip && !paused && !pending) failed(clip); });
    syncControls();
  }
  function changeMotion(next) {
    wardrobeMotion = next;
    syncMotion();
    if (active || pending) loadMotion();
  }
  function step(offset, label) {
    return make('button', { type: 'button', class: 'btn wardrobe-step', 'aria-label': label, title: label,
      text: offset < 0 ? '‹' : '›', disabled: motions.length < 2, onclick: () => {
        changeMotion(motions[(motions.indexOf(wardrobeMotion) + offset + motions.length) % motions.length]);
        if (!pending && !active) loadMotion();
      } });
  }
  const zoom = make('button', { type: 'button', title: '放大查看服装细节', onclick: () => {
    wardrobeZoom = !wardrobeZoom;
    updateView();
  } });
  const backdrop = make('button', { type: 'button', title: '切换明暗背景', onclick: () => {
    wardrobeDark = !wardrobeDark;
    updateView();
  } });
  function updateView() {
    stage.classList.toggle('is-zoomed', wardrobeZoom);
    stage.classList.toggle('is-dark', wardrobeDark);
    zoom.textContent = wardrobeZoom ? '还原' : '放大';
    zoom.setAttribute('aria-pressed', String(wardrobeZoom));
    backdrop.textContent = wardrobeDark ? '浅色背景' : '深色背景';
    backdrop.setAttribute('aria-pressed', String(wardrobeDark));
  }
  updateView();
  const choices = WARDROBE.map(({ id, name }) => make('label', { class: 'wardrobe-choice' }, [
    make('input', {
      type: 'radio', name: 'pet-outfit', value: id, checked: id === selectedOutfit().id,
      onchange: () => {
        if (id === 'original') delete pet.outfit;
        else pet.outfit = id;
        updatePortrait();
        if (active || pending) loadMotion();
        markDirty(true, 'pets', 'main');
      },
    }),
    make('img', { src: API + '/wardrobe?style=' + id, alt: '', decoding: 'async' }),
    make('span', { text: name }),
  ]));
  const preview = make('div', { class: 'wardrobe-preview' }, [
    stage,
    make('div', { class: 'wardrobe-preview-controls' }, [
      selection,
      make('div', { class: 'wardrobe-motion-row' }, [make('label', { for: 'wardrobe-motion', text: '预览动作' }), counter]),
      motionSelect,
      make('div', { class: 'wardrobe-transport' }, [step(-1, '上一个动作'), toggle, step(1, '下一个动作')]),
      make('div', { class: 'wardrobe-motion-row' }, [slider, time]),
      make('div', { class: 'wardrobe-view-tools' }, [zoom, backdrop]),
      status,
    ]),
  ]);
  host.replaceChildren(card('蓝毛小女仆的衣橱', '选中服装后自动保存。拖动进度条可定格，换衣时保留当前姿势。', [
    make('div', { class: 'wardrobe-pet-row' }, [
      make('label', { class: 'fieldLabel', for: 'wardrobe-pet', text: '选择桌宠' }),
      petSelect,
    ]),
    preview,
    make('div', { class: 'wardrobe-grid', role: 'radiogroup', 'aria-label': '选择换装' }, choices),
    make('div', { class: 'wardrobe-footer' }, [
      saveStatus,
      make('button', { type: 'button', class: 'btn ghost wardrobe-save', text: '立即保存换装',
        onclick: () => saveNow('pets', 'main') }),
    ]),
  ]));
}
`;
}
