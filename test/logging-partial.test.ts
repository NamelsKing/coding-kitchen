import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AuditLog, LOG_WARNING, type AuditMetadata } from '../src/logging.js';

test('partial append failure retires the segment and logging recovers on the next event', async () => {
  const scratch = join(tmpdir(), 'codex-scratch', 'coding-kitchen'); await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'log-partial-')), path = join(root, 'logs');
  const log = new AuditLog(path), warnings: string[] = []; log.on('warning', warning => warnings.push(warning));
  try {
    await log.open(); log.record('store.open'); await log.flush();
    const first = (await readdir(path))[0]!;
    const before = await readFile(join(path, first), 'utf8');
    const handle = (log as unknown as { active: { handle: FileHandle } }).active.handle;
    const original = handle.writeFile.bind(handle);
    handle.writeFile = (async (data: string | Uint8Array) => {
      await handle.write(Buffer.from(data).subarray(0, 12));
      throw new Error('simulated partial disk failure');
    }) as typeof handle.writeFile;
    log.record('task.changed', { state: 'done', prompt: 'RAW_SECRET' } as AuditMetadata); await log.flush();
    handle.writeFile = original;
    const partial = await readFile(join(path, first), 'utf8');
    assert.equal(partial.slice(0, before.length), before); assert.equal(partial.length, before.length + 12);
    assert.deepEqual(warnings, [LOG_WARNING]);
    log.record('session.started'); await log.flush();
    const files = await readdir(path); assert.equal(files.length, 2);
    assert.equal(await readFile(join(path, first), 'utf8'), partial);
    const fresh = await readFile(join(path, files.find(name => name !== first)!), 'utf8');
    assert.equal(JSON.parse(fresh.trim()).event, 'session.started');
    assert.ok(!(partial + fresh).includes('RAW_SECRET'));
  } finally { await log.close(); await rm(root, { recursive: true, force: true }); }
});
