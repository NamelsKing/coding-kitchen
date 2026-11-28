import React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderToString } from 'ink';
import { render } from 'ink-testing-library';
import { editComposer, navigate, initialNavigation } from '../src/navigation.js';
import { demoView } from '../src/demo.js';
import { Dashboard, LiveDashboard, PermissionGate } from '../src/ui.js';
import { KitchenSession } from '../src/session.js';
import { KitchenStore } from '../src/store.js';
import { createInvite } from '../src/membership.js';
import { unknownAllowance } from '../src/harness.js';
import { commandHandler } from '../src/commands.js';
async function until(check: () => boolean, diagnostic: () => unknown): Promise<void> {
  const deadline = Date.now() + 2500;
  while (!check()) { if (Date.now() > deadline) assert.fail(`UI condition timed out: ${diagnostic()}`); await new Promise(resolve => setTimeout(resolve, 10)); }
}

test('arrows select role-valid task actions and composer letters cannot invoke them', () => {
  const view = demoView(), nav = initialNavigation();
  let step = navigate(nav, { name: 'tab' }, view); assert.equal(step.navigation.panel, 'incoming');
  step = navigate(step.navigation, { name: 'a' }, view); assert.equal(step.command, `/accept ${view.recipes[1]!.id}`);
  step = navigate(step.navigation, { name: 'n' }, view); assert.equal(step.navigation.composing, true);
  assert.equal(navigate(step.navigation, { name: 'a' }, view).command, undefined);
  assert.equal(navigate(step.navigation, { name: 's' }, view).navigation.screen, 'dashboard');
  step = navigate(step.navigation, { name: 'escape' }, view); assert.equal(step.navigation.composing, false);
  step = navigate(step.navigation, { name: 's' }, view); assert.equal(step.navigation.screen, 'settings');
  step = navigate(step.navigation, { name: 'down' }, view); assert.equal(step.navigation.setting, 1);
  assert.equal(navigate(step.navigation, { name: 'enter' }, view).command, '/auto on');
  step = navigate(step.navigation, { name: 'i' }, view); assert.equal(step.navigation.revealInvite, false);
});
test('invites stay masked by default; role tables and settings are explicit', () => {
  const view = demoView(); view.fixture = false; view.inviteCode = 'CK1.PRIVATE_SENTINEL_DO_NOT_CAPTURE';
  const nav = { ...initialNavigation(), screen: 'invite' as const };
  const masked = renderToString(<Dashboard view={view} navigation={nav} />, { columns: 112 });
  assert.ok(masked.includes('private invite hidden')); assert.ok(!masked.includes('PRIVATE_SENTINEL')); assert.ok(!masked.includes('MOCK'));
  const revealed = renderToString(<Dashboard view={view} navigation={{ ...nav, revealInvite: true }} />, { columns: 112 });
  assert.ok(revealed.includes(view.inviteCode));
  const settings = renderToString(<Dashboard view={view} navigation={{ ...nav, screen: 'settings' }} />, { columns: 112 });
  assert.ok(settings.includes('Share allowance')); assert.ok(settings.includes('Task pickup'));
});
test('composer handles Unicode, paste and editing without turning text into commands', () => {
  let state = { ...initialNavigation(), composing: true };
  state = editComposer(state, 'a🍳b', { name: 'paste' }).navigation; assert.equal(state.cursor, 3);
  state = editComposer(state, '', { name: 'left' }).navigation;
  state = editComposer(state, '', { name: 'backspace' }).navigation; assert.equal(state.input, 'ab');
  state = editComposer(state, 'e', { name: 'e', ctrl: true }).navigation;
  const pasted = editComposer(state, 'enter', { name: 'paste' }); assert.equal(pasted.command, undefined); assert.equal(pasted.navigation.input, 'abenter');
  const oversized = editComposer(state, 'x'.repeat(140_000), { name: 'paste' }); assert.ok(oversized.notice); assert.equal(oversized.navigation.input, 'ab');
  assert.equal(editComposer(pasted.navigation, '', { name: 'enter' }).command, 'abenter');
});
test('settings commands persist real values, while invite commands never put a secret in a notice', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kitchen-settings-')), store = new KitchenStore(root); await store.open();
  const settings = { version: 1 as const, name: 'Mia', harness: 'codex' as const, auto: false, discloseAllowance: false,
    invite: createInvite(store.identity, 'Test', 'Mia'), history: [], ballots: {}, frozen: false };
  const engine = { auto: false, discloseAllowance: false, tasks: new Map(), async announce() {}, async refreshAllowance() {}, async setAuto(value: boolean) { this.auto = value; } };
  const session = { store, settings, engine, async persist() { await store.saveSettings({ ...settings, auto: engine.auto, discloseAllowance: engine.discloseAllowance }); } } as unknown as KitchenSession;
  try {
    const handler = commandHandler(session, new PermissionGate(), () => {});
    assert.equal((await handler('/config')).screen, 'settings');
    await handler('/auto on'); await handler('/limits on');
    assert.equal((await store.settings())!.auto, true); assert.equal((await store.settings())!.discloseAllowance, true);
    assert.equal((await handler('/share-title on')).titleShared, true);
    const invite = await handler('/invite'); assert.equal(invite.screen, 'invite'); assert.ok(!JSON.stringify(invite).includes('CK1.'));
    await assert.rejects(handler('/repo '), /path/);
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});
test('real Ink input can navigate, type shortcut letters and submit the intact prompt', async () => {
  const fake = new EventEmitter() as any;
  fake.engine = { tasks: new Map(), statuses: new Map(), cooks: new Map(), auto: false, discloseAllowance: false, harness: { id: 'codex' }, allowance: unknownAllowance() };
  fake.store = { identity: { key: 'a'.repeat(64) } }; fake.settings = { name: 'Mia' };
  const identity = (await import('../src/identity.js')).newIdentity();
  const invite = createInvite(identity, 'Test Kitchen', 'Mia');
  fake.membership = new (await import('../src/membership.js')).Membership(invite); fake.joining = new Map(); fake.proposals = new Map();
  fake.network = { isConnected: () => false };
  const commands: string[] = [];
  const app = render(<LiveDashboard session={fake} gate={new PermissionGate()} onCommand={async value => { commands.push(value); return {}; }} />);
  try {
    const frame = (): string => app.lastFrame() ?? '';
    await until(() => frame().includes('CODING KITCHEN'), frame);
    app.stdin.write('s'); await until(() => frame().includes('SETTINGS'), frame);
    app.stdin.write('\x1b'); await until(() => frame().includes('OUTGOING'), frame);
    app.stdin.write('n'); await until(() => frame().includes('COMPOSER'), frame);
    let typed = '';
    for (const letter of 'sausage') { app.stdin.write(letter); typed += letter; await until(() => frame().includes(`chef ❯ ${typed}`), frame); }
    assert.ok(app.lastFrame()!.includes('sausage')); assert.equal(commands.length, 0);
    app.stdin.write('\r'); await until(() => commands.length === 1, () => JSON.stringify(commands)); assert.deepEqual(commands, ['sausage']);
  } finally { app.unmount(); app.cleanup(); }
});
