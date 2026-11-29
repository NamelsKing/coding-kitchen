import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join as pathJoin } from 'node:path';
import { KitchenSession } from '../src/session.js';
import { KitchenStore } from '../src/store.js';
import { newIdentity } from '../src/identity.js';
import { createInvite } from '../src/membership.js';
import { unknownAllowance } from '../src/harness.js';

test('pending admissions release disconnected slots and preserve connected applicants', async t => {
  const store = new KitchenStore(pathJoin(tmpdir(), 'codex-scratch', 'coding-kitchen', 'admission-unused'));
  store.identity = newIdentity();
  // The session constructor subscribes to events. No store or socket is opened.
  const dht = Object.assign(new EventEmitter(), { createServer: () => ({ close() {} }), destroy() {} });
  const session = new KitchenSession(store, {
    version: 1, name: 'Founder', harness: 'codex', auto: false, discloseAllowance: false,
    invite: createInvite(store.identity, 'Fixture', 'Founder'), history: [], ballots: {}, frozen: false,
  }, {
    id: 'custom', async allowance() { return unknownAllowance(); }, async run() { throw Error('Unused'); },
  }, { network: { dht } });
  t.after(() => session.network.stop());
  const key = (i: number) => i.toString(16).padStart(64, '0');
  const join = (i: number) => session.network.emit('join-request', { key: key(i), name: 'Applicant' });
  const notices: string[] = [];
  session.on('notice', message => notices.push(message));

  for (let i = 0; i < 128; i++) join(i);
  join(128);
  assert.equal(session.joining.size, 128);
  assert.equal(session.joining.has(key(128)), false);
  assert.match(notices.at(-1)!, /full/);
  session.network.emit('disconnected', key(7));
  join(128);
  assert.equal(session.joining.has(key(7)), false);
  assert.equal(session.joining.get(key(128)), 'Applicant');

  session.network.emit('disconnected', key(6));
  session.rememberCandidate(key(129), 'Suggested');
  join(130);
  assert.equal(session.joining.size, 128);
  assert.equal(session.joining.has(key(129)), false);
  assert.equal(session.joining.get(key(130)), 'Applicant');
  session.rememberCandidate(key(130), 'Different name');
  assert.equal(session.joining.get(key(130)), 'Applicant');

  session.network.emit('join-request', { key: store.identity.key, name: 'Founder' });
  session.network.emit('disconnected', store.identity.key);
  assert.equal(session.joining.has(store.identity.key), false);
  assert.equal(session.membership.has(store.identity.key), true);
});
