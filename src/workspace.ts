import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, mkdir, readFile, rm, writeFile, chmod } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { packChanges, readArtifact, safeRelativePath, MAX_ARTIFACT_BYTES, MAX_ARTIFACT_FILES, MAX_FILE_BYTES, type ChangeFile, type VerifiedArtifact } from './artifacts.js';
import { privateDirectory } from './store.js';

const execute = promisify(execFile);
export async function git(cwd: string, args: string[]): Promise<Buffer> {
  const result = await execute('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'diff.external=', ...args], {
    cwd, shell: false, encoding: 'buffer', maxBuffer: 20 * 1024 * 1024, timeout: 30_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat' },
  });
  return result.stdout;
}
export async function cleanBase(repository: string, expected?: string): Promise<string> {
  const root = (await git(repository, ['rev-parse', '--show-toplevel'])).toString().trim();
  if (resolve(repository) !== resolve(root)) throw new Error('Use the repository root for a coding recipe');
  const base = (await git(repository, ['rev-parse', 'HEAD'])).toString().trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) throw new Error('Repository needs a committed base');
  if (expected && base !== expected) throw new Error('Repository HEAD no longer matches the task base');
  if ((await git(repository, ['status', '--porcelain=v1', '--untracked-files=all'])).length) throw new Error('Repository must be clean before sending or applying a task');
  return base;
}

export async function sourceSnapshot(repository: string, taskId: string): Promise<{ bytes: Buffer; base: string; paths: string[] }> {
  const base = await cleanBase(repository);
  const entries = (await git(repository, ['ls-tree', '-rz', '--full-tree', base])).toString('utf8').split('\0').filter(Boolean);
  if (entries.length > MAX_ARTIFACT_FILES) throw new Error(`Snapshot exceeds ${MAX_ARTIFACT_FILES} files; select a smaller repository`);
  const files: ChangeFile[] = [];
  let total = 0;
  for (const entry of entries) {
    const match = /^(\d+) blob ([a-f0-9]+)\t([\s\S]+)$/.exec(entry);
    if (!match || !['100644', '100755'].includes(match[1]!)) throw new Error('Snapshot cannot contain symlinks or submodules');
    const name = safeRelativePath(match[3]!);
    const size = Number((await git(repository, ['cat-file', '-s', match[2]!])).toString());
    if (size > MAX_FILE_BYTES) throw new Error(`Snapshot file exceeds size limit: ${name}`);
    total += size;
    if (total > MAX_ARTIFACT_BYTES - MAX_ARTIFACT_FILES * 1024 - 65_536) throw new Error('Snapshot exceeds total size limit');
    files.push({ path: name, bytes: await git(repository, ['cat-file', 'blob', match[2]!]), executable: match[1] === '100755' });
  }
  // Recheck after reading to detect a concurrent branch/worktree change.
  await cleanBase(repository, base);
  return { bytes: await packChanges({ taskId, baseCommit: base, comment: 'Committed source snapshot', patch: Buffer.alloc(0), files }), base, paths: files.map(file => file.path) };
}

export interface TaskWorkspace { directory: string; baseline: string; baseCommit: string; taskId: string }
async function writeFiles(directory: string, artifact: VerifiedArtifact): Promise<void> {
  for (const item of artifact.manifest.files) {
    const target = join(directory, safeRelativePath(item.path));
    await assertSafeParents(directory, item.path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, artifact.files.get(item.path)!, { flag: 'wx', mode: item.mode });
  }
}
export async function createWorkspace(directory: string, snapshot: Buffer, taskId: string, base: string, checkpoint?: Buffer): Promise<TaskWorkspace> {
  const source = await readArtifact(snapshot, { taskId, baseCommit: base });
  if (source.manifest.deleted.length || source.patch.length) throw new Error('Source snapshot cannot contain changes or deletions');
  await mkdir(directory, { recursive: false, mode: 0o700 });
  await writeFiles(directory, source);
  await git(directory, ['init', '--quiet', '--initial-branch=recipe', `--object-format=${base.length === 64 ? 'sha256' : 'sha1'}`]);
  await git(directory, ['add', '--all']);
  await git(directory, ['-c', 'user.name=Coding Kitchen', '-c', 'user.email=kitchen@localhost', 'commit', '--quiet', '--no-gpg-sign', '-m', 'Source snapshot']);
  const baseline = (await git(directory, ['rev-parse', 'HEAD'])).toString().trim();
  if (checkpoint) await writeVerifiedChanges(directory, await readArtifact(checkpoint, { taskId, baseCommit: base }));
  return { directory, baseline, baseCommit: base, taskId };
}

export async function collectChanges(workspace: TaskWorkspace, comment: string): Promise<Buffer> {
  const { directory, baseline, taskId, baseCommit } = workspace;
  const changed = (await git(directory, ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', baseline])).toString('utf8').split('\0').filter(Boolean);
  const untracked = (await git(directory, ['ls-files', '--others', '--exclude-standard', '-z'])).toString('utf8').split('\0').filter(Boolean);
  const paths = [...new Set([...changed, ...untracked])];
  if (paths.length > MAX_ARTIFACT_FILES) throw new Error('Too many changed files');
  const files: ChangeFile[] = [], deleted: string[] = [];
  let total = 0;
  for (const name of paths) {
    safeRelativePath(name); await assertSafeParents(directory, name);
    try {
      const info = await lstat(join(directory, name));
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_FILE_BYTES) throw new Error(`Unsupported changed file: ${name}`);
      total += info.size;
      if (total > MAX_ARTIFACT_BYTES - MAX_ARTIFACT_FILES * 1024 - 65_536) throw new Error('Changes exceed total size limit');
      files.push({ path: name, bytes: await readFile(join(directory, name)), executable: !!(info.mode & 0o111) });
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') deleted.push(name); else throw error; }
  }
  // Intent-to-add makes untracked files appear in a normal, portable Git diff.
  if (untracked.length) await git(directory, ['add', '--intent-to-add', '--', ...untracked]);
  const patch = await git(directory, ['diff', '--no-ext-diff', '--no-textconv', '--binary', '--full-index', '--no-renames', baseline]);
  return packChanges({ taskId, baseCommit, comment: comment.slice(0, 32_768), patch, files, deleted });
}

async function assertSafeParents(root: string, name: string): Promise<void> {
  const segments = safeRelativePath(name).split('/');
  let current = root;
  for (const segment of segments.slice(0, -1)) {
    current = join(current, segment);
    try { const info = await lstat(current); if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Change path crosses a link or file'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}
async function writeVerifiedChanges(root: string, artifact: VerifiedArtifact): Promise<void> {
  // Apply the manifest's verified file map, never arbitrary patch instructions.
  for (const name of [...artifact.manifest.deleted, ...artifact.manifest.files.map(item => item.path)]) {
    await assertSafeParents(root, name);
    try { const info = await lstat(join(root, name)); if (!info.isFile() || info.isSymbolicLink()) throw new Error('Change destination is not a regular file'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  for (const name of artifact.manifest.deleted) await rm(join(root, name), { force: true });
  for (const item of artifact.manifest.files) {
    const path = join(root, item.path);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, artifact.files.get(item.path)!, { mode: item.mode }); await chmod(path, item.mode);
  }
}

export async function applyArtifact(repository: string, artifact: VerifiedArtifact, backupRoot: string): Promise<string> {
  await cleanBase(repository, artifact.manifest.baseCommit);
  const backup = join(backupRoot, `apply-${randomUUID()}`); await privateDirectory(backup);
  const paths = [...artifact.manifest.deleted, ...artifact.manifest.files.map(item => item.path)];
  const originals = new Map<string, { bytes: Buffer; mode: number } | null>();
  for (const name of paths) {
    await assertSafeParents(repository, name);
    try {
      const info = await lstat(join(repository, name));
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('Apply destination is not a regular file');
      const bytes = await readFile(join(repository, name)); originals.set(name, { bytes, mode: info.mode & 0o777 });
      await mkdir(dirname(join(backup, name)), { recursive: true, mode: 0o700 });
      await writeFile(join(backup, name), bytes, { flag: 'wx', mode: 0o600 });
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') originals.set(name, null); else throw error; }
  }
  try { await writeVerifiedChanges(repository, artifact); }
  catch (error) {
    for (const [name, original] of originals) {
      if (original) await writeFile(join(repository, name), original.bytes, { mode: original.mode });
      else await rm(join(repository, name), { force: true });
    }
    throw error;
  }
  return backup;
}

export async function createPullRequest(repository: string, options: { branch: string; title: string; bodyFile: string; paths: string[]; expectedBase: string }): Promise<string> {
  if (!/^kitchen\/[a-zA-Z0-9._/-]+$/.test(options.branch) || options.branch.includes('..')) throw new Error('Use a kitchen/ branch name');
  if ((await git(repository, ['rev-parse', 'HEAD'])).toString().trim() !== options.expectedBase) throw new Error('Repository HEAD no longer matches the recipe base');
  const dirty = [...(await git(repository, ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', 'HEAD'])).toString().split('\0'),
    ...(await git(repository, ['ls-files', '--others', '--exclude-standard', '-z'])).toString().split('\0')].filter(Boolean);
  if (!dirty.length) throw new Error('No changes to commit');
  const allowed = new Set(options.paths.map(safeRelativePath));
  if (dirty.some(path => !allowed.has(path))) throw new Error('Unrelated changes exist; PR creation only commits this recipe');
  await git(repository, ['switch', '-c', options.branch]);
  await git(repository, ['add', '--', ...dirty]);
  await git(repository, ['commit', '--no-gpg-sign', '-m', options.title]);
  await git(repository, ['push', '-u', 'origin', options.branch]);
  const result = await execute('gh', ['pr', 'create', '--head', options.branch, '--title', options.title, '--body-file', options.bodyFile], { cwd: repository, shell: false, timeout: 60_000 });
  return result.stdout.trim();
}
