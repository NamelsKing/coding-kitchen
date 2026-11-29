import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { commandHandler } from '../src/commands.js';
import { TaskEngine } from '../src/engine.js';
import type { KitchenSession } from '../src/session.js';
import { KitchenStore } from '../src/store.js';
import { PermissionGate } from '../src/ui.js';
import { sessionView } from '../src/view.js';
import { initialNavigation, navigate } from '../src/navigation.js';
import { git } from '../src/workspace.js';
import { setup, until } from './support/engine.js';

const answer = { completed: true, text: 'answer', stopReason: 'end_turn' };
test('shutdown drains accepted Code preparation and slash commands before releasing ownership', async () => {
  const fixture = await setup(async () => answer);
  const chief = fixture.engines[0]!, store = fixture.stores[0]!;
  const release = Promise.withResolvers<void>(), read = store.read.bind(store);
  const nextOwner = new KitchenStore(store.root);
  try {
    let preparing = 0;
    store.read = async name => {
      if (name === 'projects.json') { preparing++; await release.promise; throw new Error('fixture source unavailable'); }
      return read(name);
    };
    const handler = commandHandler({ store, engine: chief } as KitchenSession, new PermissionGate(), () => {});
    const submit = chief.submit('code', { repository: fixture.root, projectId: 'fixture' });
    const sync = handler('/sync fixture');
    const completed = Promise.all([assert.rejects(submit, /fixture source/), assert.rejects(sync, /fixture source/)]);
    const nested = store.operation(async () => {
      await release.promise;
      await store.operation(() => store.save('nested.json', { completed: true }));
    });
    await until(() => preparing === 2);
    let stopped = false; const stopping = chief.stop().then(() => { stopped = true; });
    await assert.rejects(chief.submit('late'), /closing/);
    const closing = store.close();
    await assert.rejects(handler('/help'), /closing/);
    await assert.rejects(store.save('late.json', {}), /closing/);
    await assert.rejects(nextOwner.open(), /already open/);
    assert.equal(stopped, false);
    release.resolve(); await Promise.all([completed, nested, stopping, closing]);
    await nextOwner.open(); assert.deepEqual(await nextOwner.read('nested.json'), { completed: true });
    assert.equal(chief.tasks.size, 0);
  } finally { release.resolve(); await nextOwner.close(); await fixture.close(); }
});

test('follow-up storage failures preserve the completed stage and its current recipe reference', async () => {
  const fixture = await setup(async () => answer, false, () => ({ recipeStages: true }));
  const chief = fixture.engines[0]!, cook = fixture.engines[1]!, store = fixture.stores[0]!;
  try {
    const repo = join(fixture.root, 'source'); await mkdir(repo);
    await git(repo, ['init', '--quiet']); await writeFile(join(repo, 'input'), 'original');
    await git(repo, ['add', '.']); await git(repo, ['-c','user.name=Test','-c','user.email=test@localhost','commit','--quiet','-m','initial']);
    const task = await chief.submit('use the snapshot', { repository: repo, projectId: 'fixture', worker: cook.key });
    await until(() => cook.tasks.has(task.id)); await cook.accept(task.id);
    await until(() => task.application?.state === 'applied' && cook.tasks.get(task.id)?.delivery?.acknowledged === true);
    const before = structuredClone(task), save = store.save.bind(store);
    const folder = join(store.root, 'recipes', task.id), entries = (await readdir(folder)).sort();
    const record = 'recipe-' + task.id + '.json';
    for (const name of ['recipe-' + task.id + '-stage-1.json', 'recipes.json', record]) {
      store.save = (path, value) => path === name ? Promise.reject(new Error('fixture storage failure')) : save(path, value);
      await assert.rejects(chief.followup(task.id, 'next'), /storage failure/);
      store.save = save;
      const index = await store.read('recipes.json') as { recipes: { id: string; state: string }[] };
      assert.equal(index.recipes.find(item => item.id === task.id)?.state, 'done');
      await chief.checkHealth();
      assert.deepEqual(task, before);
      assert.deepEqual(await store.read(record), before);
      assert.equal(cook.tasks.get(task.id)?.stage, 1);
      assert.deepEqual((await readdir(folder)).sort(), entries);
    }
    assert.equal(await chief.followup(task.id, 'retry'), task);
    await until(() => cook.tasks.get(task.id)?.stage === 2);
    assert.equal(task.stage, 2);
  } finally { await fixture.close(); }
});

test('cancelled unaccepted offers free durable capacity and retained work leaves room for another requester', async () => {
  const fixture = await setup(async () => answer);
  try {
    const chief = fixture.engines[0]!, cook = fixture.engines[1]!, other = fixture.engines[2]!, store = fixture.stores[1]!;
    for (let i = 0; i < 36; i++) {
      const task = await chief.submit('offer', { worker: cook.key });
      await until(() => cook.tasks.has(task.id)); await chief.cancel(task.id);
      await until(() => !cook.tasks.has(task.id)); await cook.checkHealth();
      assert.equal(await store.read('recipe-' + task.id + '.json'), null);
    }
    const retained = await chief.submit('retain delivery', { worker: cook.key });
    fixture.nets[0]!.dropped.add('task.delivery.ack');
    await until(() => cook.tasks.has(retained.id)); await cook.accept(retained.id);
    await until(() => retained.state === 'done');
    for (let i = 1; i < 32; i++) {
      const task = await chief.submit('decline this offer', { worker: cook.key });
      await until(() => cook.tasks.has(task.id)); await cook.decline(task.id);
    }
    const refused = await chief.submit('over quota', { worker: cook.key });
    await until(() => fixture.notices.some(text => text.includes('queue is full')));
    await until(() => refused.state === 'declined');
    assert.equal(cook.tasks.has(refused.id), false);
    assert.equal(cook.tasks.get(retained.id)?.delivery?.acknowledged, false);
    const legitimate = await other.submit('another requester', { worker: cook.key });
    await until(() => cook.tasks.has(legitimate.id));
    assert.ok(await cook.submit('my own recipe'));
  } finally { await fixture.close(); }
});

test('queued statuses retain sender fairness, expire and disappear on completion or disconnect', async () => {
  let now = 0;
  const fixture = await setup(async () => answer, false, () => ({ now: () => now }));
  const chief = fixture.engines[0]!, cook = fixture.engines[1]!, other = fixture.engines[2]!, network = fixture.nets[1]!;
  try {
    const status = (requester: string, taskId = randomUUID(), state = 'queued') => {
      network.emit('control', { from: requester, message: { type: 'task.status', taskId, attempt: randomUUID(), requester, createdAt: new Date().toISOString(), state } });
      return taskId;
    };
    const independent = status(other.key);
    let newest;
    for (let i = 0; i < 1100; i++) newest = status(chief.key);
    const independentKey = `${independent}@${other.key}`, newestKey = `${newest}@${chief.key}`;
    assert.equal(cook.statuses.size, 65); assert.ok(cook.statuses.has(independentKey)); assert.ok(cook.statuses.has(newestKey));
    status(chief.key, independent, 'done'); assert.ok(cook.statuses.has(independentKey));
    status(chief.key, newest, 'done'); assert.ok(!cook.statuses.has(newestKey));
    network.emit('disconnected', chief.key); assert.deepEqual([...cook.statuses.keys()], [independentKey]);
    now += 5 * 60_000 + 1; await cook.checkHealth(); assert.equal(cook.statuses.size, 0);
  } finally { await fixture.close(); }
});

test('reserved statuses never consume discovery slots and colliding requester IDs remain independently claimable', async () => {
  const fixture = await setup(async () => answer);
  const chief = fixture.engines[0]!, cook = fixture.engines[1]!, other = fixture.engines[2]!, network = fixture.nets[1]!;
  const session = { store: fixture.stores[1], engine: cook, network, membership: network.membership, settings: { name: 'Cook' }, joining: new Map(), proposals: new Map() } as KitchenSession;
  const announce = (requester: string, id: string, worker?: string) => {
    const attempt = randomUUID();
    network.emit('control', { from: requester, message: { type: 'task.status', requester, taskId: id, attempt, state: 'queued', createdAt: new Date().toISOString(), worker } });
    return attempt;
  };
  try {
    const keep = randomUUID(), ownAttempt = announce(chief.key, keep, cook.key);
    for (let i = 0; i < 128; i++) announce(chief.key, randomUUID(), other.key);
    assert.equal(cook.statuses.size, 1);
    await cook.claim(keep);
    assert.deepEqual(fixture.nets[0]!.messages.at(-1), { type: 'task.claim', taskId: keep, attempt: ownAttempt });
    announce(chief.key, keep, other.key); assert.equal(cook.statuses.size, 0);
    for (const order of [[chief.key, other.key], [other.key, chief.key]]) {
      const id = randomUUID(), attempts = new Map(order.map(key => [key, announce(key, id)]));
      await assert.rejects(cook.claim(id), /ambiguous/);
      const view = sessionView(session), command = commandHandler(session, new PermissionGate(), () => {});
      const rows = view.recipes.filter(task => task.state === 'available');
      assert.deepEqual(rows.map(task => task.id), order.map(key => `${id}@${key}`));
      for (const [index, key] of order.entries()) {
        const nav = initialNavigation(); nav.panel = 'incoming'; nav.rows.incoming = index;
        const selected = navigate(nav, { name: 'c' }, view);
        assert.equal(selected.selected, rows[index]!.id);
        await command(selected.command!);
        const recipient = fixture.nets.find(net => net.identity.key === key)!;
        assert.deepEqual(recipient.messages.at(-1), { type: 'task.claim', taskId: id, attempt: attempts.get(key) });
      }
      network.emit('disconnected', order[0]); await cook.claim(id);
      network.emit('disconnected', order[1]); assert.equal(cook.statuses.size, 0);
    }
  } finally { await fixture.close(); }
});
