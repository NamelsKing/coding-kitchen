import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, chmod, symlink, realpath, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setup, until } from './support/engine.js';
import { git, committedSnapshot } from '../src/workspace.js';
import { TaskEngine } from '../src/engine.js';
import { applyRecipeResult, createRecipeWorktree } from '../src/recipe-worktree.js';
import { packChanges, readArtifact } from '../src/artifacts.js';
import { randomUUID } from 'node:crypto';
import { ProjectSources, nativeSourceGit } from '../src/project-sources.js';
import { commandHandler } from '../src/commands.js';
import { PermissionGate } from '../src/ui.js';
import type { KitchenSession } from '../src/session.js';
import { exportTaskResult } from '../src/results.js';
import { sessionView } from '../src/view.js';

async function repository(root: string): Promise<string> {
  const repo = join(root, 'source'); await mkdir(repo); await git(repo, ['init', '--quiet']);
  await writeFile(join(repo, 'value.txt'), 'zero'); await git(repo, ['add', '.']);
  await git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '--quiet', '-m', 'base']);
  return repo;
}

test('one recipe has two stages, the same cook, a chief worktree and explicit closure', async () => {
  let runs = 0;
  const s = await setup(async task => {
    runs++;
    assert.equal(await readFile(join(task.cwd, 'value.txt'), 'utf8'), runs === 1 ? 'zero' : 'one');
    if (runs === 2) assert.match(task.prompt, /first answer/);
    await writeFile(join(task.cwd, 'value.txt'), runs === 1 ? 'one' : 'two');
    return { completed: true, text: runs === 1 ? 'first answer' : 'second answer', stopReason: 'end_turn' };
  }, false, () => ({ recipeStages: true }));
  try {
    const [chief, cook, other] = s.engines as [TaskEngine, TaskEngine, TaskEngine];
    const repo = await repository(s.root), originalHead = (await git(repo, ['rev-parse', 'HEAD'])).toString().trim();
    const task = await chief.submit('change zero to one', { repository: repo, projectId: 'fixture', worker: cook.key });
    const originalAttempt = task.attempt;
    await until(() => cook.tasks.has(task.id)); await cook.accept(task.id);
    await until(() => task.application?.state === 'applied');
    assert.equal(task.state, 'done'); assert.equal(task.closed, false);
    assert.equal(await readFile(join(task.recipeWorktree!.directory, 'value.txt'), 'utf8'), 'one');
    const stage1 = task.recipeWorktree!.head;
    assert.equal((await git(task.recipeWorktree!.directory, ['rev-parse', 'HEAD^'])).toString().trim(), originalHead);
    assert.equal((await git(task.recipeWorktree!.directory, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).toString().trim(), task.recipeWorktree!.metadata);
    await chief.followup(task.id, 'now change one to two');
    assert.equal(task.stage, 2); assert.notEqual(task.attempt, originalAttempt); assert.equal(task.worker, cook.key); assert.equal(task.baseCommit, stage1);
    assert.equal((await chief.stageRecord(task.id, 1)).text, 'first answer');
    await until(() => cook.tasks.get(task.id)?.stage === 2); await cook.accept(task.id);
    await until(() => task.application?.state === 'applied');
    assert.equal(await readFile(join(task.recipeWorktree!.directory, 'value.txt'), 'utf8'), 'two');
    assert.equal((await git(task.recipeWorktree!.directory, ['rev-parse', 'HEAD^'])).toString().trim(), stage1);
    assert.equal(await readFile(join(repo, 'value.txt'), 'utf8'), 'zero');
    assert.equal((await git(repo, ['rev-parse', 'HEAD'])).toString().trim(), originalHead);
    const exported = join(s.root, 'exported'); await exportTaskResult(task, exported);
    await git(repo, ['apply', '--check', join(exported, 'changes.patch')]);
    assert.match(await readFile(join(exported, 'changes.patch'), 'utf8'), /\+two/);
    assert.ok(!JSON.stringify(s.nets[2]!.messages).includes('first answer'));
    assert.ok(!JSON.stringify(s.nets[1]!.messages).includes(task.recipeWorktree!.directory));
    await assert.rejects(other.closeRecipe(task.id));
    await chief.closeRecipe(task.id); await until(() => cook.tasks.get(task.id)?.closed === true);
    await assert.rejects(chief.followup(task.id, 'third'), /open/);
    assert.equal(runs, 2);
  } finally { await s.close(); }
});

test('dirty worktree blocks application, then a verified retry applies once', async () => {
  let finish!: () => void;
  const s = await setup(async task => {
    await new Promise<void>(resolve => { finish = resolve; });
    await writeFile(join(task.cwd, 'value.txt'), 'result');
    return { completed: true, text: 'changed', stopReason: 'end_turn' };
  }, false, () => ({ recipeStages: true }));
  try {
    const [chief, cook] = s.engines as [TaskEngine, TaskEngine, TaskEngine];
    const task = await chief.submit('change', { repository: await repository(s.root), projectId: 'fixture', worker: cook.key });
    await until(() => cook.tasks.has(task.id)); await cook.accept(task.id); await until(() => !!finish);
    await writeFile(join(task.recipeWorktree!.directory, 'value.txt'), 'local work'); finish();
    await until(() => task.application?.state === 'conflict');
    assert.equal(await readFile(join(task.recipeWorktree!.directory, 'value.txt'), 'utf8'), 'local work');
    await assert.rejects(chief.followup(task.id, 'next'), /Resolve/);
    await writeFile(join(task.recipeWorktree!.directory, 'value.txt'), 'zero');
    await chief.retryApply(task.id); assert.equal(task.application?.state, 'applied');
    const head = task.recipeWorktree!.head;
    const artifact = await readArtifact(await readFile(task.resultPath!), { taskId: task.id, baseCommit: task.baseCommit! });
    const output = await applyRecipeResult(task.recipeWorktree!, artifact, join(s.stores[0]!.root, 'recipes', task.id, task.attempt), task.application!.digest);
    assert.equal(output.commit, head);
    await chief.retryApply(task.id); assert.equal(task.recipeWorktree!.head, head);
    assert.equal(await readFile(join(task.recipeWorktree!.directory, 'value.txt'), 'utf8'), 'result');
  } finally { await s.close(); }
});

test('an offline previous cook stays preferred; repeated old stage traffic cannot replace a follow-up', async () => {
  const s = await setup(async () => ({ completed: true, text: 'answer', stopReason: 'end_turn' }), true, () => ({ recipeStages: true }));
  try {
    const [chief, cook] = s.engines as [TaskEngine, TaskEngine, TaskEngine];
    const task = await chief.submit('first', { worker: cook.key }); await until(() => task.state === 'done');
    const oldAttempt = task.attempt;
    s.nets[0]!.links.delete(cook.key);
    await chief.followup(task.id, 'second'); assert.equal(task.state, 'queued'); assert.equal(task.worker, cook.key);
    const third = s.engines[2]!;
    const view = sessionView({ engine: third, store: s.stores[2], membership: third.network.membership, network: third.network,
      settings: { name: '2' }, joining: new Map(), proposals: new Map() } as unknown as KitchenSession);
    assert.ok(!view.recipes.some(row => row.id === task.id), 'Reserved follow-up is not shown as claimable to another cook');
    await s.nets[2]!.send(chief.key, { type: 'task.claim', taskId: task.id, attempt: task.attempt });
    await chief.checkHealth(); assert.equal(task.worker, cook.key); assert.equal(task.state, 'queued');
    s.nets[0]!.links.set(cook.key, s.nets[1]!); await chief.checkHealth();
    await until(() => task.stage === 2 && task.state === 'done');
    await s.nets[1]!.send(chief.key, { type: 'task.result', taskId: task.id, attempt: oldAttempt, completed: true, artifact: false, note: '', text: 'stale' });
    await chief.checkHealth(); assert.equal(task.text, 'answer'); assert.equal(s.calls(), 2);
  } finally { await s.close(); }
});

test('worktrees ignore host Git filters/hooks, reject links and recover a checkpoint interrupted before index update', async () => {
  const s = await setup(async () => ({ completed: true, text: '', stopReason: 'end_turn' }));
  const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
  try {
    const repo = await repository(s.root), marker = join(s.root, 'hook-ran');
    await writeFile(join(repo, '.gitattributes'), '*.txt filter=evil text eol=crlf\n');
    await git(repo, ['add', '.']); await git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '--quiet', '-m', 'attributes']);
    const global = join(s.root, 'global-config');
    await writeFile(global, `[filter "evil"]\n\tclean = touch ${marker}\n\tsmudge = touch ${marker}\n\trequired = true\n[core]\n\thooksPath = ${s.root}\n`); process.env.GIT_CONFIG_GLOBAL = global;
    await writeFile(join(s.root, 'post-checkout'), `#!/bin/sh\ntouch '${marker}'\n`); await chmod(join(s.root, 'post-checkout'), 0o700);
    const id = randomUUID(), base = (await git(repo, ['rev-parse', 'HEAD'])).toString().trim();
    const source = await committedSnapshot(repo, base, id);
    const tree = await createRecipeWorktree(join(s.root, 'recipe'), repo, source.bytes, id, base);
    const bytes = await packChanges({ taskId: id, baseCommit: base, comment: 'result', patch: Buffer.from('untrusted patch text'), files: [{ path: 'value.txt', bytes: Buffer.from('result\n') }] });
    const artifact = await readArtifact(bytes, { taskId: id, baseCommit: base });
    const attempt = join(s.root, 'attempt'); await mkdir(attempt);
    await symlink(join(repo, 'value.txt'), join(tree.directory, 'link.txt'));
    await assert.rejects(applyRecipeResult(tree, artifact, attempt, 'a'.repeat(64)), /clean/);
    const { rm } = await import('node:fs/promises'); await rm(join(tree.directory, 'link.txt'));
    const result = await applyRecipeResult(tree, artifact, attempt, 'a'.repeat(64));
    assert.equal(await readFile(join(tree.directory, 'value.txt'), 'utf8'), 'result\n');
    await assert.rejects(readFile(marker));
    // Reproduce a crash after updating the ref, before updating the worktree index.
    const intentPath = join(attempt, 'apply.json'), intent = JSON.parse(await readFile(intentPath, 'utf8')); intent.applied = false;
    await writeFile(intentPath, JSON.stringify(intent), { mode: 0o600 });
    await git(tree.directory, ['update-ref', 'refs/heads/recipe', base, result.commit]);
    await git(tree.directory, ['read-tree', base]);
    const staged = join(s.root, 'staged.txt'); await writeFile(staged, 'user index-only edit');
    const hash = (await git(tree.directory, ['hash-object', '--no-filters', '-w', staged])).toString().trim();
    await git(tree.directory, ['update-index', '--cacheinfo', `100644,${hash},value.txt`]);
    await assert.rejects(applyRecipeResult({ ...tree, head: base }, artifact, attempt, 'a'.repeat(64)), /index changed/);
    assert.equal((await git(tree.directory, ['show', ':value.txt'])).toString(), 'user index-only edit');
    await git(tree.directory, ['read-tree', base]);
    await applyRecipeResult({ ...tree, head: base }, artifact, attempt, 'a'.repeat(64));
    intent.applied = false; await writeFile(intentPath, JSON.stringify(intent), { mode: 0o600 });
    await git(tree.directory, ['read-tree', base]);
    const recovered = await applyRecipeResult({ ...tree, head: base }, artifact, attempt, 'a'.repeat(64));
    assert.equal(recovered.commit, result.commit); assert.equal((await git(tree.directory, ['status', '--porcelain'])).length, 0);
  } finally { if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = previousGlobal; await s.close(); }
});

test('chief-selected clone pins the approved remote and never overwrites an existing folder', async () => {
  const s = await setup(async () => ({ completed: true, text: '', stopReason: 'end_turn' }));
  try {
    const repo = await repository(s.root), destination = join(s.root, 'chosen-folder'), remote = 'https://github.com/fixture/source.git';
    const sources = new ProjectSources(s.stores[0]!, async (cwd, args, auth) => {
      if (args[0] === 'clone') {
        assert.equal(auth, true); assert.equal(args.at(-2), remote);
        await git(cwd, ['-c', 'protocol.file.allow=always', ...args.slice(0, -2), repo, '.']);
        await git(cwd, ['remote', 'set-url', 'origin', remote]); return '';
      }
      return nativeSourceGit(cwd, args, auth);
    });
    const project = await sources.clone('fixture', remote, destination);
    assert.equal(project.directory, destination); assert.equal(project.remote, remote);
    assert.equal(await readFile(join(destination, 'value.txt'), 'utf8'), 'zero');
    await assert.rejects(sources.clone('another', remote, destination), /EEXIST/);
    assert.equal(await readFile(join(destination, 'value.txt'), 'utf8'), 'zero');
    await assert.rejects(sources.clone('bad', 'file:///etc', join(s.root, 'bad')));
  } finally { await s.close(); }
});

test('lost ACK and chief restart retain one checkpoint and all stage history', async () => {
  const s = await setup(async task => { await writeFile(join(task.cwd, 'value.txt'), 'changed'); return { completed: true, text: 'saved answer', stopReason: 'end_turn' }; }, false, () => ({ recipeStages: true }));
  try {
    let chief = s.engines[0]!, cook = s.engines[1]!;
    s.nets[0]!.dropped.add('task.delivery.ack');
    const task = await chief.submit('change', { repository: await repository(s.root), projectId: 'fixture', worker: cook.key });
    await until(() => cook.tasks.has(task.id)); await cook.accept(task.id); await until(() => task.application?.state === 'applied');
    const head = task.recipeWorktree!.head;
    await chief.stop();
    chief = new TaskEngine(s.nets[0]!, s.stores[0]!, chief.harness, { projectPolicy: chief.projectPolicy, recipeStages: true }); s.engines[0] = chief;
    await chief.start(); s.nets[0]!.dropped.delete('task.delivery.ack'); await cook.checkHealth();
    await until(() => cook.tasks.get(task.id)!.delivery!.acknowledged);
    const saved = chief.tasks.get(task.id)!;
    assert.equal(saved.recipeWorktree!.head, head); assert.equal(saved.text, 'saved answer'); assert.equal(saved.closed, false);
    await chief.followup(task.id, 'continue');
    assert.equal((await chief.stageRecord(task.id, 1)).text, 'saved answer'); assert.equal(saved.stage, 2);
    assert.equal(saved.baseCommit, head);
  } finally { await s.close(); }
});

test('file recipes retain prior outputs and commands preserve multiline follow-ups and stage detail', async () => {
  let runs = 0;
  const s = await setup(async task => {
    runs++;
    if (runs === 2) assert.equal(await readFile(join(task.cwd, 'one.txt'), 'utf8'), 'first file');
    await writeFile(join(task.cwd, runs === 1 ? 'one.txt' : 'two.txt'), runs === 1 ? 'first file' : 'second file');
    return { completed: true, text: `answer ${runs}`, stopReason: 'end_turn' };
  }, true, () => ({ recipeStages: true }));
  try {
    const [chief, cook] = s.engines as [TaskEngine, TaskEngine, TaskEngine];
    const task = await chief.submit('create file', { kind: 'files', worker: cook.key }); await until(() => task.state === 'done');
    const session = { engine: chief, store: s.stores[0], membership: chief.network.membership } as unknown as KitchenSession;
    const command = commandHandler(session, new PermissionGate(), () => {});
    const prompt = 'add another file\n  preserve indentation\n\n    and blank lines';
    await command(`/followup ${task.id} ${prompt}`); assert.equal(task.prompt, prompt);
    await until(() => task.state === 'done'); assert.equal(runs, 2);
    const detail = await command(`/stage ${task.id} 1`); assert.match(detail.stageDetail!.text, /answer 1/);
    await command(`/close ${task.id}`); assert.equal(task.closed, true);
    await assert.rejects(command(`/followup ${task.id} not allowed`), /open/);
  } finally { await s.close(); }
});

test('the chief may cancel an offered stage and close its recipe on both participants', async () => {
  const s = await setup(async () => ({ completed: true, text: '', stopReason: 'end_turn' }), false, () => ({ recipeStages: true }));
  try {
    const [chief, cook] = s.engines as [TaskEngine, TaskEngine, TaskEngine];
    const task = await chief.submit('not started', { worker: cook.key }); await until(() => cook.tasks.has(task.id));
    await chief.cancel(task.id); await until(() => !cook.tasks.has(task.id));
    await chief.closeRecipe(task.id); await cook.checkHealth(); assert.equal(cook.tasks.has(task.id), false);
    assert.equal(task.closed, true); assert.equal(s.calls(), 0);
  } finally { await s.close(); }
});

test('a returning cook may accept a later stage after another cook handled the middle one', async () => {
  const s = await setup(async () => ({ completed: true, text: 'answer', stopReason: 'end_turn' }), false, () => ({ recipeStages: true }));
  try {
    const [chief, a, b] = s.engines as [TaskEngine, TaskEngine, TaskEngine];
    const task = await chief.submit('first', { worker: a.key }); await until(() => a.tasks.has(task.id)); await a.accept(task.id); await until(() => task.state === 'done');
    s.nets[0]!.links.delete(a.key);
    await chief.followup(task.id, 'second'); await chief.offer(task.id, b.key);
    await until(() => b.tasks.get(task.id)?.stage === 2); await b.accept(task.id); await until(() => task.state === 'done');
    s.nets[0]!.links.delete(b.key);
    await chief.followup(task.id, 'third'); s.nets[0]!.links.set(a.key, s.nets[1]!); await chief.offer(task.id, a.key);
    await until(() => a.tasks.get(task.id)?.stage === 3); await a.accept(task.id); await until(() => task.state === 'done');
    assert.equal(s.calls(), 3); assert.equal(task.worker, a.key); assert.equal((await a.stageRecord(task.id, 1)).text, 'answer');
  } finally { await s.close(); }
});

test('the same cook accepts a fresh same-stage attempt after finishing offline', async () => {
  let finish!: () => void, runs = 0;
  const s = await setup(async () => { runs++; if (runs === 1) await new Promise<void>(resolve => { finish = resolve; }); return { completed: true, text: `answer ${runs}`, stopReason: 'end_turn' }; }, false, () => ({ recipeStages: true }));
  try {
    const [chief, cook] = s.engines as [TaskEngine, TaskEngine, TaskEngine];
    const task = await chief.submit('work', { worker: cook.key }); await until(() => cook.tasks.has(task.id)); await cook.accept(task.id); await until(() => !!finish);
    const old = task.attempt;
    s.nets[0]!.links.delete(cook.key); s.nets[1]!.links.delete(chief.key);
    for (let i = 0; i < 4; i++) await chief.checkHealth(); assert.equal(task.state, 'interrupted');
    finish(); await until(() => cook.tasks.get(task.id)!.state === 'done');
    s.nets[0]!.links.set(cook.key, s.nets[1]!); s.nets[1]!.links.set(chief.key, s.nets[0]!);
    await chief.offer(task.id, cook.key); assert.notEqual(task.attempt, old);
    await until(() => cook.tasks.get(task.id)?.attempt === task.attempt); await cook.accept(task.id); await until(() => task.state === 'done');
    assert.equal(task.stage, 1); assert.equal(task.text, 'answer 2'); assert.equal(runs, 2);
  } finally { await s.close(); }
});

test('closing an interrupted code recipe prevents a late result from changing its worktree', async () => {
  let finish!: () => void;
  const s = await setup(async task => { await new Promise<void>(resolve => { finish = resolve; }); await writeFile(join(task.cwd, 'value.txt'), 'late result'); return { completed: true, text: 'late answer', stopReason: 'end_turn' }; }, false, () => ({ recipeStages: true }));
  try {
    const [chief, cook] = s.engines as [TaskEngine, TaskEngine, TaskEngine];
    const task = await chief.submit('change', { worker: cook.key, repository: await repository(s.root), projectId: 'fixture' });
    await until(() => cook.tasks.has(task.id)); await cook.accept(task.id); await until(() => !!finish);
    s.nets[0]!.links.delete(cook.key); s.nets[1]!.links.delete(chief.key);
    for (let i = 0; i < 4; i++) await chief.checkHealth(); await chief.closeRecipe(task.id);
    finish(); await until(() => cook.tasks.get(task.id)!.delivery !== undefined);
    s.nets[0]!.links.set(cook.key, s.nets[1]!); s.nets[1]!.links.set(chief.key, s.nets[0]!);
    await cook.checkHealth(); await until(() => cook.tasks.get(task.id)!.delivery!.discarded);
    assert.equal(task.closed, true); assert.equal(task.application, undefined); assert.equal(task.text, '');
    assert.equal(await readFile(join(task.recipeWorktree!.directory, 'value.txt'), 'utf8'), 'zero');
  } finally { await s.close(); }
});

test('code submission pins the canonical checkout rather than a movable alias', async () => {
  const s = await setup(async () => ({ completed: true, text: 'done', stopReason: 'end_turn' }), false, () => ({ recipeStages: true }));
  try {
    const chief = s.engines[0]!, cook = s.engines[1]!;
    const repo = await repository(s.root), alias = join(s.root, 'alias'), other = join(s.root, 'other');
    await git(s.root, ['clone', '--quiet', repo, other]); await symlink(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const task = await chief.submit('change', { repository: alias, projectId: 'fixture', worker: cook.key });
    assert.equal(task.repository, await realpath(repo));
    await unlink(alias); await symlink(other, alias, process.platform === 'win32' ? 'junction' : 'dir');
    assert.notEqual(await realpath(alias), task.repository);
    assert.equal(task.repository, await realpath(repo));
  } finally { await s.close(); }
});
