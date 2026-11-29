import {tmpdir} from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile,access} from 'node:fs/promises';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {AGENT_IDS,agentAdapter,agentCommand,discoverAgent,discoverAgents} from '../src/agent-adapters.js';
import {AcpHarness,defaultHarness} from '../src/harness.js';
import {configuredHarness} from '../src/session.js';
import type {KitchenStore} from '../src/store.js';
const base=join(process.platform==='darwin'?'/private/tmp':tmpdir(),'codex-scratch','coding-kitchen');
const found=async(name:string)=>'/synthetic tools/'+name;

test('all agent APIs build literal command recipes without launching a process',async()=>{
  const codex=await agentCommand('codex',found),claude=await agentCommand('claude',found),cursor=await agentCommand('cursor',found),pi=await agentCommand('pi',found);
  assert.equal(codex.command,process.execPath);assert.match(codex.args[0]!,/@agentclientprotocol\/codex-acp\/dist\/index.js$/);assert.equal(codex.env!.CODEX_PATH,'/synthetic tools/codex');
  assert.match(claude.args[0]!,/@agentclientprotocol\/claude-agent-acp\/dist\/index.js$/);assert.equal(claude.env!.CLAUDE_CODE_EXECUTABLE,'/synthetic tools/claude');
  assert.deepEqual(cursor,{command:'/synthetic tools/agent',args:['acp']});assert.deepEqual(pi,{command:'/synthetic tools/pi-acp',args:[]});
  assert.equal((await agentCommand('cursor',async n=>n==='cursor-agent'?'/fallback/cursor-agent':null)).command,'/fallback/cursor-agent');
  const copy=agentAdapter('claude');(copy.executables as string[]).push('unexpected');assert.deepEqual(agentAdapter('claude').executables,['claude']);
  for(const id of AGENT_IDS)assert.equal(agentAdapter(id).requiresIsolatedLauncher,true);
  assert.throws(()=>agentAdapter('unknown' as any),/Unknown/);
});
test('Pi requires native CLI and identified bridge; missing commands never trigger installation',async()=>{
  for(const only of ['pi','pi-acp']){
    const find=async(n:string)=>n===only?'/fake/'+only:null;
    const info=await discoverAgent('pi',find);assert.equal(info.commandAvailable,false);
    await assert.rejects(agentCommand('pi',find),/Install/);
  }
  const info=agentAdapter('pi');assert.equal(info.bridge.expectedVersion,'0.0.35');assert.equal(info.bridge.repository,'https://github.com/svkozak/pi-acp');
  const empty=await discoverAgents(async()=>null);assert.equal(empty.length,4);assert.ok(empty.every(a=>!a.commandAvailable));
});
test('available commands and API construction never enable bare or unconfigured live adapters',async()=>{
  await mkdir(base,{recursive:true});const root=await mkdtemp(join(base,'adapter-discovery-')),old=process.env.PATH,marker=join(root,'ran');
  try{
    for(const name of ['codex','claude','agent','pi','pi-acp'])await writeFile(join(root,name),`#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(marker)},'unexpected');`,{mode:0o700});
    process.env.PATH=root;
    for(const id of AGENT_IDS){const adapter=await defaultHarness(id);assert.equal(adapter.executionReady,false);await assert.rejects(adapter.run({cwd:root,prompt:'must not run',onEvent(){}}),/Execution disabled/);}
    await assert.rejects(access(marker));
    const poisoned={async read(){throw Error('Must not inspect auth or runtime')}} as unknown as KitchenStore;
    for(const id of ['claude','cursor','pi'] as const){const adapter=await configuredHarness(id,poisoned);assert.equal(adapter.executionReady,false);await assert.rejects(adapter.run({cwd:root,prompt:'must not run',onEvent(){}}));}
  }finally{process.env.PATH=old;await rm(root,{recursive:true,force:true});}
});
for(const id of AGENT_IDS)test(`${id} adapter shares ACP response and one-time permission contract with an offline fixture`,async()=>{
  await mkdir(base,{recursive:true});const root=await mkdtemp(join(base,'adapter-contract-'));
  const command={command:process.execPath,args:[join(process.cwd(),'test/fixtures/acp-agent.mjs')]};
  const harness=new AcpHarness(id,command,undefined,(config,cwd)=>spawn(config.command,config.args,{cwd,env:id==='cursor'?{ACP_REQUIRE_AUTH:'1'}:{},detached:true,stdio:['pipe','pipe','pipe']}));
  try{
    const events:string[]=[];const reply=await harness.run({cwd:root,prompt:'hello',timeoutMs:3000,onEvent:e=>events.push(e.text)});assert.equal(reply.text,'hello kitchen');assert.ok(!events.join('').includes('PRIVATE_REASONING'));
    const permitted=await harness.run({cwd:root,prompt:'permission',timeoutMs:3000,onEvent(){},onPermission:async request=>request.options.find(o=>o.kind==='allow_once')!.optionId});assert.equal(permitted.text,'approved');
    const denied=await harness.run({cwd:root,prompt:'permission',timeoutMs:3000,onEvent(){}});assert.equal(denied.text,'denied');
    if(id==='cursor'){const extension=await harness.run({cwd:root,prompt:'cursor-extension',timeoutMs:3000,onEvent(){}});assert.equal(extension.text,'extension-rejected');}
  }finally{await rm(root,{recursive:true,force:true});}
});
