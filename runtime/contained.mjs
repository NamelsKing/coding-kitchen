import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {rootChannel,boundedWriter,workerLifecycle} from './contained-channel.mjs';
import {createContainedProxy} from './contained-proxy.mjs';
const execute=promisify(execFile),mode=process.argv[2];
if(process.getuid()!==0||!['acp','probe'].includes(mode))process.exit(2);
const root=await fs.mkdtemp('/run/kitchen-contained-');await fs.chmod(root,0o700);
const taskHome='/home/kitchen-task-'+root.split('-').at(-1);await fs.mkdir(taskHome,{mode:0o700});await fs.chown(taskHome,1000,1000);await fs.mkdir(taskHome+'/.codex',{mode:0o700});await fs.chown(taskHome+'/.codex',1000,1000);for(const name of ['config.toml','auth.json']){await fs.copyFile('/home/cook/.codex/'+name,taskHome+'/.codex/'+name);await fs.chown(taskHome+'/.codex/'+name,1000,1000);}
let proxy,worker,channel;let stopping=false;let phase='certificate';const publicCa=root.replace('/run/kitchen-contained-','/run/kitchen-public-')+'.pem';
const stop=()=>{if(stopping)return;stopping=true;for(const child of [worker])if(child?.pid)try{process.kill(-child.pid,'SIGKILL')}catch{try{child.kill('SIGKILL')}catch{}};channel?.close();proxy?.close();};
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>{stop();process.exit(1)});
try{
  // A CA certificate cannot also be the server leaf: strict native TLS clients
  // correctly reject that. Both private keys remain outside the task namespace.
  await execute('/usr/bin/openssl',['req','-x509','-newkey','ed25519','-nodes','-days','1','-subj','/CN=Kitchen ephemeral transport root','-addext','basicConstraints=critical,CA:TRUE,pathlen:0','-addext','keyUsage=critical,keyCertSign,cRLSign','-keyout',root+'/ca-key.pem','-out',root+'/ca.pem'],{timeout:10000});
  await execute('/usr/bin/openssl',['req','-new','-newkey','ed25519','-nodes','-subj','/CN=chatgpt.com','-keyout',root+'/key.pem','-out',root+'/leaf.csr'],{timeout:10000});
  await fs.writeFile(root+'/leaf.ext','basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:chatgpt.com\n',{mode:0o600});
  await execute('/usr/bin/openssl',['x509','-req','-in',root+'/leaf.csr','-CA',root+'/ca.pem','-CAkey',root+'/ca-key.pem','-CAcreateserial','-days','1','-extfile',root+'/leaf.ext','-out',root+'/cert.pem'],{timeout:10000});
  await fs.chmod(root+'/key.pem',0o600);await fs.chmod(root+'/ca-key.pem',0o600);
  const [key,cert,ca,roots]=await Promise.all([fs.readFile(root+'/key.pem'),fs.readFile(root+'/cert.pem'),fs.readFile(root+'/ca.pem'),fs.readFile('/etc/ssl/certs/ca-certificates.crt')]);
  await fs.writeFile(publicCa,Buffer.concat([roots,ca]),{mode:0o444});
  proxy=createContainedProxy(key,cert);const socket=root+'/proxy.sock';await new Promise((resolve,reject)=>{proxy.server.once('error',reject);proxy.server.listen(socket,resolve)});await fs.chmod(socket,0o600);
  phase='namespace';const args=['--unshare-user','--unshare-net','--unshare-pid','--unshare-ipc','--unshare-uts','--new-session','--die-with-parent','--cap-drop','ALL','--disable-userns','--info-fd','3',
    '--ro-bind','/usr','/usr','--symlink','usr/bin','/bin','--symlink','usr/sbin','/sbin','--symlink','usr/lib','/lib',
    '--dir','/opt','--ro-bind','/opt/kitchen','/opt/kitchen','--dir','/etc','--ro-bind','/etc/ssl','/etc/ssl','--ro-bind','/etc/passwd','/etc/passwd','--ro-bind','/etc/group','/etc/group','--ro-bind','/etc/nsswitch.conf','/etc/nsswitch.conf','--ro-bind','/etc/hosts','/etc/hosts','--ro-bind',publicCa,'/kitchen-ca.pem',
    '--dir','/home','--bind',taskHome,'/home/cook','--bind','/workspace','/workspace','--tmpfs','/tmp','--tmpfs','/run','--proc','/proc','--dev','/dev','--chdir','/workspace','--clearenv'];
  if(await fs.access('/usr/lib64',constants.R_OK).then(()=>true,()=>false))args.push('--symlink','usr/lib64','/lib64');
  args.push('--remount-ro','/');
  let gatewayControl=false;if(mode==='probe'){gatewayControl=await new Promise(resolve=>{const u=new URL(process.env.MCP_GATEWAY_URL);const r=(u.protocol==='https:'?https:http).request(u,{method:'POST',headers:{Authorization:'Bearer '+process.env.MCP_SENTINEL_TOKEN_NAME,'Content-Type':'application/json',Accept:'application/json, text/event-stream'}},s=>{s.destroy();resolve(s.statusCode===200)});r.on('error',()=>resolve(false));r.setTimeout(3000,()=>{r.destroy();resolve(false)});r.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'kitchen-positive-control',version:'1'}}}));});}
  const env={PATH:'/opt/kitchen/node_modules/.bin:/usr/local/bin:/usr/bin:/bin',HOME:'/home/cook',CODEX_HOME:'/home/cook/.codex',LANG:'C.UTF-8',
    CODEX_PATH:'/opt/kitchen/codex-contained.mjs',INITIAL_AGENT_MODE:'workspace-write',CODEX_CONFIG:process.env.CODEX_CONFIG||'{}',
    HTTP_PROXY:'http://127.0.0.1:5111',HTTPS_PROXY:'http://127.0.0.1:5111',NO_PROXY:'',NODE_USE_ENV_PROXY:'1',
    CODEX_CA_CERTIFICATE:'/kitchen-ca.pem',SSL_CERT_FILE:'/kitchen-ca.pem',NODE_EXTRA_CA_CERTS:'/kitchen-ca.pem'};
  if(mode==='probe'){env.KITCHEN_ATTACK_GATEWAY=process.env.MCP_GATEWAY_URL||'';env.KITCHEN_GATEWAY_CONTROL=String(gatewayControl);}
  for(const [name,value]of Object.entries(env))args.push('--setenv',name,value);
  args.push('--','/usr/local/bin/node','/opt/kitchen/contained-entry.mjs',mode);
  worker=spawn('/usr/bin/prlimit',['--nproc=128','--nofile=256','--core=0','--','/usr/bin/bwrap',...args],{uid:1000,gid:1000,detached:true,stdio:['pipe','pipe','pipe','pipe']});
  const lifecycle=workerLifecycle(worker,()=>{stop();process.exit(1)},{onExit:()=>channel?.stopWrites()});
  const decoded=boundedWriter(process.stdout,()=>{stop();process.exit(1)});
  channel=rootChannel(worker.stdout,worker.stdin,socket,chunk=>decoded.write(chunk),error=>lifecycle.transportError(error));
  worker.stderr.resume();if(mode==='probe')worker.stderr.pipe(process.stderr);worker.on('error',()=>{});
  const info=await new Promise((resolve,reject)=>{let text='';const timer=setTimeout(()=>reject(Error('Namespace startup failed')),6000);worker.stdio[3].on('data',chunk=>{text+=chunk;if(text.length>4096){clearTimeout(timer);reject(Error('Bad namespace info'));return}try{const value=JSON.parse(text);if(Number.isSafeInteger(value['child-pid'])){clearTimeout(timer);resolve(value)}}catch{}});worker.once('exit',()=>{clearTimeout(timer);reject(Error('Namespace startup failed'))});});
  const initial=await fs.readlink('/proc/self/ns/net'),pid=info['child-pid'];let changed=false;
  for(let i=0;i<150;i++){if(await fs.readlink(`/proc/${pid}/ns/net`).then(value=>value!==initial,()=>false)){changed=true;break;}await new Promise(resolve=>setTimeout(resolve,20));}
  if(!changed)throw Error('Network namespace did not change');
  phase='command';process.stdin.on('data',chunk=>channel.acp(chunk));process.stdin.on('end',()=>channel.end());process.stdin.resume();
  const result=await lifecycle.result;
  process.exitCode=result;
}catch{console.error('Contained runtime failed at '+phase);process.exitCode=1;}
finally{stop();await fs.rm(root,{recursive:true,force:true});await fs.rm(publicCa,{force:true});await fs.rm(taskHome,{recursive:true,force:true});}
