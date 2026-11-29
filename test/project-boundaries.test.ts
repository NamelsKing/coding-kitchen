import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, symlink, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID, randomBytes } from 'node:crypto';
import { git, sourceSnapshot, applyArtifact, cleanTaskGit, preparePullRequest } from '../src/workspace.js';
import { applyRecipeResult, createRecipeWorktree, recipeChanges, recipeSnapshot } from '../src/recipe-worktree.js';
import { packChanges, readArtifact } from '../src/artifacts.js';

const scratch = join(tmpdir(), 'codex-scratch', 'coding-kitchen');
const commit = (repo: string, message: string) => git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', message]);

test('recipe imports only shallow base objects while retaining the base for recipe diffs', async () => {
  await mkdir(scratch, { recursive: true }); const root = await realpath(await mkdtemp(join(scratch, 'recipe-shallow-')));
  try {
    const repo = join(root, 'repo'); await mkdir(repo); await git(repo, ['init', '--quiet']);
    await writeFile(join(repo, 'old.bin'), randomBytes(1024 * 1024)); await git(repo, ['add', '.']); await commit(repo, 'old');
    const oldBlob = (await git(repo, ['rev-parse', 'HEAD:old.bin'])).toString().trim();
    await rm(join(repo, 'old.bin')); await writeFile(join(repo, 'current'), 'small'); await git(repo, ['add', '-A']); await commit(repo, 'head');
    const id = randomUUID(), source = await sourceSnapshot(repo, id);
    const tree = await createRecipeWorktree(join(root, 'recipe'), repo, source.bytes, id, source.base);
    assert.equal((await cleanTaskGit(tree.directory, ['rev-parse', '--is-shallow-repository'])).toString().trim(), 'true');
    await assert.rejects(cleanTaskGit(tree.directory, ['cat-file', '-e', oldBlob]));
    assert.equal(await readFile(join(tree.directory, 'current'), 'utf8'), 'small');
    const attempt = join(root, 'attempt'); await mkdir(attempt);
    const artifact = await readArtifact(await packChanges({ taskId: id, baseCommit: source.base, comment: '', patch: Buffer.alloc(0), files: [{ path: 'current', bytes: Buffer.from('changed') }] }), { taskId: id, baseCommit: source.base });
    await applyRecipeResult(tree, artifact, attempt, 'a'.repeat(64));
    assert.equal((await recipeSnapshot(tree, id)).base, tree.head);
    const changes = await recipeChanges(tree, id, source.base);
    assert.equal(changes.files.get('current')!.toString(), 'changed'); assert.match(changes.patch.toString(), /\+changed/);
    await assert.rejects(cleanTaskGit(tree.directory, ['cat-file', '-e', oldBlob]));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('apply rejects ignored collision before creating a backup or modifying any file', async () => {
  await mkdir(scratch, { recursive: true }); const root = await realpath(await mkdtemp(join(scratch, 'apply-collision-')));
  try {
    const repo = join(root, 'repo'); await mkdir(repo); await git(repo, ['init', '--quiet']);
    await writeFile(join(repo, '.gitignore'), 'secret.txt\n'); await writeFile(join(repo, 'tracked'), 'original');
    await git(repo, ['add', '.']); await commit(repo, 'base'); await writeFile(join(repo, 'secret.txt'), 'local secret');
    const id = randomUUID(), source = await sourceSnapshot(repo, id);
    const artifact = await readArtifact(await packChanges({ taskId: id, baseCommit: source.base, comment: '', patch: Buffer.alloc(0), files: [
      { path: 'tracked', bytes: Buffer.from('changed') }, { path: 'secret.txt', bytes: Buffer.from('remote') },
    ] }), { taskId: id, baseCommit: source.base });
    const backups = join(root, 'backups'); await mkdir(backups);
    await assert.rejects(applyArtifact(repo, artifact, backups), /untracked or ignored/);
    assert.equal(await readFile(join(repo, 'secret.txt'), 'utf8'), 'local secret');
    assert.equal(await readFile(join(repo, 'tracked'), 'utf8'), 'original'); assert.deepEqual(await readdir(backups), []);
    const deletion = await readArtifact(await packChanges({ taskId: id, baseCommit: source.base, comment: '', patch: Buffer.alloc(0), files: [], deleted: ['secret.txt'] }), { taskId: id, baseCommit: source.base });
    await assert.rejects(applyArtifact(repo, deletion, backups), /absent from the base/);
    assert.equal(await readFile(join(repo, 'secret.txt'), 'utf8'), 'local secret'); assert.deepEqual(await readdir(backups), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

// macOS /tmp and per-user temp paths can name the same root through aliases.
test('repository aliases resolve to the root while actual subdirectories remain rejected', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kitchen-root-alias-')));
  try {
    const repo = join(root, 'repo'), alias = join(root, 'alias'); await mkdir(repo);
    await git(repo, ['init', '-q']); await git(repo, ['config', 'user.email', 'test@example.invalid']); await git(repo, ['config', 'user.name', 'Test']);
    await writeFile(join(repo, 'file'), 'base'); await git(repo, ['add', '.']); await git(repo, ['commit', '-qm', 'base']);
    await symlink(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal((await sourceSnapshot(alias, randomUUID())).paths[0], 'file');
    await mkdir(join(repo, 'nested'));
    await assert.rejects(sourceSnapshot(join(repo, 'nested'), randomUUID()), /repository root/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('legacy aliases and replaced checkout directories cannot receive host writes or PR preparation', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kitchen-write-pin-')));
  try {
    const repo = join(root, 'repo'), alias = join(root, 'alias'); await mkdir(repo);
    await git(repo, ['init', '-q']); await writeFile(join(repo, 'file'), 'base'); await git(repo, ['add', '.']);
    await git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
    const id = randomUUID(), snapshot = await sourceSnapshot(repo, id);
    const artifact = await readArtifact(await packChanges({ taskId: id, baseCommit: snapshot.base, comment: '', patch: Buffer.alloc(0), files: [{ path: 'file', bytes: Buffer.from('changed') }] }), { taskId: id, baseCommit: snapshot.base });
    await symlink(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(applyArtifact(alias, artifact, join(root, 'backups')), /unpinned alias/);
    await assert.rejects(preparePullRequest(alias, { branch: 'kitchen/test', title: 'change', paths: ['file'], expectedBase: snapshot.base }), /unpinned alias/);
    assert.equal(await readFile(join(repo, 'file'), 'utf8'), 'base');
    assert.equal((await git(repo, ['status', '--porcelain'])).length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});
