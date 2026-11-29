import test from 'node:test';
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { FrameChannel, encodeFrame, MAX_SEND_QUEUE_MESSAGES } from '../src/framing.js';
import { setup, until } from './support/engine.js';
import { KitchenSession } from '../src/session.js';
import { KitchenNetwork } from '../src/network.js';
import { newIdentity } from '../src/identity.js';
import { Membership } from '../src/membership.js';
import { KitchenStore } from '../src/store.js';
import { join } from 'node:path';
import { createInvite } from '../src/membership.js';

class BlockedSocket extends Duplex {
  writes: Buffer[] = [];
  release?: (error?: Error | null) => void;
  constructor() { super({ writableHighWaterMark: 1 }); }
  _read(): void {}
  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void { this.writes.push(chunk); this.release = callback; this.emit('write-start'); }
}

test('private transfers discard empty and undersized logical chunks before buffering', async () => {
  const s = await setup(async () => { throw new Error('Must not launch'); });
  try {
    const chief = s.engines[0]!, cook = s.engines[1]!;
    const task = await chief.submit('Transfer fixture', { worker: cook.key });
    await until(() => cook.tasks.has(task.id));
    task.state = 'cooking';
    for (const data of ['', Buffer.from('x').toString('base64')]) {
      const id = randomUUID();
      await s.nets[1]!.send(chief.key, { type: 'transfer.start', taskId: task.id, attempt: task.attempt, id, kind: 'response', size: 20_000,
        sha256: createHash('sha256').update('fixture').digest('hex') });
      await chief.checkHealth();
      assert.ok((chief as any).transfers.has(id));
      await s.nets[1]!.send(chief.key, { type: 'transfer.chunk', id, index: 0, data });
      await chief.checkHealth();
      assert.equal((chief as any).transfers.has(id), false);
      assert.equal(task.responsePath, undefined);
    }
    assert.equal(s.notices.filter(note => note.includes('Invalid private transfer chunk')).length, 2);
    assert.equal(s.calls(), 0);
  } finally { await s.close(); }
});

test('outbound message and byte budgets reject overload and settle queued writes', async () => {
  for (const large of [false, true]) {
    const socket = new BlockedSocket(), channel = new FrameChannel(socket);
    const pending = [channel.send({ type: 'first' })]; await Promise.resolve();
    const message = { type: 'data', value: large ? 'x'.repeat(250_000) : 'x' };
    for (let i = 0; i < (large ? 12 : MAX_SEND_QUEUE_MESSAGES + 2); i++) pending.push(channel.send(message));
    const results = await Promise.allSettled(pending);
    assert.ok(results.every(result => result.status === 'rejected'));
    assert.ok(results.some(result => result.status === 'rejected' && /queue limit/.test(result.reason.message)));
    assert.equal(socket.writes.length, 1);
    await assert.rejects(channel.send({ type: 'after-close' }), /disconnected/);
  }
});

test('blocked writes resume in order; closing during a read stops the rest of that batch', async () => {
  const socket = new BlockedSocket(), channel = new FrameChannel(socket);
  const first = channel.send({ sequence: 1 }), second = channel.send({ sequence: 2 });
  await Promise.resolve(); assert.equal(socket.writes.length, 1);
  const nextWrite = once(socket, 'write-start'); socket.release!(); await first; await nextWrite; assert.equal(socket.writes.length, 2);
  socket.release!(); await second;
  const messages: unknown[] = [];
  channel.on('message', message => { messages.push(message); channel.close(); });
  socket.emit('data', Buffer.concat([encodeFrame({ sequence: 1 }), encodeFrame({ sequence: 2 })]));
  assert.deepEqual(messages, [{ sequence: 1 }]);
});

test('concurrent health/allowance refreshes coalesce and engine stop is idempotent', async () => {
  const s = await setup(async () => ({ text: '', completed: true, stopReason: 'end_turn' }));
  try {
    const engine = s.engines[0]!;
    let finish!: () => void, reads = 0;
    engine.harness = { ...engine.harness, async allowance() { reads++; await new Promise<void>(resolve => { finish = resolve; }); return { source: 'unknown', observedAt: new Date().toISOString(), windows: [], note: 'fixture' }; } };
    const a = engine.refreshAllowance(), b = engine.refreshAllowance(); assert.equal(a, b); assert.equal(reads, 1); finish(); await a;
    const h1 = engine.checkHealth(), h2 = engine.checkHealth(); assert.equal(h1, h2); await h1;
    const p1 = engine.stop(), p2 = engine.stop(); assert.equal(p1, p2); await p1;
  } finally { await s.close(); }
});

test('session stop waits for startup and closes storage once without late engine start', async () => {
  const s = await setup(async () => ({ text: '', completed: true, stopReason: 'end_turn' }));
  try {
    const store = new KitchenStore(join(s.root, 'session')); await store.open();
    const invite = createInvite(store.identity, 'Lifecycle', 'Owner');
    const session = new KitchenSession(store, { version: 1, name: 'Owner', harness: 'codex', auto: false, discloseAllowance: false,
      invite, history: [], ballots: {}, frozen: false }, s.engines[0]!.harness, { network: { bootstrap: [] } });
    let release!: () => void, entered!: () => void, started = 0;
    const gate = new Promise<void>(resolve => { release = resolve; }), reading = new Promise<void>(resolve => { entered = resolve; });
    const read = store.read.bind(store), close = store.close.bind(store); let closes = 0;
    store.read = async name => { if (name === 'proposals.json') { entered(); await gate; } return read(name); };
    store.close = async () => { closes++; await close(); };
    session.engine.start = async () => { started++; };
    const starting = session.start(); const rejected = assert.rejects(starting, /closing/); await reading;
    const stopped = session.stop(); assert.equal(stopped, session.stop());
    let finished = false; void stopped.then(() => { finished = true; });
    await Promise.resolve(); assert.equal(finished, false);
    release(); await rejected; await stopped; assert.equal(started, 0); assert.equal(closes, 1);
    await assert.rejects(session.start(), /closing/);
    store.read = read; store.close = close;
  } finally { await s.close(); }
});

test('stalled listening and discovery do not block local startup or repeated stop', async () => {
  const identity = newIdentity(), membership = new Membership(createInvite(identity, 'Offline', 'Owner'));
  const network = new KitchenNetwork(identity, membership, { bootstrap: [] });
  await (network as any).swarm.destroy({ force: true });
  let clears = 0, destroys = 0, joins = 0;
  (network as any).swarm = {
    listen: () => new Promise<void>(() => {}),
    join: () => { joins++; return { flushed: () => new Promise<void>(() => {}) }; },
    async clear() { clears++; }, async destroy() { destroys++; },
  };
  const first = network.start(); assert.equal(first, network.start()); await first; assert.equal(joins, 1);
  const stopped = network.stop(); assert.equal(stopped, network.stop()); await stopped;
  assert.equal(clears, 1); assert.equal(destroys, 1); await assert.rejects(network.start(), /closed/);
});

test('reconnect storms coalesce recovery work and ignore unapproved connections', async () => {
  const s = await setup(async () => ({ text: '', completed: true, stopReason: 'end_turn' }));
  const engine = s.engines[0]!, announce = engine.announce.bind(engine); let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    let calls = 0, entered!: () => void; const active = new Promise<void>(resolve => { entered = resolve; });
    engine.announce = async () => { calls++; entered(); await gate; };
    s.nets[0]!.emit('connected', { approved: false });
    for (let i = 0; i < 64; i++) s.nets[0]!.emit('connected', { approved: true });
    await active; assert.equal(calls, 1); release(); await (engine as any).serial; assert.equal(calls, 1);
  } finally { release(); engine.announce = announce; await s.close(); }
});

test('a transport close failure still stops the engine and releases storage', async () => {
  const s = await setup(async () => ({ text: '', completed: true, stopReason: 'end_turn' }));
  try {
    const store = new KitchenStore(join(s.root, 'failed-close')); await store.open();
    const session = new KitchenSession(store, { version: 1, name: 'Owner', harness: 'codex', auto: false, discloseAllowance: false,
      invite: createInvite(store.identity, 'Close failure', 'Owner'), history: [], ballots: {}, frozen: false }, s.engines[0]!.harness, { network: { bootstrap: [] } });
    const stopNetwork = session.network.stop.bind(session.network), stopEngine = session.engine.stop.bind(session.engine), closeStore = store.close.bind(store);
    let engineStops = 0, storeCloses = 0;
    session.network.stop = async () => { await stopNetwork(); throw new Error('fixture transport close failure'); };
    session.engine.stop = async () => { engineStops++; await stopEngine(); };
    store.close = async () => { storeCloses++; await closeStore(); };
    await assert.rejects(session.stop(), /fixture transport/); assert.equal(engineStops, 1); assert.equal(storeCloses, 1);
    await assert.rejects(session.start(), /closing/);
  } finally { await s.close(); }
});
