/** Keep only the three additional offline characters in the application package. */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

export async function prepareBundledPets(root) {
  const catalog = JSON.parse(await readFile(join(root, 'assets/pet-catalog.json'), 'utf8'));
  const dir = join(root, 'assets/pet-bundled');
  await mkdir(dir, { recursive: true });
  for (const pack of catalog.packs.filter((entry) => entry.bundled)) {
    const file = join(dir, pack.file);
    const valid = (bytes) =>
      bytes?.length === pack.bytes && createHash('sha256').update(bytes).digest('hex') === pack.sha256;
    if (valid(await readFile(file).catch(() => undefined))) continue;
    const base = 'https://github.com/q3579338/dsh-pet/releases/download/' + catalog.tag + '/';
    const response = await fetch(new URL(pack.file, base), { signal: AbortSignal.timeout(60000) });
    if (!response.ok) throw new Error('内置角色下载失败：' + pack.name);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!valid(bytes)) throw new Error('内置角色校验失败：' + pack.name);
    const temp = file + '.tmp';
    try {
      await writeFile(temp, bytes);
      await rename(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
  }
}
