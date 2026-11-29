import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rm,readFile,writeFile } from 'node:fs/promises';
import { CredentialRuntime } from './credential-runtime.js';
import type {CredentialRuntimeState} from './credential-runtime.js';
import { isolatedCommand, type RuntimeProfile } from './container-runtime.js';
import { readRuntimeFiles, replaceRuntimeFiles } from './runtime-files.js';
import { atomicJson, privateDirectory } from './store.js';
import type { ManagedSandbox } from './harness.js';
import {SHELL_KIT} from './sbx-config.js';
import {assertMountlessWorker} from './sbx-policy.js';
import {assertCodexProfile,assertCodexBinding,assertNativeTemplate,configureCodexWorker,restrictCodexWorker} from './sbx-profile.js';

import {workerName} from './sbx-name.js';
export {workerName};
/** A project keeps trusted setup/cache, never another task's agent-controlled VM. */
export function sbxWorkerArguments(name:string,template:string,kitReference:string,credentialDirectory?:string):string[] {
  workerName(name);if(!/^coding-kitchen-runtime:[a-f0-9]{16}$/.test(template))throw new Error('Use a pinned Kitchen template');
  if(kitReference!==SHELL_KIT)throw new Error('Use the approved digest-pinned shell workload');
  return ['create','--name',name,'--skills','off','--static-mcp','none','--cpus','2','--memory','1g','--pull','never','--template',template,...(credentialDirectory?['--kit',credentialDirectory]:[]),kitReference];
}
export interface CodexLaunchPlan {
  template:NonNullable<CredentialRuntimeState['template']>;
  kitReference:typeof SHELL_KIT;
  credentialKit:NonNullable<CredentialRuntimeState['credentialKit']>;
}
/** Source-mode development uses the project's loader; packaged builds use plain JS. */
export function runtimeWatchdogArguments(lease:string):string[] {
  const source=import.meta.url.endsWith('.ts');
  return [...(source?['--import','tsx']:[]),fileURLToPath(new URL(source?'./runtime-watchdog.ts':'./runtime-watchdog.js',import.meta.url)),lease];
}
export async function armRuntimeWatchdog(runtime:CredentialRuntime,name:string,timeoutMs:number):Promise<string> {
  workerName(name);if(!Number.isFinite(timeoutMs)||timeoutMs<1||timeoutMs>3_600_000)throw new Error('Invalid watchdog lifetime');
  const folder=join(runtime.store.root,'runtime-leases');await privateDirectory(folder);
  const lease=join(folder,`${name}.json`);
  await atomicJson(lease,{version:1,name,binary:runtime.binary,environment:runtime.env,owner:process.pid,deadline:Date.now()+timeoutMs+45_000});
  const child=spawn(process.execPath,runtimeWatchdogArguments(lease),{env:runtime.env,detached:true,stdio:['ignore','ignore','ignore','ipc']});
  await new Promise<void>((resolve,reject)=>{
    const timer=setTimeout(()=>{child.kill();reject(new Error('Runtime watchdog did not arm'));},5000);
    child.once('error',()=>{clearTimeout(timer);reject(new Error('Independent runtime watchdog could not start'));});
    child.once('exit',()=>{clearTimeout(timer);reject(new Error('Runtime watchdog exited before arming'));});
    child.once('message',message=>{
      clearTimeout(timer);if(!message||typeof message!=='object'||!('ready'in message)||message.ready!==true){child.kill();reject(new Error('Invalid watchdog acknowledgement'));return;}
      if(child.connected)child.disconnect();resolve();
    });
  });child.unref();return lease;
}
export class SbxJob {
  readonly name=workerName(`ck-${randomUUID()}`);
  private created=false;private lease:string|undefined;
  constructor(private runtime:CredentialRuntime,private profile:RuntimeProfile='codex') {}
  private exec(args:string[],input?:string,user='1000:1000',timeout=30_000):Promise<string> {
    return this.runtime.run(['exec','-i','--user',user,'--workdir','/workspace','--env','KITCHEN_PROVIDER=none',this.name,...args],input,timeout);
  }
  private async watchdog(timeoutMs:number):Promise<void> {
    this.lease=await armRuntimeWatchdog(this.runtime,this.name,timeoutMs);
  }
  async destroy():Promise<void> {
    // Force removal also closes background agent execs and nested task containers.
    // Keep the lease if cleanup fails so the separate trusted watchdog can retry.
    if(this.created){await this.runtime.run(['rm','--force',this.name]);this.created=false;}
    if(this.lease){await rm(this.lease,{force:true});this.lease=undefined;}
  }
  async launch(workspace:string,timeoutMs:number,signal:AbortSignal):Promise<ManagedSandbox> {
    const state=await this.runtime.assertReady();
    if(!state.template||!state.credentialKit||state.kitReference!==SHELL_KIT)throw Error('No verified subscription profile');
    return this.launchPlan({template:state.template,credentialKit:state.credentialKit,kitReference:SHELL_KIT},workspace,timeoutMs,signal);
  }
  private async launchPlan(plan:CodexLaunchPlan,workspace:string,timeoutMs:number,signal:AbortSignal):Promise<ManagedSandbox> {
    if(this.profile!=='codex')throw new Error('Adapter is not verified for credential-free execution');
    if(!Number.isFinite(timeoutMs)||timeoutMs<1||timeoutMs>3_600_000)throw new Error('Task lifetime must be finite and at most one hour');
    await this.runtime.status();await assertCodexBinding(this.runtime);await assertNativeTemplate(this.runtime,plan.template);
    const kitDirectory=await assertCodexProfile(this.runtime,plan.credentialKit.digest),files=await readRuntimeFiles(workspace);signal.throwIfAborted();
    try {
      await this.watchdog(timeoutMs);
      // Set ownership before create: a failed command may still have made a VM.
      this.created=true;await this.runtime.run(sbxWorkerArguments(this.name,plan.template.name,plan.kitReference,kitDirectory),undefined,120_000);signal.throwIfAborted();
      assertMountlessWorker(JSON.parse(await this.runtime.run(['inspect',this.name,'--json'])),[SHELL_KIT,kitDirectory]);
      await restrictCodexWorker(this.runtime,this.name);signal.throwIfAborted();
      await this.exec(['node','/opt/kitchen/controller.mjs','seed'],JSON.stringify(files),'0');signal.throwIfAborted();
      await configureCodexWorker(this.runtime,this.name);signal.throwIfAborted();
      const command=isolatedCommand(this.profile);
      const args=['--no-input','exec','-i','--user','0','--workdir','/workspace',
        '--env','HOME=/home/cook','--env','CODEX_HOME=/home/cook/.codex','--env','KITCHEN_PROVIDER=none',
        ...Object.entries(command.env??{}).flatMap(([key,value])=>['--env',`${key}=${value}`]),this.name,'node','--use-system-ca','/opt/kitchen/contained.mjs','acp'];
      const child=spawn(this.runtime.binary,args,{env:this.runtime.env,stdio:['pipe','pipe','pipe'],detached:process.platform!=='win32'}) as ChildProcessWithoutNullStreams;
      let closed=false;
      return {child,cwd:'/workspace',close:async()=>{
        if(closed)return;closed=true;
        try { const output=await this.exec(['node','/opt/kitchen/controller.mjs','collect'],undefined,'0');await replaceRuntimeFiles(workspace,JSON.parse(output)); }
        finally {await this.destroy();}
      }};
    } catch(error) {await this.destroy();throw error;}
  }
  /** Fixed synthetic verification only. Normal tasks can call only launch(),
   * whose readiness gate cannot be satisfied by this method or by sign-in. */
  static async verify(runtime:CredentialRuntime,plan:CodexLaunchPlan):Promise<{coding:boolean;cancelled:boolean;cancelledDuringResponse:boolean;permissionPrompts:number}> {
    const {AcpHarness}=await import('./harness.js'),folder=join(runtime.store.root,'verification-workspaces',randomUUID());await privateDirectory(folder);
    const root=join(folder,'coding');await privateDirectory(root);await writeFile(join(root,'input.txt'),'synthetic kitchen fixture\n',{mode:0o600});
    let permissions=0,launchFailure:string|undefined;
    try {
      const job=new SbxJob(runtime),harness=new AcpHarness('codex',isolatedCommand('codex'),undefined,async(_c,workspace,timeout,signal)=>{
        try{return await job.launchPlan(plan,workspace,timeout,signal)}catch(error){launchFailure=(error as Error).message;throw error;}
      });
      const result=await harness.run({cwd:root,prompt:'Read input.txt. Write output.txt containing exactly KITCHEN_CODE_OK followed by a newline. Do not change input.txt or call external services. Reply exactly KITCHEN_TASK_OK.',timeoutMs:120_000,onEvent(){},onPermission:async request=>{permissions++;return request.options.find(option=>option.kind==='allow_once')?.optionId??null;}});
      if(!result.completed||!result.text.includes('KITCHEN_TASK_OK')||await readFile(join(root,'output.txt'),'utf8')!=='KITCHEN_CODE_OK\n'||await readFile(join(root,'input.txt'),'utf8')!=='synthetic kitchen fixture\n')throw Error('Native ACP coding/source/export check failed');
      const cancellationRoot=join(folder,'cancel');await privateDirectory(cancellationRoot);const controller=new AbortController(),cancelJob=new SbxJob(runtime);let abortTimer:ReturnType<typeof setTimeout>|undefined;
      const cancelHarness=new AcpHarness('codex',isolatedCommand('codex'),undefined,async(_c,workspace,timeout,signal)=>{
        return cancelJob.launchPlan(plan,workspace,timeout,signal);
      });
      let cancelled=false,cancelledDuringResponse=false;
      try{await cancelHarness.run({cwd:cancellationRoot,prompt:'Count from 1 to 200, each on a separate line. Do not use tools or create files.',timeoutMs:90_000,signal:controller.signal,onEvent(event){if(event.type==='text'&&event.text&&!abortTimer){cancelledDuringResponse=true;abortTimer=setTimeout(()=>controller.abort(),10);}}});}
      catch(error){cancelled=/cancelled/.test((error as Error).message);}
      finally{if(abortTimer)clearTimeout(abortTimer);await cancelJob.destroy();}
      const remaining=JSON.parse(await runtime.run(['ls','--json'])) as {name:string}[];
      if(!cancelled||!cancelledDuringResponse||remaining.some(entry=>entry.name===job.name||entry.name===cancelJob.name))throw Error('Native ACP cancellation did not remove its workers');
      return {coding:true,cancelled:true,cancelledDuringResponse:true,permissionPrompts:permissions};
    }catch(error){if(launchFailure)throw Error(`Native guard failed: ${launchFailure}`);throw error;}
    finally{await rm(folder,{recursive:true,force:true});}
  }
}
