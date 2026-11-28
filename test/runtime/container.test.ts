import test from 'node:test';
import assert from 'node:assert/strict';
import { ContainerJob, docker, runtimeFingerprint } from '../../src/container-runtime.js';
import { verifyRuntimeImage } from '../../src/runtime-check.js';
import { AcpHarness } from '../../src/harness.js';
import { readRuntimeFiles, replaceRuntimeFiles } from '../../src/runtime-files.js';
import { mkdtemp, readFile, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const image=process.env.KITCHEN_RUNTIME_IMAGE;
const enabled=process.env.KITCHEN_RUNTIME_TESTS==='1' && !!image;
test('actual managed container ACP exports success and cancelled partial work before returning', {skip:!enabled,timeout:30000},async()=>{
  for(const prompt of ['write-file','write-then-hang']) {
    const root=await realpath(await mkdtemp(join(tmpdir(),'kitchen-managed-acp-'))),job=new ContainerJob(image!,20);
    try {
      await writeFile(join(root,'fake-agent.mjs'),await readFile(new URL('../fixtures/acp-agent.mjs',import.meta.url)));
      const harness=new AcpHarness('custom',{command:'unused',args:[]},undefined,async()=>{
        await job.start(false);await job.seed(await readRuntimeFiles(root));
        return {child:job.spawn(['node','/workspace/fake-agent.mjs']),cwd:'/workspace',close:async()=>{try{await replaceRuntimeFiles(root,JSON.parse(await job.exec(['node','/opt/kitchen/controller.mjs','collect'],'0')))}finally{await job.destroy()}}};
      });
      const run=harness.run({prompt,cwd:root,onEvent(){},timeoutMs:prompt==='write-file'?5000:1500});
      if(prompt==='write-file')assert.equal((await run).completed,true);else await assert.rejects(run,/timed out/);
      assert.equal(await readFile(join(root,'actual.txt'),'utf8'),'synthetic ACP result');await assert.rejects(docker(['inspect',job.name]));
    }finally{await job.destroy();await rm(root,{recursive:true,force:true})}
  }
});
test('real container filesystem/network/process bounds and independent watchdog', {skip:!enabled,timeout:120_000}, async()=>{
  const proof=await verifyRuntimeImage(image!,await runtimeFingerprint());
  assert.equal(proof.authenticated.codex,false); assert.equal(proof.authenticated.claude,false);
});
for (const attack of ['symlink','hardlink','parent-link','fifo','oversize']) test(`real collector rejects ${attack} without exporting payload`,{skip:!enabled,timeout:30_000},async()=>{
  const job=new ContainerJob(image!,20);
  try {
    await job.start(false); await job.seed([{path:'safe',data:'b2xk',executable:false}]);
    const code={symlink:`fs.symlinkSync('/etc/passwd','/workspace/escape')`,hardlink:`fs.linkSync('/workspace/safe','/workspace/escape')`,'parent-link':`fs.symlinkSync('/etc','/workspace/escape')`,fifo:`require('child_process').execFileSync('mkfifo',['/workspace/escape'])`,oversize:`fs.writeFileSync('/workspace/escape',Buffer.alloc(4*1024*1024+1))`}[attack];
    await job.exec(['node','-e',`const fs=require('fs');${code}`]);
    await assert.rejects(job.exec(['node','/opt/kitchen/controller.mjs','collect'],'0'));
  } finally { await job.destroy(); }
});
test('detached task descendants stop before the collector reads output; raw stdout is not retained by Docker', {skip:!enabled,timeout:30_000},async()=>{
  const job=new ContainerJob(image!,20);
  try {
    await job.start(false); await job.seed([]);
    await job.exec(['node','-e',`const c=require('child_process').spawn('node',['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});c.unref();process.stdout.write('SYNTHETIC_NO_LOG_SENTINEL')`]);
    await job.exec(['node','/opt/kitchen/controller.mjs','collect'],'0');
    const remaining=await job.exec(['node','-e',`const fs=require('fs');for(const n of fs.readdirSync('/proc'))if(/^\d+$/.test(n))try{const s=fs.readFileSync('/proc/'+n+'/status','utf8');if(/^Uid:\s+1000\s/m.test(s)&&!/^State:\s+Z/m.test(s))process.exit(2)}catch{}`],'0');
    assert.equal(remaining,''); await assert.rejects(docker(['logs',job.name]));
  } finally { await job.destroy(); }
});
