import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { atomicJson, privateDirectory, readPrivateJson } from './store.js';
import { packChanges, readArtifact, safeRelativePath, type VerifiedArtifact } from './artifacts.js';
import { cleanTaskGit, committedSnapshot, writeVerifiedChanges } from './workspace.js';

const Commit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const RecipeWorktreeSchema = z.object({ directory: z.string(), metadata: z.string(), base: Commit, head: Commit, sourceBase: Commit.optional() }).strict();
export type RecipeWorktree = z.infer<typeof RecipeWorktreeSchema>;
const Intent = z.object({ digest: z.string().regex(/^[a-f0-9]{64}$/), base: Commit, commit: Commit, backup: z.string(), applied: z.boolean() }).strict();

async function run(tree: RecipeWorktree, args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  if (await realpath(tree.directory) !== tree.directory || await realpath(tree.metadata) !== tree.metadata || tree.metadata !== join(dirname(tree.directory), 'git')) throw new Error('Recipe worktree location changed');
  if (!(await lstat(tree.directory)).isDirectory() || !(await lstat(tree.metadata)).isDirectory()) throw new Error('Invalid recipe worktree');
  const actual = (await cleanTaskGit(tree.directory, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).toString().trim();
  if (actual !== tree.metadata) throw new Error('Recipe Git metadata changed');
  return (await cleanTaskGit(tree.directory, args, env)).toString().trim();
}

/** Only local approved Git objects are imported. No owner config, hooks or filters are used. */
export async function createRecipeWorktree(parent: string, repository: string, snapshot: Buffer, taskId: string, base: string): Promise<RecipeWorktree> {
  const source = await readArtifact(snapshot, { taskId, baseCommit: base });
  if (source.patch.length || source.manifest.deleted.length) throw new Error('Invalid recipe source snapshot');
  await privateDirectory(parent);
  const metadata = join(parent, 'git'), directory = join(parent, 'worktree');
  await mkdir(metadata, { mode: 0o700 });
  try {
    await cleanTaskGit(metadata, ['init', '--bare', '--quiet', `--object-format=${base.length === 64 ? 'sha256' : 'sha1'}`]);
    await mkdir(join(metadata, 'info'), { recursive: true, mode: 0o700 });
    await writeFile(join(metadata, 'info', 'attributes'), '* -filter -text -eol -ident -working-tree-encoding\n', { mode: 0o600 });
    await cleanTaskGit(metadata, ['-c', 'protocol.file.allow=always', 'fetch', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance', '--', await realpath(repository), base]);
    await cleanTaskGit(metadata, ['update-ref', 'refs/heads/recipe', base]);
    await cleanTaskGit(metadata, ['worktree', 'add', '--quiet', '--no-checkout', directory, 'recipe']);
    const tree = { directory: await realpath(directory), metadata: await realpath(metadata), base, head: base };
    await run(tree, ['read-tree', base]);
    await writeVerifiedChanges(directory, source);
    await assertRecipeClean(tree, base);
    return tree;
  } catch (error) { await rm(directory, { recursive: true, force: true }); await rm(metadata, { recursive: true, force: true }); throw error; }
}

/** Build a private baseline from verified regular files; no peer Git objects or URLs are imported. */
export async function createSnapshotRecipeWorktree(parent: string, snapshot: Buffer, taskId: string, sourceBase: string): Promise<RecipeWorktree> {
  const source = await readArtifact(snapshot, { taskId, baseCommit: sourceBase });
  if (source.patch.length || source.manifest.deleted.length) throw new Error('Invalid recipe source snapshot');
  await privateDirectory(parent);
  const metadata = join(parent, 'git'), directory = join(parent, 'worktree'), index = join(parent, `index-${randomUUID()}`), env = { GIT_INDEX_FILE: index };
  await mkdir(metadata, { mode: 0o700 });
  try {
    await cleanTaskGit(metadata, ['init', '--bare', '--quiet', `--object-format=${sourceBase.length === 64 ? 'sha256' : 'sha1'}`]);
    await mkdir(join(metadata, 'info'), { recursive: true, mode: 0o700 });
    await writeFile(join(metadata, 'info', 'attributes'), '* -filter -text -eol -ident -working-tree-encoding\n', { mode: 0o600 });
    await cleanTaskGit(metadata, ['read-tree', '--empty'], env);
    for (const file of source.manifest.files) {
      const blob = join(parent, `blob-${randomUUID()}`);
      try {
        await writeFile(blob, source.files.get(file.path)!, { flag: 'wx', mode: 0o600 });
        const hash = (await cleanTaskGit(metadata, ['hash-object', '--no-filters', '-w', '--', blob])).toString().trim();
        await cleanTaskGit(metadata, ['update-index', '--add', '--cacheinfo', `${file.mode & 0o111 ? '100755' : '100644'},${hash},${safeRelativePath(file.path)}`], env);
      } finally { await rm(blob, { force: true }); }
    }
    const hash = (await cleanTaskGit(metadata, ['write-tree'], env)).toString().trim();
    const base = (await cleanTaskGit(metadata, ['commit-tree', hash, '-m', `Kitchen source ${sourceBase}`], { GIT_AUTHOR_NAME: 'Coding Kitchen', GIT_AUTHOR_EMAIL: 'kitchen@localhost', GIT_COMMITTER_NAME: 'Coding Kitchen', GIT_COMMITTER_EMAIL: 'kitchen@localhost', GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z' })).toString().trim();
    await cleanTaskGit(metadata, ['update-ref', 'refs/heads/recipe', base]);
    await cleanTaskGit(metadata, ['worktree', 'add', '--quiet', '--no-checkout', directory, 'recipe']);
    const tree = { directory: await realpath(directory), metadata: await realpath(metadata), base, head: base, sourceBase };
    await run(tree, ['read-tree', base]); await writeVerifiedChanges(directory, source); await assertRecipeClean(tree);
    return tree;
  } catch (error) { await rm(directory, { recursive: true, force: true }); await rm(metadata, { recursive: true, force: true }); throw error; }
  finally { await rm(index, { force: true }); }
}

export async function recipeApplicationArtifact(tree: RecipeWorktree, artifact: VerifiedArtifact): Promise<VerifiedArtifact> {
  if (!tree.sourceBase || artifact.manifest.baseCommit !== tree.sourceBase) return artifact;
  return readArtifact(await packChanges({ taskId: artifact.manifest.taskId, baseCommit: tree.base, comment: artifact.manifest.comment, patch: artifact.patch,
    files: artifact.manifest.files.map(file => ({ path: file.path, bytes: artifact.files.get(file.path)!, executable: !!(file.mode & 0o111) })), deleted: artifact.manifest.deleted,
  }), { taskId: artifact.manifest.taskId, baseCommit: tree.base });
}

export async function assertRecipeClean(tree: RecipeWorktree, expected = tree.head): Promise<void> {
  if (await run(tree, ['rev-parse', 'HEAD']) !== expected) throw new Error('Recipe HEAD changed; result kept for review');
  // Include ignored files as well: no local work may be silently overwritten.
  if (await run(tree, ['status', '--porcelain=v1', '--untracked-files=all', '--ignored'])) throw new Error('Recipe worktree is not clean; result kept for review');
}

export async function recipeSnapshot(tree: RecipeWorktree, taskId: string): Promise<{ bytes: Buffer; base: string; paths: string[] }> {
  await assertRecipeClean(tree);
  const snapshot = await committedSnapshot(tree.directory, tree.head, taskId);
  await assertRecipeClean(tree);
  return snapshot;
}

/** Full recipe delta, regenerated locally for the chief's explicit PR action. */
export async function recipeChanges(tree: RecipeWorktree, taskId: string, base: string): Promise<VerifiedArtifact> {
  await assertRecipeClean(tree);
  const gitBase = tree.sourceBase === base ? tree.base : base;
  const before = await readArtifact((await committedSnapshot(tree.directory, gitBase, taskId)).bytes, { taskId, baseCommit: gitBase });
  const after = await readArtifact((await recipeSnapshot(tree, taskId)).bytes, { taskId, baseCommit: tree.head });
  const changed = after.manifest.files.filter(file => !before.files.get(file.path)?.equals(after.files.get(file.path)!) || before.manifest.files.find(old => old.path === file.path)?.mode !== file.mode);
  return readArtifact(await packChanges({ taskId, baseCommit: base, comment: 'Verified recipe stages',
    patch: await cleanTaskGit(tree.directory, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--binary', '--full-index', gitBase, tree.head]),
    files: changed.map(file => ({ path: file.path, bytes: after.files.get(file.path)!, executable: !!(file.mode & 0o111) })),
    deleted: [...before.files.keys()].filter(path => !after.files.has(path)),
  }), { taskId, baseCommit: base });
}

async function matchesCommit(tree: RecipeWorktree, commit: string, taskId: string): Promise<boolean> {
  const expected = await readArtifact((await committedSnapshot(tree.directory, commit, taskId)).bytes, { taskId, baseCommit: commit });
  const paths = new Set(expected.manifest.files.map(f => f.path));
  const visit = async (directory: string, prefix = ''): Promise<boolean> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!prefix && entry.name === '.git') continue;
      const path = prefix + entry.name;
      if (entry.isDirectory()) { if (!await visit(join(directory, entry.name), `${path}/`)) return false; }
      else {
        const info = await lstat(join(directory, entry.name));
        if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || !paths.delete(path)) return false;
        const file = expected.manifest.files.find(f => f.path === path)!;
        if (!!(info.mode & 0o111) !== !!(file.mode & 0o111) || !(await readFile(join(directory, entry.name))).equals(expected.files.get(path)!)) return false;
      }
    }
    return true;
  };
  return await visit(tree.directory) && paths.size === 0;
}

/** Durable intent makes receipt retries safe, including a crash between writing and checkpointing. */
export async function applyRecipeResult(tree: RecipeWorktree, artifact: VerifiedArtifact, attemptDirectory: string, digest: string): Promise<{ commit: string; backup: string }> {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid delivery digest');
  const path = join(attemptDirectory, 'apply.json');
  let intent: z.infer<typeof Intent> | undefined;
  try { intent = Intent.parse(await readPrivateJson(path)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (intent && (intent.digest !== digest || intent.base !== artifact.manifest.baseCommit)) throw new Error('Conflicting recipe application');
  if (!intent) {
    await assertRecipeClean(tree, artifact.manifest.baseCommit);
    const index = join(attemptDirectory, `index-${randomUUID()}`), env = { GIT_INDEX_FILE: index };
    try {
      await run(tree, ['read-tree', artifact.manifest.baseCommit], env);
      for (const name of artifact.manifest.deleted) await run(tree, ['update-index', '--force-remove', '--', safeRelativePath(name)], env);
      for (const file of artifact.manifest.files) {
        const blobPath = join(attemptDirectory, `blob-${randomUUID()}`);
        try {
          await writeFile(blobPath, artifact.files.get(file.path)!, { flag: 'wx', mode: 0o600 });
          const hash = await run(tree, ['hash-object', '--no-filters', '-w', '--', blobPath]);
          await run(tree, ['update-index', '--add', '--cacheinfo', `${file.mode & 0o111 ? '100755' : '100644'},${hash},${safeRelativePath(file.path)}`], env);
        } finally { await rm(blobPath, { force: true }); }
      }
      const resultTree = await run(tree, ['write-tree'], env);
      const baseTree = await run(tree, ['rev-parse', `${artifact.manifest.baseCommit}^{tree}`]);
      const commit = resultTree === baseTree ? artifact.manifest.baseCommit : await run(tree,
        ['commit-tree', resultTree, '-p', artifact.manifest.baseCommit, '-m', `Kitchen stage ${digest.slice(0, 12)}`],
        { GIT_AUTHOR_NAME: 'Coding Kitchen', GIT_AUTHOR_EMAIL: 'kitchen@localhost', GIT_COMMITTER_NAME: 'Coding Kitchen', GIT_COMMITTER_EMAIL: 'kitchen@localhost' });
      const backup = join(attemptDirectory, `backup-${randomUUID()}`); await privateDirectory(backup);
      const original = await committedSnapshot(tree.directory, artifact.manifest.baseCommit, artifact.manifest.taskId);
      await writeFile(join(backup, 'source.tar'), original.bytes, { flag: 'wx', mode: 0o600 });
      intent = { digest, base: artifact.manifest.baseCommit, commit, backup, applied: false };
      await atomicJson(path, intent);
    } finally { await rm(index, { force: true }); }
  }
  const head = await run(tree, ['rev-parse', 'HEAD']);
  if (head === intent.base && !intent.applied) {
    const indexTree = await run(tree, ['write-tree']);
    if (![await run(tree, ['rev-parse', `${intent.base}^{tree}`]), await run(tree, ['rev-parse', `${intent.commit}^{tree}`])].includes(indexTree)) throw new Error('Recipe index changed during application; inspect before retrying');
    if (!await matchesCommit(tree, intent.commit, artifact.manifest.taskId)) {
      await assertRecipeClean(tree, intent.base);
      await writeVerifiedChanges(tree.directory, artifact);
    }
    if (!await matchesCommit(tree, intent.commit, artifact.manifest.taskId)) throw new Error('Recipe output changed during application; inspect the worktree and backup');
    await run(tree, ['update-ref', 'refs/heads/recipe', intent.commit, intent.base]);
    await run(tree, ['read-tree', intent.commit]);
  } else {
    if (head !== intent.commit || !await matchesCommit(tree, intent.commit, artifact.manifest.taskId)) throw new Error('Recipe changed after delivery; result kept for review');
    if (!intent.applied) {
      const indexTree = await run(tree, ['write-tree']);
      if (![await run(tree, ['rev-parse', `${intent.base}^{tree}`]), await run(tree, ['rev-parse', `${intent.commit}^{tree}`])].includes(indexTree)) throw new Error('Recipe index changed during application; inspect before retrying');
      await run(tree, ['read-tree', intent.commit]);
    }
  }
  await assertRecipeClean(tree, intent.commit);
  intent.applied = true; await atomicJson(path, intent);
  tree.head = intent.commit;
  return { commit: intent.commit, backup: intent.backup };
}
