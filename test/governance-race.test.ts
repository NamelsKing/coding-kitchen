import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { KitchenSession } from '../src/session.js';
import { KitchenStore } from '../src/store.js';
import { newIdentity } from '../src/identity.js';
import { createInvite, Membership, type Proposal, type Vote } from '../src/membership.js';
import { unknownAllowance } from '../src/harness.js';

test('concurrent valid votes finalize once and certified replay cannot reopen a proposal', async t => {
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
  let writes = 0, release!: () => void; const barrier = new Promise<void>(resolve => { release = resolve; });
  store.save = async name => { if (name === 'proposals.json' && ++writes <= 2) { if (writes === 2) release(); await barrier; } };
  const dht = Object.assign(new EventEmitter(), { createServer: () => ({ close() {} }), destroy() {} });
  const session = new KitchenSession(store, { version: 1, name: 'Founder', harness: 'codex', auto: false, discloseAllowance: false,
    invite, history: membership.history, ballots: {}, frozen: false }, { id: 'custom', async allowance() { return unknownAllowance(); }, async run() { throw Error('Unused'); } }, { network: { dht } });
  t.after(() => session.network.stop()); session.network.syncMembership = async () => {};
  const proposal = session.membership.propose(owner, { type: 'remove', key: identities[2]!.key });
  const votes = await Promise.all(identities.slice(0, 2).map(identity => session.membership.vote(identity, proposal, true, async () => {})));
  const record = (session as unknown as { recordVote(p: Proposal, v: Vote): Promise<void> }).recordVote.bind(session);
  await Promise.all(votes.map(vote => record(proposal, vote)));
  assert.equal(session.membership.state.epoch, membership.state.epoch + 1);
  assert.equal(session.membership.has(identities[2]!.key), false);
  await record(proposal, votes[0]!); assert.equal(session.proposals.size, 0);
  assert.equal(session.membership.state.epoch, membership.state.epoch + 1);
});
