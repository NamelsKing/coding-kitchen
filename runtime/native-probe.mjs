// Synthetic offline protocol probe. No sign-in, model turn or private inputs.
import { spawn } from 'node:child_process';
const child=spawn('node',['/opt/kitchen/codex-contained.mjs','app-server'],{stdio:['pipe','pipe','pipe']});
child.stderr.resume(); let buffer='',next=0; const pending=new Map();
const deadline=setTimeout(()=>{child.kill();process.exit(1)},15000);
child.stdout.on('data',chunk=>{
  buffer+=chunk; if(Buffer.byteLength(buffer)>2*1024*1024)process.exit(1);
  let end;while((end=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);try{const m=JSON.parse(line);const done=pending.get(m.id);if(done){pending.delete(m.id);m.error?done.reject(Error('Native protocol rejected fixture')):done.resolve(m.result)}}catch{process.exit(1)}}
});
const request=(method,params)=>new Promise((resolve,reject)=>{const id=++next;pending.set(id,{resolve,reject});child.stdin.write(JSON.stringify({id,method,params})+'\n')});
try{
  await request('initialize',{clientInfo:{name:'coding-kitchen-confinement-probe',version:'1.0.0'}});
  child.stdin.write(JSON.stringify({method:'initialized'})+'\n');
  const result=await request('command/exec',{command:['sh','-c','printf kitchen-external-sandbox-ok; printf fixture > /workspace/native-proof.txt'],cwd:'/outside-should-be-replaced',timeoutMs:5000});
  if(result.exitCode!==0 || result.stdout!=='kitchen-external-sandbox-ok')throw Error('Wrong fixture result');
  process.stdout.write('kitchen-external-sandbox-ok');
}catch{process.exitCode=1}finally{clearTimeout(deadline);child.stdin.end();child.kill()}
