import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskEngine, type TaskNetwork } from '../src/engine.js';
import { KitchenStore } from '../src/store.js';
import { createInvite, Membership } from '../src/membership.js';
import { git } from '../src/workspace.js';
import { unknownAllowance, type Harness, type HarnessTask } from '../src/harness.js';
import type { PublicControl } from '../src/network.js';

export async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() >= end) throw new Error('Condition timed out'); await new Promise(resolve => setTimeout(resolve, 5)); }
}
class BusNetwork extends EventEmitter implements TaskNetwork {
  links = new Map<string, BusNetwork>(); messages: unknown[] = [];
  constructor(readonly identity: { key: string }, readonly membership: Membership) { super(); }
  connectedKeys(): string[] { return [...this.links.keys()]; }
  isConnected(key: string): boolean { return this.links.has(key); }
  async send(key: string, message: unknown): Promise<void> {
    const target = this.links.get(key); if (!target) throw new Error('offline');
    target.messages.push(structuredClone(message)); queueMicrotask(() => target.emit('private', { from: this.identity.key, message: structuredClone(message) }));
  }
  async broadcast(message: PublicControl): Promise<void> {
    for (const target of this.links.values()) { target.messages.push(structuredClone(message)); queueMicrotask(() => target.emit('control', { from: this.identity.key, message: structuredClone(message) })); }
  }
}
async function setup(run: (task: HarnessTask) => ReturnType<Harness['run']>, auto = false) {
  const root = await mkdtemp(join(tmpdir(), 'kitchen-engine-'));
  const stores = [0, 1, 2].map(i => new KitchenStore(join(root, String(i)))); await Promise.all(stores.map(store => store.open()));
  const founder = stores[0]!.identity, invite = createInvite(founder, 'Test', 'A'), m = new Membership(invite);
  for (const [i, store] of stores.entries()) if (i) {
    const p = m.propose(founder, { type: 'admit', member: { key: store.identity.key, name: String(i) } });
    m.commit(m.certify(p, [await m.vote(founder, p, true, async () => {})]));
  }
  const nets = stores.map(store => new BusNetwork(store.identity, new Membership(invite, m.history)));
  for (const net of nets) for (const other of nets) if (net !== other) net.links.set(other.identity.key, other);
  let calls = 0;
  const harness: Harness = { id: 'custom', async allowance() { return unknownAllowance(); }, async run(task) { calls++; return run(task); } };
  const engines = stores.map((store, i) => new TaskEngine(nets[i]!, store, harness, { auto }));
  const notices: string[] = []; engines.forEach(e => e.on('notice', note => notices.push(note)));
  await Promise.all(engines.map(e => e.start()));
  return { root, stores, nets, engines, notices, calls: () => calls, async close() { await Promise.all(engines.map(e => e.stop())); await Promise.all(stores.map(s => s.close())); await rm(root, { recursive: true, force: true }); } };
}
test('manual acceptance protects prompts; only participants stream answers; stale attempts cannot replace a result', async () => {
  const s = await setup(async task => { task.onEvent({ type: 'text', text: 'PRIVATE_ANSWER' }); return { text: 'PRIVATE_ANSWER', stopReason: 'end_turn', completed: true }; });
  try {
    const [a, b] = s.engines as [TaskEngine, TaskEngine, TaskEngine];
    const task = await a.submit('PRIVATE_PROMPT', { worker: b.key });
    await until(() => b.tasks.has(task.id)); assert.equal(s.calls(), 0); assert.equal(b.tasks.get(task.id)!.prompt, undefined);
    assert.ok(!JSON.stringify(s.nets[2]!.messages).includes('PRIVATE_PROMPT'));
    await b.accept(task.id); await until(() => a.tasks.get(task.id)!.state === 'done');
    assert.equal(a.tasks.get(task.id)!.text, 'PRIVATE_ANSWER'); assert.equal(s.calls(), 1);
    assert.ok(!JSON.stringify(s.nets[2]!.messages).includes('PRIVATE_ANSWER'));
    await s.nets[1]!.send(a.key, { type: 'task.result', taskId: task.id, attempt: task.attempt, text: 'STALE', completed: true, artifact: false, note: '' });
    await until(() => s.notices.some(note => note.includes('Stale'))); assert.equal(a.tasks.get(task.id)!.text, 'PRIVATE_ANSWER');
  } finally { await s.close(); }
});
test('code handoff carries partial files into a fresh session and leaves the requester checkout untouched', async () => {
  let run = 0;
  const s = await setup(async task => {
    run++;
    if (run === 1) {
      await writeFile(join(task.cwd, 'partial.txt'), 'partial work'); task.onEvent({ type: 'text', text: 'Added partial.txt; continue with final.txt.' });
      await new Promise<void>((resolve, reject) => { if (task.signal!.aborted) reject(new Error('cancelled')); else task.signal!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }); });
    }
    assert.equal(await readFile(join(task.cwd, 'partial.txt'), 'utf8'), 'partial work');
    await writeFile(join(task.cwd, 'final.txt'), 'finished'); return { text: 'done', completed: true, stopReason: 'end_turn' };
  });
  try {
    const repo = join(s.root, 'repo'); await mkdir(repo); await git(repo, ['init', '--quiet']);
    await writeFile(join(repo, 'base.txt'), 'base'); await git(repo, ['add', '.']);
    await git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '--quiet', '-m', 'base']);
    const [a, b, c] = s.engines as [TaskEngine, TaskEngine, TaskEngine];
    const task = await a.submit('Write two files', { repository: repo, worker: b.key });
    await until(() => b.tasks.has(task.id)); await b.accept(task.id); await until(() => run === 1 && b.tasks.get(task.id)!.text.length > 0);
    const oldAttempt = task.attempt; await a.handoff(task.id); await until(() => a.tasks.get(task.id)!.state === 'queued');
    assert.notEqual(task.attempt, oldAttempt); assert.ok(task.checkpointPath);
    await a.offer(task.id, c.key); await until(() => c.tasks.has(task.id)); await c.accept(task.id);
    await until(() => task.state === 'done'); assert.equal(run, 2); assert.ok(task.stagedPath);
    assert.equal(await readFile(join(task.stagedPath!, 'files', 'final.txt'), 'utf8'), 'finished');
    await assert.rejects(readFile(join(repo, 'partial.txt')));
    assert.ok(!JSON.stringify(s.nets[2]!.messages.filter((x: any) => x.type === 'task.status')).includes('Write two files'));
  } finally { await s.close(); }
});
test('auto pickup is opt-in; cancellation is not success and restart never resumes a model silently', async () => {
  const s = await setup(async task => {
    await new Promise<void>((_, reject) => task.signal!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
    return { text: '', completed: true, stopReason: 'end_turn' };
  }, true);
  try {
    const [a, b] = s.engines as [TaskEngine, TaskEngine, TaskEngine];
    const task = await a.submit('wait', { worker: b.key }); await until(() => s.calls() === 1); await a.cancel(task.id);
    await until(() => b.tasks.get(task.id)!.state === 'cancelled'); assert.equal(task.state, 'cancelled');
    await a.stop();
    const restored = new TaskEngine(s.nets[0]!, s.stores[0]!, a.harness); await restored.start();
    assert.equal(restored.tasks.get(task.id)!.state, 'cancelled'); assert.equal(s.calls(), 1); await restored.stop();
  } finally { await s.close(); }
});

test('selection prefers fresh disclosed capacity, while unknown is distinct from zero', async () => {
  const s = await setup(async () => ({ text: '', completed: true, stopReason: 'end_turn' }));
  try {
    const [a, b, c] = s.engines as [TaskEngine, TaskEngine, TaskEngine];
    const presence = { type: 'presence' as const, busy: false, auto: false, harnesses: ['custom' as const], checkedAt: new Date().toISOString() };
    a.cooks.set(b.key, { presence: { ...presence, remainingPercent: 20 }, received: Date.now() });
    a.cooks.set(c.key, { presence: { ...presence, remainingPercent: 80 }, received: Date.now() }); assert.equal(a.chooseCook(), c.key);
    a.cooks.set(c.key, { presence: { ...presence, remainingPercent: 80 }, received: Date.now() - 100_000 }); assert.equal(a.chooseCook(), b.key);
    a.cooks.set(b.key, { presence: { ...presence, remainingPercent: 0 }, received: Date.now() });
    a.cooks.set(c.key, { presence, received: Date.now() }); assert.equal(a.chooseCook(), c.key);
    a.cooks.set(c.key, { presence: { ...presence, busy: true }, received: Date.now() }); assert.equal(a.chooseCook(), null);
  } finally { await s.close(); }
});

test('an auto cook serially picks up an offered backlog without parallel harness sessions', async () => {
  let active = 0, maximum = 0;
  const s = await setup(async () => {
    active++; maximum = Math.max(maximum, active); await new Promise(resolve => setTimeout(resolve, 30)); active--;
    return { text: 'served', completed: true, stopReason: 'end_turn' };
  }, true);
  try {
    const [a, b] = s.engines as [TaskEngine, TaskEngine, TaskEngine];
    const first = await a.submit('first', { worker: b.key }), second = await a.submit('second', { worker: b.key });
    await until(() => first.state === 'done' && second.state === 'done'); assert.equal(s.calls(), 2); assert.equal(maximum, 1);
  } finally { await s.close(); }
});
