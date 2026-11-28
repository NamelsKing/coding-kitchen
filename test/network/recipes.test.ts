import test from 'node:test';
import assert from 'node:assert/strict';
import createTestnet from '@hyperswarm/testnet';
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { KitchenStore } from '../../src/store.js';
import { KitchenSession } from '../../src/session.js';
import { createInvite } from '../../src/membership.js';
import { unknownAllowance, type Harness } from '../../src/harness.js';
import { git } from '../../src/workspace.js';
import { fixturePolicy } from '../support/engine.js';

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) { if (Date.now() > deadline) throw new Error('Network condition timed out'); await new Promise(resolve => setTimeout(resolve, 10)); }
}
test('three real local peers admit cooks, return private code, and revoke the creator by majority', { timeout: 30_000 }, async () => {
  const net = await createTestnet(3, { host: '127.0.0.1' }), root = await mkdtemp(join(tmpdir(), 'kitchen-network-'));
  const stores = [0, 1, 2].map(i => new KitchenStore(join(root, `state-${i}`))); await Promise.all(stores.map(s => s.open()));
  const invite = createInvite(stores[0]!.identity, 'Integration', 'A');
  let calls = 0;
  const harness: Harness = { id: 'custom', async allowance() { return unknownAllowance(); }, async run(task) {
    calls++; assert.equal(await readFile(join(task.cwd, 'base.txt'), 'utf8'), 'original');
    await writeFile(join(task.cwd, 'answer.txt'), 'PRIVATE_CODE_SENTINEL'); task.onEvent({ type: 'text', text: 'PRIVATE_RESPONSE_SENTINEL' });
    return { text: 'PRIVATE_RESPONSE_SENTINEL', stopReason: 'end_turn', completed: true };
  } };
  const sessions = stores.map((store, i) => new KitchenSession(store, { version: 1, name: String(i), harness: 'codex', auto: false, discloseAllowance: false, projectPolicy: fixturePolicy(stores.map(s => s.identity.key)), invite, history: [], ballots: {}, frozen: false }, harness, { network: { dht: net.createNode({ firewalled: false }) } }));
  const [a, b, c] = sessions as [KitchenSession, KitchenSession, KitchenSession];
  const notices: string[] = []; sessions.forEach(s => s.on('notice', note => notices.push(note)));
  const observed: unknown[] = []; c.network.on('private', event => observed.push(event)); c.network.on('control', event => observed.push(event));
  try {
    await Promise.all(sessions.map(s => s.start()));
    await until(() => a.joining.has(b.store.identity.key) && a.joining.has(c.store.identity.key));
    await a.propose({ type: 'admit', member: { key: b.store.identity.key, name: 'B' } });
    await a.propose({ type: 'admit', member: { key: c.store.identity.key, name: 'C' } });
    await until(() => sessions.every(s => s.membership.state.members.length === 3));
    await until(() => sessions.every(s => s.network.connectedKeys().length === 2));
    await a.propose({ type: 'lock' }); await until(() => sessions.every(s => s.membership.state.locked));
    const repo = join(root, 'source'); await mkdir(repo); await git(repo, ['init', '--quiet']);
    await writeFile(join(repo, 'base.txt'), 'original'); await git(repo, ['add', '.']);
    await git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '--quiet', '-m', 'base']);
    await b.setProjectPolicy(fixturePolicy([a.store.identity.key]));
    const blocked = await c.engine.submit('UNAUTHORIZED_PRIVATE_PROMPT', { repository: repo, projectId: 'fixture', worker: b.store.identity.key });
    await until(() => blocked.state === 'declined'); assert.equal(calls, 0); assert(!b.engine.tasks.has(blocked.id));
    // C now becomes a passive observer of A's separate, permitted task.
    observed.length = 0;
    const task = await a.engine.submit('PRIVATE_PROMPT_SENTINEL', { repository: repo, projectId: 'fixture', worker: b.store.identity.key });
    await until(() => b.engine.tasks.has(task.id)); assert.equal(calls, 0); await b.engine.accept(task.id);
    await until(() => task.state === 'done'); assert.equal(calls, 1); assert.ok(task.stagedPath);
    await assert.rejects(readFile(join(repo, 'answer.txt')));
    assert.ok(!JSON.stringify(observed).includes('PRIVATE_'));
    assert.ok(observed.every((event: any) => ['task.status', 'presence', 'governance.proposal', 'governance.vote'].includes(event.message.type)), 'Observer must receive no private transfer envelopes or encoded source');
    b.engine.discloseAllowance = true; await b.engine.announce();
    await until(() => c.engine.cooks.get(b.store.identity.key)?.presence.dailyMinutesRemaining === null);
    await b.engine.setHours(4); await b.engine.setRecovery(true); await b.persist();
    await until(() => (c.engine.cooks.get(b.store.identity.key)?.presence.dailyMinutesRemaining ?? 0) > 239);
    b.engine.discloseAllowance = false; await b.engine.announce();
    await until(() => c.engine.cooks.get(b.store.identity.key)?.presence.dailyMinutesRemaining === undefined);
    assert.equal((await b.store.settings())!.dailyHours, 4); assert.equal((await b.store.settings())!.autoReassign, true);
    const response = 'PRIVATE_FILES_RESPONSE_'.repeat(4000);
    b.engine.harness = { id: 'custom', async allowance() { return unknownAllowance(); }, async run(work) {
      await writeFile(join(work.cwd, 'image.bin'), Buffer.alloc(64_000, 7));
      return { text: response, stopReason: 'end_turn', completed: true };
    } };
    const files = await a.engine.submit('PRIVATE_FILES_PROMPT', { kind: 'files', worker: b.store.identity.key });
    await until(() => b.engine.tasks.has(files.id)); await b.engine.accept(files.id); await until(() => files.state === 'done');
    assert.equal(files.text, response); assert.equal((await readFile(join(files.stagedPath!, 'files', 'image.bin'))).length, 64_000);
    assert.ok(!JSON.stringify(observed).includes('PRIVATE_FILES_'));
    assert.ok(observed.every((event: any) => ['task.status', 'presence', 'governance.proposal', 'governance.vote'].includes(event.message.type)));
    const proposal = await b.propose({ type: 'remove', key: a.store.identity.key });
    await until(() => c.proposals.has(proposal)); assert.equal(b.membership.has(a.store.identity.key), true);
    await c.vote(proposal, true); await until(() => !b.membership.has(a.store.identity.key));
    assert.equal(c.membership.has(a.store.identity.key), false);
    assert.ok(!notices.some(text => /checksum|direction|provenance|unknown private|incomplete/i.test(text)), notices.join('\n'));
    for (const store of stores) {
      await store.logs.flush();
      const text = (await Promise.all((await readdir(store.logs.root)).map(name => readFile(join(store.logs.root, name), 'utf8')))).join('');
      const records = text.trim().split('\n').map(line => JSON.parse(line));
      assert(records.some(record => record.event === 'session.started'));
      assert(records.some(record => record.event === 'peer.connected'));
      assert(records.some(record => record.event === 'membership.changed' && record.locked));
      assert(!text.includes('PRIVATE_')); assert(!text.includes(invite.discoverySecret));
    }
  } finally { await Promise.all(sessions.map(s => s.stop())); await net.destroy(); await rm(root, { recursive: true, force: true }); }
});
