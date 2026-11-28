import test from 'node:test';
import assert from 'node:assert/strict';
import createTestnet from '@hyperswarm/testnet';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { KitchenStore } from '../../src/store.js';
import { KitchenSession } from '../../src/session.js';
import { createInvite } from '../../src/membership.js';
import { unknownAllowance, type Harness } from '../../src/harness.js';
import { git } from '../../src/workspace.js';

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
  const sessions = stores.map((store, i) => new KitchenSession(store, { version: 1, name: String(i), harness: 'codex', auto: false, discloseAllowance: false, invite, history: [], ballots: {}, frozen: false }, harness, { network: { dht: net.createNode({ firewalled: false }) } }));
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
    const task = await a.engine.submit('PRIVATE_PROMPT_SENTINEL', { repository: repo, worker: b.store.identity.key });
    await until(() => b.engine.tasks.has(task.id)); assert.equal(calls, 0); await b.engine.accept(task.id);
    await until(() => task.state === 'done'); assert.equal(calls, 1); assert.ok(task.stagedPath);
    await assert.rejects(readFile(join(repo, 'answer.txt')));
    assert.ok(!JSON.stringify(observed).includes('PRIVATE_'));
    assert.ok(observed.every((event: any) => ['task.status', 'presence', 'governance.proposal', 'governance.vote'].includes(event.message.type)), 'Observer must receive no private transfer envelopes or encoded source');
    const proposal = await b.propose({ type: 'remove', key: a.store.identity.key });
    await until(() => c.proposals.has(proposal)); assert.equal(b.membership.has(a.store.identity.key), true);
    await c.vote(proposal, true); await until(() => !b.membership.has(a.store.identity.key));
    assert.equal(c.membership.has(a.store.identity.key), false);
    assert.ok(!notices.some(text => /checksum|direction|provenance|unknown private|incomplete/i.test(text)), notices.join('\n'));
  } finally { await Promise.all(sessions.map(s => s.stop())); await net.destroy(); await rm(root, { recursive: true, force: true }); }
});
