import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import createTestnet from '@hyperswarm/testnet';
import { createInvite, Membership } from '../../src/membership.js';
import { newIdentity } from '../../src/identity.js';
import { KitchenNetwork } from '../../src/network.js';

function deadline<T>(promise: Promise<T>, ms = 15_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Local testnet deadline exceeded')), ms);
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}
test('real encrypted local peers isolate private payloads, enforce membership and close revoked sessions', { timeout: 30_000 }, async () => {
  const net = await createTestnet(3, { host: '127.0.0.1' });
  const a = newIdentity(), b = newIdentity(), c = newIdentity(), outsider = newIdentity();
  const invite = createInvite(a, 'Local Test Kitchen', 'A');
  const membership = new Membership(invite);
  for (const [identity, name] of [[b, 'B'], [c, 'C']] as const) {
    const p = membership.propose(a, { type: 'admit', member: { key: identity.key, name } });
    membership.commit(membership.certify(p, [await membership.vote(a, p, true, async () => {})]));
  }
  const nodes = [a, b, c, outsider].map(identity => new KitchenNetwork(identity, new Membership(invite, membership.history), { dht: net.createNode({ firewalled: false }) }));
  const [requester, cook, observer, unknown] = nodes as [KitchenNetwork, KitchenNetwork, KitchenNetwork, KitchenNetwork];
  const observed: unknown[] = [];
  if (process.env.KITCHEN_DEBUG) for (const [index, node] of nodes.entries()) {
    node.on('warning', error => console.error('network', index, error.message));
    node.on('connected', peer => console.error('connected', index, peer.key.slice(0, 8), peer.approved, node.connectedKeys().length));
    node.on('disconnected', key => console.error('disconnected', index, key.slice(0, 8)));
  }
  observer.on('private', event => observed.push(event)); observer.on('control', event => observed.push(event));
  try {
    const connected = deadline(Promise.all(nodes.map(node => new Promise<void>(resolve => {
      node.on('connected', () => { if (node === unknown || node.connectedKeys().length >= 2) resolve(); });
    }))));
    await Promise.all([Promise.all(nodes.map(node => node.start())), connected]);
    assert.ok(requester.isConnected(b.key));
    await assert.rejects(unknown.send(a.key, { type: 'task.payload', prompt: 'MUST_NOT_RUN' }), /Approved/);
    const received = deadline(once(cook, 'private'));
    await requester.send(b.key, { type: 'task.payload', prompt: 'PRIVATE_PROMPT_SENTINEL', output: 'PRIVATE_OUTPUT_SENTINEL' });
    assert.equal((await received)[0].from, a.key);
    const status = { type: 'task.status' as const, taskId: randomUUID(), requester: a.key, worker: b.key, attempt: randomUUID(), state: 'cooking' as const, createdAt: new Date().toISOString() };
    const publicReceipt = deadline(once(observer, 'control')); await requester.broadcast(status); await publicReceipt;
    assert.ok(!JSON.stringify(observed).includes('PRIVATE_PROMPT_SENTINEL'));
    assert.ok(!JSON.stringify(observed).includes('PRIVATE_OUTPUT_SENTINEL'));
    await assert.rejects(requester.broadcast({ ...status, prompt: 'LEAK' } as never));
    // Bypass the sender's friendly guard to exercise the receiver against actual wire data.
    const unknownWire = (unknown as any).connections.get(a.key);
    assert.ok(unknownWire);
    const rejected = deadline(once(requester, 'warning'));
    await unknownWire.channel.send({ type: 'task.payload', prompt: 'MUST_NOT_RUN' });
    assert.match((await rejected)[0].message, /not approved/);
    const disconnect = deadline(once(cook, 'disconnected'));
    const p = requester.membership.propose(a, { type: 'remove', key: b.key });
    requester.membership.commit(requester.membership.certify(p, [await requester.membership.vote(a, p, true, async () => {})]));
    await requester.syncMembership(); await disconnect;
    assert.equal(requester.isConnected(b.key), false);
    await assert.rejects(requester.send(b.key, { type: 'task.payload' }), /Approved/);
  } finally { await Promise.all(nodes.map(node => node.stop())); await net.destroy(); }
});
