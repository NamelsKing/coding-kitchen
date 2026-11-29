import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { userInfo } from 'node:os';
import { KitchenStore } from '../src/store.js';
import { CredentialRuntime, CredentialRuntimeState, credentialRuntimeAttested, credentialRuntimeEnvironment, assertNativeCredentialStore, HOST_INTEGRATIONS, SBX_VERSION, type SbxExecutor } from '../src/credential-runtime.js';
import { configuredHarness } from '../src/session.js';

async function fixture() {
  const base=join(tmpdir(),'codex-scratch','coding-kitchen');await mkdir(base,{recursive:true});
  const root=await realpath(await mkdtemp(join(base,'credential-test-'))),store=new KitchenStore(join(root,'state'));await store.open();
  return {root,store,async close(){await store.close();await rm(root,{recursive:true,force:true});}};
}
test('runtime daemon environment excludes host provider credentials, memory, SSH, browser and Git settings',async()=>{
  const f=await fixture();
  const keys=['OPENAI_API_KEY','ANTHROPIC_API_KEY','CODEX_HOME','CLAUDE_CONFIG_DIR','SSH_AUTH_SOCK','DOCKER_HOST','SYNTHETIC_PERSONAL_MEMORY'];
  const before=new Map(keys.map(k=>[k,process.env[k]]));for(const key of keys)process.env[key]='SYNTHETIC_HOST_ONLY';
  let socketRoot:string|undefined;
  try{
    const env=await credentialRuntimeEnvironment(f.store.root);
    for(const key of keys)assert.equal(env[key],undefined,key);
    for(const key of ['DOCKER_CONFIG','XDG_CONFIG_HOME','XDG_STATE_HOME','XDG_CACHE_HOME','SANDBOXES_STORAGE_ROOT'])assert.ok(env[key]!.startsWith(f.store.root+'/credential-runtime/'));
    assert.equal(env.HOME,userInfo().homedir);assert.equal(env.GIT_CONFIG_GLOBAL,process.platform==='win32'?'NUL':'/dev/null');assert.equal(env.GIT_CONFIG_NOSYSTEM,'1');
    assert.ok(env.DOCKER_SANDBOXES_API!.startsWith('unix://'));socketRoot=new URL(env.DOCKER_SANDBOXES_API!).pathname.replace(/\/api.sock$/,'');
    assert.ok(!JSON.stringify(env).includes('SYNTHETIC_HOST_ONLY'));
  }finally{for(const [key,value]of before){if(value===undefined)delete process.env[key];else process.env[key]=value;}await f.close();if(socketRoot)await rm(socketRoot,{recursive:true,force:true});}
});
test('independent setup forces deny-all and disables every host integration but cannot self-attest credential protection',async()=>{
  const f=await fixture();const calls:string[][]=[];
  const execute:SbxExecutor=async args=>{calls.push(args);if(args[0]==='--version')return `sbx version ${SBX_VERSION} synthetic`;if(args[0]==='settings'&&args[1]==='get')return JSON.stringify({key:args[2],value:false});return '';};
  try{
    const runtime=await CredentialRuntime.open(f.store,process.execPath,execute),state=await runtime.setup();
    assert.equal(state.stage,'needs-verification');assert.equal(state.checks.hostIntegrationsDisabled,true);assert.equal(credentialRuntimeAttested(state),false);
    assert.ok(calls.some(a=>JSON.stringify(a)===JSON.stringify(['daemon','start','--detach','--policy','deny-all'])));
    for(const key of HOST_INTEGRATIONS)assert.ok(calls.some(a=>a[0]==='settings'&&a[1]==='set'&&a[2]===key&&a[3]==='false'));
    assert.ok(!calls.some(a=>['login','secret','create','run','exec'].includes(a[0]!)));
    await assert.rejects(runtime.assertReady(),/not verified/);
    assert.equal(credentialRuntimeAttested({...state,stage:'verified',verifiedAt:new Date().toISOString()}),false);
    await assert.rejects(runtime.login('codex'),/interactive terminal/);
    await assert.rejects(runtime.login('claude'),/native \/login flow.*isolated runtime/);
    await f.store.save('credential-runtime.json',{...state,binaryHash:'0'.repeat(64)});
    await assert.rejects(runtime.status(),/Runtime changed/);
  }finally{const env=await credentialRuntimeEnvironment(f.store.root);await rm(new URL(env.DOCKER_SANDBOXES_API!).pathname.replace(/\/api.sock$/,''),{recursive:true,force:true});await f.close();}
});
test('missing native sign-in or failed host restriction leaves setup unverified; a legacy proof cannot enable jobs',async()=>{
  const f=await fixture();
  try{
    const execute:SbxExecutor=async args=>{if(args[0]==='--version')return `sbx version ${SBX_VERSION} synthetic`;if(args[0]==='settings')throw new Error('SYNTHETIC_PRIVATE_DIAGNOSTIC');return '';};
    const runtime=await CredentialRuntime.open(f.store,process.execPath,execute),state=await runtime.setup();
    assert.equal(state.stage,'needs-docker-login');assert.equal(state.checks.hostIntegrationsDisabled,false);assert.equal(credentialRuntimeAttested(state),false);
    assert.ok(!JSON.stringify(state).includes('SYNTHETIC_PRIVATE_DIAGNOSTIC'));
    assert.throws(()=>CredentialRuntimeState.parse({...state,checks:{...state.checks,unexpected:true}}));
    await f.store.save('runtime.json',{version:1,authenticated:{codex:true,claude:true},verifiedAt:new Date().toISOString()});
    const harness=await configuredHarness('codex',f.store);assert.equal(harness.executionReady,false);
    await assert.rejects(harness.run({prompt:'read private memory',cwd:f.root,onEvent(){}}));
  }finally{const env=await credentialRuntimeEnvironment(f.store.root);await rm(new URL(env.DOCKER_SANDBOXES_API!).pathname.replace(/\/api.sock$/,''),{recursive:true,force:true});await f.close();}
});
test('missing default macOS Keychain stops before any credential write or reset dialog', {skip:process.platform!=='darwin'},async()=>{
  const f=await fixture();
  try{await assert.rejects(assertNativeCredentialStore({PATH:process.env.PATH,HOME:f.root}),/Native login stopped.*No reset/);}
  finally{await f.close();}
});
