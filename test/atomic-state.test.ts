import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { atomicJson, KitchenStore } from '../src/store.js';

test('failed atomic writes and syncs retain the original record without temporary-file growth', async t => {
  const parent = join(tmpdir(), 'codex-scratch', 'coding-kitchen'); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'atomic-'));
  try {
    const target = join(root, 'state.json'); await writeFile(target, '{"previous":true}');
    const probe = await open(join(root, 'probe'), 'w'), prototype = Object.getPrototypeOf(probe); await probe.close();
    for (const method of ['writeFile', 'sync']) {
      const mocked = t.mock.method(prototype, method, async () => { throw new Error('Synthetic storage failure'); });
      try {
        await assert.rejects(atomicJson(target, { next: true }), /Synthetic storage failure/);
        assert.equal(await readFile(target, 'utf8'), '{"previous":true}');
        assert.deepEqual((await readdir(root)).sort(), ['probe', 'state.json']);
      } finally { mocked.mock.restore(); }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a closed store cannot reacquire ownership through its completed instance', async () => {
  const parent = join(tmpdir(), 'codex-scratch', 'coding-kitchen'); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'store-reopen-'));
  const store = new KitchenStore(root), next = new KitchenStore(root);
  try {
    await store.open(); await store.close();
    await assert.rejects(store.open(), /store is closed/);
    await next.open();
  } finally { await next.close(); await store.close(); await rm(root, { recursive: true, force: true }); }
});
