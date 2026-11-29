import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { rm,readFile } from 'node:fs/promises';
import { KitchenStore,atomicJson,privateDirectory } from '../../dist/store.js';
import { CredentialRuntime } from '../../dist/credential-runtime.js';
import { armRuntimeWatchdog,runtimeWatchdogArguments } from '../../dist/sbx-job.js';
import { SHELL_KIT,assertExactHttpPolicy,assertMountlessWorker } from '../../dist/sbx-boundary.js';

// Explicit opt-in, no provider or model. Uses the already verified private runtime
// image, never arbitrary host mounts, login files or an existing sandbox.
test('real native workers isolate simultaneous jobs, reject hostile exports and survive owner loss',{
  skip:process.env.KITCHEN_SBX_TESTS!=='1',timeout:90_000,
},async()=>{
  const root=process.env.KITCHEN_SBX_STATE;if(!root)throw Error('Set KITCHEN_SBX_STATE to the existing private Kitchen state');
  const store=new KitchenStore(root);await store.open();
  let runtime:CredentialRuntime|undefined;
  const names=[`ck-${randomUUID()}`,`ck-${randomUUID()}`],leases:string[]=[],created=new Set<string>();
  const owner=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});await once(owner,'spawn');
  let watchdog:ReturnType<typeof spawn>|undefined;
  try{
    runtime=await CredentialRuntime.open(store);await runtime.status();
    const boundary=await store.read('native-boundary.json') as {passed?:boolean;template?:{name?:string;nativeDigest?:string}};
    assert.equal(boundary?.passed,true);const template=boundary.template;
    assert.match(template?.name??'',/^coding-kitchen-runtime:[a-f0-9]{16}$/);assert.match(template?.nativeDigest??'',/^sha256:[a-f0-9]{64}$/);
    const available=JSON.parse(await runtime.run(['template','ls','--all','--digests','--no-trunc','--json'])) as {repository:string;tag:string;digest:string}[];
    assert.ok(available.some(e=>`${e.repository.replace('docker.io/library/','')}:${e.tag}`===template!.name&&e.digest===template!.nativeDigest));
    const folder=join(store.root,'runtime-leases');await privateDirectory(folder);
    for(const [i,name]of names.entries()) {
      if(i===0)leases.push(await armRuntimeWatchdog(runtime,name,60_000));
      else {
        const lease=join(folder,`${name}.json`);leases.push(lease);
        await atomicJson(lease,{version:1,name,binary:runtime.binary,environment:runtime.env,owner:owner.pid,deadline:Date.now()+80_000});
        watchdog=spawn(process.execPath,runtimeWatchdogArguments(lease),{env:runtime.env,stdio:['ignore','ignore','ignore','ipc']});
        await new Promise<void>((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Watchdog did not arm')),5000);watchdog!.once('error',reject);watchdog!.once('message',message=>{clearTimeout(timer);if((message as {ready?:boolean})?.ready===true){watchdog!.disconnect();resolve()}else reject(Error('Bad watchdog acknowledgement'))});});
      }
      created.add(name);
      await runtime.run(['create','--name',name,'--skills','off','--static-mcp','none','--cpus','1','--memory','1g','--pull','never','--template',template!.name!,SHELL_KIT],undefined,30_000);
      assertMountlessWorker(JSON.parse(await runtime.run(['inspect',name,'--json'])),[SHELL_KIT]);
      assertExactHttpPolicy(JSON.parse(await runtime.run(['policy','ls',name,'--json'])),name,[]);
    }
    const exec=(name:string,code:string,user='1000:1000')=>runtime!.run(['exec','--user',user,'--workdir','/workspace',name,'node','-e',code]);
    await runtime.run(['exec','-i','--user','0','--workdir','/workspace','--env','KITCHEN_PROVIDER=none',names[0]!,'node','/opt/kitchen/controller.mjs','seed'],'[]');
    await exec(names[0]!,"const fs=require('fs');fs.writeFileSync('/workspace/previous-task.txt','synthetic private task');fs.writeFileSync('/home/cook/.codex/previous-session.txt','synthetic history')");
    const isolation=JSON.parse(await exec(names[1]!,"const fs=require('fs');console.log(JSON.stringify({workspace:fs.existsSync('/workspace/previous-task.txt'),history:fs.existsSync('/home/cook/.codex/previous-session.txt')}))"));
    assert.deepEqual(isolation,{workspace:false,history:false});
    await exec(names[0]!,"require('fs').symlinkSync('/etc/passwd','/workspace/unsafe-result')");
    await assert.rejects(runtime.run(['exec','--user','0','--workdir','/workspace','--env','KITCHEN_PROVIDER=none',names[0]!,'node','/opt/kitchen/controller.mjs','collect']));
    // The watchdog's owner exits abruptly; the guest cannot cooperate with or
    // prevent host removal. Check actual native state, not only the child exit.
    const ended=once(owner,'exit');owner.kill('SIGKILL');await ended;
    const deadline=Date.now()+15_000;
    while(await readFile(leases[1]!).then(()=>true,()=>false)) {
      if(Date.now()>deadline)throw Error('Native owner-loss cleanup timed out');await new Promise(resolve=>setTimeout(resolve,100));
    }
    const remaining=JSON.parse(await runtime.run(['ls','--json'])) as {name:string}[];
    assert.ok(!remaining.some(sandbox=>sandbox.name===names[1]));created.delete(names[1]!);
  }finally{
    owner.kill('SIGKILL');
    if(runtime)for(const name of created)await runtime.run(['rm','--force',name]);
    for(const lease of leases)await rm(lease,{force:true});
    if(watchdog&&watchdog.exitCode===null)watchdog.kill();
    await store.close();
  }
});
