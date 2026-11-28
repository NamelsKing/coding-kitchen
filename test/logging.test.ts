import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat, writeFile, chmod, symlink, link, rename, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { AuditLog, DEFAULT_LOG_POLICY, LOG_WARNING, type LogOptions, type AuditMetadata, type AuditEvent } from '../src/logging.js';
import { KitchenStore } from '../src/store.js';
import { commandHandler } from '../src/commands.js';
import type { KitchenSession } from '../src/session.js';
import { PermissionGate } from '../src/ui.js';
import { setup, until } from './support/engine.js';

const DAY = 86_400_000;
async function fixture(options: LogOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'kitchen-logs-')), path = join(root, 'logs'), log = new AuditLog(path, options);
  await log.open();
  return { root, path, log, async close() { await log.close(); await rm(root, { recursive: true, force: true }); } };
}
async function contents(path: string) {
  const names = (await readdir(path)).filter(n => n.endsWith('.jsonl')).sort();
  const files = await Promise.all(names.map(async name => {
    try { return { name, text: await readFile(join(path, name), 'utf8'), info: await stat(join(path, name)) }; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  }));
  return files.filter((file): file is NonNullable<typeof file> => file !== null);
}
async function events(path: string): Promise<any[]> { return (await contents(path)).flatMap(file => file.text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))); }

test('private concurrent JSONL events flush on shutdown and exclude untrusted content', async () => {
  const f = await fixture();
  try {
    for (let i = 0; i < 100; i++) f.log.record('task.changed', { taskId: randomUUID(), state: 'queued', prompt: 'PROMPT_SECRET', error: 'TOKEN_SECRET', title: 'TITLE_SECRET' } as AuditMetadata);
    f.log.record('network.warning', { peer: 'private-not-a-key' });
    f.log.record('SECRET_EVENT' as AuditEvent, {});
    await f.log.close();
    const files = await contents(f.path), records = await events(f.path);
    assert.equal(records.length, 102); assert.equal(records.filter(e => e.event === 'log.invalid').length, 2);
    assert.equal((await stat(f.path)).mode & 0o777, 0o700);
    for (const file of files) { assert.equal(file.info.mode & 0o777, 0o600); assert(!file.text.includes('SECRET')); assert(file.text.endsWith('\n')); }
    assert.deepEqual(DEFAULT_LOG_POLICY, { retentionDays: 7, maxFileBytes: 1_048_576, maxLines: 10_000, maxFiles: 14, maxTotalBytes: 10_485_760 });
  } finally { await f.close(); }
});

test('rotates at line limit and UTC day boundary without losing accepted records', async () => {
  let now = Date.parse('2026-11-01T23:59:59Z');
  const f = await fixture({ now: () => now, policy: { maxLines: 2 } });
  try {
    for (let i = 0; i < 3; i++) f.log.record('network.warning');
    await f.log.flush(); now += 2000; f.log.record('network.warning'); await f.log.flush();
    const files = await contents(f.path); assert.equal(files.length, 3);
    assert.deepEqual(files.map(f => f.text.trim().split('\n').length).sort(), [1, 1, 2]);
    assert.equal((await events(f.path)).length, 4);
  } finally { await f.close(); }
});

test('oversized validated metadata becomes a small fixed event within the segment cap', async () => {
  const f = await fixture({ policy: { maxFileBytes: 512 } }), warnings: string[] = []; f.log.on('warning', w => warnings.push(w));
  try {
    f.log.record('task.changed', { taskId: randomUUID(), attempt: randomUUID(), peer: 'f'.repeat(64), kind: 'checkpoint', state: 'interrupted', delivery: 'acknowledged',
      offline: true, direction: 'out', outcome: 'interrupted', harness: 'claude', command: 'share-title', action: 'admit', approved: true,
      auto: false, autoReassign: true, discloseAllowance: false, dailyHours: 24, epoch: 1000, members: 128, locked: true, bytes: 16000000, count: Number.MAX_SAFE_INTEGER });
    f.log.record('store.close'); await f.log.flush();
    assert.deepEqual((await events(f.path)).map(e => e.event), ['log.invalid', 'store.close']);
    assert.deepEqual(warnings, []); assert((await contents(f.path)).every(f => f.info.size <= 512));
  } finally { await f.close(); }
});

test('size, count and aggregate caps hold under sustained rotation', async () => {
  const policy = { maxFileBytes: 512, maxFiles: 3, maxTotalBytes: 1024, maxLines: 3 };
  const f = await fixture({ policy });
  try {
    for (let i = 0; i < 300; i++) {
      f.log.record('task.changed', { taskId: randomUUID(), attempt: randomUUID(), peer: 'a'.repeat(64), kind: 'code', state: 'cooking' });
      await f.log.flush();
      const files = await contents(f.path);
      assert(files.length <= 3); assert(files.reduce((sum, f) => sum + f.info.size, 0) <= 1024);
      for (const file of files) { assert(file.info.size <= 512); assert(file.text.trim().split('\n').length <= 3); }
    }
  } finally { await f.close(); }
});

test('seven-day retention stays bounded through weeks of use; idle timer expires final segment', async () => {
  let now = Date.parse('2026-11-01T12:00:00Z');
  const f = await fixture({ now: () => now, maintenanceMs: 5 });
  try {
    await writeFile(join(f.path, 'keep.txt'), 'unrelated');
    for (let i = 0; i < 25; i++) {
      f.log.record('network.warning'); await f.log.flush();
      const files = await contents(f.path); assert(files.length <= 7);
      assert((await events(f.path)).every(e => now - Date.parse(e.time) < 7 * DAY));
      now += DAY;
    }
    now += 7 * DAY;
    const end = Date.now() + 2000;
    while ((await contents(f.path)).length) { assert(Date.now() < end, 'Idle retention timer did not run'); await new Promise(r => setTimeout(r, 5)); }
    assert.equal(await readFile(join(f.path, 'keep.txt'), 'utf8'), 'unrelated');
  } finally { await f.close(); }
});

test('startup removes expired logs and restart never appends to a crash-partial line', async () => {
  let now = Date.parse('2026-11-01T12:00:00Z');
  const f = await fixture({ now: () => now });
  try {
    f.log.record('store.open'); await f.log.close();
    const old = (await contents(f.path))[0]!;
    await writeFile(join(f.path, old.name), 'partial', { mode: 0o600 });
    const next = new AuditLog(f.path, { now: () => now }); await next.open(); next.record('store.open'); await next.close();
    assert.equal((await contents(f.path)).length, 2); assert.equal(await readFile(join(f.path, old.name), 'utf8'), 'partial');
    now += 8 * DAY;
    const later = new AuditLog(f.path, { now: () => now }); await later.open(); await later.close();
    assert.equal((await contents(f.path)).length, 0);
  } finally { await f.close(); }
});

test('event burst bounds the pending queue and records aggregate dropped count', async () => {
  const f = await fixture();
  try {
    for (let i = 0; i < 5000; i++) f.log.record('network.warning');
    await f.log.close(); const records = await events(f.path);
    assert.equal(records.length, 1025); assert.equal(records.find(e => e.event === 'log.dropped')?.count, 3976);
  } finally { await f.close(); }
});

test('unsafe directory and linked/private-mode managed files fail without touching targets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kitchen-unsafe-logs-'));
  const name = `events-20261101T120000000Z-${randomUUID()}.jsonl`, target = join(root, 'secret');
  try {
    await writeFile(target, 'SECRET', { mode: 0o600 });
    const logs = join(root, 'logs'); await mkdir(logs, { mode: 0o700 });
    await symlink(target, join(logs, name)); await assert.rejects(new AuditLog(logs).open(), { message: LOG_WARNING });
    await rm(join(logs, name)); await link(target, join(logs, name)); await assert.rejects(new AuditLog(logs).open(), { message: LOG_WARNING });
    await rm(join(logs, name)); await writeFile(join(logs, name), '{}\n', { mode: 0o600 }); await chmod(join(logs, name), 0o644);
    await assert.rejects(new AuditLog(logs).open(), { message: LOG_WARNING });
    assert.equal(await readFile(target, 'utf8'), 'SECRET');
    await symlink(logs, join(root, 'redirect')); await assert.rejects(new AuditLog(join(root, 'redirect')).open(), { message: LOG_WARNING });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('directory replacement emits fixed warning, never writes through replacement', async () => {
  const f = await fixture(), warnings: string[] = []; f.log.on('warning', w => warnings.push(w));
  try {
    f.log.record('store.open'); await f.log.flush();
    await rename(f.path, join(f.root, 'old')); await mkdir(f.path, { mode: 0o700 });
    f.log.record('network.warning'); f.log.record('network.warning'); await f.log.flush();
    assert.deepEqual(warnings, [LOG_WARNING]); assert.deepEqual(await readdir(f.path), []);
    assert.equal((await events(join(f.root, 'old'))).length, 1);
  } finally { await f.close(); }
});

test('active-file replacement is rejected without modifying an outside target', async () => {
  const f = await fixture(), warnings: string[] = []; f.log.on('warning', w => warnings.push(w));
  try {
    f.log.record('store.open'); await f.log.flush(); const name = (await contents(f.path))[0]!.name;
    const target = join(f.root, 'outside'); await writeFile(target, 'SECRET', { mode: 0o600 });
    await rm(join(f.path, name)); await symlink(target, join(f.path, name));
    f.log.record('network.warning'); await f.log.flush();
    assert.deepEqual(warnings, [LOG_WARNING]); assert.equal(await readFile(target, 'utf8'), 'SECRET');
  } finally { await f.close(); }
});

test('read-only store inspection does not create logs; writable ownership flushes lifecycle', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kitchen-store-logs-'));
  try {
    const read = new KitchenStore(root); await read.open(false); await read.close(); assert(!(await readdir(root)).includes('logs'));
    const write = new KitchenStore(root); await write.open(); await write.close();
    assert.deepEqual((await events(join(root, 'logs'))).map(e => e.event), ['store.open', 'store.close']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('unsafe logging startup releases store ownership so local repair can retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kitchen-log-lock-')), path = join(root, 'logs');
  try {
    await mkdir(path, { mode: 0o700 });
    const bad = join(path, `events-20261101T120000000Z-${randomUUID()}.jsonl`);
    await writeFile(bad, '{}\n', { mode: 0o644 }); await chmod(bad, 0o644);
    await assert.rejects(new KitchenStore(root).open(), { message: LOG_WARNING });
    assert(!(await readdir(root)).includes('process.lock'));
    await rm(bad); const repaired = new KitchenStore(root); await repaired.open(); await repaired.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('task, transfer, permission and command events omit prompts, results and arguments', async () => {
  const f = await setup(async task => {
    await task.onPermission?.({ sessionId: 'secret-session', toolCall: { toolCallId: 'private-tool', title: 'TOOL_SECRET' }, options: [{ optionId: 'allow', name: 'NAME_SECRET', kind: 'allow_once' }] });
    task.onEvent({ type: 'text', text: 'OUTPUT_SECRET' });
    return { text: 'RESPONSE_SECRET', completed: true, stopReason: 'STOP_SECRET' };
  }, true, () => ({ onPermission: async () => 'allow' }));
  try {
    const task = await f.engines[0]!.submit('PROMPT_SECRET', { worker: f.engines[1]!.key, title: 'TITLE_SECRET' });
    await until(() => task.state === 'done' && f.engines[1]!.tasks.get(task.id)?.delivery?.acknowledged === true);
    const session = { store: f.stores[0]!, engine: f.engines[0]! } as KitchenSession;
    const handler = commandHandler(session, new PermissionGate(), () => {});
    await handler('/title TITLE_COMMAND_SECRET'); await assert.rejects(handler('/SECRET_COMMAND ARG_SECRET')); await handler('/logs');
    for (const store of f.stores) await store.logs.flush();
    const requester = await events(f.stores[0]!.logs.root), cook = await events(f.stores[1]!.logs.root);
    assert(requester.some(e => e.event === 'task.changed' && e.state === 'done'));
    assert(requester.some(e => e.event === 'transfer.finished' && e.kind === 'response'));
    assert(cook.some(e => e.event === 'task.run.finished' && e.outcome === 'success'));
    assert(cook.some(e => e.event === 'task.permission' && e.outcome === 'allowed'));
    assert(requester.some(e => e.event === 'command.finished' && e.command === 'unknown' && e.outcome === 'failure'));
    for (const record of [...requester, ...cook]) assert(!JSON.stringify(record).includes('SECRET'));
  } finally { await f.close(); }
});

test('missing-cook recovery is recorded without task context or heartbeat noise', async () => {
  const f = await setup(async task => new Promise((_, reject) => { task.signal!.addEventListener('abort', () => reject(new Error('PRIVATE_ABORT_SECRET')), { once: true }); }), true,
    () => ({ heartbeatMs: 60_000, heartbeatMisses: 1 }));
  try {
    const a = f.engines[0]!, b = f.engines[1]!;
    const task = await a.submit('PRIVATE_PROMPT_SECRET', { worker: b.key }); await until(() => f.calls() === 1);
    f.nets[1]!.dropped.add('task.pong');
    await a.checkHealth(); await a.checkHealth();
    assert.equal(task.state, 'interrupted'); await f.stores[0]!.logs.flush();
    const records = await events(f.stores[0]!.logs.root);
    assert(records.some(e => e.event === 'task.changed' && e.offline === true && e.state === 'interrupted'));
    assert(!JSON.stringify(records).includes('SECRET'));
  } finally { await f.close(); }
});
