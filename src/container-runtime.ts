import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { readRuntimeFiles, replaceRuntimeFiles } from './runtime-files.js';
import { TASK_SCOPE } from './task-context.js';
import type { AcpCommand, ManagedSandbox } from './harness.js';

export const RUNTIME_DIRECTORY = fileURLToPath(new URL('../runtime/', import.meta.url));
export const RuntimeProfile = z.enum(['codex', 'claude']);
export type RuntimeProfile = z.infer<typeof RuntimeProfile>;
export const RuntimeState = z.object({ version: z.literal(1), image: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/), engine: z.string().max(120), platform: z.string().max(120),
  daemon: z.string().min(1).max(160),
  verifiedAt: z.string().datetime(), authenticated: z.object({ codex: z.boolean(), claude: z.boolean() }).strict(),
}).strict();
export type RuntimeState = z.infer<typeof RuntimeState>;
export const PROVIDER_DOMAINS: Record<RuntimeProfile, readonly string[]> = {
  codex: ['api.openai.com', 'auth.openai.com', 'chatgpt.com'],
  claude: ['api.anthropic.com', 'claude.ai', 'platform.claude.com', 'auth.anthropic.com'],
};
export const CLOUD_LIMIT = 'Cloud-only blocked: documented provider CLIs lack the complete snapshot, final answer/artifact and remote cancellation contract. No cloud job was submitted.';
export async function runtimeFingerprint(): Promise<string> {
  const hash = createHash('sha256');
  for (const name of ['Dockerfile', '.dockerignore', 'package.json', 'package-lock.json', 'controller.mjs', 'proxy.mjs', 'scope.txt', 'claude-restricted', 'codex-contained.mjs', 'native-probe.mjs']) hash.update(await readFile(new URL(name, new URL('../runtime/', import.meta.url))));
  for (const name of ['container-runtime', 'runtime-check', 'runtime-files', 'harness', 'task-context', 'session']) hash.update(await readFile(new URL(`./${name}.js`, import.meta.url)).catch(() => readFile(new URL(`./${name}.ts`, import.meta.url))));
  return hash.digest('hex');
}
const label = 'io.coding-kitchen.runtime=1';
const cleanEnv = (): NodeJS.ProcessEnv => ({ PATH: process.env.PATH, HOME: process.env.HOME, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), ...(process.env.DOCKER_CONTEXT ? { DOCKER_CONTEXT: process.env.DOCKER_CONTEXT } : {}), ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}) });
export async function docker(args: string[], input?: string, timeout = 30_000): Promise<string> {
  const child = execFile('docker', args, { encoding: 'utf8', maxBuffer: 26 * 1024 * 1024, timeout, env: cleanEnv() });
  if (input !== undefined) { child.stdin?.on('error', () => {}); child.stdin?.end(input); }
  return new Promise((resolve, reject) => {
    let stdout = '', bytes = 0;
    child.stdout?.on('data', chunk => { bytes += Buffer.byteLength(chunk); if (bytes > 26 * 1024 * 1024) child.kill('SIGKILL'); else stdout += chunk; });
    child.stderr?.resume();
    child.on('error', () => reject(new Error('Container runtime command failed')));
    child.on('close', code => code === 0 && bytes <= 26 * 1024 * 1024 ? resolve(stdout) : reject(new Error(`Container runtime ${args[0]} failed (exit ${code ?? 'signal'})`)));
  });
}
export async function runtimeEngine(): Promise<{ engine: string; platform: string; daemon: string }> {
  const endpoint = (await docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'])).trim();
  if (process.env.DOCKER_HOST && !/^(unix:\/\/|npipe:\/\/)/.test(process.env.DOCKER_HOST)) throw new Error('Use a local Docker engine');
  if (!/^(unix:\/\/|npipe:\/\/)/.test(endpoint)) throw new Error('Use a local Docker engine');
  const info = JSON.parse(await docker(['version', '--format', '{{json .Server}}'])) as { Version: string; Os: string; Arch: string };
  if (info.Os !== 'linux') throw new Error('The runtime requires Linux containers');
  const daemon=(await docker(['info','--format','{{.ID}}'])).trim();
  if(!daemon || daemon.length>160)throw new Error('Cannot identify the local runtime');
  return { engine: info.Version, platform: `${process.platform}/${process.arch}/${info.Os}/${info.Arch}`, daemon };
}
export async function runtimeReady(state: unknown): Promise<RuntimeState> {
  const value = RuntimeState.parse(state), current = await runtimeEngine();
  if (current.engine !== value.engine || current.platform !== value.platform || current.daemon!==value.daemon || value.fingerprint !== await runtimeFingerprint()) throw new Error('Runtime changed; rerun coding-kitchen runtime setup');
  const image = (await docker(['image', 'inspect', value.image, '--format', '{{.Id}}'])).trim();
  if (image !== value.image) throw new Error('Runtime image is unavailable');
  return value;
}
export function containerArguments(image: string, name: string, seconds: number, options: { network?: string; volume?: string; profile?: RuntimeProfile } = {}): string[] {
  if (!/^sha256:[a-f0-9]{64}$/.test(image) || !/^ck-[a-f0-9-]+$/.test(name) || !Number.isInteger(seconds) || seconds < 2 || seconds > 3900) throw new Error('Invalid trusted launch plan');
  if (options.volume && !/^ck-auth-[a-f0-9]{24}-(codex|claude)$/.test(options.volume)) throw new Error('Invalid isolated profile');
  if (options.network && !/^ck-[a-f0-9-]+$/.test(options.network)) throw new Error('Invalid task network');
  return ['create', '--name', name, '--label', label, '--log-driver', 'none', '--read-only', '--cap-drop', 'ALL', '--cap-add', 'CHOWN', '--cap-add', 'DAC_OVERRIDE', '--cap-add', 'KILL',
    '--security-opt', 'no-new-privileges:true', '--cpus', '2', '--memory', '1g', '--memory-swap', '1g', '--pids-limit', '128', '--shm-size', '16m', '--ulimit', 'nofile=256:256', '--ulimit', 'core=0:0',
    '--network', options.network ?? 'none', '--dns', '127.0.0.1', '--sysctl', 'net.ipv4.ip_forward=0', '--sysctl', 'net.ipv6.conf.all.disable_ipv6=1',
    '--tmpfs', '/workspace:rw,nosuid,nodev,size=256m,nr_inodes=8192,uid=1000,gid=1000,mode=0700',
    '--tmpfs', '/home/cook:rw,nosuid,nodev,size=128m,nr_inodes=4096,uid=1000,gid=1000,mode=0700',
    '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=64m,nr_inodes=4096,mode=1777', '--tmpfs', '/run:rw,nosuid,nodev,noexec,size=16m,nr_inodes=1024,mode=0700',
    ...(options.volume ? ['--mount', `type=volume,src=${options.volume},dst=/run/auth-store,volume-nocopy`] : []),
    '-e', `KITCHEN_LIFETIME_SECONDS=${seconds}`, ...(options.profile ? ['-e', `KITCHEN_PROVIDER=${options.profile}`] : []),
    ...(options.network ? ['-e', 'HTTPS_PROXY=http://egress:3128', '-e', 'HTTP_PROXY=http://egress:3128', '-e', 'ALL_PROXY=http://egress:3128', '-e', 'NO_PROXY='] : []), image, 'serve'];
}
export function authVolume(owner: string, profile: RuntimeProfile): string {
  return `ck-auth-${createHash('sha256').update(owner).digest('hex').slice(0, 24)}-${RuntimeProfile.parse(profile)}`;
}
export function isolatedCommand(profile: RuntimeProfile): AcpCommand {
  if (profile === 'codex') return { command: 'node', args: ['/opt/kitchen/node_modules/@agentclientprotocol/codex-acp/dist/index.js'], env: {
    CODEX_PATH: '/opt/kitchen/codex-contained.mjs', INITIAL_AGENT_MODE: 'workspace-write',
    CODEX_CONFIG: JSON.stringify({ approval_policy: 'untrusted', sandbox_mode: 'workspace-write', notify: [],
      developer_instructions: TASK_SCOPE, projects: { '/workspace': { trust_level: 'untrusted' } },
      features: Object.fromEntries(['hooks', 'plugins', 'apps', 'browser_use', 'browser_use_external', 'computer_use', 'in_app_browser', 'multi_agent', 'multi_agent_v2', 'remote_plugin'].map(key => [key, false])) }),
  } };
  // The bridge's CLI wrapper adds immutable settings flags, including no project/user settings.
  return { command: 'node', args: ['/opt/kitchen/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js'], env: { CLAUDE_CODE_EXECUTABLE: '/opt/kitchen/claude-restricted', NO_BROWSER: '1' } };
}

export class ContainerJob {
  readonly name = `ck-${randomUUID()}`;
  private network: string | undefined;
  private proxy: string | undefined;
  private created = false;
  private closed = false;
  constructor(readonly image: string, readonly seconds: number, readonly profile?: RuntimeProfile, readonly volume?: string) {}
  async start(online = true): Promise<void> {
    try {
      if (online && this.profile) {
        this.network = `ck-${randomUUID()}`; this.proxy = `ck-${randomUUID()}`;
        await docker(['network', 'create', '--label', label, '--internal', '--ipv6=false', '--opt', 'com.docker.network.bridge.gateway_mode_ipv4=isolated', this.network]);
        await docker(['create', '--name', this.proxy, '--label', label, '--log-driver', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--cpus', '0.25', '--memory', '96m', '--memory-swap', '96m', '--pids-limit', '32', '--user', '1000:1000', '--sysctl', 'net.ipv4.ip_forward=0', '--network', 'bridge', '-e', `KITCHEN_DOMAINS=${PROVIDER_DOMAINS[this.profile].join(',')}`, '-e', `KITCHEN_LIFETIME_SECONDS=${this.seconds}`, '--entrypoint', 'node', this.image, '/opt/kitchen/proxy.mjs']);
        await docker(['network', 'connect', '--alias', 'egress', this.network, this.proxy]); await docker(['start', this.proxy]);
      }
      const args = containerArguments(this.image, this.name, this.seconds, { ...(this.network ? { network: this.network } : {}), ...(this.profile ? { profile: this.profile } : {}), ...(this.volume ? { volume: this.volume } : {}) });
      await docker(args); this.created = true; await docker(['start', this.name]);
      // Force the trusted controller to be ready before sending source or login commands.
      await this.exec(['node', '-e', 'require("fs").accessSync("/run/auth-store")'], '0');
    } catch (error) { await this.destroy(); throw error; }
  }
  exec(args: string[], user = '1000:1000', input?: string, timeout = 30_000): Promise<string> {
    return docker(['exec', ...(input === undefined ? [] : ['-i']), '--user', user, '--workdir', '/workspace', this.name, ...args], input, timeout);
  }
  seed(files: unknown): Promise<string> { return this.exec(['node', '/opt/kitchen/controller.mjs', 'seed'], '0', JSON.stringify(files)); }
  spawn(args: string[], env: Record<string,string> = {}): ChildProcessWithoutNullStreams {
    return spawn('docker', ['exec', '-i', '--user', '1000:1000', '--workdir', '/workspace', ...Object.entries(env).flatMap(([key,value])=>['-e',`${key}=${value}`]), this.name, ...args], { env: cleanEnv(), stdio: ['pipe','pipe','pipe'], detached: process.platform !== 'win32' });
  }
  async destroy(): Promise<void> {
    if (this.closed) return;
    let failed=false;
    if (this.created) await docker(['rm', '--force', this.name]).then(()=>{this.created=false},()=>{failed=true});
    if (this.proxy) await docker(['rm', '--force', this.proxy]).then(()=>{this.proxy=undefined},()=>{failed=true});
    if (this.network) await docker(['network', 'rm', this.network]).then(()=>{this.network=undefined},()=>{failed=true});
    this.closed=!failed;
    if(failed)throw new Error('Isolated runtime cleanup incomplete; the fixed guest watchdog remains the lifetime bound');
  }
  async launch(workspace: string, timeoutMs: number, signal: AbortSignal): Promise<ManagedSandbox> {
    const files = await readRuntimeFiles(workspace); signal.throwIfAborted();
    await this.start();
    try {
      await this.seed(files); signal.throwIfAborted();
      await this.exec(this.profile==='codex'?['codex','login','status']:['claude','auth','status']); signal.throwIfAborted();
      const command = isolatedCommand(this.profile!);
      const child = this.spawn([command.command,...command.args],command.env);
      let done = false;
      return { child, cwd: '/workspace', close: async () => {
        if (done) return; done = true;
        try {
          const output = await this.exec(['node', '/opt/kitchen/controller.mjs', 'collect'], '0', undefined, 30_000);
          await replaceRuntimeFiles(workspace, JSON.parse(output));
        } finally { await this.destroy(); }
      } };
    } catch (error) { await this.destroy(); throw error; }
  }
}

export async function isolatedLogin(state: RuntimeState, owner: string, profile: RuntimeProfile): Promise<void> {
  await runtimeReady(state);
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Run login yourself in an interactive terminal; codes are not captured');
  const volume = authVolume(owner, profile);
  await docker(['volume', 'create', '--label', label, volume]);
  const job = new ContainerJob(state.image, 900, profile, volume);
  try {
    await job.start(); await job.seed([]);
    const args = profile === 'codex' ? ['codex', '-c', 'cli_auth_credentials_store="file"', 'login', '--device-auth'] : ['claude', 'auth', 'login'];
    await new Promise<void>((resolve, reject) => {
      const child = spawn('docker', ['exec', '-it', '--user', '1000:1000', '--workdir', '/workspace', job.name, ...args], { stdio: 'inherit', env: cleanEnv() });
      child.on('error', () => reject(new Error('Isolated sign-in could not start')));
      child.on('exit', code => code === 0 ? resolve() : reject(new Error('Isolated sign-in did not finish')));
    });
    // Verify with the native CLI, discarding all output, before preserving auth.
    await job.exec(profile === 'codex' ? ['codex', 'login', 'status'] : ['claude', 'auth', 'status']);
    await job.exec(['node', '/opt/kitchen/controller.mjs', 'save-auth'], '0');
  } finally { await job.destroy(); }
}

export async function setupImage(): Promise<{ image: string; fingerprint: string }> {
  const fingerprint = await runtimeFingerprint(), tag = `coding-kitchen-runtime:${fingerprint.slice(0, 16)}`;
  // Only the small runtime directory is a build context: no project/state/home data.
  await docker(['build', '--tag', tag, RUNTIME_DIRECTORY], undefined, 10 * 60_000);
  const image = (await docker(['image', 'inspect', tag, '--format', '{{.Id}}'])).trim();
  if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Invalid runtime image');
  return { image, fingerprint };
}
