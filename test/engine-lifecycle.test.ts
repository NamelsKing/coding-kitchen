import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KitchenStore } from '../src/store.js';
import { packFiles } from '../src/files.js';
import { TaskEngine } from '../src/engine.js';
import { setup, until } from './support/engine.js';

const answer = { completed: true, text: 'answer', stopReason: 'end_turn' };
test('two processes recovering a killed owner take exclusive turns', { timeout: 30_000 }, async () => {
  const parent = join(tmpdir(), 'codex-scratch', 'coding-kitchen');
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, 'owner-'));
  const children: ChildProcess[] = [];
  const start = () => {
    const code = `
      import { KitchenStore } from ${JSON.stringify(new URL('../src/store.ts', import.meta.url).href)};
      const store = new KitchenStore(process.argv[1]);
      process.on('message', async () => {
        try { await store.open(); process.send('owner'); }
        catch (error) { process.send(error.message); }
      });
      process.send('ready');`;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code, directory], { stdio: ['ignore','ignore','inherit','ipc'] });
    children.push(child);
    return child;
  };
  const acquire = async (child: ChildProcess) => {
    const reply = once(child, 'message');
    child.send('acquire'); return (await reply)[0];
  };
  try {
    const original = start(); await once(original, 'message');
    assert.equal(await acquire(original), 'owner');
    const exited = once(original, 'exit'); original.kill('SIGKILL'); await exited;
    const contenders = [start(), start()];
    await Promise.all(contenders.map(child => once(child, 'message')));
    const results = await Promise.all(contenders.map(acquire));
    assert.deepEqual(results.sort(), ['This state directory is already open in another kitchen process', 'owner']);
  } finally {
    await Promise.all(children.filter(c => c.exitCode === null && c.signalCode === null).map(async c => { const exited = once(c, 'exit'); c.kill('SIGKILL'); await exited; }));
    await rm(directory, { recursive: true, force: true });
  }
});

test('failed and interrupted startup preserve the complete on-disk index', async () => {
  const fixture = await setup(async () => answer);
  const [chief] = fixture.engines, store = fixture.stores[0]!;
  try {
    const first = await chief!.submit('one'), second = await chief!.submit('two');
    await chief!.stop();
    const index = await readFile(join(store.root, 'recipes.json'));
    const record = join(store.root, 'recipe-' + second.id + '.json'), saved = await readFile(record);
    await writeFile(record, '{}');
    const create = () => new TaskEngine(fixture.nets[0]!, store, chief!.harness);
    const malformed = create(); await assert.rejects(malformed.start()); await malformed.stop();
    assert.deepEqual(await readFile(join(store.root, 'recipes.json')), index);
    await writeFile(record, saved);
    const original = store.read.bind(store), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    store.read = async name => { if (name === 'recipe-' + second.id + '.json') { entered.resolve(); await release.promise; } return original(name); };
    const interrupted = create(), starting = interrupted.start();
    await entered.promise;
    const stopped = interrupted.stop(); release.resolve(); await assert.rejects(starting, /closing/); await stopped;
    assert.equal(interrupted.tasks.has(first.id), false);
    assert.deepEqual(await readFile(join(store.root, 'recipes.json')), index);
  } finally { await fixture.close(); }
});

test('a closed interrupted recipe cannot be automatically reassigned', async () => {
  const fixture = await setup(async () => answer, false, () => ({ recipeStages: true, autoReassign: true }));
  try {
    const chief = fixture.engines[0]!, task = await chief.submit('close');
    task.state = 'interrupted'; task.peerOffline = true; task.awaitingReassignment = true;
    await chief.closeRecipe(task.id); await chief.setRecovery(true); await chief.checkHealth();
    assert.equal(task.state, 'interrupted'); assert.equal(task.awaitingReassignment, undefined);
  } finally { await fixture.close(); }
});

test('preparing Code reserves the final recipe slot and releases it on failure', async () => {
  const fixture = await setup(async () => answer);
  try {
    const chief = fixture.engines[0]!, store = fixture.stores[0]!;
    const first = await chief.submit('first');
    while (chief.tasks.size < 255) { const id = randomUUID(); chief.tasks.set(id, { ...first, id }); }
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), read = store.read.bind(store);
    store.read = async name => { if (name === 'projects.json') { entered.resolve(); await release.promise; throw new Error('fixture source failure'); } return read(name); };
    const preparing = chief.submit('code', { repository: fixture.root, projectId: 'fixture' });
    await entered.promise;
    await assert.rejects(chief.submit('overflow'), /history is full/);
    const incoming = randomUUID();
    await fixture.nets[1]!.send(chief.key, { type: 'task.offer', taskId: incoming, attempt: randomUUID(), kind: 'question', title: 'incoming', createdAt: new Date().toISOString(), timeoutMs: 1000 });
    await until(() => fixture.notices.some(text => text.includes('queue is full')));
    assert.equal(chief.tasks.has(incoming), false);
    release.resolve(); await assert.rejects(preparing, /fixture source failure/);
    await chief.submit('last'); assert.equal(chief.tasks.size, 256);
  } finally { await fixture.close(); }
});

test('a final ledger failure releases the cook and tiny events have bounded preview backlog', async () => {
  const output = 'x'.repeat(65536), blocked = Promise.withResolvers<void>();
  let cookStore: KitchenStore, inject = true, ledgerWritable = false;
  const fixture = await setup(async task => {
    for (const text of output) task.onEvent({ type: 'text', text });
    if (inject) {
      inject = false;
      const original = cookStore.save.bind(cookStore);
      cookStore.save = (name, data) => {
        if (name === 'worktime.json' && !ledgerWritable) return Promise.reject(new Error('fixture ledger failure'));
        return original(name, data);
      };
    }
    return { ...answer, text: output };
  });
  try {
    const chief = fixture.engines[0]!, cook = fixture.engines[1]!, network = fixture.nets[1]!;
    cookStore = fixture.stores[1]!;
    const original = network.send.bind(network);
    let previews = 0;
    network.send = async (key, message) => {
      if ((message as { type: string }).type === 'task.stream') { previews++; await blocked.promise; }
      await original(key, message);
    };
    for (let i = 0; i < 2; i++) {
      const task = await chief.submit('bounded stream', { worker: cook.key });
      await until(() => cook.tasks.has(task.id));
      if (i === 1) {
        await assert.rejects(cook.accept(task.id), /fixture ledger failure/);
        assert.equal(cook.tasks.get(task.id)?.state, 'offered');
        ledgerWritable = true;
      }
      await cook.accept(task.id);
      await until(() => task.state === 'done');
      assert.equal(task.text, output);
    }
    blocked.resolve(); await chief.checkHealth(); await cook.checkHealth();
    assert.equal(previews, 2);
    assert.ok(fixture.notices.includes('fixture ledger failure'));
  } finally { blocked.resolve(); await fixture.close(); }
});

test('reassignment after a lost handoff envelope sends only the last accepted checkpoint', async () => {
  const entered = Promise.withResolvers<void>();
  let first = true, nextFiles: string[] = [];
  const fixture = await setup(async task => {
    if (first) {
      first = false;
      await writeFile(join(task.cwd, 'unaccepted.txt'), 'partial');
      entered.resolve();
      await new Promise<void>((_, reject) => task.signal!.addEventListener('abort', () => reject(new Error('handoff')), { once: true }));
    }
    nextFiles = await readdir(task.cwd);
    return answer;
  }, false, () => ({ heartbeatMs: 60_000, heartbeatMisses: 1 }));
  try {
    const chief = fixture.engines[0]!, cook = fixture.engines[1]!, replacement = fixture.engines[2]!;
    const task = await chief.submit('continue', { kind: 'files', worker: cook.key });
    const accepted = join(fixture.root, 'accepted.tar');
    await writeFile(accepted, await packFiles(task.id, 'previous handoff', [{ path: 'accepted.txt', bytes: Buffer.from('accepted') }]));
    task.checkpointPath = accepted;
    await until(() => cook.tasks.has(task.id)); await cook.accept(task.id); await entered.promise;
    fixture.nets[1]!.dropped.add('task.checkpoint');
    await chief.handoff(task.id); await until(() => !!task.checkpointCandidatePath);
    assert.equal(task.checkpointPath, accepted);
    fixture.nets[0]!.links.delete(cook.key); fixture.nets[1]!.links.delete(chief.key);
    await chief.checkHealth(); await chief.checkHealth();
    assert.equal(task.state, 'interrupted');
    await chief.offer(task.id, replacement.key);
    await until(() => replacement.tasks.has(task.id)); await replacement.accept(task.id);
    await until(() => task.state === 'done');
    assert.deepEqual(nextFiles, ['accepted.txt']);
  } finally { await fixture.close(); }
});

test('shutdown flushes a final accounting write that failed while the cook was running', async () => {
  let now = 1000, store: KitchenStore;
  const fixture = await setup(async () => {
    now += 10_000;
    const original = store.save.bind(store);
    store.save = (name, data) => {
      if (name === 'worktime.json') { store.save = original; return Promise.reject(new Error('final charge unavailable')); }
      return original(name, data);
    };
    return answer;
  }, false, () => ({ now: () => now, dailyHours: 1 }));
  try {
    const chief = fixture.engines[0]!, cook = fixture.engines[1]!;
    store = fixture.stores[1]!;
    const task = await chief.submit('account for the last interval', { worker: cook.key });
    await until(() => cook.tasks.has(task.id)); await cook.accept(task.id);
    await until(() => fixture.notices.includes('final charge unavailable'));
    await cook.stop();
    const ledger = await store.read('worktime.json') as { days: Record<string, number> };
    assert.equal(Object.values(ledger.days).reduce((sum, elapsed) => sum + elapsed, 0), 10_000);
  } finally { await fixture.close(); }
});
