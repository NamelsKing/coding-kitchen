import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MemberSchema, createInvite } from '../src/membership.js';
import { JoinRequestSchema, PublicControlSchema } from '../src/network.js';
import { KitchenStore } from '../src/store.js';
import { KitchenSession } from '../src/session.js';
import { newIdentity } from '../src/identity.js';
import { unknownAllowance } from '../src/harness.js';
import { sessionView } from '../src/view.js';

test('pending names use roster constraints and legacy pending text is safe to render', async t => {
  const store = new KitchenStore(join(tmpdir(), 'codex-scratch', 'coding-kitchen', 'names-unused')); store.identity = newIdentity();
  const dht = Object.assign(new EventEmitter(), { createServer: () => ({ close() {} }), destroy() {} });
  const session = new KitchenSession(store, { version: 1, name: 'Owner', harness: 'codex', auto: false, discloseAllowance: false,
    invite: createInvite(store.identity, 'Names', 'Owner'), history: [], ballots: {}, frozen: false,
  }, { id: 'custom', async allowance() { return unknownAllowance(); }, async run() { throw new Error('Unused'); } }, { network: { dht } });
  t.after(() => session.network.stop());
  const key = 'a'.repeat(64);
  for (const name of ['Ali\x1b[2Jce', 'Ali\x07ce', '\u009b31mAlice', 'Alice\u202e']) {
    assert.equal(MemberSchema.safeParse({ key, name }).success, false);
    assert.equal(JoinRequestSchema.safeParse({ type: 'join.request', name }).success, false);
    assert.equal(PublicControlSchema.safeParse({ type: 'governance.suggest', key, name }).success, false);
    assert.throws(() => session.rememberCandidate(key, name));
  }
  assert.equal(JoinRequestSchema.parse({ type: 'join.request', name: ' Cook ' }).name, 'Cook');
  session.joining.set(key, 'Ali\x1b[2Jce\u202e');
  const name = sessionView(session).cooks.find(cook => cook.key === key)!.name;
  assert.equal(name, 'Alice');
});
