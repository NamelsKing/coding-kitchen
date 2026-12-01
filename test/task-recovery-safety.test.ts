import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { packFiles } from '../src/files.js';
import { TaskEngine } from '../src/engine.js';
import { PEER_CHUNK_BYTES } from '../src/framing.js';
import { unknownAllowance } from '../src/harness.js';
import { createInvite, Membership } from '../src/membership.js';
import { KitchenStore } from '../src/store.js';
import { git } from '../src/workspace.js';
import { BusNetwork, fixturePolicy, setup, until } from './support/engine.js';

const options = { heartbeatMs: 60_000, recipeStages: true };
const answer = { text: 'fixture answer', completed: true, stopReason: 'end_turn' };

test('an explicit offline recipient is reserved at first publication and after reconnect', async () => {
  const s = await setup(async () => answer, false, () => ({ ...options, recipeStages: false }));
  try {
    const [chief, intended, other] = s.engines as [TaskEngine, TaskEngine, TaskEngine];
    s.nets[0]!.links.delete(intended.key);
    const task = await chief.submit('Private input', { worker: intended.key });
    const record = await s.stores[0]!.read(`recipe-${task.id}.json`) as typeof task;
    assert.equal(record.worker, intended.key);
    assert.equal(task.state, 'queued');
    assert.equal(other.statuses.size, 0);
    await assert.rejects(other.claim(task.id), /not available/);
    await s.nets[2]!.send(chief.key, { type: 'task.claim', taskId: task.id, attempt: task.attempt });
    await chief.checkHealth();
    assert.ok(s.notices.some(message => message.includes('reserved')));
    assert.equal(task.worker, intended.key);
    assert.equal(other.tasks.has(task.id), false);
    s.nets[0]!.links.set(intended.key, s.nets[1]!);
    s.nets[0]!.emit('connected', { approved: true });
    await until(() => intended.tasks.has(task.id));
    assert.equal(task.state, 'offered');
  } finally { await s.close(); }
});

test('malformed inputs leave no prompt and an overdue acceptance releases the cook slot', async () => {
  let now = Date.now();
  const s = await setup(async () => answer, false, () => ({ ...options, now: () => now }));
  try {
    const [chief, cook] = s.engines as [TaskEngine, TaskEngine];
    const outgoing = s.nets[0]!;
    outgoing.dropped.add('task.payload');
    const first = await chief.submit('Withheld input', { worker: cook.key });
    const next = await chief.submit('Ready input', { worker: cook.key });
    const send = outgoing.send.bind(outgoing);
    let payloadWithheld = false;
    outgoing.send = async (key, message) => {
      await send(key, message);
      const frame = message as { type: string; taskId?: string };
      if (frame.type === 'task.payload' && frame.taskId === first.id) payloadWithheld = true;
    };
    await until(() => cook.tasks.has(first.id) && cook.tasks.has(next.id));
    await cook.accept(first.id);
    await until(() => first.state === 'cooking' && payloadWithheld);
    outgoing.dropped.delete('task.payload');
    await outgoing.send(cook.key, { type: 'task.payload', taskId: first.id, attempt: first.attempt, prompt: 'Early input', checkpoint: true, note: '' });
    await until(() => s.notices.some(message => message.includes('source/checkpoint is incomplete')));
    assert.equal(cook.tasks.get(first.id)!.prompt, undefined);
    assert.equal(s.calls(), 0);
    now += 11 * 60_000 + 1;
    await cook.checkHealth();
    assert.equal(cook.tasks.get(first.id)!.state, 'interrupted');
    await cook.accept(next.id);
    await until(() => next.state === 'done');
    assert.equal(s.calls(), 1);
  } finally { await s.close(); }
});

test('transfer deadlines permit slow progress and enforce idle and total limits', async () => {
  let now = Date.now();
  const s = await setup(async () => answer, false, () => ({ ...options, heartbeatMisses: 1_000, now: () => now }));
  try {
    const [chief, cook] = s.engines as [TaskEngine, TaskEngine];
    const task = await chief.submit('Transfer fixture', { worker: cook.key });
    await until(() => cook.tasks.has(task.id));
    task.state = 'cooking';
    const send = async (message: unknown): Promise<void> => {
      await s.nets[1]!.send(chief.key, message);
      await chief.checkHealth();
    };
    const start = async (bytes: Buffer): Promise<string> => {
      const id = randomUUID();
      await send({ type: 'transfer.start', id, taskId: task.id, attempt: task.attempt, kind: 'response', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
      return id;
    };
    const chunk = async (id: string, bytes: Buffer, index: number): Promise<void> => {
      await send({ type: 'transfer.chunk', id, index, data: bytes.subarray(index * PEER_CHUNK_BYTES, (index + 1) * PEER_CHUNK_BYTES).toString('base64') });
    };
    const bytes = Buffer.from(JSON.stringify('x'.repeat(PEER_CHUNK_BYTES)));
    const slow = await start(bytes);
    now += 20_000; await chunk(slow, bytes, 0);
    now += 20_000; await chunk(slow, bytes, 1);
    await send({ type: 'transfer.end', id: slow });
    assert.ok(task.responsePath);
    const idle = await start(bytes);
    now += 30_001; await chunk(idle, bytes, 0);
    const large = Buffer.alloc(PEER_CHUNK_BYTES * 16);
    const overTotal = await start(large);
    for (let i = 0; i < 15; i++) { now += 20_000; await chunk(overTotal, large, i); }
    assert.equal(s.notices.filter(message => message === 'Private transfer expired').length, 2);
  } finally { await s.close(); }
});

test('simultaneous input sends can wait for the other engine to consume transfer frames', async () => {
  const s = await setup(async () => answer, false, () => options);
  try {
    const repository = join(s.root, 'duplex-source');
    await mkdir(repository); await git(repository, ['init', '--quiet']);
    await writeFile(join(repository, 'fixture.txt'), 'fixture content');
    await git(repository, ['add', '.']);
    await git(repository, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '--quiet', '-m', 'base']);
    const engines = [s.engines[0]!, s.engines[1]!];
    let entered = 0;
    const pending = new Set<string>();
    for (const index of engines.keys()) {
      const network = s.nets[index]!, other = engines[1 - index]!;
      const send = network.send.bind(network);
      network.send = async (key, value) => {
        const frame = value as { type: string; id: string; kind?: string };
        if (key === other.key && frame.type === 'transfer.start' && frame.kind === 'source') {
          pending.add(frame.id); entered++;
          await until(() => entered === 2, 1_500);
        }
        if (frame.type === 'transfer.chunk' && pending.delete(frame.id)) {
          const receiver = other as unknown as { transfers: ReadonlyMap<string, unknown> };
          await until(() => receiver.transfers.has(frame.id), 1_500);
        }
        await send(key, value);
      };
    }
    const tasks = await Promise.all(engines.map((engine, index) => engine.submit('Review fixture', { repository, projectId: 'fixture', worker: engines[1 - index]!.key })));
    await until(() => engines.every((engine, index) => engine.tasks.has(tasks[1 - index]!.id)));
    await Promise.all(engines.map((engine, index) => engine.accept(tasks[1 - index]!.id)));
    await until(() => tasks.every(task => task.state === 'done'), 5_000);
    assert.equal(entered, 2);
    assert.equal(s.notices.length, 0, s.notices.join('\n'));
  } finally { await s.close(); }
});

test('accepted inputs queue behind four active sends and start in arrival order', async () => {
  const parent = join(tmpdir(), 'codex-scratch', 'coding-kitchen');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'kitchen-outbox-'));
  const stores = Array.from({ length: 7 }, (_, i) => new KitchenStore(join(root, String(i))));
  await Promise.all(stores.map(store => store.open()));
  const founder = stores[0]!.identity, invite = createInvite(founder, 'Outbox test', 'Chief'), membership = new Membership(invite);
  for (const store of stores.slice(1)) {
    const proposal = membership.propose(founder, { type: 'admit', member: { key: store.identity.key, name: 'Cook' } });
    membership.commit(membership.certify(proposal, [await membership.vote(founder, proposal, true, async () => {})]));
  }
  const [network, ...cookNets] = stores.map(store => new BusNetwork(store.identity, new Membership(invite, membership.history))) as [BusNetwork, ...BusNetwork[]];
  for (const cook of cookNets) { network.links.set(cook.identity.key, cook); cook.links.set(founder.key, network); }
  const harness = { id: 'custom' as const, async allowance() { return unknownAllowance(); }, async run() { return answer; } };
  const [chief, ...cooks] = [network, ...cookNets].map((net, index) => new TaskEngine(net, stores[index]!, harness, {
    ...options, projectPolicy: fixturePolicy([founder.key]),
  })) as [TaskEngine, ...TaskEngine[]];
  const started: string[] = [], blocked = new Map<string, () => void>(), send = network.send.bind(network);
  network.send = async (key, value) => {
    if ((value as { type: string }).type === 'task.payload') {
      started.push(key);
      if (started.length <= 4) await new Promise<void>(resolve => blocked.set(key, resolve));
    }
    await send(key, value);
  };
  try {
    await Promise.all([chief, ...cooks].map(engine => engine.start()));
    const tasks = [];
    for (const cook of cooks) {
      const task = await chief.submit('Input with its own recipient', { worker: cook.key });
      tasks.push(task);
      await until(() => cook.tasks.has(task.id));
      await cook.accept(task.id);
      await until(() => task.state === 'cooking');
    }
    await until(() => blocked.size === 4);
    assert.deepEqual(started, cooks.slice(0, 4).map(cook => cook.key));
    for (let i = 0; i < 4; i++) await chief.checkHealth();
    assert(tasks.every(task => task.state === 'cooking'));
    assert.equal(started.length, 4);
    blocked.get(cooks[0]!.key)!();
    await until(() => started.length === 6);
    assert.deepEqual(started.slice(4), cooks.slice(4).map(cook => cook.key));
    for (const release of blocked.values()) release();
    await until(() => tasks.every(task => task.state === 'done'));
  } finally {
    for (const release of blocked.values()) release();
    await Promise.all([chief, ...cooks].map(engine => engine.stop()));
    await Promise.all(stores.map(store => store.close()));
    await rm(root, { recursive: true, force: true });
  }
});

test('a retried checkpoint uses one archive and commits the new attempt before acknowledgement', async () => {
  const s = await setup(async task => {
    await writeFile(join(task.cwd, 'partial.txt'), 'checkpoint');
    await new Promise<void>((_, reject) => {
      if (task.signal!.aborted) reject(new Error('cancelled'));
      else task.signal!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
    });
    return answer;
  }, false, () => options);
  try {
    let chief = s.engines[0]!;
    const cook = s.engines[1]!, outgoing = s.nets[1]!;
    const task = await chief.submit('Leave a checkpoint', { kind: 'files', worker: cook.key });
    await until(() => cook.tasks.has(task.id));
    await cook.accept(task.id); await until(() => s.calls() === 1);
    outgoing.dropped.add('task.checkpoint');
    const firstAttempt = task.attempt;
    await chief.handoff(task.id); await until(() => !!task.checkpointCandidatePath);
    assert.equal(task.checkpointPath, undefined);
    const oldPath = task.checkpointCandidatePath!;
    const sentCheckpoints = (): number => s.nets[0]!.messages.filter(frame => (frame as { kind?: string }).kind === 'checkpoint').length;
    await cook.checkHealth(); await until(() => sentCheckpoints() >= 2);
    await chief.checkHealth();
    assert.equal(task.checkpointCandidatePath, oldPath);
    assert.equal(task.checkpointPath, undefined);
    assert.equal((await readdir(dirname(oldPath))).filter(name => name.includes('checkpoint')).length, 1);
    const chiefNetwork = s.nets[0]!, originalSend = chiefNetwork.send.bind(chiefNetwork);
    let receiptRecorded = false;
    chiefNetwork.send = async (key, value) => {
      const frame = value as { type: string; attempt?: string };
      if (frame.type === 'task.delivery.ack' && frame.attempt === firstAttempt && !receiptRecorded) {
        const durable = await s.stores[0]!.read(`recipe-${task.id}.json`) as typeof task;
        assert.equal(durable.state, 'queued');
        assert.notEqual(durable.attempt, firstAttempt);
        assert.equal(durable.receipts!.length, 1);
        receiptRecorded = true;
        return;
      }
      await originalSend(key, value);
    };
    outgoing.dropped.delete('task.checkpoint');
    await cook.checkHealth(); await until(() => receiptRecorded);
    const newAttempt = task.attempt;
    await chief.stop();
    chief = new TaskEngine(chiefNetwork, s.stores[0]!, chief.harness, { ...options, projectPolicy: chief.projectPolicy }); s.engines[0] = chief;
    await chief.start();
    await cook.checkHealth(); await until(() => cook.tasks.get(task.id)!.delivery?.acknowledged === true);
    assert.equal(chief.tasks.get(task.id)!.attempt, newAttempt);
    assert.equal(chief.tasks.get(task.id)!.checkpointPath, oldPath);
  } finally { await s.close(); }
});

test('startup completes a persisted checkpoint receipt from before the attempt advanced', async () => {
  const s = await setup(async () => answer, false, () => options);
  try {
    let chief = s.engines[0]!;
    const cook = s.engines[1]!, store = s.stores[0]!, network = s.nets[0]!;
    const task = await chief.submit('Keep the older checkpoint', { kind: 'files', worker: cook.key });
    await until(() => cook.tasks.has(task.id));
    await chief.stop();
    const firstAttempt = task.attempt;
    const checkpointPath = join(store.root, 'recipes', task.id, firstAttempt, `checkpoint-${randomUUID()}.bin`);
    await mkdir(dirname(checkpointPath), { recursive: true, mode: 0o700 });
    await writeFile(checkpointPath, await packFiles(task.id, 'saved checkpoint', [{ path: 'partial.txt', bytes: Buffer.from('checkpoint') }]));
    const receipt = { worker: cook.key, attempt: firstAttempt, digest: createHash('sha256').update('checkpoint receipt fixture').digest('hex') };
    await store.save(`recipe-${task.id}.json`, { ...task, state: 'interrupted', checkpointPath, receipts: [receipt], note: 'Resume from the saved checkpoint.' });
    await store.save('recipes.json', { version: 1, recipes: [{ id: task.id, title: task.title, state: 'interrupted', createdAt: task.createdAt }] });
    chief = new TaskEngine(network, store, chief.harness, { ...options, projectPolicy: chief.projectPolicy }); s.engines[0] = chief;
    await chief.start();
    const recovered = chief.tasks.get(task.id)!;
    assert.equal(recovered.state, 'queued');
    assert.equal(recovered.worker, undefined);
    assert.notEqual(recovered.attempt, firstAttempt);
    assert.equal(recovered.checkpointPath, checkpointPath);
    assert.deepEqual(recovered.receipts, [receipt]);
    await s.nets[1]!.send(chief.key, { type: 'task.delivery.offer', taskId: task.id, attempt: firstAttempt, digest: receipt.digest });
    await chief.checkHealth();
    assert(s.nets[1]!.messages.some(frame => {
      const message = frame as { type: string; attempt?: string; digest?: string };
      return message.type === 'task.delivery.ack' && message.attempt === firstAttempt && message.digest === receipt.digest;
    }));
    assert.equal(s.calls(), 0);
  } finally { await s.close(); }
});

test('restarting a requester continues monitoring its offered and cooking attempts', async () => {
  const s = await setup(async () => answer, false, () => ({ ...options, autoReassign: true }));
  try {
    let chief = s.engines[0]!;
    const cook = s.engines[1]!, alternate = s.engines[2]!;
    const offered = await chief.submit('Outstanding offer', { worker: cook.key });
    const cooking = await chief.submit('Accepted offer', { worker: cook.key });
    s.nets[0]!.dropped.add('task.payload');
    await until(() => cook.tasks.has(cooking.id));
    await cook.accept(cooking.id); await until(() => cooking.state === 'cooking');
    s.nets[0]!.links.delete(cook.key); s.nets[1]!.links.delete(chief.key);
    await chief.stop();
    chief = new TaskEngine(s.nets[0]!, s.stores[0]!, chief.harness, { ...options, autoReassign: true, projectPolicy: chief.projectPolicy }); s.engines[0] = chief;
    await chief.start();
    await alternate.announce(); await until(() => chief.cooks.has(alternate.key));
    for (let i = 0; i < 4; i++) await chief.checkHealth();
    await until(() => alternate.tasks.has(offered.id) && alternate.tasks.has(cooking.id));
    assert.notEqual(chief.tasks.get(cooking.id)!.attempt, cooking.attempt);
    assert.notEqual(chief.tasks.get(offered.id)!.attempt, offered.attempt);
    assert.equal(s.calls(), 0);
  } finally { await s.close(); }
});

test('a repeated recipe closure and regular health pass perform no recipe writes', async () => {
  const s = await setup(async () => answer, false, () => options);
  try {
    const [chief, cook] = s.engines as [TaskEngine, TaskEngine];
    const task = await chief.submit('Close the offer', { worker: cook.key });
    await until(() => cook.tasks.has(task.id));
    await chief.cancel(task.id); await until(() => !cook.tasks.has(task.id));
    await chief.closeRecipe(task.id);
    await cook.checkHealth(); assert.equal(cook.tasks.has(task.id), false);
    await cook.checkHealth();
    const store = s.stores[1]!, save = store.save.bind(store), writes: string[] = [];
    store.save = (name, data) => { writes.push(name); return save(name, data); };
    await chief.checkHealth(); await cook.checkHealth();
    assert.deepEqual(writes.filter(name => name.startsWith('recipe')), []);
  } finally { await s.close(); }
});
