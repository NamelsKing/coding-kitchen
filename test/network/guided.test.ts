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
import { AppActions } from '../../src/app-actions.js';
import { commandHandler, type CommandResult } from '../../src/commands.js';
import { PermissionGate } from '../../src/ui.js';
import { unknownAllowance, type Harness } from '../../src/harness.js';
import { git } from '../../src/workspace.js';
import { until } from '../support/engine.js';

test('guided actions create, join, admit by name, allow an incoming ID and return code without chief backend', { timeout: 30_000 }, async () => {
  const parent = join(tmpdir(), 'codex-scratch', 'coding-kitchen', 'guided-network'); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'run-')), net = await createTestnet(2, { host: '127.0.0.1' });
  const stores = ['chief', 'cook'].map(name => new KitchenStore(join(root, name))); await Promise.all(stores.map(s => s.open()));
  const chiefSettings = await enterKitchen(stores[0]!, 'create', 'Team Kitchen', 'Alex');
  const cookSettings = await enterKitchen(stores[1]!, 'join', encodeInvite(chiefSettings.invite), 'Sam');
  let executions = 0;
  const cookHarness: Harness = { id: 'custom', executionReady: true, allowance: async () => unknownAllowance(), run: async task => {
    executions++; assert.match(await readFile(join(task.cwd, 'parser.ts'), 'utf8'), /undefined/);
    await writeFile(join(task.cwd, 'parser.ts'), 'export function first(items: string[]) { return items[0] ?? ""; }\n');
    return { text: 'Handled empty input.', completed: true, stopReason: 'end_turn' };
  } };
  const chief = new KitchenSession(stores[0]!, chiefSettings, { id: 'codex', executionReady: false, allowance: async () => unknownAllowance(), run: async () => { throw new Error('Chief must not execute'); } }, { network: { dht: net.createNode({ firewalled: false }) } });
  const cook = new KitchenSession(stores[1]!, cookSettings, cookHarness, { network: { dht: net.createNode({ firewalled: false }) } });
  const sessions = [chief, cook], results: CommandResult[] = [];
  const actions = sessions.map(session => new AppActions(session, { command: commandHandler(session, new PermissionGate(), () => {}), result: r => results.push(r), leave() {}, suspend: async action => action() }));
  try {
    await Promise.all(sessions.map(s => s.start())); await until(() => chief.joining.has(cook.store.identity.key));
    const admission = actions[0]!.members().choices!.find(c => c.label.startsWith('Admit Sam'))!;
    const confirm = await admission.run(); await confirm!.choices![1]!.run();
    await until(() => cook.membership.has(cook.store.identity.key)); await until(() => chief.network.isConnected(cook.store.identity.key));
    const repo = join(root, 'parser'); await mkdir(repo); await git(repo, ['init', '--quiet']);
    await writeFile(join(repo, 'parser.ts'), 'export function first(items: string[]) { return items[0] as string | undefined; }\n');
    await git(repo, ['add', '.']); await git(repo, ['-c', 'user.name=Example', '-c', 'user.email=example@localhost', 'commit', '--quiet', '-m', 'Parser']);
    const projects = await actions[0]!.projects(), add = await projects.choices![0]!.run(); await add!.submit!(['parser', repo, '', 'local']);
    const incoming = (await actions[1]!.projects()).choices!.find(c => c.label === 'Allow project requests by ID')!;
    const allow = await incoming.run(), allowConfirm = await allow!.submit!(['parser']); await allowConfirm!.choices![1]!.run();
    const project = await actions[0]!.project('parser'), choose = await project.choices![0]!.run();
    const sam = choose!.choices!.find(c => c.label.startsWith('Sam ·'))!, write = await sam.run(); await write!.submit!(['Handle empty input in first().', 'Handle empty input']);
    await until(() => cook.engine.tasks.size === 1);
    const task = [...chief.engine.tasks.values()][0]!, accept = await actions[1]!.task(task.id); await accept.choices![0]!.run();
    await until(() => task.state === 'done' && task.application?.state !== 'pending'); assert.equal(executions, 1); assert.equal(task.application?.state, 'applied');
    assert.match(task.text, /Handled empty input/); assert.match(await readFile(join(task.recipeWorktree!.directory, 'parser.ts'), 'utf8'), /\?\? ""/);
    assert.match(await readFile(join(repo, 'parser.ts'), 'utf8'), /undefined/); assert(results.some(r => r.selected === task.id));
  } finally { await Promise.all(sessions.map(s => s.stop())); await net.destroy(); await rm(root, { recursive: true, force: true }); }
});
