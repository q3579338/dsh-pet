/** Serializes edits, including changes to a role that is no longer on screen. */
export function autosaveScript(): string {
  return `
const AUTOSAVE_DELAY = 500;
const autosaveQueue = new Map();
let autosaveTimer;
let autosaveRunning;

function saveKey(scope, entry) {
  return scope === 'pets' ? 'pets:' + entry : scope;
}

function savingNotice(job, text, kind) {
  if (job.scope === 'ai') setStatus(byId('status'), text, kind);
  else if (job.scope === 'selection') setStatus(byId('pet-selection-status'), text, kind);
  else {
    if (job.entry === state.entry) setStatus(byId('pet-status'), text, kind);
    if (job.entry === 'main') setStatus(byId('wardrobe-status'), text, kind);
  }
}

function scheduleAutosave() {
  clearTimeout(autosaveTimer);
  if (autosaveRunning) return;
  const ready = jobsToSave();
  if (!ready.length) return;
  const next = Math.min(...ready.map(job => job.due));
  autosaveTimer = setTimeout(() => void flushAutosave(), Math.max(0, next - Date.now()));
}

function jobsToSave() {
  // Keep selection queued while a role edit is unsaved, including after a failed write.
  return [...autosaveQueue.values()].filter(job => !job.failed && (job.scope !== 'selection' || !state.dirtyPets));
}

function queueAutosave(scope, entry, immediate = false) {
  const key = saveKey(scope, entry);
  const next = { key, scope, entry, due: Date.now() + (immediate ? 0 : AUTOSAVE_DELAY), interactive: immediate };
  autosaveQueue.set(key, next);
  savingNotice(next, '等待自动保存…');
  scheduleAutosave();
  return key;
}

function flushAutosave() {
  clearTimeout(autosaveTimer);
  if (autosaveRunning) return autosaveRunning;
  // Resolve once through the microtask queue so running is set before any write can enqueue another one.
  autosaveRunning = Promise.resolve().then(async () => {
    for (;;) {
      const job = jobsToSave().find(item => item.due <= Date.now());
      if (!job) return;
      const current = () => autosaveQueue.get(job.key) === job;
      savingNotice(job, '正在保存…');
      try {
        if (job.scope === 'pets') await writePets(job.entry, job.interactive);
        else if (job.scope === 'selection') await writeSelectedPets();
        else await writeAiDraft(current, job.interactive);
        if (current()) {
          markDirty(false, job.scope, job.entry);
          savingNotice(job, '已自动保存。', 'ok');
        }
      } catch (error) {
        if (current()) {
          job.failed = true;
          savingNotice(job, error.message || '自动保存失败，请修改后重试。', 'error');
        }
      }
    }
  }).finally(() => {
    autosaveRunning = undefined;
    scheduleAutosave();
  });
  return autosaveRunning;
}

async function saveNow(scope, entry = state.entry) {
  const key = queueAutosave(scope, entry, true);
  await flushAutosave();
  if (autosaveQueue.has(key) && !autosaveQueue.get(key).failed) await flushAutosave();
}

async function flushBeforeClose() {
  if (editingKeys.size) {
    for (const field of editingKeys) changedKeys.add(field);
    editingKeys.clear();
    markDirty(true, 'ai');
  }
  while (jobsToSave().length) {
    for (const job of jobsToSave()) job.due = 0;
    await flushAutosave();
  }
  return !state.dirty;
}
`;
}
