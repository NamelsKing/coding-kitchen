import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { render } from 'ink-testing-library';
import { KitchenStore, atomicJson } from '../src/store.js';
import { archiveKitchen, enterKitchen } from '../src/kitchen-lifecycle.js';
import { AppActions } from '../src/app-actions.js';
import { KitchenSession } from '../src/session.js';
import { denyAllProjects, editProjectRule, projectAllowed, setKitchenScope, setRequesterPermission } from '../src/project-policy.js';
import { FlowPanel, form, menu, type Flow } from '../src/workflow.js';
import { Membership, encodeInvite } from '../src/membership.js';
import { newIdentity } from '../src/identity.js';
import { unknownAllowance } from '../src/harness.js';
import { setup, until } from './support/engine.js';

const parent = join(tmpdir(), 'codex-scratch', 'coding-kitchen', 'guided-workflow-tests');
async function state() { await mkdir(parent, { recursive: true }); const root = await mkdtemp(join(parent, 'state-')); const store = new KitchenStore(root); await store.open(); return { store, root }; }
const result = { text: 'Finished', completed: true, stopReason: 'end_turn' };

test('kitchen project scope supports admitted members and revoking removes old explicit grants', async () => {
  const key = 'a'.repeat(64), original = editProjectRule(denyAllProjects(), key, r => { r.projects = ['app']; r.questions = true; });
  const shared = setKitchenScope(original, 'code', true, 'app');
  assert(projectAllowed(shared, 'b'.repeat(64), 'code', 'app'));
  assert(!projectAllowed(shared, key, 'files'));
  const disabled = setKitchenScope(shared, 'code', false, 'app');
  assert(!projectAllowed(disabled, key, 'code', 'app')); assert(projectAllowed(original, key, 'code', 'app'));
  assert(!projectAllowed(setKitchenScope(original, 'question', false), key, 'question'));
});

test('admitted-member scope cannot execute a removed requester, including delayed private payload', async () => {
  const s = await setup(async () => result);
  try {
    const [, cook, chief] = s.engines;
    await cook!.setProjectPolicy(setKitchenScope(denyAllProjects(), 'question', true));
    s.nets[2]!.dropped.add('task.payload');
    const task = await chief!.submit('Private', { worker: cook!.key });
    await until(() => cook!.tasks.has(task.id)); await cook!.accept(task.id);
    const m = s.nets[1]!.membership, founder = s.stores[0]!.identity;
    const proposal = m.propose(founder, { type: 'remove', key: chief!.key });
    m.commit(m.certify(proposal, [await m.vote(founder, proposal, true, async () => {})]));
    await cook!.membershipChanged();
    s.nets[2]!.dropped.delete('task.payload');
    await s.nets[2]!.send(cook!.key, { type: 'task.payload', taskId: task.id, attempt: task.attempt, prompt: 'LATE', checkpoint: false, note: '' });
    await cook!.stop(); assert.equal(s.calls(), 0); assert.notEqual(cook!.tasks.get(task.id)?.state, 'cooking');
  } finally { await s.close(); }
});

test('leaving archives kitchen state, retains runtime/source/budget and never loads old recipes into the next kitchen', async () => {
  const { root, store } = await state(); let active = store;
  try {
    const old = await enterKitchen(store, 'create', 'First', 'Alex'); old.dailyHours = 4; await store.saveSettings(old);
    const key = store.identity.key, id = randomUUID();
    await store.save('recipes.json', { version: 1, recipes: [{ id }] });
    await store.save(`recipe-${id}.json`, { prompt: 'PRIVATE OLD PROMPT' });
    await store.save('credential-runtime.json', { marker: 'KEEP LOGIN' });
    await store.save('projects.json', { version: 1, projects: [] });
    await mkdir(join(root, 'recipes'), { mode: 0o700 });
    await store.close(); active = new KitchenStore(root); await active.open();
    const archive = await archiveKitchen(active, old);
    assert.equal(await active.settings(), null); assert.equal(await active.read('recipes.json'), null);
    assert.equal(await active.read(`recipe-${id}.json`), null);
    assert.match(await readFile(join(archive, `recipe-${id}.json`), 'utf8'), /PRIVATE OLD PROMPT/);
    assert.deepEqual(await active.read('credential-runtime.json'), { marker: 'KEEP LOGIN' });
    assert.deepEqual(await active.read('projects.json'), { version: 1, projects: [] });
    const fresh = await enterKitchen(active, 'create', 'Next', 'Alex');
    assert.equal(fresh.dailyHours, 4); assert.equal(fresh.projectPolicy, undefined); assert.equal(fresh.auto, false);
    assert.equal(active.identity.key, key); assert.equal(fresh.history.length, 0);
    assert.notEqual(old.invite.genesis.body.kitchenId, fresh.invite.genesis.body.kitchenId);
    const competitor = new KitchenStore(root); await assert.rejects(competitor.open(), /another kitchen process/);
  } finally { await active.close(); await rm(root, { recursive: true, force: true }); }
});

test('interrupted leave finishes under ownership before settings can be reused', async () => {
  const { root, store } = await state(); let active = store;
  try {
    await enterKitchen(store, 'create', 'Old', 'Sam');
    const archive = randomUUID(); await store.save('recipes.json', { version: 1, recipes: [] });
    await atomicJson(join(root, 'leaving.json'), { version: 1, archive, names: ['recipes.json', 'kitchen.json'] });
    await store.close(); active = new KitchenStore(root); await active.open();
    assert.equal(await active.settings(), null); assert.equal(await active.read('recipes.json'), null);
    assert((await readdir(join(root, 'kitchen-history', archive))).includes('kitchen.json'));
    assert(!(await readdir(root)).includes('leaving.json'));
  } finally { await active.close(); await rm(root, { recursive: true, force: true }); }
});

test('guided forms preserve pasted multiline Unicode, reject oversized paste, and never execute typed commands', async () => {
  const submitted: string[][] = []; let next: Flow | null | undefined;
  const app = render(<FlowPanel flow={form('WRITE RECIPE', [{ label: 'Task' }, { label: 'Title' }], async values => { submitted.push(values); return null; })} onChange={value => { next = value; }} />);
  try {
    const frame = () => app.lastFrame() ?? '';
    await until(() => frame().includes('WRITE RECIPE'));
    app.stdin.write('\x1b[200~Fix 🍳\r\n/quit\x03\x1b[201~');
    await until(() => frame().includes('Fix 🍳'));
    app.stdin.write(`\x1b[200~${'x'.repeat(140_000)}\x1b[201~`); await until(() => frame().includes('128 KiB'));
    app.stdin.write('\r'); app.stdin.write('Parser'); await until(() => frame().includes('Parser'));
    assert.equal(submitted.length, 0); app.stdin.write('\r'); await until(() => submitted.length === 1);
    assert.deepEqual(submitted[0], ['Fix 🍳\n/quit', 'Parser']); assert.equal(next, null);
  } finally { app.unmount(); app.cleanup(); }
});

test('chief sends without a backend, while Accept and Auto route to backend setup without launching', async () => {
  const { store, root } = await state();
  try {
    const settings = await enterKitchen(store, 'create', 'Test', 'Alex');
    const session = new KitchenSession(store, settings, { id: 'codex', executionReady: false, allowance: async () => unknownAllowance(), run: async () => { throw new Error('must not launch'); } });
    const commands: string[] = [], results: unknown[] = [];
    const actions = new AppActions(session, { command: async line => { commands.push(line); return {}; }, result: value => results.push(value), leave() {}, suspend: async action => action() });
    const recipe = await actions.recipeOptions(); assert(recipe.choices!.some(c => c.label === 'Question'));
    const cook = await recipe.choices![0]!.run(); const write = await cook!.choices![0]!.run();
    let sent = false;
    session.engine.submit = async () => { sent = true; return { id: randomUUID(), state: 'queued' } as any; };
    await write!.submit!(['Question', '']); assert(sent);
    const taskId = randomUUID(); session.engine.tasks.set(taskId, { id: taskId, title: 'Question', requester: 'a'.repeat(64), worker: store.identity.key, state: 'offered' } as any);
    const taskMenu = await actions.task(taskId); const backend = await taskMenu.choices![0]!.run();
    assert.equal(backend!.title, 'BACKEND'); assert.match(backend!.description!, /No ready backend/); assert.equal(commands.length, 0);
    const auto = await actions.settings().choices![0]!.run(); assert.equal(auto!.title, 'BACKEND'); assert.equal(commands.length, 0);
    await session.network.stop();
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});


test('terminal mouse selects a named menu action and never inserts mouse reports into a form', async () => {
  let picked = false;
  const flow = menu('NAMED COOKS', [{ label: 'Alex', run: () => { picked = true; return null; } }]);
  const app = render(<FlowPanel flow={flow} onChange={() => {}} />);
  try {
    await until(() => (app.lastFrame() ?? '').includes('Alex'));
    const row = (app.lastFrame() ?? '').split('\n').findIndex(line => line.includes('Alex')) + 1;
    app.stdin.write(`\x1b[<0;5;${row}M`); await until(() => picked);
  } finally { app.unmount(); app.cleanup(); }
});


test('rejoining the same invite retains certified history, unresolved ballots and frozen state', async () => {
  const { root, store } = await state();
  try {
    const settings = await enterKitchen(store, 'create', 'Original', 'Alex');
    const member = newIdentity(), m = new Membership(settings.invite);
    const admit = m.propose(store.identity, { type: 'admit', member: { key: member.key, name: 'Sam' } });
    m.commit(m.certify(admit, [await m.vote(store.identity, admit, true, async () => {})]));
    const lock = m.propose(store.identity, { type: 'lock' }); await m.vote(store.identity, lock, true, async () => {});
    settings.history = m.history; settings.ballots = m.savedBallots; settings.frozen = true;
    await store.saveSettings(settings); await archiveKitchen(store, settings);
    const restored = await enterKitchen(store, 'join', encodeInvite(settings.invite), 'Alex');
    assert.deepEqual(restored.history, settings.history); assert.deepEqual(restored.ballots, settings.ballots); assert.equal(restored.frozen, true);
    assert.equal(new Membership(restored.invite, restored.history, restored.ballots, restored.frozen).state.members.length, 2);
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test('per-member revocations override shared scopes and can be explicitly re-enabled', () => {
  const key = 'a'.repeat(64);
  let policy = setKitchenScope(setKitchenScope(setKitchenScope(denyAllProjects(), 'question', true), 'files', true), 'code', true, 'app');
  for (const kind of ['question', 'files', 'code'] as const) {
    policy = setRequesterPermission(policy, key, kind, false, kind === 'code' ? 'app' : undefined);
    assert(!projectAllowed(policy, key, kind, 'app')); assert(projectAllowed(policy, 'b'.repeat(64), kind, 'app'));
    policy = setRequesterPermission(policy, key, kind, true, kind === 'code' ? 'app' : undefined);
    assert(projectAllowed(policy, key, kind, 'app'));
  }
});

test('terminal Paste invalidates a pending clipboard read in a guided invite field', async () => {
  let resolveRead!: (value: string) => void; let submitted: string[] | undefined;
  const app = render(<FlowPanel flow={form('JOIN', [{ label: 'Invite' }], async values => { submitted = values; return null; })} onChange={() => {}} clipboardReader={() => new Promise(resolve => { resolveRead = resolve; })} />);
  try {
    await until(() => (app.lastFrame() ?? '').includes('JOIN')); app.stdin.write('\x16'); await until(() => !!resolveRead);
    app.stdin.write('\x1b[200~CK1.CURRENT\x1b[201~'); await until(() => (app.lastFrame() ?? '').includes('CK1.CURRENT'));
    resolveRead('STALE'); await new Promise(resolve => setTimeout(resolve, 10)); app.stdin.write('\r'); await until(() => !!submitted);
    assert.deepEqual(submitted, ['CK1.CURRENT']);
  } finally { app.unmount(); app.cleanup(); }
});


test('accepting from a stale guided panel cannot authorize a replacement offer', async () => {
  const s = await setup(async () => result);
  try {
    const [chief, cook] = s.engines; const task = await chief!.submit('First', { worker: cook!.key });
    await until(() => cook!.tasks.has(task.id)); const incoming = cook!.tasks.get(task.id)!;
    const expected = { record: incoming, baseCommit: incoming.baseCommit, stage: incoming.stage, attempt: incoming.attempt, requester: incoming.requester, kind: incoming.kind, projectId: incoming.projectId, title: incoming.title, timeoutMs: incoming.timeoutMs, createdAt: incoming.createdAt };
    incoming.attempt = randomUUID(); await assert.rejects(cook!.accept(task.id, expected), /offer changed/);
    assert.equal(incoming.state, 'offered'); assert.equal(s.calls(), 0);
  } finally { await s.close(); }
});

test('concurrent project edits compose from the latest committed policy without losing a denial', async () => {
  const { root, store } = await state();
  const settings = await enterKitchen(store, 'create', 'Test', 'Alex');
  const session = new KitchenSession(store, settings, { id: 'custom', allowance: async () => unknownAllowance(), run: async () => result });
  try {
    await session.setProjectPolicy(setKitchenScope(denyAllProjects(), 'question', true));
    const a = 'a'.repeat(64), b = 'b'.repeat(64);
    await Promise.all([session.updateProjectPolicy(current => setRequesterPermission(current, a, 'question', false)), session.updateProjectPolicy(current => setRequesterPermission(current, b, 'files', true))]);
    assert(!projectAllowed(session.engine.projectPolicy, a, 'question')); assert(projectAllowed(session.engine.projectPolicy, b, 'files'));
  } finally { await session.stop(); await rm(root, { recursive: true, force: true }); }
});

test('backend configuration serializes with harness switches and remains denied until action completion', async () => {
  const { root, store } = await state();
  const settings = await enterKitchen(store, 'create', 'Test', 'Alex');
  const session = new KitchenSession(store, settings, { id: 'codex', executionReady: true, allowance: async () => unknownAllowance(), run: async () => result });
  let release!: () => void, entered = false;
  try {
    const configuring = session.configureBackend(async () => { entered = true; await new Promise<void>(resolve => { release = resolve; }); });
    await until(() => entered); const switching = session.setHarness('pi');
    assert.equal(session.engine.harness.executionReady, false); assert.equal(session.settings.harness, 'codex');
    release(); await Promise.all([configuring, switching]); assert.equal(session.settings.harness, 'pi'); assert.equal(session.engine.harness.executionReady, false);
  } finally { release?.(); await session.stop(); await rm(root, { recursive: true, force: true }); }
});
