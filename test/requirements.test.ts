import {tmpdir} from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,mkdtemp,rm,access,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {checkRequirements,formatRequirements} from '../src/requirements.js';
const execute=promisify(execFile),base=join(process.platform==='darwin'?'/private/tmp':tmpdir(),'codex-scratch','coding-kitchen');
const tools=async(name:string)=>['git','npm','docker','sbx'].includes(name)?'/fixture/'+name:null;

test('missing requirements give individual install routes without running an agent or installer',async()=>{
  let probes=0;
  const report=await checkRequirements({find:async()=>null,nodeVersion:'22.19.0',dockerProbe:async()=>{probes++},versionProbe:async()=>{probes++;return ''}});
  assert.equal(probes,0);assert.equal(report.dependenciesPresent,false);assert.equal(report.executionCheck,'not-performed');
  assert.deepEqual(report.checks.filter(x=>!x.ok).map(x=>x.id),['node','git','npm','docker','sbx']);
  const text=formatRequirements(report);for(const term of ['Node.js','Git','npm','Docker','https://','requester','Codex'])assert.ok(text.toLowerCase().includes(term.toLowerCase()),term);
});
test('requirements distinguish bundled workers, chosen optional CLI, unsupported versions and engine failure',async()=>{
  const ready={find:tools,nodeVersion:'22.20.0',dockerProbe:async()=>{},versionProbe:async()=> 'sbx version v0.54.1 fixture'};
  assert.equal((await checkRequirements(ready)).dependenciesPresent,true);
  for(const version of ['24.0.0','v26.12.1'])assert.equal((await checkRequirements({...ready,nodeVersion:version})).checks[0]!.ok,true);
  const pi=await checkRequirements({...ready,agent:'pi'});assert.equal(pi.dependenciesPresent,false);assert.match(pi.checks.find(c=>c.id==='agent')!.detail,/Pi CLI.*pi-acp/);
  const failed=await checkRequirements({...ready,dockerProbe:async()=>{throw Error('SYNTHETIC_PRIVATE_DIAGNOSTIC')},versionProbe:async()=> 'sbx version v99.0.0 changed'});
  assert.equal(failed.dependenciesPresent,false);assert.ok(!JSON.stringify(failed).includes('SYNTHETIC_PRIVATE_DIAGNOSTIC'));assert.deepEqual(failed.checks.filter(c=>!c.ok).map(c=>c.id),['docker','sbx']);
});
test('doctor can reuse a saved runtime path without modifying state or inspecting authentication',async()=>{
  await mkdir(base,{recursive:true});const root=await mkdtemp(join(base,'doctor-state-'));let probed='';
  try{
    await writeFile(join(root,'credential-runtime.json'),JSON.stringify({backend:'sbx',binary:'/custom/sbx'}),{mode:0o600});
    const report=await checkRequirements({stateRoot:root,find:tools,dockerProbe:async()=>{},versionProbe:async path=>{probed=path;return 'sbx version v0.54.1 fixture'}});
    assert.equal(probed,'/custom/sbx');assert.equal(report.checks.find(c=>c.id==='sbx')!.ok,true);await assert.rejects(access(join(root,'identity.seed')));
  }finally{await rm(root,{recursive:true,force:true});}
});
test('CLI first start and doctor explain missing tools; explicit requester setup still works',async()=>{
  await mkdir(base,{recursive:true});const root=await mkdtemp(join(base,'doctor-cli-')),state=join(root,'new-state');
  const args=['--import','tsx','src/cli.tsx'],options={env:{...process.env,PATH:root},timeout:10000};
  try{
    let failure:any;try{await execute(process.execPath,[...args,'doctor','--json','--state',state],options)}catch(error){failure=error}
    assert.equal(failure.code,1);const report=JSON.parse(failure.stdout);assert.equal(report.dependenciesPresent,false);await assert.rejects(access(state));
    const first=await execute(process.execPath,[...args,'--state',state],options);assert.match(first.stdout,/Kitchen requirements/);assert.match(first.stdout,/Install the missing cook requirements/);assert.match(first.stdout,/create.*join/i);
    const create=await execute(process.execPath,[...args,'create','Fixture','--name','Cook','--state',state],options);assert.match(create.stdout,/Created Fixture/);
    const status=await execute(process.execPath,[...args,'status','--state',state],options);assert.equal(JSON.parse(status.stdout).cook,'Cook');
  }finally{await rm(root,{recursive:true,force:true});}
});
