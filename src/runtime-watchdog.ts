import { readFile, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isAbsolute, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { readPrivateJson } from './store.js';
const execute=promisify(execFile);
const Lease=z.object({version:z.literal(1),name:z.string().regex(/^ck-[a-f0-9-]{36}$/),binary:z.string().refine(isAbsolute),
  environment:z.record(z.string(),z.string()),owner:z.number().int().positive(),deadline:z.number().int().positive()}).strict();
export async function watchRuntime(path:string,onReady?:()=>void):Promise<void> {
  const lease=Lease.parse(await readPrivateJson(path));
  if(basename(path)!==`${lease.name}.json`||lease.deadline>Date.now()+3_645_000)throw new Error('Invalid watchdog lease');
  onReady?.();
  while(true){
    try{await readFile(path);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return;throw e;}
    let alive=true;try{process.kill(lease.owner,0);}catch(e){if((e as NodeJS.ErrnoException).code==='ESRCH')alive=false;}
    if(!alive||Date.now()>=lease.deadline)break;
    await new Promise(resolve=>setTimeout(resolve,Math.min(1000,Math.max(1,lease.deadline-Date.now()))));
  }
  // Fixed executable/arguments from private host state, never a task command.
  // Retain the lease on failure for explicit recovery; do not log raw output.
  const recoveryDeadline=Math.max(Date.now(),lease.deadline)+180_000;
  while(true){
    try{await readFile(path);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return;throw e;}
    try {
      await execute(lease.binary,['--no-input','rm','--force',lease.name],{env:lease.environment,timeout:30_000,maxBuffer:4096});
      await rm(path,{force:true});return;
    }catch{if(Date.now()>=recoveryDeadline)throw new Error('Owned sandbox cleanup needs explicit recovery');}
    await new Promise(resolve=>setTimeout(resolve,1000));
  }
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1])watchRuntime(process.argv[2]??'',()=>{
  if(process.send)process.send({ready:true});
}).catch(()=>{process.exitCode=1;});
