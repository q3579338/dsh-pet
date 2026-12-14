// Run "node website/build.mjs" from the repository root. Only the allow-listed files reach the web root.
import { dirname, resolve, join } from 'node:path';
import { copyFile, readFile, mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const dir = dirname(fileURLToPath(import.meta.url));
const root = resolve(dir, '..');
const output = join(dir, 'public');
const assets = join(root, 'dsh-pet/assets');
const guide = join(root, 'assets/guide');
const catalog = JSON.parse(await readFile(join(assets, 'pet-catalog.json'), 'utf8'));
const version = JSON.parse(await readFile(join(root, 'dsh-pet/package.json'), 'utf8')).version;
if (version !== '0.4.9-codex.49' || catalog.packs.length !== 20)
  throw Error('Review the website before changing the release.');
const files = new Map();
async function asset(path, file) {
  const data = await readFile(file);
  if (!data.length) throw Error(file);
  const hashed = path.replace(
    /(\.[^.]+)$/,
    '-' + createHash('sha256').update(data).digest('hex').slice(0, 10) + '$1',
  );
  const to = join(output, 'static', hashed);
  await mkdir(dirname(to), { recursive: true });
  await writeFile(to, data);
  files.set(path, 'static/' + hashed);
}
for (const name of ['app.js', 'style.css', 'whale.svg']) await asset(name, join(dir, name));
for (const name of ['original', 'midnight', 'cafe', 'moon'])
  await asset(name + '.png', join(assets, 'wardrobe', name + '.png'));
for (const pack of catalog.packs) {
  if (!/^[a-z-]+$/.test(pack.id)) throw Error('Unexpected ID');
  await asset('pet-' + pack.id + '.png', join(assets, 'pet-catalog', pack.id + '.png'));
}
for (const name of ['maid', 'midnight', 'cafe', 'moon']) await asset(name + '.webp', join(guide, name + '.webp'));
for (const [suit, file] of [
  ['maid', '吃西瓜'],
  ['midnight', '小提琴演奏'],
  ['cafe', '撸猫'],
  ['moon', '打瞌睡被惊醒'],
]) {
  const base = suit === 'maid' ? 'webm' : 'wardrobe/actions/' + suit;
  await asset(suit + '.webm', join(assets, base, file + '.webm'));
}
const escape = (str) => str.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
const optional = catalog.packs
  .filter((p) => !p.bundled)
  .map(
    (p) =>
      '<li><img src="' +
      files.get('pet-' + p.id + '.png') +
      '" alt="" width="86" height="86" loading="lazy">' +
      escape(p.name) +
      '</li>',
  )
  .join('\n');
let html = (await readFile(join(dir, 'index.html'), 'utf8'))
  .replace('{{optional}}', optional)
  .replaceAll('{{version}}', version)
  .replaceAll('{{release}}', 'https://github.com/q3579338/dsh-pet/releases/tag/bigfish-' + version)
  .replaceAll(
    '{{file}}',
    'https://github.com/q3579338/dsh-pet/releases/download/bigfish-' + version + '/BigFish-' + version + '-',
  )
  .replaceAll(
    '{{sum}}',
    'https://github.com/q3579338/dsh-pet/releases/download/bigfish-' + version + '/SHA256SUMS.txt',
  )
  .replaceAll('{{origin}}', 'https://pet.satloot.com');
for (const [name, path] of files) html = html.replaceAll('{{' + name + '}}', path);
if (html.includes('{{')) throw Error('Unresolved template placeholder');
await writeFile(join(output, 'index.html'), html);
await writeFile(
  join(output, 'robots.txt'),
  'User-agent: *\nAllow: /\nSitemap: https://pet.satloot.com/sitemap.xml\n',
);
await writeFile(
  join(output, 'sitemap.xml'),
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://pet.satloot.com/</loc></url></urlset>\n',
);
await copyFile(join(guide, 'bigfish.png'), join(output, 'bigfish.png'));
console.log('Built pet.satloot.com:', files.size, 'fingerprinted assets');
