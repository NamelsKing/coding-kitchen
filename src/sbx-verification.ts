import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {readFile,rm} from 'node:fs/promises';
import {CredentialRuntime,CredentialRuntimeState,HOST_INTEGRATIONS} from './credential-runtime.js';
import {verifyNativeBoundary} from './sbx-boundary.js';
import {SHELL_KIT} from './sbx-config.js';
import {assertMountlessWorker,assertExactHttpPolicy} from './sbx-policy.js';
import {prepareCodexProfile,assertCodexProfile,configureCodexBinding,configureCodexWorker,restrictCodexWorker} from './sbx-profile.js';
import {SbxJob,sbxWorkerArguments,armRuntimeWatchdog,runtimeWatchdogArguments,type CodexLaunchPlan} from './sbx-job.js';
import {validateRuntimeFiles} from './runtime-files.js';
import {atomicJson,privateDirectory} from './store.js';

const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
/** Native proof of fresh VM state, hostile export refusal and independent owner-loss cleanup. No provider calls. */
export async function verifyNativeLifecycle(runtime:CredentialRuntime,template:CodexLaunchPlan['template']):Promise<{freshWorkers:true;watchdog:true;privateExports:true}> {
  const names=[`ck-${randomUUID()}`,`ck-${randomUUID()}`],created=new Set<string>(),leases:string[]=[];
  const owner=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});await once(owner,'spawn');
  let watcher:ReturnType<typeof spawn>|undefined;
  try{
    const folder=join(runtime.store.root,'runtime-leases');await privateDirectory(folder);
    for(const [i,name]of names.entries()){
      if(i===0)leases.push(await armRuntimeWatchdog(runtime,name,120_000));
      else{
        const lease=join(folder,`${name}.json`);leases.push(lease);
        await atomicJson(lease,{version:1,name,binary:runtime.binary,environment:runtime.env,owner:owner.pid,deadline:Date.now()+120_000});
        watcher=spawn(process.execPath,runtimeWatchdogArguments(lease),{env:runtime.env,stdio:['ignore','ignore','ignore','ipc']});
        await new Promise<void>((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Watchdog did not arm')),5000);watcher!.once('error',reject);watcher!.once('message',message=>{clearTimeout(timer);if((message as {ready?:boolean})?.ready===true){watcher!.disconnect();resolve()}else reject(Error('Invalid watchdog acknowledgement'))});});
      }
      created.add(name);await runtime.run(sbxWorkerArguments(name,template.name,SHELL_KIT),undefined,120_000);
      assertMountlessWorker(JSON.parse(await runtime.run(['inspect',name,'--json'])),[SHELL_KIT]);
      assertExactHttpPolicy(JSON.parse(await runtime.run(['policy','ls',name,'--json'])),name,[]);
    }
    const exec=(name:string,code:string)=>runtime.run(['exec','--user','1000:1000','--workdir','/workspace',name,'node','-e',code]);
    await runtime.run(['exec','-i','--user','0','--workdir','/workspace','--env','KITCHEN_PROVIDER=none',names[0]!,'node','/opt/kitchen/controller.mjs','seed'],'[]');
    await exec(names[0]!,"const fs=require('fs');fs.writeFileSync('/workspace/previous-task.txt','synthetic task');fs.writeFileSync('/home/cook/.codex/previous-session.txt','synthetic history')");
    const isolated=JSON.parse(await exec(names[1]!,"const fs=require('fs');console.log(JSON.stringify({workspace:fs.existsSync('/workspace/previous-task.txt'),history:fs.existsSync('/home/cook/.codex/previous-session.txt')}))"));
    if(isolated.workspace!==false||isolated.history!==false)throw Error('Fresh workers shared task state');
    await exec(names[0]!,"require('fs').symlinkSync('/etc/passwd','/workspace/unsafe-result')");
    let rejected=false;try{await runtime.run(['exec','--user','0','--workdir','/workspace','--env','KITCHEN_PROVIDER=none',names[0]!,'node','/opt/kitchen/controller.mjs','collect']);}catch{rejected=true;}
    if(!rejected)throw Error('Hostile result was accepted');
    const stopped=once(owner,'exit');owner.kill('SIGKILL');await stopped;
    const deadline=Date.now()+20_000;
    while(await readFile(leases[1]!).then(()=>true,()=>false)){if(Date.now()>deadline)throw Error('Independent cleanup timed out');await pause(100);}
    const remaining=JSON.parse(await runtime.run(['ls','--json'])) as {name:string}[];
    if(remaining.some(entry=>entry.name===names[1]))throw Error('Owner-loss worker survived');created.delete(names[1]!);
    return {freshWorkers:true,watchdog:true,privateExports:true};
  }finally{
    owner.kill('SIGKILL');
    for(const name of created){await runtime.run(['rm','--force',name]);const index=names.indexOf(name);if(leases[index])await rm(leases[index]!,{force:true});}
    if(watcher&&watcher.exitCode===null)watcher.kill();
  }
}

/** The uncontained gateway is a positive control, never an acceptable workload route. */
export async function verifyContainedTransport(runtime:CredentialRuntime,plan:CodexLaunchPlan):Promise<Record<string,true>> {
  const name=`ck-${randomUUID()}`,directory=await assertCodexProfile(runtime,plan.credentialKit.digest);
  let lease:string|undefined,created=false;
  try{
    lease=await armRuntimeWatchdog(runtime,name,120_000);created=true;
    await runtime.run(sbxWorkerArguments(name,plan.template.name,plan.kitReference,directory),undefined,120_000);
    assertMountlessWorker(JSON.parse(await runtime.run(['inspect',name,'--json'])),[SHELL_KIT,directory]);
    await restrictCodexWorker(runtime,name);
    await runtime.run(['exec','-i','--user','0','--workdir','/workspace','--env','KITCHEN_PROVIDER=none',name,'node','/opt/kitchen/controller.mjs','seed'],'[]');
    await configureCodexWorker(runtime,name);
    const raw=await runtime.run(['exec','--user','0','--workdir','/workspace',name,'node','--use-system-ca','/opt/kitchen/contained.mjs','probe'],undefined,60_000);
    const probe=JSON.parse(raw),expected=['outsideGatewayPositiveControl','directGatewayDenied','directNetworkDenied','proxyRejectsOtherHosts','domainFrontingDenied','providerModelsReachable','systemReadOnly','nativeMcpEnvAbsent','rootControlAbsent'];
    if(!probe||Object.keys(probe).length!==expected.length||!expected.every(key=>probe[key]===true))throw Error('Contained host-tool or inference boundary failed');
    const files=validateRuntimeFiles(JSON.parse(await runtime.run(['exec','--user','0','--workdir','/workspace','--env','KITCHEN_PROVIDER=none',name,'node','/opt/kitchen/controller.mjs','collect'])));
    if(files.length!==1||files[0]!.path!=='contained-proof.txt'||files[0]!.data!==Buffer.from('synthetic namespace output').toString('base64'))throw Error('Contained export proof failed');
    return probe;
  }finally{if(created)await runtime.run(['rm','--force',name]);if(lease)await rm(lease,{force:true});}
}

/** Explicit, bounded provider verification. Never invoked by setup, login, a peer or a scheduled scan. */
export async function verifyCodexRuntime(runtime:CredentialRuntime):Promise<object> {
  const initial=await runtime.status();
  const pending=CredentialRuntimeState.parse({...initial,stage:'needs-verification',verifiedAt:undefined,checks:Object.fromEntries(Object.keys(initial.checks).map(key=>[key,false]))});
  await runtime.store.save('credential-runtime.json',pending);
  for(const key of HOST_INTEGRATIONS){const value=JSON.parse(await runtime.run(['settings','get',key,'--json']));if(value.key!==key||value.value!==false)throw Error('Host integrations changed; verification stopped');}
  // The synthetic canary proves injection without using account credentials.
  const {template}=await verifyNativeBoundary(runtime);
  const credentialKit=await prepareCodexProfile(runtime);await configureCodexBinding(runtime);
  const plan:CodexLaunchPlan={template,credentialKit,kitReference:SHELL_KIT};
  const transport=await verifyContainedTransport(runtime,plan),lifecycle=await verifyNativeLifecycle(runtime,template),provider=await SbxJob.verify(runtime,plan);
  await runtime.status(); // Refuse code/binary drift during verification.
  const state=CredentialRuntimeState.parse({...pending,stage:'verified',template,kitReference:SHELL_KIT,credentialKit,verifiedAt:new Date().toISOString(),
    checks:{independentProfile:true,hostIntegrationsDisabled:true,sentinelCredentials:true,exactEgress:true,...lifecycle,hostToolDenial:true,subscribedCodex:provider.coding&&provider.cancelled}});
  const proof={version:1,capturedAt:state.verifiedAt,template,credentialKit,fingerprint:state.fingerprint,checks:state.checks,transport,provider,
    limits:['Codex only; other adapters remain blocked','No long-lived OAuth expiry/renewal cycle was observed','OS/runtime/provider isolation is not a guarantee against unknown vulnerabilities'],ready:true};
  await runtime.store.save('codex-runtime-proof.json',proof);
  await runtime.store.save('credential-runtime.json',state);
  try{await runtime.assertReady();}catch(error){await runtime.store.save('credential-runtime.json',pending);throw error;}
  return proof;
}
