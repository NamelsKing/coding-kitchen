import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import createTestnet from '@hyperswarm/testnet';
import { KitchenStore } from '../../src/store.js';
import { enterKitchen } from '../../src/kitchen-lifecycle.js';
import { encodeInvite } from '../../src/membership.js';
import { KitchenSession } from '../../src/session.js';
import { ProjectSources } from '../../src/project-sources.js';
import { AppActions } from '../../src/app-actions.js';
import { commandHandler } from '../../src/commands.js';
import { PermissionGate } from '../../src/ui.js';
import { unknownAllowance, type Harness } from '../../src/harness.js';
import { git } from '../../src/workspace.js';
import { until } from '../support/engine.js';

test('one prompt routes cook-local source over encrypted peers without a chief checkout', { timeout: 30_000 }, async () => {
  const parent = join(tmpdir(), 'codex-scratch', 'coding-kitchen', 'network-routing'); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'run-')), net = await createTestnet(2, { host: '127.0.0.1' });
  const stores = ['chief', 'cook'].map(id => new KitchenStore(join(root, id))); await Promise.all(stores.map(s => s.open()));
  const settings = await enterKitchen(stores[0]!, 'create', 'Routing', 'Alex'), joined = await enterKitchen(stores[1]!, 'join', encodeInvite(settings.invite), 'Sam');
  let selected = false, executions = 0;
  const cookHarness: Harness = { id: 'custom', executionReady: true, allowance: async () => unknownAllowance(), run: async task => {
    if (task.prompt.startsWith('Choose context for this Coding Kitchen request.')) { selected = true; return { text: '{"kind":"code","projectId":"parser","reason":"Parser task"}', completed: true, stopReason: 'end_turn' }; }
    executions++; assert.equal(await readFile(join(task.cwd, 'parser.ts'), 'utf8'), 'export const first = (items: string[]) => items[0];\n');
    await writeFile(join(task.cwd, 'parser.ts'), 'export const first = (items: string[]) => items[0] ?? "";\n'); return { text: 'Empty input handled.', completed: true, stopReason: 'end_turn' };
  } };
  const chief = new KitchenSession(stores[0]!, settings, { id: 'codex', executionReady: false, allowance: async () => unknownAllowance(), run: async () => { throw Error('Chief cannot execute'); } }, { network: { dht: net.createNode({ firewalled: false }) } });
  const cook = new KitchenSession(stores[1]!, joined, cookHarness, { network: { dht: net.createNode({ firewalled: false }) } });
  const sessions = [chief, cook], actions = sessions.map(session => new AppActions(session, { command: commandHandler(session, new PermissionGate(), () => {}), result() {}, leave() {}, suspend: async run => run() }));
  try {
    await Promise.all(sessions.map(s => s.start())); await until(() => chief.joining.has(cook.store.identity.key));
    await chief.propose({ type: 'admit', member: { key: cook.store.identity.key, name: 'Sam' } }); await until(() => cook.membership.has(cook.store.identity.key));
    const repo = join(root, 'parser'); await mkdir(repo); await git(repo, ['init', '--quiet']); await writeFile(join(repo, 'parser.ts'), 'export const first = (items: string[]) => items[0];\n'); await git(repo, ['add', '.']); await git(repo, ['-c', 'user.name=Example', '-c', 'user.email=example@localhost', 'commit', '--quiet', '-m', 'Parser']);
    await new ProjectSources(cook.store).add('parser', repo, { local: true });
    const projectMenu = await actions[1]!.project('parser'), consent = await projectMenu.choices![1]!.run(); assert.match(consent!.description!, /all admitted/); await consent!.choices![1]!.run();
    await until(() => chief.engine.cooks.get(cook.store.identity.key)?.presence.accepting === true);
    const request = await actions[0]!.recipe(); assert.equal(request.fields!.length, 1); await request.submit!(['Handle empty input in first().']);
    await until(() => cook.engine.tasks.size === 1); const task = [...chief.engine.tasks.values()][0]!;
    const offer = await actions[1]!.task(task.id); await offer.choices![0]!.run(); await until(() => task.state === 'done' && task.application?.state === 'applied');
    assert(selected); assert.equal(executions, 1); assert.equal(task.projectId, 'parser'); assert.equal(task.repository, undefined); assert.equal(task.sourceOwner?.key, cook.store.identity.key);
    assert.match(await readFile(join(task.recipeWorktree!.directory, 'parser.ts'), 'utf8'), /\?\? ""/);
    assert.equal(await readFile(join(repo, 'parser.ts'), 'utf8'), 'export const first = (items: string[]) => items[0];\n');
    const menu = await actions[0]!.task(task.id); assert(!menu.choices!.some(c => c.label === 'Create pull request'));
  } finally { await Promise.all(sessions.map(s => s.stop())); await net.destroy(); await rm(root, { recursive: true, force: true }); }
});
