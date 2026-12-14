export function deltaGraphicsScript(): string {
  return `
function deltaGraphicsCard() {
  const status = make('p', { class: 'status', role: 'status' });
  const width = make('input', { type: 'number', min: 800, max: 7680, id: 'delta-width' });
  const height = make('input', { type: 'number', min: 600, max: 4320, id: 'delta-height' });
  const fps = make('input', { type: 'number', min: 0, max: 360, id: 'delta-fps', placeholder: '不修改' });
  const quality = make('select', { id: 'delta-quality' }, [
    make('option', { value: '', text: '保留当前' }),
    ...['低', '中', '高', '极高', '最高'].map((label, index) => make('option', { value: String(index), text: label })),
  ]);
  let snapshot;
  let busy = false;
  const apply = button('应用画面设置', () => void change('apply'));
  const restore = button('撤销上次修改', () => void change('restore'));
  const refresh = button('刷新', () => void load());
  const field = (label, input) => make('label', { class: 'field', for: input.id }, [label, input]);
  const panel = card('三角洲画面设置', '退出游戏后可修改画质、分辨率和帧率。应用时自动备份，留空的项目保留原设置。', [
    make('div', { class: 'grid2' }, [field('宽度', width), field('高度', height), field('帧率上限（0 为不限）', fps), field('画质', quality)]),
    make('div', { class: 'testRow' }, [refresh, apply, restore]), status,
  ]);
  function updateButtons() {
    refresh.disabled = busy;
    apply.disabled = busy || !snapshot || snapshot.running;
    restore.disabled = apply.disabled || !snapshot.canRestore;
  }
  async function run(path, payload, message) {
    if (busy) return;
    busy = true;
    updateButtons();
    setStatus(status, '正在读取画面设置…');
    try {
      const data = await callApi(payload ? 'POST' : 'GET', path, payload);
      if (!data || !data.ok) throw new Error(data?.message || '暂时无法访问游戏画面设置。');
      snapshot = data;
      width.placeholder = data.width || '不修改';
      height.placeholder = data.height || '不修改';
      fps.placeholder = data.fps ? String(Number(data.fps)) : '不修改';
      width.value = height.value = fps.value = quality.value = '';
      setStatus(status, data.running ? '游戏正在运行，退出后点「刷新」。' : message, 'ok');
    } catch (error) {
      if (!payload) snapshot = undefined;
      setStatus(status, error.message, 'error');
    } finally {
      busy = false;
      updateButtons();
    }
  }
  function load() {
    return run('/delta-graphics', null, '可以调整所需项目。');
  }
  async function change(action) {
    if (!snapshot || busy || snapshot.running) return;
    const values = { action, revision: snapshot.revision };
    const items = [];
    if (action === 'apply') {
      const hasResolution = width.value !== '' || height.value !== '';
      const hasFps = fps.value !== '';
      if ((hasResolution && (!width.value || !height.value || !width.checkValidity() || !height.checkValidity())) ||
          (fps.validity.badInput || (hasFps && (!fps.checkValidity() || (Number(fps.value) > 0 && Number(fps.value) < 30))))) {
        setStatus(status, '请输入完整分辨率，帧率请填 0 或 30–360。', 'error');
        return;
      }
      if (hasResolution) {
        values.width = Number(width.value);
        values.height = Number(height.value);
        items.push('分辨率 ' + width.value + ' × ' + height.value);
      }
      if (hasFps) {
        values.fps = Number(fps.value);
        items.push(values.fps ? '帧率上限 ' + fps.value : '帧率不限');
      }
      if (quality.value !== '') {
        values.quality = Number(quality.value);
        items.push('画质 ' + quality.selectedOptions[0].textContent);
      }
      if (!items.length) {
        setStatus(status, '请填写要修改的项目。', 'error');
        return;
      }
    }
    const applying = action === 'apply';
    const confirmed = await confirmDialog({
      title: applying ? '应用画面设置' : '撤销上次画面修改',
      text: applying ? items.join('，') + '。保存前会备份当前设置。' : '恢复上次应用前的游戏画面配置。',
      confirmLabel: applying ? '应用' : '撤销修改',
    });
    if (confirmed && panel.isConnected)
      await run('/delta-graphics', values, applying ? '已保存画面配置，下次启动游戏时读取。' : '已恢复上次备份。');
  }
  updateButtons();
  queueMicrotask(() => { if (panel.isConnected) void load(); });
  return panel;
}
`;
}
