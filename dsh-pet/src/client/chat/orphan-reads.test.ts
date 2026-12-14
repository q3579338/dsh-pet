import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createOrphanReads } from './actions.ts';

test('刷新和清理使旧的历史提示读取失效，即使请求忽略取消也不能覆盖', async (t) => {
  const calls: { signal?: AbortSignal | null; resolve: (response: Response) => void }[] = [];
  t.mock.method(globalThis, 'fetch', (_url: string, options: RequestInit) => {
    return new Promise<Response>((resolve) => calls.push({ signal: options.signal, resolve }));
  });
  const updates: string[][] = [];
  const reads = createOrphanReads((next) => updates.push((next.orphans ?? []).map((o) => o.petId)));
  const response = (petId: string) => Response.json({ orphans: [{ petId }] });
  reads.refresh();
  reads.refresh();
  assert.equal(calls[0].signal?.aborted, true);
  calls[1].resolve(response('new'));
  await setImmediate();
  assert.deepEqual(updates, [['new']]);
  reads.refresh();
  reads.cancel();
  assert.equal(calls[2].signal?.aborted, true);
  calls[0].resolve(response('old'));
  calls[2].resolve(response('deleted'));
  await setImmediate();
  assert.deepEqual(updates, [['new']]);
});
