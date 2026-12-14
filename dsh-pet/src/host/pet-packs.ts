/** 本地目录与独立角色包共用同一套文件宠物格式。 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { unzipSync } from 'fflate';
import type { ConfigPaths } from './config.ts';
import { readPetConfigEntry } from './config.ts';

export interface PetPack {
  readonly id: string;
  readonly name: string;
  readonly bundled: boolean;
  readonly file: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly mediaBytes: number;
  readonly files: number;
}

export interface PetCatalog {
  readonly version: 1;
  readonly tag: string;
  readonly packs: readonly PetPack[];
}

const MAX_PACK_BYTES = 50 * 1024 * 1024;
const GITHUB_RELEASE = 'https://github.com/q3579338/dsh-pet/releases/download/';
const downloads = new Set<string>();

export function readPetCatalog(assets: string): PetCatalog | undefined {
  const path = join(assets, 'pet-catalog.json');
  if (!existsSync(path)) return undefined;
  const catalog = JSON.parse(readFileSync(path, 'utf8')) as PetCatalog;
  if (catalog.version !== 1 || !/^pet-packs-v\d+$/u.test(catalog.tag) || !Array.isArray(catalog.packs))
    throw new Error('角色清单无效。');
  if (
    catalog.packs.some(
      (pack) =>
        !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(pack.id) ||
        !new RegExp('^' + pack.id + '-v[0-9]+\\.zip$', 'u').test(pack.file) ||
        !/^[a-f0-9]{64}$/u.test(pack.sha256) ||
        !Number.isSafeInteger(pack.bytes) ||
        pack.bytes <= 0 ||
        pack.bytes > MAX_PACK_BYTES ||
        !Number.isSafeInteger(pack.mediaBytes) ||
        pack.mediaBytes <= 0 ||
        pack.mediaBytes > MAX_PACK_BYTES ||
        !Number.isSafeInteger(pack.files) ||
        pack.files < 4 ||
        pack.files > 256,
    )
  )
    throw new Error('角色清单无效。');
  return catalog;
}

/** 下载或复制前识别现有条目，用户修改过的配置和素材不覆盖。 */
export function petPackInstalled(paths: ConfigPaths, id: string): boolean {
  return Array.isArray(readPetConfigEntry(paths, id)?.raw?.pets);
}

function verifyDigest(data: Uint8Array, pack: PetPack): void {
  if (data.length !== pack.bytes || createHash('sha256').update(data).digest('hex') !== pack.sha256)
    throw new Error('角色包校验失败，请重新下载。');
}

function allowedMember(id: string, filename: string): boolean {
  if (filename.includes('\\') || filename.length > 230 || /[:<>?"*|\p{Cc}]/u.test(filename)) return false;
  const [folder, file, ...extra] = filename.split('/');
  if (extra.length) return false;
  if (!file) return [id + '-config.json', id + '-avatar.png', id + '-character.png'].includes(filename);
  if (file.startsWith('.') || file.endsWith('.') || file.endsWith(' ')) return false;
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./iu.test(file)) return false;
  return (
    (folder === id + '-animation' && file.endsWith('.webm')) || (folder === id + '-memes' && file.endsWith('.png'))
  );
}

/** 解包到同盘临时目录，最后公开配置文件。检测到同名内容时保留本地版本。 */
export function installPetPack(paths: ConfigPaths, pack: PetPack, data: Uint8Array): void {
  if (petPackInstalled(paths, pack.id)) return;
  verifyDigest(data, pack);
  const seen = new Set<string>();
  let total = 0;
  const files = unzipSync(data, {
    filter: ({ name, originalSize }) => {
      const key = name.toLowerCase();
      total += originalSize;
      if (!allowedMember(pack.id, name) || seen.has(key) || seen.size >= pack.files || total > pack.mediaBytes)
        throw new Error('角色包包含不受支持的素材。');
      seen.add(key);
      return true;
    },
  });
  const configName = pack.id + '-config.json';
  const members = Object.entries(files);
  if (
    members.length !== pack.files ||
    members.reduce((sum, [, part]) => sum + part.length, 0) !== pack.mediaBytes ||
    !files[configName] ||
    !files[pack.id + '-avatar.png'] ||
    !files[pack.id + '-character.png'] ||
    !members.some(([name]) => name.startsWith(pack.id + '-animation/'))
  )
    throw new Error('角色包素材不完整。');
  const config = JSON.parse(new TextDecoder().decode(files[configName])) as {
    pets?: Array<{ id?: string; display?: string }>;
  };
  if (config.pets?.length !== 1 || config.pets[0].id !== pack.id || config.pets[0].display !== 'none')
    throw new Error('角色包的默认配置无效。');

  mkdirSync(paths.petDir, { recursive: true });
  if (!lstatSync(paths.petDir).isDirectory()) throw new Error('角色目录不可用。');
  const staging = mkdtempSync(join(paths.petDir, '.pack-'));
  const published: Array<{ target: string; original: string }> = [];
  try {
    for (const [name, part] of members) {
      const file = join(staging, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, part, { flag: 'wx' });
    }
    const top = readdirSync(staging).filter((name) => name !== configName);
    const destinations = [...top, configName];
    for (const name of destinations) {
      const target = join(paths.petDir, name);
      if (lstatSync(target, { throwIfNoEntry: false }))
        throw new Error('本机已有同名角色文件，请保留原文件并检查该角色的安装状态。');
    }
    for (const name of top) {
      const original = join(staging, name);
      const target = join(paths.petDir, name);
      renameSync(original, target);
      published.push({ target, original });
    }
    linkSync(join(staging, configName), join(paths.petDir, configName));
  } catch (error) {
    for (const { target, original } of published.reverse()) renameSync(target, original);
    throw error;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** 独立版随应用提供三种额外常用宠物。大肥鱼继续走原生内置素材。 */
export function seedBundledPetPacks(paths: ConfigPaths, warn: (message: string) => void): void {
  const assets = dirname(paths.defaultFile);
  try {
    const catalog = readPetCatalog(assets);
    for (const pack of catalog?.packs ?? []) {
      if (!pack.bundled || petPackInstalled(paths, pack.id)) continue;
      const bundled = join(assets, 'pet-bundled', pack.file);
      if (!existsSync(bundled)) continue;
      try {
        installPetPack(paths, pack, readFileSync(bundled));
      } catch {
        warn('常用角色 ' + pack.name + ' 未能安装，可在设置中重试。');
      }
    }
  } catch {
    warn('角色资源清单无法读取。');
  }
}

function downloadUrls(catalog: PetCatalog, pack: PetPack): URL[] {
  const github = new URL(catalog.tag + '/' + pack.file, GITHUB_RELEASE);
  const mirror = process.env.DSH_PET_PACK_BASE_URL;
  if (mirror) {
    const base = new URL(mirror.endsWith('/') ? mirror : mirror + '/');
    if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash)
      throw new Error('角色镜像地址应为 HTTPS 目录。');
    return [new URL(pack.file, base), github];
  }
  return [github];
}

async function fetchPack(url: URL, pack: PetPack, signal: AbortSignal, fetcher: typeof fetch): Promise<Uint8Array> {
  const response = await fetcher(url, { signal, credentials: 'omit' });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('角色资源暂不可下载。');
  }
  const bytes = new Uint8Array(pack.bytes);
  let offset = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      if (offset + item.value.length > bytes.length) throw new Error('角色包大小不符。');
      bytes.set(item.value, offset);
      offset += item.value.length;
    }
    if (offset !== bytes.length) throw new Error('角色包下载不完整。');
    verifyDigest(bytes, pack);
    return bytes;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** 只下载清单中的指定版本。安装时不切换桌面角色，交给现有选择保存。 */
export async function downloadPetPack(
  paths: ConfigPaths,
  catalog: PetCatalog,
  pack: PetPack,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
  desktopDir = process.versions.electron && process.env.DSH_PET_APP_MODE === '1'
    ? dirname(process.execPath)
    : undefined,
): Promise<void> {
  if (petPackInstalled(paths, pack.id)) return;
  if (downloads.has(paths.petDir)) throw new Error('已有角色正在下载，请稍后重试。');
  downloads.add(paths.petDir);
  try {
    if (signal?.aborted) throw new Error('下载已取消。');
    const bundled = join(dirname(paths.defaultFile), 'pet-bundled', pack.file);
    if (pack.bundled && existsSync(bundled)) {
      installPetPack(paths, pack, readFileSync(bundled));
      return;
    }
    // Only read a selected catalog entry. Both ZIP sources pass through the same hash and member checks.
    if (desktopDir && !pack.bundled) {
      const offline = join(desktopDir, catalog.tag, pack.file);
      const stat = lstatSync(offline, { throwIfNoEntry: false });
      if (stat) {
        if (!stat.isFile() || stat.size !== pack.bytes) throw new Error('离线角色包大小不符，请重新解压或移除离线包。');
        installPetPack(paths, pack, readFileSync(offline));
        return;
      }
    }
    let data: Uint8Array | undefined;
    for (const url of downloadUrls(catalog, pack)) {
      const timeout = AbortSignal.timeout(60000);
      try {
        data = await fetchPack(url, pack, signal ? AbortSignal.any([signal, timeout]) : timeout, fetcher);
        break;
      } catch {
        if (signal?.aborted) throw new Error('下载已取消。');
      }
    }
    if (!data) throw new Error('角色下载失败，请检查网络后重试。');
    if (signal?.aborted) throw new Error('下载已取消。');
    installPetPack(paths, pack, data);
  } finally {
    downloads.delete(paths.petDir);
  }
}
