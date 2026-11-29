import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rm } from 'node:fs/promises';
import { CredentialRuntime } from './credential-runtime.js';
import { isolatedCommand, type RuntimeProfile } from './container-runtime.js';
import { readRuntimeFiles, replaceRuntimeFiles } from './runtime-files.js';
import { atomicJson, privateDirectory } from './store.js';
import type { ManagedSandbox } from './harness.js';

export const workerName = (name:string):string => {
  if(!/^ck-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(name))throw new Error('Invalid owned sandbox name');return name;
};
/** A project keeps trusted setup/cache, never another task's agent-controlled VM. */
export function sbxWorkerArguments(name:string,template:string,kitReference:string):string[] {
  workerName(name);if(!/^coding-kitchen-runtime:[a-f0-9]{16}$/.test(template))throw new Error('Use a pinned Kitchen template');
  if(!/^[a-z0-9./_-]+@sha256:[a-f0-9]{64}$/.test(kitReference))throw new Error('Use a digest-pinned credential kit');
  return ['create','--name',name,'--skills','off','--static-mcp','none','--cpus','2','--memory','1g','--pull','never','--template',template,kitReference];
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
    if(this.profile!=='codex')throw new Error('Adapter is not verified for credential-free execution');
    if(!Number.isFinite(timeoutMs)||timeoutMs<1||timeoutMs>3_600_000)throw new Error('Task lifetime must be finite and at most one hour');
    const state=await this.runtime.assertReady(),files=await readRuntimeFiles(workspace);signal.throwIfAborted();
    if(!state.template||!state.kitReference)throw new Error('No verified template/credential kit');
    try {
      await this.watchdog(timeoutMs);
      // Set ownership before create: a failed command may still have made a VM.
      this.created=true;await this.runtime.run(sbxWorkerArguments(this.name,state.template.name,state.kitReference),undefined,120_000);signal.throwIfAborted();
      await this.exec(['node','/opt/kitchen/controller.mjs','seed'],JSON.stringify(files),'0');signal.throwIfAborted();
      const command=isolatedCommand(this.profile);
      const args=['--no-input','exec','-i','--user','1000:1000','--workdir','/workspace',
        '--env','HOME=/home/cook','--env','CODEX_HOME=/home/cook/.codex','--env','KITCHEN_PROVIDER=none',
        ...Object.entries(command.env??{}).flatMap(([key,value])=>['--env',`${key}=${value}`]),this.name,command.command,...command.args];
      const child=spawn(this.runtime.binary,args,{env:this.runtime.env,stdio:['pipe','pipe','pipe'],detached:process.platform!=='win32'}) as ChildProcessWithoutNullStreams;
      let closed=false;
      return {child,cwd:'/workspace',close:async()=>{
        if(closed)return;closed=true;
        try { const output=await this.exec(['node','/opt/kitchen/controller.mjs','collect'],undefined,'0');await replaceRuntimeFiles(workspace,JSON.parse(output)); }
        finally {await this.destroy();}
      }};
    } catch(error) {await this.destroy();throw error;}
  }
}
