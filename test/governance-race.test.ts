import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { KitchenSession } from '../src/session.js';
import { KitchenStore } from '../src/store.js';
import { newIdentity } from '../src/identity.js';
import { createInvite, Membership, type Proposal, type Vote } from '../src/membership.js';
import { unknownAllowance } from '../src/harness.js';

async function fixture(t: TestContext) {
  const identities = [newIdentity(), newIdentity(), newIdentity()], owner = identities[0]!;
  const invite = createInvite(owner, 'Fixture', 'Founder'), membership = new Membership(invite);
  for (const identity of identities.slice(1)) {
    const p = membership.propose(owner, { type: 'admit', member: { key: identity.key, name: 'Cook' } });
    membership.commit(membership.certify(p, [await membership.vote(owner, p, true, async () => {})]));
  }
  const lock = membership.propose(owner, { type: 'lock' });
  membership.commit(membership.certify(lock, [await membership.vote(owner, lock, true, async () => {})]));
  const store = new KitchenStore(join(tmpdir(), 'governance-no-disk')); store.identity = owner;
  store.saveSettings = async () => {};
  store.save = async () => {};
  const dht = Object.assign(new EventEmitter(), { createServer: () => ({ close() {} }), destroy() {} });
  const session = new KitchenSession(store, { version: 1, name: 'Founder', harness: 'codex', auto: false, discloseAllowance: false,
    invite, history: membership.history, ballots: {}, frozen: false }, { id: 'custom', async allowance() { return unknownAllowance(); }, async run() { throw Error('Unused'); } }, { network: { dht } });
  t.after(() => session.network.stop()); session.network.syncMembership = async () => {};
  const proposal = session.membership.propose(owner, { type: 'remove', key: identities[2]!.key });
  const votes = await Promise.all(identities.slice(0, 2).map(identity => session.membership.vote(identity, proposal, true, async () => {})));
  const record = (session as unknown as { recordVote(p: Proposal, v: Vote): Promise<void> }).recordVote.bind(session);
  return { record, proposal, votes, session, membership, identities, store };
}

test('concurrent valid votes finalize once and certified replay cannot reopen a proposal', async t => {
  const { record, proposal, votes, session, membership, identities, store } = await fixture(t);
  await Promise.all(votes.map(vote => record(proposal, vote)));
  assert.equal(session.membership.state.epoch, membership.state.epoch + 1);
  assert.equal(session.membership.has(identities[2]!.key), false);
  await record(proposal, votes[0]!); assert.equal(session.proposals.size, 0);
  assert.equal(session.membership.state.epoch, membership.state.epoch + 1);
  store.saveSettings = async () => { throw Error('unrelated later settings failure'); };
  await assert.rejects(session.persist(), /unrelated later settings failure/);
  await record(proposal, votes[0]!);
  Object.defineProperty(session.membership, 'history', { get() { throw Error('Replay scanned all history'); } });
  await record(proposal, votes[0]!);
});

test('duplicate finalization waits for persistence and shares its failure', async t => {
  const { record, proposal, votes, store } = await fixture(t);
  await record(proposal, votes[0]!);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const failure = new Error('synthetic disk failure');
  store.saveSettings = async () => { entered(); await barrier; throw failure; };
  const first = record(proposal, votes[1]!); await started;
  let settled = false; const duplicate = record(proposal, votes[1]!).finally(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(settled, false);
  const results = Promise.allSettled([first, duplicate]); release();
  for (const result of await results) { assert.equal(result.status, 'rejected'); if (result.status === 'rejected') assert.equal(result.reason, failure); }
  await assert.rejects(record(proposal, votes[0]!), /synthetic disk failure/);
});

test('replay awaiting an imported certificate ignores a later failed settings write after the certificate saves', async t => {
  const { record, proposal, votes, store, session } = await fixture(t);
  session.membership.commit(session.membership.certify(proposal, votes));
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const barrier = new Promise<void>(resolve => { release = resolve; }); let writes = 0;
  store.saveSettings = async () => { if (++writes === 1) { entered(); await barrier; } else throw Error('unrelated queued failure'); };
  const certificateWrite = session.persist(); await started;
  const later = assert.rejects(session.persist(), /unrelated queued failure/);
  const replay = record(proposal, votes[0]!);
  await new Promise(resolve => setImmediate(resolve)); release();
  await Promise.all([certificateWrite, later, replay]);
  await record(proposal, votes[0]!);
});
