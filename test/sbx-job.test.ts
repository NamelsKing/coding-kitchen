import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,mkdir,readFile,rm,writeFile,chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { sbxWorkerArguments } from '../src/sbx-job.js';
import { watchRuntime } from '../src/runtime-watchdog.js';
import {SHELL_KIT} from '../src/sbx-config.js';
import { atomicJson } from '../src/store.js';

test('fresh worker launch is mountless, resource bounded, disables shared tools and pins both image and credential kit',()=>{
  const name=`ck-${randomUUID()}`,kit=SHELL_KIT;
  const args=sbxWorkerArguments(name,'coding-kitchen-runtime:aaaaaaaaaaaaaaaa',kit);
  assert.deepEqual(args.slice(-2),['coding-kitchen-runtime:aaaaaaaaaaaaaaaa',kit]);
  assert.ok(args.includes('off'));assert.ok(args.includes('none'));assert.ok(args.includes('1g'));
  for(const forbidden of ['--mount','--volume','--publish','--clone','--cloud','--dangerously-bypass-approvals-and-sandbox'])assert.ok(!args.includes(forbidden));
  assert.throws(()=>sbxWorkerArguments(name,'latest',kit));assert.throws(()=>sbxWorkerArguments(name,'coding-kitchen-runtime:aaaaaaaaaaaaaaaa','codex'));
  assert.throws(()=>sbxWorkerArguments('../other','coding-kitchen-runtime:aaaaaaaaaaaaaaaa',kit));
});
test('host watchdog removes exactly its owned worker when the owner dies, without any agent cooperation',{skip:process.platform==='win32'},async()=>{
  const parent=join(tmpdir(),'codex-scratch','coding-kitchen');await mkdir(parent,{recursive:true});
  const root=await mkdtemp(join(parent,'watchdog-')),name=`ck-${randomUUID()}`,path=join(root,`${name}.json`),binary=join(root,'fake-sbx'),output=join(root,'calls');
  try{
    await writeFile(binary,'#!/bin/sh\nprintf "%s\\n" "$@" > "$SYNTHETIC_WATCHDOG_OUTPUT"\n',{mode:0o700});await chmod(binary,0o700);
    await atomicJson(path,{version:1,name,binary,environment:{SYNTHETIC_WATCHDOG_OUTPUT:output},owner:99999999,deadline:Date.now()+2000});
    await watchRuntime(path);assert.equal(await readFile(output,'utf8'),`--no-input\nrm\n--force\n${name}\n`);await assert.rejects(readFile(path));
  }finally{await rm(root,{recursive:true,force:true});}
});
