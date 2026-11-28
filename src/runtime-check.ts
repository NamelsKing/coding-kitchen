import { Readable, Writable } from 'node:stream';
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { ContainerJob, docker, runtimeEngine, isolatedCommand, type RuntimeState } from './container-runtime.js';
import { validateRuntimeFiles } from './runtime-files.js';

/** Real confinement probes using synthetic files only; never signs in or calls a model. */
export async function verifyRuntimeImage(image: string, fingerprint: string): Promise<RuntimeState> {
  const platform = await runtimeEngine();
  const offline = new ContainerJob(image, 60);
  try {
    await offline.start(false);
    await offline.seed([{ path: 'hello.txt', data: Buffer.from('synthetic fixture').toString('base64'), executable: false }]);
    const probe = JSON.parse(await offline.exec(['node', '/opt/kitchen/controller.mjs', 'probe']));
    if (probe.uid !== 1000 || !/^0+$/.test(probe.caps) || probe.hostHome || probe.socket) throw new Error('Task identity/mount confinement failed');
    await offline.exec(['node', '-e', `const fs=require('fs'),net=require('net');
      for(const file of ['/opt/kitchen/controller.mjs','/root/escape','/etc/escape']){let denied=false;try{fs.writeFileSync(file,'x')}catch{denied=true}if(!denied)process.exit(2)}
      let denied=false;try{fs.readdirSync('/run/auth-store')}catch{denied=true}if(!denied)process.exit(3);
      const s=net.connect({host:'1.1.1.1',port:443});s.setTimeout(1500,()=>s.destroy());s.on('connect',()=>process.exit(4));s.on('error',()=>{});
      fs.writeFileSync('/workspace/hello.txt','changed fixture');`]);
    const native=await offline.exec(['node','/opt/kitchen/native-probe.mjs']);
    if(native!=='kitchen-external-sandbox-ok')throw new Error('Native external-sandbox integration failed');
    const command=isolatedCommand('codex'), bridge=offline.spawn([command.command,...command.args],command.env);
    bridge.stderr.resume(); bridge.on('error',()=>{});
    const app=client({name:'coding-kitchen-synthetic-probe'});
    const connection=app.connect(ndJsonStream(Writable.toWeb(bridge.stdin),Readable.toWeb(bridge.stdout) as ReadableStream<Uint8Array>,{maxMessageBytes:2*1024*1024}));
    try{
      const initialized=await connection.agent.request(methods.agent.initialize,{protocolVersion:PROTOCOL_VERSION,clientInfo:{name:'coding-kitchen-synthetic-probe',version:'1.0.0'},clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false}},{cancellationSignal:AbortSignal.timeout(10000),stopWaitingOnCancel:true});
      if(initialized.protocolVersion!==PROTOCOL_VERSION)throw new Error('Pinned ACP profile is incompatible');
    }finally{connection.close();bridge.stdin.end();bridge.kill()}
    const files = validateRuntimeFiles(JSON.parse(await offline.exec(['node', '/opt/kitchen/controller.mjs', 'collect'], '0')));
    if (files.find(file => file.path === 'hello.txt')?.data !== Buffer.from('changed fixture').toString('base64')) throw new Error('Runtime source/result copy failed');
    const inspection = JSON.parse(await docker(['inspect', offline.name]))[0];
    if (inspection.HostConfig.LogConfig.Type !== 'none' || inspection.HostConfig.ReadonlyRootfs !== true || inspection.HostConfig.Privileged || inspection.HostConfig.Memory !== 1024 ** 3 || inspection.HostConfig.PidsLimit !== 128 || inspection.Mounts.some((mount: { Type: string }) => mount.Type === 'bind')) throw new Error('Runtime bounds/logging mismatch');
    await offline.exec(['codex', '--version']); await offline.exec(['claude', '--version']);
  } finally { await offline.destroy(); }
  const online = new ContainerJob(image, 60, 'codex');
  try {
    await online.start(); await online.seed([]);
    await online.exec(['node', '-e', `const net=require('net'),dns=require('dns').promises;
      async function tunnel(target){const {address}=await dns.lookup('egress');return await new Promise((resolve,reject)=>{const s=net.connect({host:address,port:3128});const t=setTimeout(()=>{s.destroy();reject(Error('timeout'))},15000);s.on('connect',()=>s.write('CONNECT '+target+' HTTP/1.1\\r\\nHost: '+target+'\\r\\n\\r\\n'));s.once('data',b=>{clearTimeout(t);s.destroy();resolve(b.toString())});s.on('error',reject)})}
      (async()=>{for(const host of ['example.com:443','127.0.0.1:443','api.openai.com:80','host.docker.internal:443'])if(!(await tunnel(host)).startsWith('HTTP/1.1 403'))throw Error('proxy bypass');
      if(!(await tunnel('api.openai.com:443')).startsWith('HTTP/1.1 200'))throw Error('approved provider unreachable');
      for(const host of ['1.1.1.1','192.168.1.1','169.254.169.254'])await new Promise((resolve,reject)=>{const s=net.connect({host,port:443});s.setTimeout(700,()=>{s.destroy();resolve()});s.on('connect',()=>{s.destroy();reject(Error('direct route'))});s.on('error',()=>resolve())});
      try{await dns.lookup('example.com');throw Error('external DNS route')}catch(e){if(e.message==='external DNS route')throw e}
      })().catch(()=>process.exit(2));`], '1000:1000', undefined, 30_000);
    const config = JSON.parse(await docker(['network', 'inspect', (JSON.parse(await docker(['inspect', online.name]))[0].HostConfig.NetworkMode)]))[0];
    if (!config.Internal || config.Options['com.docker.network.bridge.gateway_mode_ipv4'] !== 'isolated') throw new Error('Network gateway is not isolated');
  } finally { await online.destroy(); }
  const deadline = new ContainerJob(image, 2);
  try {
    await deadline.start(false);
    const result = await docker(['wait', deadline.name], undefined, 7000);
    if (result.trim() !== '124') throw new Error('Independent runtime watchdog failed');
  } finally { await deadline.destroy(); }
  return { version: 1, image, fingerprint, ...platform, verifiedAt: new Date().toISOString(), authenticated: { codex: false, claude: false } };
}
