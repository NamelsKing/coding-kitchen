import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { KitchenStore } from '../src/store.js';
import { createInvite, Membership } from '../src/membership.js';
import { git, sourceSnapshot, createWorkspace, collectChanges, applyArtifact } from '../src/workspace.js';
import { readArtifact, packChanges } from '../src/artifacts.js';
import { parseCodexAllowance } from '../src/allowance.js';

test('state is private, atomic and single-owner; frozen membership survives restart', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'kitchen-state-')));
  const first = new KitchenStore(directory), second = new KitchenStore(directory);
  try {
    await first.open(); await assert.rejects(second.open(), /already open/);
    const invite = createInvite(first.identity, 'Test', 'Cook');
    await first.saveSettings({ version: 1, name: 'Cook', harness: 'codex', auto: false, discloseAllowance: false, invite, history: [], ballots: {}, frozen: true });
    await first.close(); await second.open();
    const saved = (await second.settings())!;
    const membership = new Membership(saved.invite, saved.history, saved.ballots, saved.frozen);
    assert.equal(membership.frozen, true);
    assert.throws(() => membership.propose(second.identity, { type: 'lock' }), /frozen/);
    assert.throws(() => second.save('../escape.json', {}));
  } finally { await second.close(); await first.close(); await rm(directory, { recursive: true, force: true }); }
});
test('quota parser preserves real windows, buckets and unknown values', () => {
  const read = parseCodexAllowance({ rateLimits: { primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1800000000 } } });
  assert.equal(read.source, 'snapshot'); assert.equal(read.windows[0]!.usedPercent, 20);
  assert.equal(read.windows[0]!.resetsAt, '2027-01-15T08:00:00.000Z');
  assert.equal(parseCodexAllowance({ rateLimits: null }).source, 'unknown');
  assert.throws(() => parseCodexAllowance({ rateLimits: { primary: { usedPercent: 200 } } }));
  assert.equal(parseCodexAllowance({ rateLimitsByLimitId: { codex: { secondary: { usedPercent: 80 } } } }).windows[0]!.label, 'codex:secondary');
  assert.equal(parseCodexAllowance({ rateLimits: { credits: { balance: '12.34', hasCredits: true, unlimited: false } } }).credits!.balance, '12.34');
});
test('committed source and portable checkpoints round-trip; results stage until explicit clean-base apply', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'kitchen-workspace-')));
  const repo = join(directory, 'repo'); await mkdir(repo);
  try {
    await git(repo, ['init', '--quiet', '--initial-branch=main']);
    await writeFile(join(repo, 'hello.ts'), 'export const hello = 1;\n');
    await git(repo, ['add', '.']); await git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '--quiet', '-m', 'base']);
    const id = randomUUID(), snapshot = await sourceSnapshot(repo, id);
    const worker = await createWorkspace(join(directory, 'worker'), snapshot.bytes, id, snapshot.base);
    await writeFile(join(worker.directory, 'hello.ts'), 'export const hello = 2;\n');
    await writeFile(join(worker.directory, 'added.ts'), 'export const added = true;\n');
    const checkpoint = await collectChanges(worker, 'Changed the value; tests still pending.');
    const next = await createWorkspace(join(directory, 'next'), snapshot.bytes, id, snapshot.base, checkpoint);
    assert.equal(await readFile(join(next.directory, 'hello.ts'), 'utf8'), 'export const hello = 2;\n');
    const artifact = await readArtifact(await collectChanges(next, 'done'), { taskId: id, baseCommit: snapshot.base });
    assert.equal(await readFile(join(repo, 'hello.ts'), 'utf8'), 'export const hello = 1;\n');
    const backup = await applyArtifact(repo, artifact, join(directory, 'backups'));
    assert.equal(await readFile(join(repo, 'added.ts'), 'utf8'), 'export const added = true;\n');
    assert.equal(await readFile(join(backup, 'hello.ts'), 'utf8'), 'export const hello = 1;\n');
    await assert.rejects(applyArtifact(repo, artifact, join(directory, 'backups')), /clean/);
    await assert.rejects(sourceSnapshot(repo, randomUUID()), /clean/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test('patch text is never executed as instructions outside the verified file map', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'kitchen-patch-'))); const repo = join(directory, 'repo'); await mkdir(repo);
  try {
    await git(repo, ['init', '--quiet']); await writeFile(join(repo, 'safe'), 'old'); await git(repo, ['add', '.']);
    await git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '--quiet', '-m', 'base']);
    const id = randomUUID(), source = await sourceSnapshot(repo, id);
    const artifact = await readArtifact(await packChanges({ taskId: id, baseCommit: source.base, comment: '',
      patch: Buffer.from('diff --git a/../../outside b/../../outside\n'), files: [{ path: 'safe', bytes: Buffer.from('new') }] }), { taskId: id, baseCommit: source.base });
    await applyArtifact(repo, artifact, join(directory, 'backup'));
    assert.equal(await readFile(join(repo, 'safe'), 'utf8'), 'new');
    await assert.rejects(readFile(join(directory, 'outside')));
  } finally { await rm(directory, { recursive: true, force: true }); }
});
