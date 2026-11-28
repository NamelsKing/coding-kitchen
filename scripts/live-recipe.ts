import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import createTestnet from '@hyperswarm/testnet';
import { KitchenStore } from '../src/store.js';
import { KitchenSession } from '../src/session.js';
import { createInvite, Membership } from '../src/membership.js';
import { defaultHarness, unknownAllowance, type Harness } from '../src/harness.js';
import { applyArtifact, git } from '../src/workspace.js';
import { readArtifact } from '../src/artifacts.js';

if (!process.argv.includes('--allow-live')) throw new Error('Use --allow-live to run one real Codex recipe with synthetic source.');
// Deliberately inside the real project, not an OS scratch project or another user's repository.
const root = resolve('.local', `live-recipe-${randomUUID()}`); await mkdir(root, { recursive: true, mode: 0o700 });
const requesterStore = new KitchenStore(join(root, 'requester')), workerStore = new KitchenStore(join(root, 'cook'));
await requesterStore.open(); await workerStore.open();
const net = await createTestnet(3, { host: '127.0.0.1' });
const invite = createInvite(requesterStore.identity, 'Synthetic live validation', 'Requester'), membership = new Membership(invite);
const admit = membership.propose(requesterStore.identity, { type: 'admit', member: { key: workerStore.identity.key, name: 'Cook' } });
membership.commit(membership.certify(admit, [await membership.vote(requesterStore.identity, admit, true, async () => {})]));
const real = await defaultHarness('codex');
const quotaFree: Harness = { id: real.id, executionReady: real.executionReady, run: task => real.run(task), async allowance() { return unknownAllowance('Not read during this coding check.'); } };
const sessions = [requesterStore, workerStore].map(store => new KitchenSession(store, {
  version: 1, name: store === requesterStore ? 'Requester' : 'Cook', harness: 'codex', auto: false, discloseAllowance: false,
  projectPolicy: { version: 1, rules: [{ requester: requesterStore.identity.key, projects: ['synthetic-addition'], questions: false, files: false }] },
  invite, history: membership.history, ballots: {}, frozen: false,
}, quotaFree, { network: { dht: net.createNode({ firewalled: false }) } }));
const [a, b] = sessions as [KitchenSession, KitchenSession];
const notices: string[] = []; sessions.forEach(s => s.on('notice', text => notices.push(text)));
async function until(check: () => boolean, milliseconds = 15_000): Promise<void> {
  const end = Date.now() + milliseconds;
  while (!check()) { if (Date.now() >= end) throw new Error('Live recipe deadline exceeded'); await new Promise(resolve => setTimeout(resolve, 50)); }
}
try {
  if (!real.executionReady) throw new Error('Live check blocked: configure and verify the isolation/authentication backend first.');
  const source = join(root, 'source'); await mkdir(source);
  await git(source, ['init', '--quiet', '--initial-branch=main']);
  await writeFile(join(source, 'calculator.ts'), 'export function add(a: number, b: number): number { return a - b; }\n');
  await git(source, ['add', '.']); await git(source, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '--quiet', '-m', 'Synthetic source']);
  await Promise.all(sessions.map(s => s.start())); await until(() => a.network.isConnected(workerStore.identity.key));
  const task = await a.engine.submit('Fix add in calculator.ts: it currently subtracts. It must return the sum. Only edit this single file. Do not run shell commands, install packages, read credentials or access the network. Reply briefly when done.',
    { repository: source, projectId: 'synthetic-addition', worker: workerStore.identity.key, title: 'Fix synthetic addition', timeoutMs: 90_000 });
  await until(() => b.engine.tasks.has(task.id)); await b.engine.accept(task.id);
  await until(() => ['done', 'failed', 'interrupted'].includes(task.state), 110_000);
  if (task.state !== 'done' || !task.resultPath || !task.baseCommit) throw new Error(`Live task ${task.state}: ${task.note}. ${notices.join('; ')}`);
  const unchanged = (await readFile(join(source, 'calculator.ts'), 'utf8')).includes('a - b');
  const artifact = await readArtifact(await readFile(task.resultPath), { taskId: task.id, baseCommit: task.baseCommit });
  if (artifact.manifest.files.length !== 1 || artifact.manifest.files[0]?.path !== 'calculator.ts' || artifact.manifest.deleted.length) throw new Error('Unexpected live change paths');
  await applyArtifact(source, artifact, join(root, 'backups'));
  const code = await import(join(source, 'calculator.ts')) as { add(a: number, b: number): number };
  const passed = unchanged && code.add(2, 3) === 5 && code.add(-1, 1) === 0;
  const evidence = { passed, harness: 'codex', sourceUntouchedBeforeApply: unchanged, staged: !!task.stagedPath,
    transferredFiles: artifact.manifest.files.map(f => f.path), verifiedSums: [code.add(2, 3), code.add(-1, 1)], captureTime: new Date().toISOString() };
  await writeFile(join(root, 'result.json'), JSON.stringify(evidence, null, 2), { mode: 0o600 }); console.log(JSON.stringify(evidence));
  if (!passed) process.exitCode = 1;
} finally { await Promise.all(sessions.map(s => s.stop())); await net.destroy(); }
