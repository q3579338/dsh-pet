/** 本地清单立即可用，只有显式安装才访问资源服务器。 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readAllConfig } from '../../config.ts';
import { downloadPetPack, petPackInstalled, readPetCatalog } from '../../pet-packs.ts';
import { failResult, invalidJson, methodNotAllowed, okResult } from '../result.ts';
import type { PetRouteDeps, RouteInput } from '../types.ts';

export async function handlePetCatalog(deps: PetRouteDeps, input: RouteInput) {
  const { rest, method, url, body, signal } = input;
  if (rest !== 'pet-catalog' && rest !== 'pet-catalog/preview' && rest !== 'pet-catalog/install') return;
  const install = rest === 'pet-catalog/install';
  if (method !== (install ? 'POST' : 'GET')) return methodNotAllowed();
  try {
    const assets = dirname(deps.configPaths.defaultFile);
    const catalog = readPetCatalog(assets);
    if (rest === 'pet-catalog')
      return okResult(
        {
          packs: (catalog?.packs ?? []).map(({ id, name, bundled, bytes }) => ({
            id,
            name,
            bundled,
            bytes,
            installed: petPackInstalled(deps.configPaths, id),
          })),
        },
        { 'cache-control': 'no-store' },
      );
    let id: unknown = url.searchParams.get('id');
    if (install) {
      try {
        id = (JSON.parse(body ?? 'null') as { id?: unknown } | null)?.id;
      } catch {
        return invalidJson();
      }
    }
    const pack = catalog?.packs.find((entry) => entry.id === id);
    if (!catalog || !pack) return failResult('unknown-pet', '这个角色暂未提供下载。');
    if (!install) {
      const file = join(assets, 'pet-catalog', pack.id + '.png');
      return existsSync(file)
        ? { kind: 'file' as const, file, contentType: 'image/png' }
        : failResult('unknown-image', '角色预览暂不可用。');
    }
    await downloadPetPack(deps.configPaths, catalog, pack, signal);
    const config = readAllConfig(deps.configPaths);
    return okResult({ ok: true, config });
  } catch (error) {
    deps.log.warn?.('角色资源安装或读取失败。');
    return failResult(
      'generate-error',
      error instanceof Error && /^[\u4e00-\u9fff]/u.test(error.message)
        ? error.message
        : '角色资源暂时无法读取或安装，请稍后重试。',
    );
  }
}
