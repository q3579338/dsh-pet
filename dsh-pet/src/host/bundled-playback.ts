/** Prefer an updated render only for a byte-identical bundled animation. */
import { webcrypto } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { hasBundledPlayback } from '../shared/wardrobe.ts';

type Clip = { sourceBytes: number; sourceSha256: string; playbackSha256: string };
type Catalog = Record<string, Clip>;

// Even nanosecond fields can repeat on consecutive writes within a Windows clock tick.
// Share current work immediately, but only retain checks started after two 16 ms ticks.
const STABLE_AGE_MS = 32;

function revision(info: BigIntStats): string {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
}

// Electron assigns virtual ASAR members synthetic stats. Probe the enclosing file
// through its unpatched fs, while reading the actual content through Electron.
let originalFs: typeof fs | undefined;
function metadata(file: string, archive?: string) {
  if (!archive) return fs.stat(file, { bigint: true });
  originalFs ??= (createRequire(import.meta.url)('original-fs') as typeof import('node:fs')).promises;
  return originalFs.stat(archive, { bigint: true });
}

// Share in-flight work and keep only the parsed index or digest, never video buffers.
// Re-stat on each lookup and after a cold read so a replacement can't inherit an old hash.
function cachedReader<T>(limit: number, read: (file: string) => Promise<T>) {
  const cache = new Map<string, { version: string; result: Promise<T> }>();
  return async (file: string, options: { archive?: string; expectedBytes?: number }): Promise<T | undefined> => {
    const info = await metadata(file, options.archive);
    if (!info.isFile() || (options.expectedBytes !== undefined && Number(info.size) !== options.expectedBytes)) return;
    const version = revision(info);
    const hit = cache.get(file);
    cache.delete(file);
    if (hit?.version === version) {
      cache.set(file, hit);
      return hit.result;
    }
    const stable = Date.now() - Number(info.ctimeMs) >= STABLE_AGE_MS;
    const result = read(file).then(async (value) => {
      if (revision(await metadata(file, options.archive)) !== version) {
        throw new Error('Playback file changed while reading');
      }
      return value;
    });
    cache.set(file, { version, result });
    if (cache.size > limit) cache.delete(cache.keys().next().value!);
    let keep = false;
    try {
      const value = await result;
      keep = stable;
      return value;
    } finally {
      // A failure or fresh write must not erase a newer check for the same path.
      if (!keep && cache.get(file)?.result === result) cache.delete(file);
    }
  };
}

const catalog = cachedReader(1, async (file) => JSON.parse(await fs.readFile(file, 'utf8')) as Catalog);
const digest = cachedReader(256, async (file) => {
  const hash = await webcrypto.subtle.digest('SHA-256', await fs.readFile(file));
  return Buffer.from(hash).toString('hex');
});

/** Called after the regular pet-directory resolver has selected an existing local file. */
export async function bundledPlayback(assets: string, id: string, localFile: string): Promise<string> {
  if (!hasBundledPlayback(id)) return localFile;
  const file = basename(localFile);
  const root = join(assets, 'pet-playback');
  const folder = id + '-animation';
  try {
    const archive = process.versions.electron ? /^(.+?\.asar)[\\/]/i.exec(root)?.[1] : undefined;
    const entry = (await catalog(join(root, 'index.json'), { archive }))?.[folder + '/' + file];
    if (
      !entry ||
      !Number.isSafeInteger(entry.sourceBytes) ||
      typeof entry.sourceSha256 !== 'string' ||
      typeof entry.playbackSha256 !== 'string'
    ) {
      return localFile;
    }
    if ((await digest(localFile, { expectedBytes: entry.sourceBytes })) !== entry.sourceSha256) return localFile;
    const alternative = join(root, folder, file);
    if ((await digest(alternative, { archive })) === entry.playbackSha256) return alternative;
  } catch {
    // Missing or incomplete update. The user's own file remains playable.
  }
  return localFile;
}
