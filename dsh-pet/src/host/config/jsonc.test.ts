import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readJsonc } from './jsonc.ts';

test('内置模板按内容刷新，配置对象独立，文件替换、损坏、删除不会读到旧值', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pet-template-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'template.jsonc');
  const replace = (value: string) => {
    writeFileSync(file, value);
    utimesSync(file, 100000, 100000);
  };
  replace('{"pets":[{"id":"a"}]} // v');
  const first = readJsonc(file, true);
  assert.ok(first && Array.isArray(first.pets));
  first.pets.pop();
  assert.deepEqual(readJsonc(file, true), { pets: [{ id: 'a' }] });
  replace('{"pets":[{"id":"b"}]} // v');
  assert.deepEqual(readJsonc(file, true), { pets: [{ id: 'b' }] });
  replace('{"pets":1/**/2}');
  assert.equal(readJsonc(file, true), undefined);
  replace('{"pets":1} /*');
  assert.equal(readJsonc(file, true), undefined);
  unlinkSync(file);
  assert.equal(readJsonc(file, true), undefined);
  replace('{"pets":2}');
  assert.deepEqual(readJsonc(file, true), { pets: 2 });
});

test('用户 JSONC 保留字符串内斜杠、转义和 URL，支持 BOM 与跨行注释', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pet-jsonc-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'user.jsonc');
  const expected = { url: 'https://example.invalid/a/*x*/', text: 'a\\"//b', trailing: '\\' };
  writeFileSync(file, '\ufeff// test\r\n/* hi\r\n */' + JSON.stringify(expected) + '// tail');
  assert.deepEqual(readJsonc(file), expected);
  writeFileSync(file, '\ufeff{"empty":true}\n');
  assert.deepEqual(readJsonc(file), { empty: true });
});
