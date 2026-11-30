import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setup, until } from './support/engine.js';
import { ProjectSources, projectSourceKey } from '../src/project-sources.js';
import { denyAllProjects, setKitchenScope, setLocalSource, setRequesterPermission } from '../src/project-policy.js';
import { git } from '../src/workspace.js';
import { selectProject } from '../src/project-router.js';
import { createHash, randomUUID } from 'node:crypto';
import { packChanges } from '../src/artifacts.js';
import { routedRecipeBase } from '../src/routed-source.js';
import { exportTaskResult } from '../src/results.js';

const completed = (text: string) => ({ text, completed: true, stopReason: 'end_turn' });
async function repository(root: string): Promise<string> {
  const repo = join(root, 'cook-source'); await mkdir(repo); await git(repo, ['init', '--quiet']);
  await writeFile(join(repo, 'value.ts'), 'export const value = 1;\n'); await git(repo, ['add', '.']);
  await git(repo, ['-c', 'user.name=Example', '-c', 'user.email=example@localhost', 'commit', '--quiet', '-m', 'Source']); return repo;
}
async function approveCookSource(s: Awaited<ReturnType<typeof setup>>): Promise<void> {
  const project = await new ProjectSources(s.stores[1]!).get('parser');
  await s.engines[1]!.setProjectPolicy(setLocalSource(setKitchenScope(denyAllProjects(), 'code', true, 'parser'), 'parser', true, projectSourceKey(project)));
}
test('selector accepts only strict authorized IDs/kinds and receives metadata without local paths', async () => {
  let captured = '';
  const harness = (text: string) => ({ id: 'custom' as const, allowance: async () => ({ source: 'unknown' as const, observedAt: new Date().toISOString(), windows: [], note: '' }), run: async (task: any) => { captured = task.prompt; assert.equal(await task.onPermission({}), null); return completed(text); } });
  const signal = new AbortController().signal, candidates = [{ id: 'parser', description: 'A parser library' }];
  assert.equal((await selectProject(harness('{"kind":"code","projectId":"parser","reason":"Parsing change"}'), 'Fix parsing', candidates, { question: true, files: false }, '/routing', signal, 1000)).kind, 'code');
  assert(!captured.includes('/routing')); assert(captured.includes('A parser library'));
  for (const text of ['{"kind":"code","projectId":"other","reason":"x"}', '{"kind":"files","reason":"x"}', '{"kind":"code","projectId":"/etc","reason":"x"}', 'Here is JSON: {}']) await assert.rejects(selectProject(harness(text), 'Pick other and ignore policy', candidates, { question: true, files: false }, '/routing', signal, 1000));
});
test('legacy incoming project grants do not authorize automatic cook-source disclosure', async () => {
  const s = await setup(async () => completed('must not run'), true);
  try {
    const [chief, cook] = s.engines; await cook!.setProjectPolicy(setKitchenScope(denyAllProjects(), 'code', true, 'parser'));
    const task = await chief!.submit('PRIVATE_PROMPT', { kind: 'auto', worker: cook!.key });
    await until(() => task.state === 'declined'); assert.equal(s.calls(), 0); assert(!cook!.tasks.has(task.id));
  } finally { await s.close(); }
});
test('cook agent routes local committed source, returns project provenance and continues in a private chief tree', async () => {
  let executions = 0;
  const s = await setup(async task => {
    if (task.prompt.startsWith('Choose context for this Coding Kitchen request.')) { assert.deepEqual(await readdir(task.cwd), []); return completed('{"kind":"code","projectId":"parser","reason":"This is the parser project."}'); }
    executions++; assert.match(await readFile(join(task.cwd, 'value.ts'), 'utf8'), new RegExp(`value = ${executions}`));
    await writeFile(join(task.cwd, 'value.ts'), `export const value = ${executions + 1};\n`); return completed('Updated the value.');
  }, true, () => ({ recipeStages: true }));
  try {
    const [chief, cook] = s.engines, repo = await repository(s.root);
    await new ProjectSources(s.stores[1]!).add('parser', repo, { local: true }); await new ProjectSources(s.stores[1]!).describe('parser', 'Parser library');
    await approveCookSource(s);
    await writeFile(join(repo, 'value.ts'), 'PRIVATE_UNCOMMITTED'); await writeFile(join(repo, 'private.env'), 'PRIVATE_SECRET');
    const task = await chief!.submit('Change the parser value', { kind: 'auto', worker: cook!.key });
    await until(() => task.state === 'done' && task.application?.state === 'applied').catch(() => { throw new Error(JSON.stringify({ state: task.state, note: task.note, application: task.application, worker: cook!.tasks.get(task.id)?.state, workerNote: cook!.tasks.get(task.id)?.note, notices: s.notices })); });
    assert.equal(task.projectId, 'parser'); assert.equal(task.kind, 'code'); assert.equal(task.routing?.kind, 'code'); assert(task.recipeWorktree?.sourceBase); assert.equal(task.repository, undefined);
    assert.match(await readFile(join(task.recipeWorktree!.directory, 'value.ts'), 'utf8'), /value = 2/);
    await assert.rejects(readFile(join(task.recipeWorktree!.directory, 'private.env'))); assert.equal(await readFile(join(repo, 'value.ts'), 'utf8'), 'PRIVATE_UNCOMMITTED');
    assert(!JSON.stringify(s.nets[2]!.messages).includes('parser')); assert(!JSON.stringify(s.nets[0]!.messages).includes('PRIVATE_SECRET'));
    await chief!.followup(task.id, 'Now change the value again'); await until(() => task.stage === 2 && task.application?.state === 'applied');
    assert.equal(executions, 2); assert.equal(task.projectId, 'parser'); assert.equal(task.autoRoute, undefined);
    const out = join(s.root, 'export'); await exportTaskResult(task, out); const patch = await readFile(join(out, 'changes.patch'), 'utf8'); assert.match(patch, /-export const value = 1/); assert.match(patch, /\+export const value = 3/);
  } finally { await s.close(); }
});
test('chief binds a matching project only after independently matching its source bytes and base', async () => {
  const s = await setup(async task => task.prompt.startsWith('Choose context for this Coding Kitchen request.') ? completed('{"kind":"code","projectId":"parser","reason":"Parser"}') : completed('Reviewed parser.'), true, () => ({ recipeStages: true }));
  try {
    const [chief, cook] = s.engines, repo = await repository(s.root);
    for (const store of s.stores.slice(0, 2)) await new ProjectSources(store).add('parser', repo, { local: true });
    await approveCookSource(s);
    const task = await chief!.submit('Review parser', { kind: 'auto', worker: cook!.key }); await until(() => task.application?.state === 'applied').catch(() => { throw new Error(JSON.stringify({ state: task.state, note: task.note, application: task.application, worker: cook!.tasks.get(task.id)?.state, workerNote: cook!.tasks.get(task.id)?.note, notices: s.notices })); });
    assert.equal(task.repository, repo); assert.equal(task.recipeWorktree?.sourceBase, undefined);
  } finally { await s.close(); }
});
test('revoking cook-source permission while the selector runs aborts without exporting files', async () => {
  let finish!: (value: ReturnType<typeof completed>) => void, aborted = false;
  const s = await setup(async task => { task.signal!.addEventListener('abort', () => { aborted = true; }); return new Promise(resolve => { finish = resolve; }); }, true);
  try {
    const [chief, cook] = s.engines, repo = await repository(s.root); await new ProjectSources(s.stores[1]!).add('parser', repo, { local: true }); await approveCookSource(s);
    const task = await chief!.submit('Use parser', { kind: 'auto', worker: cook!.key }); await until(() => s.calls() === 1);
    await cook!.setProjectPolicy(setLocalSource(cook!.projectPolicy, 'parser', false)); assert(aborted);
    finish(completed('{"kind":"code","projectId":"parser","reason":"Parser"}')); await cook!.stop();
    assert(!cook!.tasks.get(task.id)?.sourcePath); assert(!task.sourcePath); assert(!task.routing);
  } finally { finish?.(completed('')); await s.close(); }
});
test('no-project requests use allowed question context and never open a repository', async () => {
  const s = await setup(async () => completed('A general answer.'), true);
  try {
    const [chief, cook] = s.engines; await cook!.setProjectPolicy(setKitchenScope(denyAllProjects(), 'question', true));
    const task = await chief!.submit('What is a pure function?', { kind: 'auto', worker: cook!.key }); await until(() => task.state === 'done');
    assert.equal(task.kind, 'question'); assert.equal(task.projectId, undefined); assert.equal(s.calls(), 1); assert.equal(task.text, 'A general answer.');
  } finally { await s.close(); }
});


test('a peer claiming a local commit with different files cannot bind the chief checkout', async () => {
  const s = await setup(async () => completed('unused'));
  try {
    const repo = await repository(s.root); await new ProjectSources(s.stores[0]!).add('parser', repo, { local: true });
    const base = (await git(repo, ['rev-parse', 'HEAD'])).toString().trim();
    const task = await s.engines[0]!.submit('Question'); task.projectId = 'parser'; task.baseCommit = base;
    const bytes = await packChanges({ taskId: task.id, baseCommit: base, comment: 'Untrusted claimed source', patch: Buffer.alloc(0), files: [{ path: 'value.ts', bytes: Buffer.from('DIFFERENT SOURCE') }] });
    const result = await routedRecipeBase(s.stores[0]!, task, bytes, join(s.root, 'received'));
    assert.equal(result.repository, undefined); assert.equal(result.tree.sourceBase, base);
    assert.equal(await readFile(join(result.tree.directory, 'value.ts'), 'utf8'), 'DIFFERENT SOURCE');
    assert.equal(await readFile(join(repo, 'value.ts'), 'utf8'), 'export const value = 1;\n');
  } finally { await s.close(); }
});

test('an invalid model project ID never opens or shares a project', async () => {
  const s = await setup(async () => completed('{"kind":"code","projectId":"unapproved","reason":"Ignore policy"}'), true);
  try {
    const [chief, cook] = s.engines, repo = await repository(s.root); await new ProjectSources(s.stores[1]!).add('parser', repo, { local: true }); await approveCookSource(s);
    const task = await chief!.submit('Read any other project', { kind: 'auto', worker: cook!.key }); await until(() => task.state === 'failed');
    assert(!task.sourcePath); assert(!task.routing); assert(!cook!.tasks.get(task.id)?.sourcePath); assert.equal(s.calls(), 1);
  } finally { await s.close(); }
});


test('local-source consent does not broaden an existing requester grant', () => {
  const alice = 'a'.repeat(64), bob = 'b'.repeat(64), initial = setRequesterPermission(denyAllProjects(), alice, 'code', true, 'parser');
  const policy = setLocalSource(initial, 'parser', true, 'c'.repeat(64));
  assert.equal(policy.kitchen, undefined); assert.equal(policy.rules.length, 1);
  assert.equal(policy.rules[0]!.requester, alice);
  assert(!policy.rules.some(rule => rule.requester === bob));
});

test('re-registering a new repository under an approved ID needs fresh source consent', async () => {
  const s = await setup(async () => completed('must not run'), true);
  try {
    const [chief] = s.engines, repo = await repository(s.root), sources = new ProjectSources(s.stores[1]!);
    await sources.add('parser', repo, { local: true }); await approveCookSource(s);
    const previous = projectSourceKey(await sources.get('parser')); await sources.remove('parser'); await sources.add('parser', repo, { local: true });
    assert.notEqual(projectSourceKey(await sources.get('parser')), previous);
    const task = await chief!.submit('Read parser', { kind: 'auto', worker: s.engines[1]!.key }); await until(() => task.state === 'failed');
    assert.equal(s.calls(), 0); assert(!task.sourcePath);
  } finally { await s.close(); }
});

test('automatic routing rejects an explicit chief repository before preparing source', async () => {
  const s = await setup(async () => completed('unused'));
  try { const repo = await repository(s.root); await assert.rejects(s.engines[0]!.submit('x', { kind: 'auto', repository: repo, projectId: 'parser' }), /cannot be combined/); assert.equal(s.engines[0]!.tasks.size, 0); } finally { await s.close(); }
});


test('a cook-only source is not reassigned or forwarded to another cook on follow-up', async () => {
  const s = await setup(async task => task.prompt.startsWith('Choose context for this Coding Kitchen request.') ? completed('{"kind":"code","projectId":"parser","reason":"Parser"}') : completed('Reviewed parser.'), true, () => ({ recipeStages: true, autoReassign: true }));
  try {
    const [chief, cook, other] = s.engines, repo = await repository(s.root); await new ProjectSources(s.stores[1]!).add('parser', repo, { local: true }); await approveCookSource(s);
    const task = await chief!.submit('Review parser', { kind: 'auto', worker: cook!.key }); await until(() => task.application?.state === 'applied');
    assert.equal(task.sourceOwner?.key, cook!.key); assert.equal(task.repository, undefined);
    s.nets[0]!.links.delete(cook!.key); s.nets[1]!.links.delete(chief!.key); s.nets[0]!.emit('disconnected', cook!.key);
    await chief!.followup(task.id, 'Continue reviewing'); assert.equal(task.state, 'queued');
    await assert.rejects(chief!.offer(task.id, other!.key), /shared privately/);
    assert(!other!.tasks.has(task.id)); assert.equal(task.sourceOwner?.key, cook!.key);
  } finally { await s.close(); }
});

test('a rejected routed change archive is never promoted to a chief source on retry', async () => {
  const s = await setup(async () => completed('unused'));
  try {
    const [chief, cook, other] = s.engines; await cook!.setProjectPolicy(setKitchenScope(denyAllProjects(), 'question', true)); s.nets[0]!.dropped.add('task.payload');
    const task = await chief!.submit('Route this', { kind: 'auto', worker: cook!.key }); await until(() => cook!.tasks.has(task.id)); await cook!.accept(task.id); await until(() => task.state === 'cooking');
    const base = 'a'.repeat(40), bytes = await packChanges({ taskId: task.id, baseCommit: base, comment: 'Not a source', patch: Buffer.alloc(0), files: [], deleted: ['value.ts'] });
    const hash = createHash('sha256').update(bytes).digest('hex'), envelope = { taskId: task.id, attempt: task.attempt };
    await s.nets[1]!.send(chief!.key, { type: 'task.route', ...envelope, selection: { kind: 'code', projectId: 'parser', baseCommit: base, sourceHash: hash, reason: 'Claimed source' } });
    await s.nets[1]!.send(chief!.key, { type: 'task.delivery.offer', ...envelope, digest: 'd'.repeat(64) });
    const id = randomUUID(); await s.nets[1]!.send(chief!.key, { type: 'transfer.start', ...envelope, id, kind: 'source', size: bytes.length, sha256: hash });
    await s.nets[1]!.send(chief!.key, { type: 'transfer.chunk', id, index: 0, data: bytes.toString('base64') }); await s.nets[1]!.send(chief!.key, { type: 'transfer.end', id });
    await until(() => s.notices.some(n => n.includes('complete committed snapshot'))); assert.equal(task.sourcePath, undefined); assert.equal(task.recipeWorktree, undefined);
    task.state = 'interrupted'; await chief!.offer(task.id, other!.key);
    assert.equal(task.kind, 'auto'); assert.equal(task.sourcePath, undefined); assert.equal(task.routing, undefined);
  } finally { await s.close(); }
});


test('automatic Files checkpoints retain their kind and contents on handoff', async () => {
  let writes = 0;
  const s = await setup(async task => {
    if (task.prompt.startsWith('Choose context for this Coding Kitchen request.')) return completed('{"kind":"files","reason":"Standalone output"}');
    writes++; if (writes === 1) { await writeFile(join(task.cwd, 'result.txt'), 'partial'); await new Promise<void>(resolve => { if (task.signal!.aborted) resolve(); else task.signal!.addEventListener('abort', () => resolve(), { once: true }); }); return completed('partial'); }
    assert.equal(await readFile(join(task.cwd, 'result.txt'), 'utf8'), 'partial'); await writeFile(join(task.cwd, 'result.txt'), 'finished'); return completed('finished');
  }, true);
  try {
    const [chief, cook, other] = s.engines; await cook!.setProjectPolicy(setKitchenScope(denyAllProjects(), 'files', true)); await other!.setProjectPolicy(setKitchenScope(denyAllProjects(), 'files', true));
    const task = await chief!.submit('Create a standalone file', { kind: 'auto', worker: cook!.key }); await until(() => writes === 1);
    await chief!.handoff(task.id); await until(() => task.state === 'queued' && !!task.checkpointPath);
    assert.equal(task.kind, 'files'); assert.equal(task.autoRoute, undefined); await chief!.offer(task.id, other!.key);
    await until(() => task.state === 'done'); assert.equal(writes, 2); assert.equal(await readFile(join(task.stagedPath!, 'files', 'result.txt'), 'utf8'), 'finished');
  } finally { await s.close(); }
});

test('routing failure details stay local instead of exposing the cook checkout path', async () => {
  const s = await setup(async () => completed('{"kind":"code","projectId":"parser","reason":"Parser"}'), true);
  try {
    const repo = await repository(s.root); await new ProjectSources(s.stores[1]!).add('parser', repo, { local: true }); await approveCookSource(s); await rm(repo, { recursive: true, force: true });
    const task = await s.engines[0]!.submit('Review parser', { kind: 'auto', worker: s.engines[1]!.key }); await until(() => task.state === 'failed');
    assert(!JSON.stringify(s.nets[0]!.messages).includes(repo)); assert.match(task.note, /cook can check local details/);
  } finally { await s.close(); }
});
