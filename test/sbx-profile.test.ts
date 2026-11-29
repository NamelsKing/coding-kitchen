import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile,readFile,chmod,symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {KitchenStore} from '../src/store.js';
import {CredentialRuntime} from '../src/credential-runtime.js';
import {prepareCodexProfile,assertCodexProfile,configureCodexBinding,assertCodexBinding,assertNativeTemplate} from '../src/sbx-profile.js';

async function fixture(){
  const parent=join(tmpdir(),'codex-scratch','coding-kitchen');await mkdir(parent,{recursive:true});
  const root=await mkdtemp(join(parent,'profile-')),store=new KitchenStore(root);await store.open();
  const runtime=await CredentialRuntime.open(store,process.execPath,async()=>JSON.stringify([{repository:'docker.io/library/coding-kitchen-runtime',tag:'a'.repeat(16),digest:'sha256:'+'b'.repeat(64)}]));
  return {runtime,root,async close(){await store.close();await rm(root,{recursive:true,force:true});await rm(new URL(runtime.env.DOCKER_SANDBOXES_API!).pathname.replace(/\/api.sock$/,''),{recursive:true,force:true});}};
}

test('provider profile rejects changed bytes, extra files, unsafe permissions and links',async()=>{
  const f=await fixture();
  try{
    const kit=await prepareCodexProfile(f.runtime),folder=await assertCodexProfile(f.runtime,kit.digest),path=join(folder,'spec.yaml'),original=await readFile(path,'utf8');
    await writeFile(path,original+' ');await assert.rejects(assertCodexProfile(f.runtime,kit.digest),/integrity/);await writeFile(path,original);
    await writeFile(join(folder,'injected.yaml'),'{}');await assert.rejects(assertCodexProfile(f.runtime,kit.digest),/integrity/);await rm(join(folder,'injected.yaml'));
    await chmod(path,0o644);await assert.rejects(assertCodexProfile(f.runtime,kit.digest),/integrity/);await chmod(path,0o600);
    await rm(path);await symlink('/etc/passwd',path);await assert.rejects(assertCodexProfile(f.runtime,kit.digest),/integrity/);
  }finally{await f.close();}
});

test('native approval is OAuth-only and rejects broader bindings without rewriting them',async()=>{
  const f=await fixture();
  try{
    await configureCodexBinding(f.runtime);await assertCodexBinding(f.runtime);
    const file=join(f.runtime.env.XDG_CONFIG_HOME!,'sbx','credentials.yaml');
    for(const binding of [{apiKey:{domains:['chatgpt.com']}},{oauth:{domains:['chatgpt.com','auth.openai.com','evil.test']}},{oauth:{domains:['chatgpt.com','auth.openai.com'],passthrough:true}}]){
      const bytes=JSON.stringify({bindings:{openai:binding}});await writeFile(file,bytes);
      await assert.rejects(assertCodexBinding(f.runtime),/changed/);await assert.rejects(configureCodexBinding(f.runtime),/exceeds/);assert.equal(await readFile(file,'utf8'),bytes);
    }
    await assertNativeTemplate(f.runtime,{name:'coding-kitchen-runtime:'+'a'.repeat(16),nativeDigest:'sha256:'+'b'.repeat(64)});
    await assert.rejects(assertNativeTemplate(f.runtime,{name:'coding-kitchen-runtime:'+'a'.repeat(16),nativeDigest:'sha256:'+'c'.repeat(64)}),/changed/);
  }finally{await f.close();}
});
