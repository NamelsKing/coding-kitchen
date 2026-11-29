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
import { dashboardFixture } from './support/dashboard.js';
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
async function uiSession(): Promise<KitchenSession> {
  const fake = new EventEmitter() as any;
  fake.engine = { tasks: new Map(), statuses: new Map(), cooks: new Map(), auto: false, discloseAllowance: false, harness: { id: 'codex' }, worktime: { limitHours: null, snapshot: () => ({ usedMs: 0, limitHours: null, remainingMs: null }) }, allowance: unknownAllowance() };
  fake.store = { identity: { key: 'a'.repeat(64) } }; fake.settings = { name: 'Mia' };
  const identity = (await import('../src/identity.js')).newIdentity();
  const invite = createInvite(identity, 'Test Kitchen', 'Mia');
  fake.membership = new (await import('../src/membership.js')).Membership(invite); fake.joining = new Map(); fake.proposals = new Map();
  fake.network = { isConnected: () => false };
  return fake;
}

test('arrows select role-valid task actions and composer letters cannot invoke them', () => {
  const view = dashboardFixture(), nav = initialNavigation();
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
test('completed recipe stages offer follow-up and explicit close without masquerading as closed work', () => {
  const view = dashboardFixture(), task = view.recipes.find(row => row.direction === 'outgoing')!;
  task.state = 'awaiting follow-up'; task.stage = 2; task.closed = false;
  const nav = initialNavigation();
  const followup = navigate(nav, { name: 'f' }, view);
  assert.equal(followup.navigation.input, `/followup ${task.id} `); assert.equal(followup.command, undefined);
  assert.equal(navigate(nav, { name: 'x' }, view).command, `/close ${task.id}`);
  const output = renderToString(<Dashboard view={view} navigation={nav} />, { columns: 112 });
  assert.match(output, /stage done/); assert.match(output, /\[2\]/); assert.match(output, /f follow-up/);
  task.state = 'closed'; task.closed = true;
  assert.equal(navigate(nav, { name: 'f' }, view).navigation.composing, false);
  assert.match(renderToString(<Dashboard view={view} navigation={nav} />, { columns: 112 }), /closed/);
});
test('invites stay masked by default; role tables and settings are explicit', () => {
  const view = dashboardFixture(); view.fixture = false; view.inviteCode = 'CK1.PRIVATE_SENTINEL_DO_NOT_CAPTURE';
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
test('task detail tabs expose response/result and prepare explicit exports; budget and recovery settings stay local', () => {
  const view = dashboardFixture(true), task = view.recipes[0]!;
  task.resultInfo = 'Git diff · 1 changed file\ndiff --git a/recipe.ts b/recipe.ts'; task.delivery = 'Received';
  let nav = initialNavigation();
  const response = renderToString(<Dashboard view={view} navigation={nav} />, { columns: 112 });
  assert.ok(response.includes('RESPONSE')); assert.ok(response.includes(task.text.split('\n')[0]!));
  nav = navigate(nav, { name: 'v' }, view).navigation;
  const result = renderToString(<Dashboard view={view} navigation={nav} />, { columns: 112 });
  assert.ok(result.includes('RESULT')); assert.ok(result.includes('diff --git a/recipe.ts')); assert.ok(result.includes('Received'));
  const exportKey = navigate(nav, { name: 'e' }, view); assert.equal(exportKey.command, undefined); assert.equal(exportKey.navigation.input, `/export ${task.id} `);
  const settings = { ...initialNavigation(), screen: 'settings' as const, setting: 6 };
  assert.equal(navigate(settings, { name: 'enter' }, view).navigation.input, '/hours ');
  assert.equal(navigate({ ...settings, setting: 7 }, { name: 'enter' }, view).command, '/recovery auto');
  assert.equal(view.auto, false);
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
  const fake = await uiSession();
  const commands: string[] = [];
  const app = render(<LiveDashboard session={fake} gate={new PermissionGate()} onCommand={async value => { commands.push(value); return {}; }} />);
  try {
    const frame = (): string => app.lastFrame() ?? '';
    await until(() => frame().includes('CODING KITCHEN'), frame);
    app.stdin.write('s'); await until(() => frame().includes('SETTINGS'), frame);
    app.stdin.write('\x1b'); await until(() => frame().includes('OUTGOING'), frame);
    app.stdin.write('t'); await until(() => frame().includes('COMPOSER'), frame);
    let typed = '';
    for (const letter of 'sausage') { app.stdin.write(letter); typed += letter; await until(() => frame().includes(`chef ❯ ${typed}`), frame); }
    assert.ok(app.lastFrame()!.includes('sausage')); assert.equal(commands.length, 0);
    app.stdin.write('\r'); await until(() => commands.length === 1, () => JSON.stringify(commands)); assert.deepEqual(commands, ['sausage']);
  } finally { app.unmount(); app.cleanup(); }
});
test('real Ink bracketed paste preserves multiline Unicode without interpreting shortcuts or interrupts', async () => {
  const commands: string[] = [];
  const app = render(<LiveDashboard session={await uiSession()} gate={new PermissionGate()} onCommand={async value => { commands.push(value); return {}; }} />);
  const frame = (): string => app.lastFrame() ?? '';
  try {
    await until(() => frame().includes('CODING KITCHEN'), frame);
    app.stdin.write('\x1b[20'); app.stdin.write('0~s\r\n');
    app.stdin.write('/quit\t🍳\x03'); app.stdin.write('\rend\x1b[201~');
    await until(() => frame().includes('COMPOSER') && frame().includes('end'), frame);
    assert.deepEqual(commands, []); assert.ok(!frame().includes('[200~')); assert.ok(!frame().includes('SETTINGS'));
    app.stdin.write('\r'); await until(() => commands.length === 1, () => JSON.stringify(commands));
    assert.deepEqual(commands, ['s\n/quit\t🍳\nend']);
    app.stdin.write('t'); await until(() => frame().includes('COMPOSER'), frame);
    app.stdin.write('keep'); await until(() => frame().includes('chef ❯ keep'), frame);
    app.stdin.write(`\x1b[200~${'x'.repeat(140_000)}\x1b[201~`);
    await until(() => frame().includes('128 KiB'), frame);
    assert.ok(frame().includes('chef ❯ keep')); assert.equal(commands.length, 1);
    app.stdin.write('\x03'); await until(() => commands.length === 2, () => JSON.stringify(commands));
    assert.equal(commands[1], '/quit');
  } finally { app.unmount(); app.cleanup(); }
});
test('Ctrl+V reads only on request, inserts at cursor and discards stale clipboard results', async () => {
  const commands: string[] = []; let reads = 0, delayed = false, fail = false, resolveRead!: (text: string) => void;
  const clipboardReader = async (): Promise<string> => {
    reads++;
    if (fail) throw new Error('Clipboard unavailable');
    if (delayed) return new Promise(resolve => { resolveRead = resolve; });
    return reads === 1 ? 'a🍳c' : 'b\r\nline';
  };
  const app = render(<LiveDashboard session={await uiSession()} gate={new PermissionGate()} clipboardReader={clipboardReader} onCommand={async value => { commands.push(value); return {}; }} />);
  const frame = (): string => app.lastFrame() ?? '';
  try {
    await until(() => frame().includes('CODING KITCHEN'), frame); assert.equal(reads, 0);
    app.stdin.write('\x16'); await until(() => frame().includes('a🍳c'), frame); assert.equal(reads, 1); assert.deepEqual(commands, []);
    app.stdin.write('\x1b[D'); app.stdin.write('\x16');
    await until(() => frame().includes('linec'), frame);
    app.stdin.write('\r'); await until(() => commands.length === 1, () => JSON.stringify(commands));
    assert.equal(commands[0], 'a🍳b\nlinec');
    app.stdin.write('t'); await until(() => frame().includes('COMPOSER'), frame);
    delayed = true; app.stdin.write('\x16'); await until(() => reads === 3, () => String(reads));
    app.stdin.write('safe'); await until(() => frame().includes('chef ❯ safe'), frame);
    resolveRead('STALE'); await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve));
    assert.ok(!frame().includes('STALE')); assert.ok(frame().includes('chef ❯ safe'));
    delayed = false; fail = true; app.stdin.write('\x16'); await until(() => frame().includes('Clipboard unavailable'), frame);
    assert.ok(frame().includes('chef ❯ safe')); assert.equal(commands.length, 1);
  } finally { app.unmount(); app.cleanup(); }
});
