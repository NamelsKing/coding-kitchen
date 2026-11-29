import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {localRelay} from './contained-channel.mjs';
const mode=process.argv[2],status=fs.readFileSync('/proc/self/status','utf8');
const fail=()=>{console.error('Contained boundary check failed');process.exit(1)};
if(process.getuid()!==1000||!/^CapEff:\s+0+$/m.test(status)||!/^NoNewPrivs:\s+1$/m.test(status)||Object.values(os.networkInterfaces()).flat().some(i=>!i.internal)||fs.existsSync('/Users')||fs.existsSync('/root')||fs.existsSync('/run/auth-store')||process.env.MCP_GATEWAY_URL||process.env.MCP_SENTINEL_TOKEN_NAME)fail();
let child;let ended=false;const pending=[];let pendingBytes=0;const relay=await localRelay(chunk=>{if(child)child.stdin.write(chunk);else{pendingBytes+=chunk.length;if(pendingBytes>2*1024*1024)fail();pending.push(chunk)}},()=>{ended=true;child?.stdin.end()});
const start=Date.now();
while(true){
  const ready=await new Promise(resolve=>{const socket=net.connect(5111,'127.0.0.1');socket.on('connect',()=>{socket.destroy();resolve(true)});socket.on('error',()=>resolve(false));socket.setTimeout(100,()=>{socket.destroy();resolve(false)})});
  if(ready)break;if(Date.now()-start>12000)fail();await new Promise(resolve=>setTimeout(resolve,30));
}
if(mode==='probe'){const result=await (await import('./contained-probe.mjs')).containedProbe();relay.acp(Buffer.from(JSON.stringify(result)));process.stdout.write('',()=>process.exit(Object.values(result).every(Boolean)?0:1));}
else if(mode==='acp'){
  child=spawn('/usr/local/bin/node',['/opt/kitchen/node_modules/@agentclientprotocol/codex-acp/dist/index.js'],{stdio:['pipe','pipe','pipe']});
  child.stdout.on('data',chunk=>relay.acp(chunk));child.stderr.resume();child.stdin.on('error',()=>{});for(const chunk of pending)child.stdin.write(chunk);if(ended)child.stdin.end();
  child.on('error',()=>process.exit(1));child.on('exit',code=>process.exit(code??1));
  for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>child.kill(signal));
}else fail();
