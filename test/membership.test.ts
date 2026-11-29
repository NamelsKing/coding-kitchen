import test from 'node:test';
import assert from 'node:assert/strict';
import { createInvite, decodeInvite, encodeInvite, Membership, type MembershipAction } from '../src/membership.js';
import { newIdentity, type Identity } from '../src/identity.js';
const persist = async () => {};
async function setupChange(membership: Membership, creator: Identity, action: MembershipAction): Promise<void> {
  const proposal = membership.propose(creator, action);
  membership.commit(membership.certify(proposal, [await membership.vote(creator, proposal, true, persist)]));
}

test('a single invite pins the creator; topic possession and local edits do not grant membership', async () => {
  const a = newIdentity(), b = newIdentity();
  const invite = createInvite(a, 'Test Kitchen', 'A');
  assert.deepEqual(decodeInvite(encodeInvite(invite)), invite);
  const edited = structuredClone(invite); edited.genesis.body.creator.key = b.key;
  assert.throws(() => decodeInvite(encodeInvite(edited)), /signature/);
  const membership = new Membership(invite);
  assert.equal(membership.has(b.key), false);
  const state = membership.state; state.members.push({ key: b.key, name: 'injected' });
  assert.equal(membership.has(b.key), false);
  assert.throws(() => membership.propose(b, { type: 'lock' }), /allowed to propose/);
});

test('locked membership needs a strict majority of the complete current roster', async () => {
  const a = newIdentity(), b = newIdentity(), c = newIdentity(), d = newIdentity();
  const membership = new Membership(createInvite(a, 'Test', 'A'));
  await setupChange(membership, a, { type: 'admit', member: { key: b.key, name: 'B' } });
  await setupChange(membership, a, { type: 'admit', member: { key: c.key, name: 'C' } });
  await setupChange(membership, a, { type: 'lock' });
  const proposal = membership.propose(a, { type: 'admit', member: { key: d.key, name: 'D' } });
  const voteA = await membership.vote(a, proposal, true, persist);
  assert.throws(() => membership.certify(proposal, [voteA]), /majority/);
  assert.throws(() => membership.certify(proposal, [voteA, voteA]), /Duplicate/);
  const voteB = await membership.vote(b, proposal, true, persist);
  membership.commit(membership.certify(proposal, [voteA, voteB]));
  assert.equal(membership.has(d.key), true);
  assert.equal(new Membership(membership.invite, membership.history).has(d.key), true);
  assert.throws(() => membership.commit({ proposal, votes: [voteA, voteB] }), /Stale/);
});

test('votes persist before signing, bind one decision per epoch and do not accept outsiders', async () => {
  const a = newIdentity(), b = newIdentity(), x = newIdentity();
  const membership = new Membership(createInvite(a, 'Test', 'A'));
  await setupChange(membership, a, { type: 'admit', member: { key: b.key, name: 'B' } });
  const proposal = membership.propose(a, { type: 'lock' });
  await assert.rejects(membership.vote(b, proposal, true, persist), /Creator/);
  let saved = false;
  await membership.vote(a, proposal, true, async ballots => { assert.ok(Object.keys(ballots).length); saved = true; });
  assert.ok(saved);
  const restart = new Membership(membership.invite, membership.history, membership.savedBallots);
  await assert.rejects(restart.vote(a, proposal, false, persist), /Already voted/);
  await assert.rejects(restart.vote(x, proposal, true, persist), /cannot vote/);
});

test('revocation remains effective after restarting and a failed durable vote is never returned', async () => {
  const a = newIdentity(), b = newIdentity(), c = newIdentity();
  const membership = new Membership(createInvite(a, 'Test', 'A'));
  for (const [identity, name] of [[b, 'B'], [c, 'C']] as const) await setupChange(membership, a, { type: 'admit', member: { key: identity.key, name } });
  await setupChange(membership, a, { type: 'lock' });
  const proposal = membership.propose(a, { type: 'remove', key: c.key });
  const votes = [await membership.vote(a, proposal, true, persist), await membership.vote(b, proposal, true, persist)];
  membership.commit(membership.certify(proposal, votes));
  assert.equal(new Membership(membership.invite, membership.history).has(c.key), false);
  const add = membership.propose(a, { type: 'admit', member: { key: c.key, name: 'C' } });
  await assert.rejects(membership.vote(a, add, true, async () => { throw new Error('disk failed'); }), /disk failed/);
});

test('a locked majority can remove the creator; forged signatures and certified forks are rejected', async () => {
  const a = newIdentity(), b = newIdentity(), c = newIdentity();
  const m = new Membership(createInvite(a, 'Test', 'A'));
  for (const [identity, name] of [[b, 'B'], [c, 'C']] as const) await setupChange(m, a, { type: 'admit', member: { key: identity.key, name } });
  await setupChange(m, a, { type: 'lock' });
  const before = m.history, proposal = m.propose(b, { type: 'remove', key: a.key });
  const vb = await m.vote(b, proposal, true, persist), vc = await m.vote(c, proposal, true, persist);
  assert.throws(() => m.checkVote(proposal, { ...vb, signature: '0'.repeat(128) }), /Invalid/);
  m.commit(m.certify(proposal, [vb, vc])); assert.equal(m.has(a.key), false);
  const fork = new Membership(m.invite, before), other = fork.propose(a, { type: 'remove', key: b.key });
  const alternative = fork.certify(other, [await fork.vote(a, other, true, persist), await fork.vote(c, other, true, persist)]);
  assert.throws(() => m.importHistory([...before, alternative]), /Conflicting/); assert.equal(m.frozen, true);
  assert.throws(() => m.importHistory(m.history), /frozen/);
});

test('incremental commits reject invalid changes atomically and retain independent certificate data', async () => {
  const owner = newIdentity(), cook = newIdentity(), membership = new Membership(createInvite(owner, 'Commit checks', 'Owner'));
  const proposal = membership.propose(owner, { type: 'admit', member: { key: cook.key, name: 'Cook' } });
  const vote = await membership.vote(owner, proposal, true, persist), certificate = membership.certify(proposal, [vote]);
  const before = membership.state;
  assert.throws(() => membership.commit({ ...certificate, votes: [{ ...vote, signature: '0'.repeat(128) }] }), /signature/);
  assert.deepEqual(membership.state, before); assert.deepEqual(membership.history, []);
  membership.commit(certificate); const saved = membership.history;
  certificate.proposal.body.action = { type: 'lock' };
  assert.deepEqual(membership.history, saved);
  assert.deepEqual(new Membership(membership.invite, saved).state, membership.state);
  assert.throws(() => membership.commit(saved[0]!), /Stale/);
  membership.frozen = true; assert.throws(() => membership.commit(saved[0]!), /frozen/);
});
