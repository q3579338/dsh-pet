'use strict';

const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { join } = require('node:path');

const HIDE_MS = 900;
const MAI = /^maixiaowen(?:-\d+)?$/u;
const WATCH = [
  '$ErrorActionPreference = "Stop"',
  'Add-Type -TypeDefinition @"',
  'using System; using System.Runtime.InteropServices;',
  'public static class PetForeground {',
  '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
  '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);',
  '}',
  '"@',
  '$last = $null',
  'while ($true) {',
  '  [uint32] $windowProcess = 0',
  '  [void] [PetForeground]::GetWindowThreadProcessId([PetForeground]::GetForegroundWindow(), [ref] $windowProcess)',
  '  try { $name = [System.Diagnostics.Process]::GetProcessById($windowProcess).ProcessName } catch { $name = "" }',
  '  $inGame = $name -eq "DeltaForceClient-Win64-Shipping"',
  '  if ($inGame -ne $last) { if ($inGame) { [Console]::WriteLine("1") } else { [Console]::WriteLine("0") }; $last=$inGame }',
  '  Start-Sleep -Milliseconds 600',
  '}',
].join('\n');

/** 读取前台进程名，一次监听只回传是否正在游戏。 */
function watchForeground(changed) {
  const exe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(
    exe,
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WATCH, 'utf16le').toString('base64')],
    {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  const rows = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let listening = true;
  rows.on('line', (line) => {
    if (line === '1' || line === '0') changed(line === '1');
  });
  child.once('error', () => {
    if (listening) changed(false);
  });
  child.once('exit', () => {
    if (listening) changed(false);
  });
  return () => {
    listening = false;
    rows.removeAllListeners('line');
    rows.close();
    child.kill();
  };
}

/** 每段前台游戏只收一次；短暂切出不会让宠物反复出现。 */
function createDeltaGameMode(windows, setWindowIgnore, restoreTopmost, watch = watchForeground) {
  let running = false;
  let stopWatch;
  let restoreTimer;
  const hidden = new Map();
  function reveal() {
    for (const [win, timer] of hidden) {
      clearTimeout(timer);
      if (win.isDestroyed()) continue;
      win.webContents.send('pet:game-mode', false);
      restoreTopmost(win);
      if (!win.isVisible()) win.showInactive();
    }
    hidden.clear();
  }
  function foreground(active) {
    clearTimeout(restoreTimer);
    if (!active) {
      if (!running) return;
      restoreTimer = setTimeout(() => {
        running = false;
        reveal();
      }, 1400);
      return;
    }
    running = true;
    for (const [id, win] of windows) {
      if (!MAI.test(id) || win.isDestroyed() || hidden.has(win)) continue;
      setWindowIgnore(win, true);
      if (!win.isVisible()) {
        hidden.set(win, undefined);
        win.setAlwaysOnTop(false);
        continue;
      }
      win.webContents.send('pet:game-mode', true);
      hidden.set(
        win,
        setTimeout(() => {
          if (win.isDestroyed()) return;
          win.hide();
          win.setAlwaysOnTop(false);
        }, HIDE_MS),
      );
    }
  }
  return {
    start() {
      if (stopWatch || ![...windows.keys()].some((id) => MAI.test(id))) return;
      stopWatch = watch(foreground);
    },
    shouldHide: (win) => running && hidden.has(win),
    forget(win) {
      clearTimeout(hidden.get(win));
      hidden.delete(win);
    },
    stop() {
      stopWatch?.();
      stopWatch = undefined;
      clearTimeout(restoreTimer);
      running = false;
      for (const timer of hidden.values()) clearTimeout(timer);
      hidden.clear();
    },
  };
}

module.exports = { createDeltaGameMode, HIDE_MS };
