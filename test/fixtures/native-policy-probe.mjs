// Synthetic native API checks only. No authentication or model turn.
import { spawn } from 'node:child_process';
const child=spawn('node',['/opt/kitchen/codex-contained.mjs','app-server'],{stdio:['pipe','pipe','pipe']});
child.stderr.resume();let buffer='',next=0;const pending=new Map();
const deadline=setTimeout(()=>{child.kill();process.exit(1)},15000);
child.stdout.on('data',chunk=>{
  buffer+=chunk;if(Buffer.byteLength(buffer)>2*1024*1024)process.exit(1);
  let end;while((end=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);try{const message=JSON.parse(line),done=pending.get(message.id);if(done){pending.delete(message.id);message.error?done.reject(Error('Native fixture rejected')):done.resolve(message.result)}}catch{process.exit(1)}}
});
const request=(method,params)=>new Promise((resolve,reject)=>{const id=++next;pending.set(id,{resolve,reject});child.stdin.write(JSON.stringify({id,method,params})+'\n')});
try{
  await request('initialize',{clientInfo:{name:'coding-kitchen-policy-probe',version:'1'}});child.stdin.write(JSON.stringify({method:'initialized'})+'\n');
  const {config}=await request('config/read',{cwd:'/workspace',includeLayers:false});
  if(!config||config.features?.hooks!==false||config.features?.plugins!==false||config.features?.apps!==false||config.project_doc_max_bytes!==0||config.notify?.length||Object.keys(config.mcp_servers??{}).length)throw Error('Native configuration restriction failed');
  if(config.memories?.generate_memories!==false||config.memories?.use_memories!==false||config.memories?.dedicated_tools!==false||config.history?.persistence!=='none'||config.web_search!=='disabled')throw Error('Native memory/history/web restriction failed');
  const command=await request('command/exec',{command:['node','-e',`const fs=require('fs');if(process.cwd()!=='/workspace')process.exit(2);let denied=false;try{fs.writeFileSync('/etc/kitchen-escape','x')}catch{denied=true}if(!denied)process.exit(3);process.stdout.write('native-policy-ok')`],cwd:'/etc',sandboxPolicy:{type:'dangerFullAccess'},disableTimeout:true,disableOutputCap:true});
  if(command.exitCode!==0||command.stdout!=='native-policy-ok')throw Error('Native command restriction failed');
  process.stdout.write('native-policy-ok');
}catch{console.error('Synthetic native policy probe failed');process.exitCode=1}finally{clearTimeout(deadline);child.stdin.end();child.kill()}
