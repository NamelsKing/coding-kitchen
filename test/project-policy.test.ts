import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ProjectIdSchema, ProjectPolicySchema, denyAllProjects, editProjectRule, setLocalSource, projectAllowed } from '../src/project-policy.js';
import { setup, until } from './support/engine.js';
import { git } from '../src/workspace.js';
import { TaskMessage } from '../src/tasks.js';
import { KitchenStore } from '../src/store.js';
import { KitchenSession } from '../src/session.js';
import { Membership, createInvite } from '../src/membership.js';
import { newIdentity } from '../src/identity.js';
import { AcpHarness, unknownAllowance, type HarnessResult } from '../src/harness.js';
import { commandHandler } from '../src/commands.js';
import { PermissionGate } from '../src/ui.js';
const result = { text: 'completed', completed: true, stopReason: 'end_turn' };

test('policy is default-deny, requester-bound, kind-specific and rejects paths or remote policy fields', () => {
  const a = 'a'.repeat(64), b = 'b'.repeat(64), empty = denyAllProjects();
  for (const kind of ['question', 'code', 'files'] as const) assert.equal(projectAllowed(empty, a, kind, 'alpha'), false);
  const policy = editProjectRule(empty, a, rule => { rule.projects.push('alpha'); });
  assert(projectAllowed(policy, a, 'code', 'alpha')); assert(!projectAllowed(policy, b, 'code', 'alpha'));
  assert(!projectAllowed(policy, a, 'question', 'alpha')); assert(!projectAllowed(policy, a, 'files', 'alpha'));
  assert(!projectAllowed(policy, a, 'code')); assert.equal(empty.rules.length, 0);
  for (const id of ['/private/project', '../alpha', 'a/b', 'A', '', 'x'.repeat(65), 'a\n']) assert.equal(ProjectIdSchema.safeParse(id).success, false);
  assert.equal(ProjectPolicySchema.safeParse({ ...policy, hostRoot: '/' }).success, false);
  assert.equal(ProjectPolicySchema.safeParse({ version: 1, rules: [...policy.rules, ...policy.rules] }).success, false);
  assert.equal(TaskMessage.safeParse({ type: 'task.offer', taskId: randomUUID(), attempt: randomUUID(), kind: 'question', title: 'x', createdAt: new Date().toISOString(), timeoutMs: 1000, projectPolicy: policy }).success, false);
});

test('default-deny declines before prompt/source transfer, even with automatic pickup', async () => {
  const s = await setup(async () => result, true, () => ({ projectPolicy: denyAllProjects() }));
  try {
    const [a, b] = s.engines; const task = await a!.submit('PRIVATE_PROMPT', { worker: b!.key });
    await until(() => task.state === 'declined'); assert.equal(s.calls(), 0); assert(!b!.tasks.has(task.id));
    assert(!s.nets[1]!.messages.some((m: any) => ['task.payload', 'transfer.start'].includes(m.type)));
    assert(!JSON.stringify(s.nets[1]!.messages).includes('PRIVATE_PROMPT'));
    assert.equal(s.engines[0]!.cooks.get(b!.key)!.presence.accepting, false);
  } finally { await s.close(); }
});

test('same project ID from a different authenticated requester cannot run; kinds have separate grants', async () => {
  const s = await setup(async task => { await writeFile(join(task.cwd, 'answer.txt'), 'public fixture'); return result; }, true);
  try {
    const [a, b, c] = s.engines;
    await b!.setProjectPolicy(editProjectRule(denyAllProjects(), a!.key, rule => { rule.projects = ['alpha']; }));
    const repo = join(s.root, 'repo'); await mkdir(repo); await git(repo, ['init', '--quiet']); await writeFile(join(repo, 'base'), 'base');
    await git(repo, ['add', '.']); await git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '--quiet', '-m', 'base']);
    await assert.rejects(a!.submit('no ID', { repository: repo, worker: b!.key }));
    const own = await a!.submit('allowed', { repository: repo, projectId: 'alpha', worker: b!.key }); await until(() => own.state === 'done');
    const start = s.nets[1]!.messages.length;
    const spoof = await c!.submit('OTHER_PRIVATE_PROMPT', { repository: repo, projectId: 'alpha', worker: b!.key }); await until(() => spoof.state === 'declined');
    assert(!JSON.stringify(s.nets[1]!.messages.slice(start)).includes('OTHER_PRIVATE_PROMPT'));
    const question = await a!.submit('question', { worker: b!.key }); await until(() => question.state === 'declined');
    const files = await a!.submit('files', { kind: 'files', worker: b!.key }); await until(() => files.state === 'declined');
    assert.equal(s.calls(), 1);
    await b!.setProjectPolicy(editProjectRule(b!.projectPolicy, a!.key, rule => { rule.questions = true; }));
    const yes = await a!.submit('allowed question', { worker: b!.key }); await until(() => yes.state === 'done'); assert.equal(s.calls(), 2);
    assert(!s.nets[2]!.messages.some((m: any) => m.type === 'task.status' && 'projectId' in m));
  } finally { await s.close(); }
});

test('revocation after acceptance blocks delayed private input without launching a harness', async () => {
  const s = await setup(async () => result);
  try {
    const [a, b] = s.engines; s.nets[0]!.dropped.add('task.payload');
    const task = await a!.submit('PRIVATE_INPUT', { worker: b!.key }); await until(() => b!.tasks.has(task.id)); await b!.accept(task.id);
    await until(() => task.state === 'cooking'); await b!.setProjectPolicy(denyAllProjects()); await until(() => task.state === 'interrupted');
    const count = s.notices.length;
    s.nets[0]!.dropped.delete('task.payload');
    await s.nets[0]!.send(b!.key, { type: 'task.payload', taskId: task.id, attempt: task.attempt, prompt: 'LATE_PRIVATE_INPUT', checkpoint: false, note: '' });
    await until(() => s.notices.length > count); assert.equal(s.calls(), 0); assert.equal(b!.tasks.get(task.id)!.state, 'cancelled');
  } finally { await s.close(); }
});

test('revocation aborts running work and rejects its eventual response and queued stream', async () => {
  let finish!: (result: HarnessResult) => void, aborted = false;
  const s = await setup(async task => { task.signal!.addEventListener('abort', () => { aborted = true; }); return new Promise(resolve => { finish = resolve; }); }, true);
  try {
    const [a, b] = s.engines; const task = await a!.submit('work', { worker: b!.key }); await until(() => s.calls() === 1);
    await b!.setProjectPolicy(denyAllProjects()); assert(aborted); await until(() => task.state === 'interrupted');
    finish({ ...result, text: 'LATE_PRIVATE_RESULT' }); await b!.stop();
    assert.equal(b!.tasks.get(task.id)!.state, 'cancelled'); assert.equal(b!.tasks.get(task.id)!.delivery, undefined);
    assert(!JSON.stringify(s.nets[0]!.messages).includes('LATE_PRIVATE_RESULT'));
  } finally { finish?.(result); await s.close(); }
});

test('policy is rechecked after runtime accounting yields and before the harness is called', async () => {
  const s = await setup(async () => result, true); let release!: () => void;
  try {
    const [a, b] = s.engines, original = b!.worktime.begin.bind(b!.worktime); let waiting = false;
    b!.worktime.begin = async () => { await original(); waiting = true; await new Promise<void>(resolve => { release = resolve; }); };
    const task = await a!.submit('work', { worker: b!.key }); await until(() => waiting);
    await b!.setProjectPolicy(denyAllProjects()); release(); await b!.stop();
    assert.equal(s.calls(), 0); assert.equal(b!.tasks.get(task.id)!.state, 'cancelled');
  } finally { release?.(); await s.close(); }
});

test('policy grants never enable an ACP adapter without an isolation backend', async () => {
  const s = await setup(async () => result);
  try {
    const [a, b] = s.engines; b!.harness = new AcpHarness('codex', { command: '/must-not-launch', args: [] });
    const task = await a!.submit('work', { worker: b!.key }); await until(() => b!.tasks.has(task.id));
    await assert.rejects(b!.accept(task.id), /Execution disabled/); assert.equal(s.calls(), 0);
  } finally { await s.close(); }
});

test('revocation while requester is offline suppresses the saved outbox and is reported on return', async () => {
  let finish!: (result: HarnessResult) => void;
  const s = await setup(async () => new Promise(resolve => { finish = resolve; }), true, () => ({ heartbeatMs: 60_000 }));
  try {
    const [a, b] = s.engines, [an, bn] = s.nets;
    const task = await a!.submit('work', { worker: b!.key }); await until(() => s.calls() === 1);
    an!.links.delete(b!.key); bn!.links.delete(a!.key); an!.emit('disconnected', b!.key); bn!.emit('disconnected', a!.key);
    finish({ ...result, text: 'WITHHELD_PRIVATE_RESULT' }); await until(() => b!.tasks.get(task.id)?.state === 'done');
    await b!.setProjectPolicy(denyAllProjects()); assert.equal(b!.tasks.get(task.id)!.delivery!.discarded, true);
    an!.links.set(b!.key, bn!); bn!.links.set(a!.key, an!); an!.emit('connected'); bn!.emit('connected');
    await a!.checkHealth(); await until(() => task.state === 'interrupted');
    assert(!JSON.stringify(an!.messages).includes('WITHHELD_PRIVATE_RESULT')); assert.equal(task.text, '');
  } finally { finish?.(result); await s.close(); }
});

test('local commands persist exact requester grants and outgoing project choice; snapshots cannot mutate policy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kitchen-policy-')), store = new KitchenStore(root); await store.open();
  const invite = createInvite(store.identity, 'Policy fixture', 'Cook'), peer = newIdentity(), m = new Membership(invite);
  const proposal = m.propose(store.identity, { type: 'admit', member: { key: peer.key, name: 'Requester' } }); m.commit(m.certify(proposal, [await m.vote(store.identity, proposal, true, async () => {})]));
  const settings = { version: 1 as const, name: 'Cook', harness: 'codex' as const, auto: false, discloseAllowance: false, invite, history: m.history, ballots: {}, frozen: false };
  await store.saveSettings(settings);
  const session = new KitchenSession(store, settings, { id: 'custom', async allowance() { return unknownAllowance(); }, async run() { return result; } });
  try {
    assert.equal(session.engine.projectPolicy.rules.length, 0);
    const command = commandHandler(session, new PermissionGate(), () => {});
    assert((await command('/projects')).notice!.includes('Member rules: 0; explicit denials: 0'));
    await command(`/project allow ${peer.key} alpha`); await command(`/questions ${peer.key} on`);
    assert.deepEqual((await store.settings())!.projectPolicy!.rules, [{ requester: peer.key, projects: ['alpha'], questions: true, files: false }]);
    const snapshot = session.engine.projectPolicy; snapshot.rules[0]!.files = true;
    assert(!projectAllowed(session.engine.projectPolicy, peer.key, 'files'));
    assert.equal((await command('/project alpha')).projectId, 'alpha');
    await command('/repo /some/local/repo'); await assert.rejects(command('/project ../private'));
    await command(`/project deny ${peer.key} alpha`); await command(`/questions ${peer.key} off`); assert.equal((await store.settings())!.projectPolicy!.rules.length, 0);
    await session.setProjectPolicy(setLocalSource(session.engine.projectPolicy, 'alpha', true, 'f'.repeat(64)));
    await assert.rejects(command(`/project allow ${peer.key} alpha`), /explicitly allow/);
    assert.equal(session.engine.projectPolicy.rules.length, 0);
    assert.match((await command(`/project allow ${peer.key} alpha source`)).notice!, /committed local source/);
    await session.setProjectPolicy(denyAllProjects());
    const save = store.saveSettings.bind(store); store.saveSettings = async () => { throw new Error('fixture I/O failure'); };
    await assert.rejects(session.setProjectPolicy(editProjectRule(denyAllProjects(), peer.key, rule => { rule.questions = true; })));
    assert.equal(session.engine.projectPolicy.rules.length, 0); store.saveSettings = save;
  } finally { await session.stop(); await rm(root, { recursive: true, force: true }); }
});
