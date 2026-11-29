import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import crypto from 'hypercore-crypto';
import { createInvite, Membership, type MembershipAction } from '../src/membership.js';
import { newIdentity } from '../src/identity.js';

test('unchanged histories and verified prefixes avoid repeated signature work; changed data still verifies', async () => {
  const owner = newIdentity(), cook = newIdentity(), extra = newIdentity();
  const source = new Membership(createInvite(owner, 'Cached history', 'Owner'));
  const add = async (action: MembershipAction) => {
    const proposal = source.propose(owner, action);
    source.commit(source.certify(proposal, [await source.vote(owner, proposal, true, async () => {})]));
  };
  await add({ type: 'admit', member: { key: cook.key, name: 'Cook' } });
  const destination = new Membership(source.invite, source.history);
  const encoding = destination.encodedHistory;
  assert.equal(destination.encodedHistory, encoding); assert(Object.isFrozen(encoding));
  assert.equal(encoding.hash, createHash('sha256').update(encoding.json).digest('hex'));
  await add({ type: 'admit', member: { key: extra.key, name: 'Extra' } });
  const verify = crypto.verify; let calls = 0;
  crypto.verify = (...args: Parameters<typeof crypto.verify>) => { calls++; return verify(...args); };
  try {
    assert.equal(destination.importHistory(destination.history), false); assert.equal(calls, 0);
    assert.equal(destination.importHistory(source.history), true); assert.equal(calls, 2);
    assert.notEqual(destination.encodedHistory, encoding);
    calls = 0; assert.equal(destination.importHistory(source.history), false); assert.equal(calls, 0);
    const forged = source.history; forged[0]!.proposal.signature = '0'.repeat(128);
    assert.throws(() => destination.importHistory(forged), /signature/); assert.equal(destination.frozen, false);
    calls = 0; const restarted = new Membership(source.invite, source.history);
    assert(calls >= 5, 'A cold restart still verifies genesis and every certificate');
    assert.deepEqual(restarted.state, destination.state);
  } finally { crypto.verify = verify; }
});
