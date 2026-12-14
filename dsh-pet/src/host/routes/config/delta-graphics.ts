/** 麦晓雯的三角洲画面设置，只处理关闭游戏后可编辑的用户配置。 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { PetRouteDeps, RouteInput } from '../types.ts';
import { failResult, invalidJson, methodNotAllowed, okResult } from '../result.ts';
import { writeSelectionFiles } from './selection.ts';

const exec = promisify(execFile);
const GAME = 'GameUserSettings.ini';
const VIDEO = 'UserSystemSettingHD.ini';
const ENGINE = '/Script/Engine.GameUserSettings';
const GRAPHICS = '/Script/GPGlobalDefines.ClientVideoSettingHD';
const QUALITY = [
  'TextureQuality',
  'ShadingQuality',
  'StreamingQuality',
  'ShadowQuality',
  'ShadowMapResolution',
  'PostProcessQuality',
  'AnimationQuality',
  'VolumetricFogQuality',
  'GameplayQuality',
  'GIQuality',
];
const SIZE = 1024 * 1024;
let saving = false;

type Documents = { game: string; video: string };
type Changes = { resolution?: { width: number; height: number }; fps?: number; quality?: number };
type Backup = { directory: string; after: string; before: Documents };

function readIni(file: string, maxSize = SIZE): string {
  const info = lstatSync(file);
  if (!info.isFile() || info.size < 3 || info.size > maxSize) throw new Error('画面配置文件不可用。');
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(file));
}

function locate(): string | undefined {
  const override = process.env.DSH_PET_DELTA_CONFIG_DIR;
  const relative = 'WeGameApps/rail_apps/DeltaForce(2001918)/DeltaForce/Saved/Config/WindowsClient';
  for (const candidate of override ? [override] : ['E:/', 'D:/', 'C:/', 'F:/'].map((drive) => join(drive, relative))) {
    try {
      const dir = resolve(candidate);
      if (
        readIni(join(dir, GAME)).includes('[' + ENGINE + ']') &&
        readIni(join(dir, VIDEO)).includes('[' + GRAPHICS + ']')
      )
        return dir;
    } catch {
      /* 不是当前已安装版本的用户设置。 */
    }
  }
  return undefined;
}

function section(text: string, name: string): { index: number; tail: number; lines: string[]; newline: string } {
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(newline);
  const indexes = lines.map((line, index) => (line.trim() === '[' + name + ']' ? index : -1)).filter((i) => i >= 0);
  if (indexes.length !== 1) throw new Error('无法确认游戏画面配置区段。');
  const index = indexes[0];
  const next = lines.findIndex((line, i) => i > index && /^\s*\[/.test(line));
  return { index, tail: next < 0 ? lines.length : next, lines, newline };
}

function values(text: string, name: string): Map<string, string> {
  const { index, tail, lines } = section(text, name);
  const result = new Map<string, string>();
  for (const line of lines.slice(index + 1, tail)) {
    const row = /^\s*([A-Za-z0-9]+)\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*$/u.exec(line);
    if (row) result.set(row[1], row[2]);
  }
  return result;
}

function update(text: string, name: string, rows: Record<string, string>): string {
  const { index, tail, lines, newline } = section(text, name);
  const applied = new Set<string>();
  for (let at = index + 1; at < tail; at++) {
    const key = /^\s*([A-Za-z0-9]+)\s*=/u.exec(lines[at])?.[1];
    if (key && Object.prototype.hasOwnProperty.call(rows, key)) {
      if (applied.has(key)) throw new Error('画面配置有重复项目，请在游戏里保存一次设置后重试。');
      lines[at] = key + '=' + rows[key];
      applied.add(key);
    }
  }
  const missing = Object.entries(rows).filter(([key]) => !applied.has(key));
  let end = tail;
  while (end > index + 1 && lines[end - 1].trim() === '') end--;
  lines.splice(end, 0, ...missing.map(([key, value]) => key + '=' + value));
  return lines.join(newline);
}

export function deltaGraphicsChanges(before: Documents, changes: Changes): Documents {
  const game: Record<string, string> = {};
  const video = values(before.video, GRAPHICS);
  if (changes.resolution) {
    const { width, height } = changes.resolution;
    game.ResolutionSizeX = game.LastUserConfirmedResolutionSizeX = String(width);
    game.ResolutionSizeY = game.LastUserConfirmedResolutionSizeY = String(height);
  }
  if (changes.fps !== undefined) game.FrameRateLimit = changes.fps.toFixed(6);
  const quality = Object.fromEntries(
    changes.quality === undefined
      ? []
      : QUALITY.filter((key) => video.has(key)).map((key) => [key, String(changes.quality)]),
  );
  if (changes.quality !== undefined && !Object.keys(quality).length) throw new Error('请先在游戏中保存一次画质设置。');
  return {
    game: Object.keys(game).length ? update(before.game, ENGINE, game) : before.game,
    video: Object.keys(quality).length ? update(before.video, GRAPHICS, quality) : before.video,
  };
}

function hash({ game, video }: Documents): string {
  return createHash('sha256')
    .update(JSON.stringify([game, video]))
    .digest('hex');
}

async function gameRunning(): Promise<boolean> {
  const { stdout } = await exec(
    join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'tasklist.exe'),
    ['/FI', 'IMAGENAME eq DeltaForceClient-Win64-Shipping.exe', '/FO', 'CSV', '/NH'],
    { windowsHide: true, timeout: 7000, encoding: 'utf8' },
  );
  return /^"DeltaForceClient-Win64-Shipping\.exe",/imu.test(stdout);
}

function requestChanges(raw: Record<string, unknown>): Changes | undefined {
  const { width, height, fps, quality } = raw;
  const bounded = (value: unknown, min: number, max: number) =>
    typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
  if ((width !== undefined || height !== undefined) && (!bounded(width, 800, 7680) || !bounded(height, 600, 4320)))
    return;
  if (fps !== undefined && fps !== 0 && !bounded(fps, 30, 360)) return;
  if (quality !== undefined && !bounded(quality, 0, 4)) return;
  if (width === undefined && fps === undefined && quality === undefined) return;
  return {
    ...(width === undefined ? {} : { resolution: { width: width as number, height: height as number } }),
    ...(fps === undefined ? {} : { fps: fps as number }),
    ...(quality === undefined ? {} : { quality: quality as number }),
  };
}

export async function handleDeltaGraphics(deps: PetRouteDeps, input: RouteInput) {
  if (input.rest !== 'delta-graphics') return;
  if (process.platform !== 'win32' || process.env.DSH_PET_APP_MODE !== '1')
    return failResult('unsupported', '画面设置仅在 Windows 桌宠应用中可用。');
  if (input.method !== 'GET' && input.method !== 'POST') return methodNotAllowed();
  const directory = locate();
  if (!directory) return failResult('unsupported', '没有找到三角洲的画面配置。请先在游戏里保存一次画面设置。');
  const backupFile = join(deps.userRoot, 'delta-graphics-backup.json');
  const readBackup = (): Backup | undefined => {
    try {
      const data = JSON.parse(readIni(backupFile, 4 * SIZE)) as Backup;
      if (
        data.directory === directory &&
        typeof data.before?.game === 'string' &&
        typeof data.before?.video === 'string'
      )
        return data;
    } catch {
      /* 没有可撤销的保存。 */
    }
  };
  const current = (): Documents => ({
    game: readIni(join(directory, GAME)),
    video: readIni(join(directory, VIDEO)),
  });
  const status = (before: Documents, running: boolean) => {
    const game = values(before.game, ENGINE);
    const video = values(before.video, GRAPHICS);
    const revision = hash(before);
    const levels = [...new Set(QUALITY.flatMap((key) => (video.has(key) ? [Number(video.get(key))] : [])))];
    return {
      ok: true,
      revision,
      running,
      canRestore: readBackup()?.after === revision,
      width: game.get('ResolutionSizeX') ?? '',
      height: game.get('ResolutionSizeY') ?? '',
      fps: game.get('FrameRateLimit') ?? '',
      quality: levels.length === 1 ? levels[0] : null,
    };
  };
  if (input.method === 'GET') {
    try {
      return okResult(status(current(), await gameRunning()), { 'cache-control': 'no-store' });
    } catch {
      return failResult('generate-error', '暂时无法读取三角洲的画面设置。');
    }
  }
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(input.body ?? '') as Record<string, unknown>;
  } catch {
    return invalidJson();
  }
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    Object.keys(raw).some((key) => !['revision', 'width', 'height', 'fps', 'quality', 'action'].includes(key)) ||
    !['apply', 'restore'].includes(String(raw.action))
  )
    return failResult('bad-request', '画面设置无效。');
  const restore = raw.action === 'restore';
  const changes = restore ? undefined : requestChanges(raw);
  if (!restore && !changes) return failResult('bad-request', '请填写有效的画质、分辨率或帧率。');
  if (saving) return failResult('generate-error', '画面设置正在保存。');
  saving = true;
  try {
    if (await gameRunning()) return failResult('generate-error', '请退出三角洲客户端后再应用画面设置。');
    const before = current();
    const revision = hash(before);
    if (raw.revision !== revision) return failResult('generate-error', '游戏设置已经变化，请刷新后再保存。');
    const backup = readBackup();
    if (restore && backup?.after !== revision)
      return failResult('generate-error', '没有可撤销的修改，或游戏已保存新的设置。');
    const after = changes ? deltaGraphicsChanges(before, changes) : backup!.before;
    const updates = (['game', 'video'] as const)
      .filter((key) => before[key] !== after[key])
      .map((key) => ({
        path: join(directory, key === 'game' ? GAME : VIDEO),
        data: after[key],
      }));
    if (updates.length) {
      if ((await gameRunning()) || hash(current()) !== revision)
        return failResult('generate-error', '游戏已启动或设置已变化，请刷新后重试。');
      await writeSelectionFiles([
        ...updates,
        { path: backupFile, data: restore ? '{}' : JSON.stringify({ directory, before, after: hash(after) }) },
      ]);
    }
    return okResult(status(after, false));
  } catch {
    return failResult('generate-error', '无法保存画面设置，请检查目录权限后重试。');
  } finally {
    saving = false;
  }
}
