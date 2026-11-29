import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { ProjectIdSchema } from './project-policy.js';
import { KitchenStore, privateDirectory } from './store.js';
import { committedSnapshot, writeVerifiedChanges } from './workspace.js';
import { readArtifact } from './artifacts.js';
import { randomUUID } from 'node:crypto';

const execute = promisify(execFile);
const transactions = new WeakMap<KitchenStore, Promise<void>>();
const NULL = process.platform === 'win32' ? 'NUL' : '/dev/null';
const REF = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/;
export function sourceBranch(value: string): string {
  if (!REF.test(value) || value.includes('..') || value.includes('//') || value.endsWith('.') || value.endsWith('/') || value.split('/').some(p => p.startsWith('.') || p.endsWith('.lock'))) throw new Error('Invalid pinned branch');
  return value;
}
/** Remote URLs are local owner configuration, never remote task data. */
export function sourceRemote(value: string): string {
  const ssh = /^git@([a-z0-9.-]+):([a-zA-Z0-9._/-]+)$/.exec(value);
  let host: string, path: string;
  if (ssh) { host = ssh[1]!; path = ssh[2]!; }
  else {
    let url: URL; try { url = new URL(value); } catch { throw new Error('Use an HTTPS or git@host:path remote'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || url.href !== value) throw new Error('Remote must not contain credentials, redirects or extra URL fields');
    host = url.hostname; path = url.pathname.slice(1);
  }
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(host) || /(?:^|\.)(?:localhost|local|internal|test|invalid)$/.test(host) || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(path) || path.includes('..') || path.includes('//')) throw new Error('Use a public DNS host and a normal repository path');
  return value;
}
const Project = z.object({ id: ProjectIdSchema, directory: z.string().max(4096).refine(isAbsolute), branch: z.string().transform(sourceBranch),
  remote: z.string().transform(sourceRemote).nullable(), autoRefresh: z.boolean(), addedAt: z.string().datetime(),
  lastCommit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(), lastSyncedAt: z.string().datetime().optional(),
}).strict();
const Registry = z.object({ version: z.literal(1), projects: z.array(Project).max(64) }).strict().refine(r => new Set(r.projects.map(p => p.id)).size === r.projects.length, 'Duplicate project');
export type ApprovedProject = z.infer<typeof Project>;
export interface SourceGit { (directory: string, args: string[], authenticate: boolean): Promise<string> }
const FIXED_OPTIONS = ['--no-replace-objects', '-c', `core.hooksPath=${NULL}`, '-c', 'core.fsmonitor=false', '-c', `core.attributesFile=${NULL}`, '-c', 'init.templateDir=',
  '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'protocol.ssh.allow=always', '-c', 'protocol.ext.allow=never', '-c', 'protocol.file.allow=never',
  '-c', 'http.followRedirects=false', '-c', 'fetch.recurseSubmodules=false', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0'];

/** Trusted host Git only. Diagnostics are discarded; authentication never reaches a task. */
export const nativeSourceGit: SourceGit = async (directory, args, authenticate) => {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, LANG: 'C', LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', GIT_CONFIG_COUNT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(authenticate ? { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : { GIT_CONFIG_GLOBAL: NULL, GIT_CONFIG_SYSTEM: NULL }),
  };
  try { return (await execute('git', [...FIXED_OPTIONS, ...args], { cwd: directory, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 2 * 1024 * 1024, shell: false })).stdout.trim(); }
  catch { throw new Error('Approved source Git operation failed; check the pinned repository/ref and native host sign-in. No stale source was substituted.'); }
};

/** This controller is not exposed as an agent tool or a peer-selected command. */
export class ProjectSources {
  constructor(private store: KitchenStore, private run: SourceGit = nativeSourceGit) {}
  private transaction<T>(action:()=>Promise<T>):Promise<T> {
    const next=(transactions.get(this.store)??Promise.resolve()).then(action);
    transactions.set(this.store,next.then(()=>{},()=>{}));return next;
  }
  async list(): Promise<ApprovedProject[]> { return Registry.parse(await this.store.read('projects.json') ?? { version: 1, projects: [] }).projects; }
  private save(projects: ApprovedProject[]): Promise<void> { return this.store.save('projects.json', Registry.parse({ version: 1, projects })); }
  /** Chief-selected destination and remote; never callable from peer task data. Destination must be new. */
  async clone(id: string, remote: string, directory: string, options: { branch?: string } = {}): Promise<ApprovedProject> {
    ProjectIdSchema.parse(id); sourceRemote(remote); if (options.branch) sourceBranch(options.branch);
    if (!isAbsolute(directory)) throw new Error('Choose an absolute project folder');
    if ((await this.list()).some(project => project.id === id)) throw new Error('Project already registered');
    await mkdir(directory, { mode: 0o700 });
    try {
      const root = await realpath(directory);
      await this.run(root, ['clone', '--quiet', '--no-checkout', '--no-recurse-submodules', ...(options.branch ? ['--branch', options.branch] : []), '--', remote, '.'], true);
      await mkdir(join(root, '.git', 'info'), { recursive: true, mode: 0o700 });
      await writeFile(join(root, '.git', 'info', 'attributes'), '* -filter -text -eol -ident -working-tree-encoding\n', { mode: 0o600 });
      const base = await this.run(root, ['rev-parse', 'HEAD'], false), taskId = randomUUID();
      const snapshot = await committedSnapshot(root, base, taskId);
      await this.run(root, ['read-tree', base], false);
      await writeVerifiedChanges(root, await readArtifact(snapshot.bytes, { taskId, baseCommit: base }));
      return await this.add(id, root, { ...(options.branch ? { branch: options.branch } : {}) });
    } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  }
  async add(id: string, directory: string, options: { branch?: string; local?: boolean; remoteName?: string } = {}): Promise<ApprovedProject> {
    return this.transaction(()=>this.addPinned(id,directory,options));
  }
  private async addPinned(id:string,directory:string,options:{branch?:string;local?:boolean;remoteName?:string}):Promise<ApprovedProject> {
    ProjectIdSchema.parse(id);
    const projects = await this.list(); if (projects.some(p => p.id === id)) throw new Error('Project already registered; remove it explicitly before changing its pinned source');
    const root = await realpath(directory);
    const found = await this.run(root, ['rev-parse', '--show-toplevel'], false);
    if (await realpath(found) !== root) throw new Error('Register the repository root');
    const branch = sourceBranch(options.branch ?? await this.run(root, ['symbolic-ref', '--short', 'HEAD'], false));
    await this.run(root, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], false);
    const remoteName = options.remoteName ?? 'origin';
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(remoteName)) throw new Error('Invalid configured remote name');
    const remote = options.local ? null : sourceRemote(await this.run(root, ['config', '--local', '--get', `remote.${remoteName}.url`], false));
    const project = Project.parse({ id, directory: root, branch, remote, autoRefresh: !options.local, addedAt: new Date().toISOString() });
    projects.push(project); await this.save(projects); return project;
  }
  async get(id: string): Promise<ApprovedProject> {
    ProjectIdSchema.parse(id); const project = (await this.list()).find(p => p.id === id);
    if (!project) throw new Error('Add this project locally before using its source');
    if (await realpath(project.directory) !== project.directory) throw new Error('Pinned project directory changed');
    return project;
  }
  async remove(id: string): Promise<void> { return this.transaction(async()=>{
    ProjectIdSchema.parse(id);const projects=await this.list();if(!projects.some(p=>p.id===id))throw new Error('Project is not registered');
    await this.save(projects.filter(p=>p.id!==id));
  }); }
  private async mirror(id: string): Promise<string> {
    const parent = join(this.store.root, 'sources'); await privateDirectory(parent);
    const path = join(parent, `${ProjectIdSchema.parse(id)}.git`);
    try { await mkdir(path, { mode: 0o700 }); await this.run(path, ['init', '--bare', '--quiet', '--initial-branch=kitchen'], false); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    const st = await lstat(path); if (!st.isDirectory() || st.isSymbolicLink() || await realpath(path) !== path) throw new Error('Invalid private source mirror');
    return path;
  }
  async sync(id: string): Promise<{ project: ApprovedProject; repository: string; base: string }> {
    return this.transaction(()=>this.refreshPinned(id));
  }
  private async refreshPinned(id:string):Promise<{project:ApprovedProject;repository:string;base:string}> {
    const project = await this.get(id); let repository = project.directory;
    if (project.remote) {
      repository = await this.mirror(project.id);
      await this.run(repository, ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance', '--depth=1', project.remote, `+refs/heads/${project.branch}:refs/kitchen/source`], true);
    }
    const base = await this.run(repository, ['rev-parse', '--verify', project.remote ? 'refs/kitchen/source^{commit}' : `refs/heads/${project.branch}^{commit}`], false);
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) throw new Error('Source refresh did not resolve a committed base');
    const next = Project.parse({ ...project, lastCommit: base, lastSyncedAt: new Date().toISOString() });
    await this.save((await this.list()).map(p => p.id === id ? next : p));
    return { project: next, repository, base };
  }
  async snapshot(id: string, taskId: string): Promise<{ bytes: Buffer; base: string; paths: string[] }> {
    const { repository, base } = await this.sync(id);
    return committedSnapshot(repository, base, taskId);
  }
}
