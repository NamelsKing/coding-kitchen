import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {KitchenStore} from '../src/store.js';
import {CredentialRuntime,SBX_VERSION,credentialRuntimeAttested} from '../src/credential-runtime.js';
import {verifyCodexRuntime} from '../src/sbx-verification.js';

test('reverification withdraws prior readiness before a changed host integration can reach any worker or provider',async()=>{
  const parent=join(tmpdir(),'codex-scratch','coding-kitchen');await mkdir(parent,{recursive:true});
  const root=await mkdtemp(join(parent,'verify-')),store=new KitchenStore(root);await store.open();let changed=false;const calls:string[][]=[];
  const runtime=await CredentialRuntime.open(store,process.execPath,async args=>{calls.push(args);if(args[0]==='--version')return `sbx version ${SBX_VERSION} fixture`;if(args[0]==='settings'&&args[1]==='get')return JSON.stringify({key:args[2],value:changed});return '';});
  try{
    const initial=await runtime.setup();
    await store.save('credential-runtime.json',{...initial,stage:'verified',verifiedAt:new Date().toISOString(),template:{name:'coding-kitchen-runtime:'+'a'.repeat(16),image:'sha256:'+'a'.repeat(64),nativeDigest:'sha256:'+'b'.repeat(64)},kitReference:'docker.io/sbx/shell@sha256:'+'c'.repeat(64),credentialKit:{digest:'d'.repeat(64)},checks:Object.fromEntries(Object.keys(initial.checks).map(key=>[key,true]))});
    assert.equal(credentialRuntimeAttested(await runtime.status()),true);changed=true;calls.length=0;
    await assert.rejects(verifyCodexRuntime(runtime),/Host integrations changed/);
    assert.equal(credentialRuntimeAttested(await runtime.status()),false);assert.ok(!calls.some(args=>['create','exec','secret','template'].includes(args[0]!)));
  }finally{await store.close();await rm(root,{recursive:true,force:true});await rm(new URL(runtime.env.DOCKER_SANDBOXES_API!).pathname.replace(/\/api.sock$/,''),{recursive:true,force:true});}
});
