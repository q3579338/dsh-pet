/** 用模拟窗口和时钟跑主进程的显示、穿透及重建流程，不读取系统光标。 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { test, type TestContext } from 'node:test';

const require = createRequire(import.meta.url);
const { createWindows } = require('../../runtime/electron-helper/main/windows.js');
const { shouldReassertTopmost, topmostLevel } = require('../../runtime/electron-helper/topmost-watchdog.js');

function fixture(t: TestContext, count = 2) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const oldPets = process.env.DSH_PET_PETS;
  process.env.DSH_PET_PETS = JSON.stringify(Array.from({ length: count }, (_, i) => ({ id: 'pet' + i })));
  t.after(() => {
    if (oldPets === undefined) delete process.env.DSH_PET_PETS;
    else process.env.DSH_PET_PETS = oldPets;
  });
  const pointer = { x: 462, y: 400, reads: 0 };
  let nextId = 0;
  class Window extends EventEmitter {
    id = ++nextId;
    visible = false;
    destroyed = false;
    deferClose = false;
    checks = 0;
    messages: string[] = [];
    webContents = Object.assign(new EventEmitter(), {
      setBackgroundThrottling() {},
      send: (channel: string) => this.messages.push(channel),
    });
    setIgnoreMouseEvents() {}
    setVisibleOnAllWorkspaces() {}
    setAlwaysOnTop() {}
    setSkipTaskbar() {
      this.checks++;
    }
    isDestroyed() {
      return this.destroyed;
    }
    isVisible() {
      this.checks++;
      return this.visible;
    }
    getBounds() {
      return { x: (this.id - 1) * 1000, y: 0, width: 924, height: 743 };
    }
    async loadFile() {}
    showInactive() {
      this.visible = true;
      this.emit('show');
    }
    hide() {
      this.visible = false;
      this.emit('hide');
    }
    destroy() {
      this.destroyed = true;
      if (!this.deferClose) this.emit('closed');
    }
  }
  const manager = createWindows({
    BrowserWindow: Window,
    screen: { getAllDisplays: () => [], getPrimaryDisplay: () => ({ id: 1 }) },
    buildDeskGeometry: () => ({ hull: { x: 0, y: 0, width: 1920, height: 1080 } }),
    dpi: {
      petScale: () => 1,
      currentPointer: () => {
        pointer.reads++;
        return pointer;
      },
    },
    helperDir: '.',
    taskbarWatchdogEnabled: true,
    shouldReassertTopmost,
    topmostLevel,
  });
  manager.create();
  const windows: Window[] = Array.from(manager.state.windows.values());
  for (const win of windows) win.emit('ready-to-show');
  t.mock.timers.tick(1);
  return { manager, windows, pointer };
}

test('五只宠物每拍只读一次光标，各自处理命中、离开和拖拽', (t) => {
  const { windows, manager, pointer } = fixture(t, 5);
  const [first, second] = windows;
  const { windowIgnore, inputBusy, inputRegions } = manager.state;
  t.mock.timers.tick(5999);
  assert.equal(pointer.reads, 100);
  assert.equal(windowIgnore.get(first.id), false);
  assert.equal(windowIgnore.get(second.id), true);
  pointer.x += 1000;
  t.mock.timers.tick(120);
  assert.equal(windowIgnore.get(first.id), true);
  assert.equal(windowIgnore.get(second.id), false);
  assert.equal(first.messages.filter((m) => m === 'pet:pointer-left').length, 1);
  inputBusy.set(second.id, true);
  inputRegions.set(second.id, { dragging: true, rects: [] });
  pointer.x = -100;
  t.mock.timers.tick(60);
  assert.equal(windowIgnore.get(second.id), false);
  inputBusy.set(second.id, false);
  t.mock.timers.tick(60);
  assert.equal(windowIgnore.get(second.id), true);
});

test('隐藏、冒烟挂起和关闭停下轮询，重复显示不增加定时器', (t) => {
  const {
    windows: [first, second],
    manager,
    pointer,
  } = fixture(t);
  first.hide();
  t.mock.timers.tick(60);
  assert.equal(pointer.reads, 1);
  second.hide();
  const checks = first.checks + second.checks;
  t.mock.timers.tick(6000);
  assert.equal(first.checks + second.checks, checks);
  assert.equal(pointer.reads, 1);
  first.showInactive();
  first.showInactive();
  manager.setPointerFallbackPaused(true);
  t.mock.timers.tick(120);
  assert.equal(pointer.reads, 1);
  manager.setPointerFallbackPaused(false);
  t.mock.timers.tick(120);
  assert.equal(pointer.reads, 3);
  first.destroy();
  t.mock.timers.tick(120);
  assert.equal(pointer.reads, 3);
});

test('单窗退出立即刷新其余窗口，批量关闭不向待销毁窗口广播', (t) => {
  const { manager, windows } = fixture(t, 5);
  const flights = () => windows.flatMap((win) => win.messages).filter((msg) => msg === 'pet:flight-states').length;
  manager.updatePetState('pet0', { x: 1 });
  windows[0].destroy();
  assert.equal(flights(), 4);
  manager.updatePetState('pet1', { x: 2 });
  manager.closeAll();
  t.mock.timers.tick(100);
  assert.equal(flights(), 4);
  assert.equal(manager.state.petStates.size, 0);
});

test('重建后旧窗口迟到的 closed 不删除同名新宠或它的位置', (t) => {
  const {
    manager,
    windows: [old],
  } = fixture(t, 1);
  old.deferClose = true;
  manager.closeAll();
  manager.create();
  const replacement = manager.state.windows.get('pet0');
  replacement.showInactive();
  manager.updatePetState('pet0', { x: 37 });
  old.emit('closed');
  assert.equal(manager.state.windows.get('pet0'), replacement);
  assert.equal(manager.state.petStates.get('pet0').x, 37);
});
