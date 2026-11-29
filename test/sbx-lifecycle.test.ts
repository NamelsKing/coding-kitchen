import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,mkdir,readFile,rm,writeFile,readdir,realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { KitchenStore } from '../src/store.js';
import { CredentialRuntime, type SbxExecutor, SBX_VERSION } from '../src/credential-runtime.js';
import { SbxJob } from '../src/sbx-job.js';
import { AcpHarness } from '../src/harness.js';

// This fake sbx proves Kitchen's host driver and real detached watchdog handshake,
// not Docker's VM, credential injection or network isolation. It calls no model.
test('host driver creates fresh workers, arms the watchdog, collects bounded files and cleans success/cancel/error',{skip:process.platform==='win32',timeout:15000},async()=>{
  const parent=join(tmpdir(),'codex-scratch','coding-kitchen');await mkdir(parent,{recursive:true});
  const root=await realpath(await mkdtemp(join(parent,'sbx-lifecycle-'))),store=new KitchenStore(join(root,'state'));await store.open();
  const binary=join(root,'fake-sbx'),fixture=fileURLToPath(new URL('./fixtures/acp-agent.mjs',import.meta.url));
  await writeFile(binary,`#!/usr/bin/env node\nconst args=process.argv.slice(2);if(args[0]==='--no-input')args.shift();if(args[0]==='rm'){process.exit(0)}else if(args[0]==='exec'){await import(${JSON.stringify(new URL(`file://${fixture}`).href)})}else process.exit(2);\n`,{mode:0o700});
  const calls:{args:string[];input?:string}[]=[];let hostile=false;
  const execute:SbxExecutor=async(args,input)=>{
    calls.push({args,...(input!==undefined?{input}:{})});
    if(args[0]==='--version')return `sbx version ${SBX_VERSION} synthetic`;
    if(args[0]==='settings'&&args[1]==='get')return JSON.stringify({key:args[2],value:false});
    if(args[0]==='exec'&&args.at(-1)==='collect')return JSON.stringify([{path:hostile?'../escape':'answer.txt',data:Buffer.from('synthetic output').toString('base64'),executable:false}]);
    return '';
  };
  let runtime:CredentialRuntime|undefined;
  try{
    runtime=await CredentialRuntime.open(store,binary,execute);const prepared=await runtime.setup();
    // Synthetic test attestation only, never written into a normal user profile.
    await store.save('credential-runtime.json',{...prepared,stage:'verified',verifiedAt:new Date().toISOString(),
      template:{name:'coding-kitchen-runtime:aaaaaaaaaaaaaaaa',image:`sha256:${'a'.repeat(64)}`},kitReference:`docker.io/docker/codex@sha256:${'b'.repeat(64)}`,
      checks:Object.fromEntries(Object.keys(prepared.checks).map(key=>[key,true])),binaryHash:createHash('sha256').update(await readFile(binary)).digest('hex')});
    const harness=new AcpHarness('custom',{command:'unused',args:[]},undefined,(_command,workspace,timeoutMs,signal)=>new SbxJob(runtime!).launch(workspace,timeoutMs,signal));
    for(const [index,prompt]of ['hello','hang','hello'].entries()){
      const workspace=join(root,`task-${index}`);await mkdir(workspace);await writeFile(join(workspace,'input.txt'),`task ${index}`);
      hostile=index===2;
      const run=harness.run({prompt,cwd:workspace,onEvent(){},timeoutMs:prompt==='hang'?1500:5000});
      if(index===0){assert.equal((await run).completed,true);assert.equal(await readFile(join(workspace,'answer.txt'),'utf8'),'synthetic output');}
      else if(index===1)await assert.rejects(run,/timed out/);
      else {await assert.rejects(run);assert.equal(await readFile(join(workspace,'input.txt'),'utf8'),'task 2');await assert.rejects(readFile(join(root,'escape')));}
      assert.deepEqual(await readdir(join(store.root,'runtime-leases')),[]);
    }
    const created=calls.filter(c=>c.args[0]==='create');assert.equal(created.length,3);assert.equal(new Set(created.map(c=>c.args[c.args.indexOf('--name')+1])).size,3);
    assert.equal(calls.filter(c=>c.args[0]==='rm').length,3);
    assert.ok(!calls.some(c=>['login','secret'].includes(c.args[0]!)));
    assert.ok(calls.filter(c=>c.args[0]==='exec'&&c.args.at(-1)==='seed').every(c=>c.args.includes('KITCHEN_PROVIDER=none')&&c.args[c.args.indexOf('--user')+1]==='0'));
  }finally{
    if(runtime){const path=new URL(runtime.env.DOCKER_SANDBOXES_API!).pathname.replace(/\/api.sock$/,'');await rm(path,{recursive:true,force:true});}
    await store.close();await rm(root,{recursive:true,force:true});
  }
});
