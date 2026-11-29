import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { KitchenStore } from '../../src/store.js';
import { TaskEngine } from '../../src/engine.js';
import { unknownAllowance, type Harness } from '../../src/harness.js';
import { git } from '../../src/workspace.js';
import createTestnet from '@hyperswarm/testnet';
import { KitchenNetwork } from '../../src/network.js';
import { createInvite, Membership } from '../../src/membership.js';
import { newIdentity } from '../../src/identity.js';
import { fixturePolicy, until } from '../support/engine.js';

function deadline<T>(promise: Promise<T>, ms = 15_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Local flow test timed out')), ms);
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

async function peers(largeHistory = false) {
  const testnet = await createTestnet(3, { host: '127.0.0.1' });
  const a = newIdentity(), b = newIdentity(), spare = newIdentity();
  const invite = createInvite(a, 'Flow test', 'A'), roster = new Membership(invite);
  const commit = async (action: Parameters<Membership['propose']>[1]) => {
    const proposal = roster.propose(a, action);
    roster.commit(roster.certify(proposal, [await roster.vote(a, proposal, true, async () => {})]));
  };
  if (largeHistory) while (Buffer.byteLength(JSON.stringify(roster.history)) < 600_000) {
    await commit({ type: 'admit', member: { key: spare.key, name: 'Temporary' } }); await commit({ type: 'remove', key: spare.key });
  }
  await commit({ type: 'admit', member: { key: b.key, name: 'B' } });
  const nodes = [a, b].map(identity => new KitchenNetwork(identity, new Membership(invite, roster.history), { dht: testnet.createNode({ firewalled: false }) }));
  const connected = Promise.all(nodes.map((node, i) => new Promise<void>(resolve => node.on('connected', () => { if (node.isConnected(nodes[1 - i]!.identity.key)) resolve(); }))));
  await Promise.all(nodes.map(node => node.start())); await deadline(connected);
  return { a: nodes[0]!, b: nodes[1]!, async close() { await Promise.all(nodes.map(node => node.stop())); await testnet.destroy(); } };
}

test('slow application processing pauses the wire and preserves ordered large transfers', { timeout: 30_000 }, async () => {
  const p = await peers();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const channel = (p.b as any).connections.get(p.a.identity.key).channel;
    const pause = channel.pause.bind(channel), resume = channel.resume.bind(channel);
    let paused!: () => void, started!: () => void, resumed = 0;
    const wasPaused = new Promise<void>(resolve => { paused = resolve; }), first = new Promise<void>(resolve => { started = resolve; });
    channel.pause = () => { pause(); paused(); }; channel.resume = () => { resumed++; resume(); };
    const received: number[] = [];
    let complete!: () => void; const delivered = new Promise<void>(resolve => { complete = resolve; });
    p.b.on('private', async ({ message }) => { received.push(message.sequence); if (received.length === 1) { started(); await gate; } if (received.length === 48) complete(); });
    let onceCount = 0; p.b.once('private', () => { onceCount++; });
    const sends = (async () => { for (let i = 0; i < 48; i++) await p.a.send(p.b.identity.key, { type: 'task.stream', sequence: i, text: 'x'.repeat(32_000) }); })();
    await deadline(first); await deadline(wasPaused); assert.equal(received.length, 1);
    release(); await deadline(Promise.all([sends, delivered]));
    assert.deepEqual(received, Array.from({ length: 48 }, (_, i) => i)); assert.ok(resumed > 0); assert.equal(onceCount, 1);
    assert.ok(p.a.isConnected(p.b.identity.key));
  } finally { release(); await p.close(); }
});

test('large simultaneous membership exchange completes without blocking both readers', { timeout: 30_000 }, async () => {
  const p = await peers(true);
  try {
    const got = deadline(once(p.b, 'private'));
    await p.a.send(p.b.identity.key, { type: 'task.stream', text: 'after membership' }); await got;
    const back = deadline(once(p.a, 'private'));
    await p.b.send(p.a.identity.key, { type: 'task.stream', text: 'reply' }); await back;
    await until(() => [p.a, p.b].every(node => [...(node as any).connections.values()].every((peer: any) => !peer.sendingHistory && !peer.incomingHistory)), 15_000);
    assert.equal(p.a.membership.state.lastDecision, p.b.membership.state.lastDecision);
    assert.equal(p.a.membership.history.length, p.b.membership.history.length);
  } finally { await p.close(); }
});

test('network stop drains an active consumer and cancels queued callbacks', { timeout: 30_000 }, async () => {
  const p = await peers(); let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    let entered!: () => void; const active = new Promise<void>(resolve => { entered = resolve; }); let calls = 0;
    p.b.on('private', async () => { calls++; entered(); await gate; });
    await p.a.send(p.b.identity.key, { type: 'task.stream', text: 'first' }); await deadline(active);
    await p.a.send(p.b.identity.key, { type: 'task.stream', text: 'queued' });
    const stopping = p.b.stop(); let done = false; void stopping.then(() => { done = true; });
    await Promise.resolve(); assert.equal(done, false);
    release(); await deadline(stopping); assert.equal(calls, 1);
  } finally { release(); await p.close(); }
});

test('membership rejects empty and undersized logical chunks without changing the roster', { timeout: 30_000 }, async () => {
  for (const data of ['', Buffer.from('x').toString('base64')]) {
    const p = await peers();
    try {
      await until(() => [...(p.b as any).connections.values()].every((peer: any) => !peer.incomingHistory && !peer.sendingHistory));
      const before = p.b.membership.state.lastDecision;
      const rejected = deadline(once(p.b, 'warning'));
      const channel = (p.a as any).connections.get(p.b.identity.key).channel;
      await channel.send({ type: 'membership.start', size: 20_000, hash: createHash('sha256').update('fixture').digest('hex') });
      await channel.send({ type: 'membership.chunk', index: 0, data });
      const [error] = await rejected;
      assert.match(error.message, /Invalid membership history data/);
      assert.equal(p.b.membership.state.lastDecision, before);
    } finally { await p.close(); }
  }
});

test('simultaneous large code tasks can send and receive without consumer deadlock', { timeout: 30_000 }, async () => {
  const p = await peers();
  const parent = join(tmpdir(), 'codex-scratch', 'coding-kitchen'); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'duplex-'));
  const stores = [0, 1].map(i => new KitchenStore(join(root, String(i))));
  await Promise.all(stores.map(store => store.open()));
  const harness: Harness = { id: 'custom', async allowance() { return unknownAllowance(); }, async run(task) {
    await writeFile(join(task.cwd, 'answer.txt'), 'verified'); return { text: 'Done', completed: true, stopReason: 'end_turn' };
  } };
  const engines = [p.a, p.b].map((network, i) => new TaskEngine(network, stores[i]!, harness, { projectPolicy: fixturePolicy([p.a.identity.key, p.b.identity.key]), heartbeatMs: 60_000 }));
  const notices: string[] = []; engines.forEach(engine => engine.on('notice', note => notices.push(note)));
  try {
    await Promise.all(engines.map(engine => engine.start()));
    const repo = join(root, 'source'); await mkdir(repo); await git(repo, ['init', '--quiet']);
    for (let i = 0; i < 4; i++) await writeFile(join(repo, `large-${i}.bin`), Buffer.alloc(3 * 1024 * 1024, 7));
    await git(repo, ['add', '.']);
    await git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '--quiet', '-m', 'base']);
    const tasks = await Promise.all(engines.map((engine, i) => engine.submit('Add answer', { repository: repo, projectId: 'fixture', worker: engines[1 - i]!.key })));
    await until(() => engines.every((engine, i) => engine.tasks.has(tasks[1 - i]!.id)));
    await Promise.all(engines.map((engine, i) => engine.accept(tasks[1 - i]!.id)));
    await until(() => tasks.every(task => task.state === 'done'), 15_000);
    assert.deepEqual(tasks.map(task => task.text), ['Done', 'Done']);
    assert.equal(notices.length, 0, notices.join('\n'));
  } finally { await Promise.all(engines.map(engine => engine.stop())); await p.close(); await Promise.all(stores.map(store => store.close())); await rm(root, { recursive: true, force: true }); }
});
