import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile, chmod } from 'node:fs/promises';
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
  const root = (await cleanTaskGit(repository, ['rev-parse', '--show-toplevel'])).toString().trim();
  if (await realpath(repository) !== await realpath(root)) throw new Error('Use the repository root for a coding recipe');
  const base = (await cleanTaskGit(repository, ['rev-parse', 'HEAD'])).toString().trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) throw new Error('Repository needs a committed base');
  if (expected && base !== expected) throw new Error('Repository HEAD no longer matches the task base');
  if ((await cleanTaskGit(repository, ['status', '--porcelain=v1', '--untracked-files=all'])).length) throw new Error('Repository must be clean before sending or applying a task');
  return base;
}

export async function sourceSnapshot(repository: string, taskId: string): Promise<{ bytes: Buffer; base: string; paths: string[] }> {
  const base = await cleanBase(repository);
  const snapshot = await committedSnapshot(repository, base, taskId);
  await cleanBase(repository, base);
  return snapshot;
}

/** Read immutable blobs only; no checkout, filters, hooks or host branch changes. */
export async function committedSnapshot(repository: string, base: string, taskId: string): Promise<{ bytes: Buffer; base: string; paths: string[] }> {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) throw new Error('Invalid committed source base');
  const entries = (await cleanTaskGit(repository, ['ls-tree', '-rz', '--full-tree', base])).toString('utf8').split('\0').filter(Boolean);
  if (entries.length > MAX_ARTIFACT_FILES) throw new Error(`Snapshot exceeds ${MAX_ARTIFACT_FILES} files; select a smaller repository`);
  const files: ChangeFile[] = [];
  let total = 0;
  for (const entry of entries) {
    const match = /^(\d+) blob ([a-f0-9]+)\t([\s\S]+)$/.exec(entry);
    if (!match || !['100644', '100755'].includes(match[1]!)) throw new Error('Snapshot cannot contain symlinks or submodules');
    const name = safeRelativePath(match[3]!);
    const size = Number((await cleanTaskGit(repository, ['cat-file', '-s', match[2]!])).toString());
    if (size > MAX_FILE_BYTES) throw new Error(`Snapshot file exceeds size limit: ${name}`);
    total += size;
    if (total > MAX_ARTIFACT_BYTES - MAX_ARTIFACT_FILES * 1024 - 65_536) throw new Error('Snapshot exceeds total size limit');
    files.push({ path: name, bytes: await cleanTaskGit(repository, ['cat-file', 'blob', match[2]!]), executable: match[1] === '100755' });
  }
  return { bytes: await packChanges({ taskId, baseCommit: base, comment: 'Committed source snapshot', patch: Buffer.alloc(0), files }), base, paths: files.map(file => file.path) };
}

export interface TaskWorkspace { directory: string; baseline: string; baseCommit: string; taskId: string; trustedGit?: string | undefined }
function taskGitEnvironment(): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    LANG: 'C', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_COUNT: '0', GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat' };
}
const safeGitOptions = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'diff.external=', '-c', 'core.attributesFile=/dev/null', '-c', 'init.templateDir=', '-c', 'core.autocrlf=false', '-c', 'uploadpack.packObjectsHook='];
export async function cleanTaskGit(cwd: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<Buffer> {
  const result = await execute('git', ['--no-replace-objects', ...safeGitOptions, ...args], { cwd, shell: false, encoding: 'buffer', maxBuffer: 20 * 1024 * 1024, timeout: 30_000, env: { ...taskGitEnvironment(), ...extraEnv } });
  return result.stdout;
}
async function taskGit(workspace: TaskWorkspace, args: string[]): Promise<Buffer> {
  const expected = `${workspace.directory}-metadata.git`;
  if (!workspace.trustedGit || resolve(workspace.trustedGit) !== expected || await realpath(workspace.directory) !== workspace.directory || await realpath(workspace.trustedGit) !== expected) throw new Error('Workspace needs trusted Git metadata outside the task tree');
  const info = await lstat(expected);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Invalid trusted Git metadata');
  return cleanTaskGit(workspace.directory, [`--git-dir=${expected}`, `--work-tree=${workspace.directory}`, ...args]);
}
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
  directory = await realpath(directory);
  await writeFiles(directory, source);
  const trustedGit = `${directory}-metadata.git`;
  await mkdir(trustedGit, { mode: 0o700 });
  await cleanTaskGit(directory, ['init', '--quiet', '--initial-branch=recipe', `--object-format=${base.length === 64 ? 'sha256' : 'sha1'}`, `--separate-git-dir=${trustedGit}`]);
  const workspace: TaskWorkspace = { directory, trustedGit, baseline: '', baseCommit: base, taskId };
  await taskGit(workspace, ['add', '--all']);
  await taskGit(workspace, ['-c', 'user.name=Coding Kitchen', '-c', 'user.email=kitchen@localhost', 'commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'Source snapshot']);
  workspace.baseline = (await taskGit(workspace, ['rev-parse', 'HEAD'])).toString().trim();
  if (checkpoint) await writeVerifiedChanges(directory, await readArtifact(checkpoint, { taskId, baseCommit: base }));
  return workspace;
}

export async function collectChanges(workspace: TaskWorkspace, comment: string): Promise<Buffer> {
  const { directory, baseline, taskId, baseCommit } = workspace;
  const changed = (await taskGit(workspace, ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', baseline])).toString('utf8').split('\0').filter(Boolean);
  const untracked = (await taskGit(workspace, ['ls-files', '--others', '--exclude-standard', '-z'])).toString('utf8').split('\0').filter(Boolean);
  const paths = [...new Set([...changed, ...untracked])];
  if (paths.length > MAX_ARTIFACT_FILES) throw new Error('Too many changed files');
  const files: ChangeFile[] = [], deleted: string[] = [];
  let total = 0;
  for (const name of paths) {
    safeRelativePath(name); await assertSafeParents(directory, name);
    try {
      const info = await lstat(join(directory, name));
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > MAX_FILE_BYTES) throw new Error(`Unsupported changed file: ${name}`);
      total += info.size;
      if (total > MAX_ARTIFACT_BYTES - MAX_ARTIFACT_FILES * 1024 - 65_536) throw new Error('Changes exceed total size limit');
      files.push({ path: name, bytes: await readFile(join(directory, name)), executable: !!(info.mode & 0o111) });
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') deleted.push(name); else throw error; }
  }
  // Intent-to-add makes untracked files appear in a normal, portable Git diff.
  if (untracked.length) await taskGit(workspace, ['add', '--intent-to-add', '--', ...untracked]);
  const patch = await taskGit(workspace, ['diff', '--no-ext-diff', '--no-textconv', '--binary', '--full-index', '--no-renames', baseline]);
  return packChanges({ taskId, baseCommit, comment: comment.slice(0, 32_768), patch, files, deleted });
}

/** Regenerate a peer's diff from its verified file map; never interpret peer patch instructions. */
export async function canonicalCodeArtifact(snapshot: Buffer, artifact: VerifiedArtifact, parent: string): Promise<Buffer> {
  const temporary = await mkdtemp(join(parent, 'verify-'));
  try {
    const workspace = await createWorkspace(join(temporary, 'tree'), snapshot, artifact.manifest.taskId, artifact.manifest.baseCommit);
    await writeVerifiedChanges(workspace.directory, artifact);
    return await collectChanges(workspace, artifact.manifest.comment);
  } finally { await rm(temporary, { recursive: true, force: true }); }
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
export async function writeVerifiedChanges(root: string, artifact: VerifiedArtifact): Promise<void> {
  // Apply the manifest's verified file map, never arbitrary patch instructions.
  for (const name of [...artifact.manifest.deleted, ...artifact.manifest.files.map(item => item.path)]) {
    await assertSafeParents(root, name);
    try { const info = await lstat(join(root, name)); if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error('Change destination is not a regular file'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  for (const name of artifact.manifest.deleted) await rm(join(root, name), { force: true });
  for (const item of artifact.manifest.files) {
    const path = join(root, item.path);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, artifact.files.get(item.path)!, { mode: item.mode }); await chmod(path, item.mode);
  }
}

async function assertCanonicalRepository(repository: string): Promise<void> {
  if (resolve(repository) !== await realpath(repository)) throw new Error('Repository destination changed or uses an unpinned alias; register its canonical directory and create a new recipe');
}
export async function applyArtifact(repository: string, artifact: VerifiedArtifact, backupRoot: string): Promise<string> {
  await assertCanonicalRepository(repository);
  await cleanBase(repository, artifact.manifest.baseCommit);
  const tracked = new Set((await cleanTaskGit(repository, ['ls-tree', '-rz', '--name-only', '--full-tree', artifact.manifest.baseCommit])).toString('utf8').split('\0').filter(Boolean));
  for (const name of artifact.manifest.deleted) if (!tracked.has(name)) throw new Error(`Apply cannot delete a path absent from the base: ${name}`);
  for (const item of artifact.manifest.files) {
    await assertSafeParents(repository, item.path);
    if (tracked.has(item.path)) continue;
    try { await lstat(join(repository, item.path)); throw new Error(`Apply would overwrite an untracked or ignored file: ${item.path}`); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const backup = join(backupRoot, `apply-${randomUUID()}`); await privateDirectory(backup);
  const paths = [...artifact.manifest.deleted, ...artifact.manifest.files.map(item => item.path)];
  const originals = new Map<string, { bytes: Buffer; mode: number } | null>();
  for (const name of paths) {
    await assertSafeParents(repository, name);
    try {
      const info = await lstat(join(repository, name));
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error('Apply destination is not a regular file');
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

async function pullRequestGit(repository: string): Promise<(args: string[]) => Promise<Buffer>> {
  let configured = '';
  try { configured = (await git(repository, ['config', '--name-only', '--get-regexp', '^filter\\.'])).toString(); }
  catch (error) { if ((error as { code?: number }).code !== 1) throw error; }
  const filters = new Set<string>();
  for (const key of configured.split('\n').filter(Boolean)) {
    const match = /^filter\.(.+)\.(?:clean|smudge|process|required)$/i.exec(key);
    if (!match) continue;
    if (!/^[a-zA-Z0-9_.-]{1,128}$/.test(match[1]!)) throw new Error('Unsupported Git filter configuration for safe PR creation');
    filters.add(match[1]!);
  }
  const options = ['-c', 'commit.gpgSign=false', ...[...filters].flatMap(name =>
    ['-c', `filter.${name}.clean=`, '-c', `filter.${name}.smudge=`, '-c', `filter.${name}.process=`, '-c', `filter.${name}.required=false`])];
  return args => git(repository, [...options, ...args]);
}

export async function preparePullRequest(repository: string, options: { branch: string; title: string; paths: string[]; expectedBase: string }): Promise<void> {
  await assertCanonicalRepository(repository);
  if (!/^kitchen\/[a-zA-Z0-9._/-]+$/.test(options.branch) || options.branch.includes('..')) throw new Error('Use a kitchen/ branch name');
  const run = await pullRequestGit(repository);
  if ((await run(['rev-parse', 'HEAD'])).toString().trim() !== options.expectedBase) throw new Error('Repository HEAD no longer matches the recipe base');
  const dirty = [...new Set([...(await run(['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--name-only', '-z', 'HEAD'])).toString().split('\0'),
    ...(await run(['diff', '--cached', '--no-renames', '--no-ext-diff', '--no-textconv', '--name-only', '-z', 'HEAD'])).toString().split('\0'),
    ...(await run(['ls-files', '--others', '--exclude-standard', '-z'])).toString().split('\0')].filter(Boolean))];
  const allowed = new Set(options.paths.map(safeRelativePath));
  if (!allowed.size) throw new Error('No changes to commit');
  if (dirty.some(path => !allowed.has(path))) throw new Error('Unrelated changes exist; PR creation only commits this recipe');
  await run(['switch', '-c', options.branch]);
  for (const path of allowed) {
    await assertSafeParents(repository, path);
    const info = await lstat(join(repository, path)).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
    if (!info) { await run(['update-index', '--force-remove', '--', path]); continue; }
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error('PR destination is not a regular file');
    const hash = (await run(['hash-object', '--no-filters', '-w', '--', path])).toString().trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash)) throw new Error('Git did not return a file hash');
    await run(['update-index', '--add', '--cacheinfo', `${info.mode & 0o111 ? '100755' : '100644'},${hash},${path}`]);
  }
  await run(['commit', '--no-gpg-sign', '-m', options.title]);
}

export async function createPullRequest(repository: string, options: { branch: string; title: string; bodyFile: string; paths: string[]; expectedBase: string }): Promise<string> {
  await preparePullRequest(repository, options);
  const run = await pullRequestGit(repository);
  await run(['push', '-u', 'origin', options.branch]);
  const result = await execute('gh', ['pr', 'create', '--head', options.branch, '--title', options.title, '--body-file', options.bodyFile], { cwd: repository, shell: false, timeout: 60_000 });
  return result.stdout.trim();
}
