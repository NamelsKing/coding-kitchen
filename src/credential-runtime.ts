import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { readFile, realpath, lstat } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { tmpdir, userInfo } from 'node:os';
import { z } from 'zod';
import { privateDirectory, KitchenStore } from './store.js';
import { findExecutable } from './harness.js';
import { runtimeFingerprint, type RuntimeProfile } from './container-runtime.js';

export const SBX_VERSION = 'v0.54.1';
export const HOST_INTEGRATIONS = ['ssh.agentForwardingEnabled', 'clipboard.imagePaste', 'claude.chrome', 'claude.remoteControl'] as const;
export const CREDENTIAL_RUNTIME_LIMIT = 'Credential-injection runtime is not verified. Legacy copied-login profiles cannot execute work. Finish runtime setup and its synthetic boundary checks; native account sign-in is separate.';
const SHA = z.string().regex(/^[a-f0-9]{64}$/);
const execute = promisify(execFile);
export const CredentialRuntimeState = z.object({
  version: z.literal(2), backend: z.literal('sbx'), binary: z.string().refine(isAbsolute), binaryHash: SHA,
  versionString: z.literal(SBX_VERSION), fingerprint: SHA,
  stage: z.enum(['needs-docker-login', 'needs-verification', 'verified']), configuredAt: z.string().datetime(),
  template: z.object({ name: z.string().regex(/^coding-kitchen-runtime:[a-f0-9]{16}$/), image: z.string().regex(/^sha256:[a-f0-9]{64}$/) }).strict().optional(),
  kitReference: z.string().regex(/^[a-z0-9./_-]+@sha256:[a-f0-9]{64}$/).optional(),
  verifiedAt: z.string().datetime().optional(),
  checks: z.object({ independentProfile: z.boolean(), hostIntegrationsDisabled: z.boolean(), sentinelCredentials: z.boolean(), exactEgress: z.boolean(), freshWorkers: z.boolean(), watchdog: z.boolean(), privateExports: z.boolean() }).strict(),
}).strict();
export type CredentialRuntimeState = z.infer<typeof CredentialRuntimeState>;
export type SbxExecutor = (args: string[], input?: string, timeout?: number) => Promise<string>;

/** Host control process only, never an agent environment. Native macOS Keychain
 * resolution needs the real user home; runtime and Docker configuration stay private.
 * No host home, credential store or socket is mounted into task workers. */
export async function credentialRuntimeEnvironment(stateRoot: string): Promise<NodeJS.ProcessEnv> {
  const profile = join(await realpath(stateRoot), 'credential-runtime'); await privateDirectory(profile);
  for (const sub of ['home','config','state','cache','storage','docker']) await privateDirectory(join(profile,sub));
  const socketRoot = join(tmpdir(), 'codex-scratch', `ck-sbx-${createHash('sha256').update(profile).digest('hex').slice(0,16)}`);
  await privateDirectory(socketRoot);
  const socket = join(socketRoot,'api.sock');
  if (process.platform !== 'win32' && Buffer.byteLength(socket) >= 104) throw new Error('Runtime socket path is too long');
  return { PATH: process.env.PATH, ...(process.env.SystemRoot ? { SystemRoot:process.env.SystemRoot } : {}),
    HOME: userInfo().homedir, USERPROFILE: userInfo().homedir,
    XDG_CONFIG_HOME: join(profile,'config'), XDG_STATE_HOME: join(profile,'state'), XDG_CACHE_HOME: join(profile,'cache'), DOCKER_CONFIG: join(profile,'docker'),
    GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null', GIT_CONFIG_SYSTEM:process.platform==='win32'?'NUL':'/dev/null', GIT_CONFIG_COUNT:'0', GIT_ATTR_NOSYSTEM:'1',
    SANDBOXES_STORAGE_ROOT: join(profile,'storage'), DOCKER_SANDBOXES_API: `unix://${socket}` };
}

/** Read only the existing default-store path. Never create/reset/unlock Keychains
 * or retrieve a stored item. Fail before calling a native credential writer. */
export async function assertNativeCredentialStore(env:NodeJS.ProcessEnv):Promise<void> {
  if(process.platform!=='darwin')return;
  try {
    const result=await execute('/usr/bin/security',['default-keychain','-d','user'],{env,timeout:5000,maxBuffer:4096,encoding:'utf8'});
    const path=result.stdout.trim().replace(/^"|"$/g,'');
    if(!isAbsolute(path)||(await lstat(path)).isDirectory())throw new Error('Missing default store');
  } catch { throw new Error('Native login stopped: macOS could not locate the existing default Keychain. No reset or Keychain settings change was made.'); }
}

/** Errors intentionally omit raw daemon/provider diagnostics. */
export function sbxExecutor(binary: string, env: NodeJS.ProcessEnv): SbxExecutor {
  return (args,input,timeout=30_000) => new Promise((resolve,reject) => {
    const child=execFile(binary,['--no-input',...args],{env,timeout,maxBuffer:26*1024*1024,encoding:'utf8',shell:false},(error,stdout) => {
      if(error)reject(new Error(`Sandbox ${args[0] ?? 'command'} failed; run runtime status for the next native setup step.`));else resolve(stdout);
    });
    child.stdin?.on('error',()=>{});child.stdin?.end(input);
  });
}

export function credentialRuntimeAttested(state: CredentialRuntimeState): boolean {
  return state.stage==='verified' && !!state.verifiedAt && !!state.template && !!state.kitReference && Object.values(state.checks).every(Boolean);
}

export class CredentialRuntime {
  private constructor(readonly store: KitchenStore, readonly binary: string, readonly env: NodeJS.ProcessEnv, readonly run: SbxExecutor) {}
  static async open(store:KitchenStore,binary?:string,executor?:SbxExecutor):Promise<CredentialRuntime> {
    const previous=CredentialRuntimeState.safeParse(await store.read('credential-runtime.json'));
    const selected=binary ?? (previous.success ? previous.data.binary : await findExecutable('sbx'));
    if(!selected)throw new Error('Install Docker Sandboxes sbx, then run runtime setup --sbx /absolute/path/to/sbx');
    const executable=await realpath(selected).catch(()=>{throw new Error('Install Docker Sandboxes sbx, then run runtime setup --sbx /absolute/path/to/sbx');});
    if(!isAbsolute(executable))throw new Error('Use an absolute runtime binary');
    const info=await lstat(executable);if(!info.isFile()||info.isSymbolicLink())throw new Error('Invalid runtime executable');
    const env=await credentialRuntimeEnvironment(store.root);
    return new CredentialRuntime(store,executable,env,executor ?? sbxExecutor(executable,env));
  }
  async setup():Promise<CredentialRuntimeState> {
    const version=await this.run(['--version']);if(!version.startsWith(`sbx version ${SBX_VERSION} `))throw new Error(`Use verified sbx ${SBX_VERSION}; other versions require fresh boundary checks`);
    const state=CredentialRuntimeState.parse({version:2,backend:'sbx',binary:this.binary,binaryHash:createHash('sha256').update(await readFile(this.binary)).digest('hex'),versionString:SBX_VERSION,fingerprint:await runtimeFingerprint(),stage:'needs-docker-login',configuredAt:new Date().toISOString(),
      checks:{independentProfile:true,hostIntegrationsDisabled:false,sentinelCredentials:false,exactEgress:false,freshWorkers:false,watchdog:false,privateExports:false}});
    // Save the independently scoped setup before any sign-in may be required.
    await this.store.save('credential-runtime.json',state);
    await this.run(['daemon','start','--detach','--policy','deny-all']);
    try {
      for(const key of HOST_INTEGRATIONS)await this.run(['settings','set',key,'false']);
      await this.run(['daemon','restart']);
      for(const key of HOST_INTEGRATIONS) {
        const value=JSON.parse(await this.run(['settings','get',key,'--json'])) as {key?:string;value?:unknown};
        if(value.key!==key || value.value!==false)throw new Error('Host integration could not be disabled');
      }
      state.stage='needs-verification';state.checks.hostIntegrationsDisabled=true;
    } catch {
      // Partially configured profiles never authorize work. No credential import,
      // global configuration changes or fallback to another daemon/profile.
    }
    await this.store.save('credential-runtime.json',state);return state;
  }
  async status():Promise<CredentialRuntimeState> {
    const state=CredentialRuntimeState.parse(await this.store.read('credential-runtime.json'));
    if(state.binary!==this.binary||state.binaryHash!==createHash('sha256').update(await readFile(this.binary)).digest('hex')||state.fingerprint!==await runtimeFingerprint())throw new Error('Runtime changed; rerun runtime setup and boundary verification');
    return state;
  }
  async login(provider:'docker'|RuntimeProfile):Promise<void> {
    if(provider==='claude')throw new Error('Claude subscription login is blocked until its project-only adapter is verified. It requires the native Claude /login flow; sbx secret set anthropic --oauth is not supported.');
    if(!process.stdin.isTTY||!process.stdout.isTTY)throw new Error('Run native login yourself in an interactive terminal; authentication output is not captured');
    await assertNativeCredentialStore(this.env);
    const args=provider==='docker'?['login']:['secret','set','openai','--oauth'];
    // Native sign-in only: never import normal login files or extract tokens.
    await new Promise<void>((resolve,reject)=>{
      const child=spawn(this.binary,args,{env:this.env,stdio:'inherit',shell:false});
      child.on('error',()=>reject(new Error('Native sandbox sign-in could not start')));
      child.on('exit',code=>code===0?resolve():reject(new Error('Native sandbox sign-in did not finish')));
    });
  }
  async assertReady():Promise<CredentialRuntimeState> {
    const state=await this.status();if(!credentialRuntimeAttested(state))throw new Error(CREDENTIAL_RUNTIME_LIMIT);
    for(const key of HOST_INTEGRATIONS){const value=JSON.parse(await this.run(['settings','get',key,'--json'])) as {value?:unknown};if(value.value!==false)throw new Error('Host integration settings changed; runtime blocked');}
    return state;
  }
}
