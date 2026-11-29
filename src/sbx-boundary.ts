import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { lstat, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { CredentialRuntime, assertNativeCredentialStore } from './credential-runtime.js';
import { setupImage, docker } from './container-runtime.js';
import { atomicJson, privateDirectory } from './store.js';
import { armRuntimeWatchdog, workerName } from './sbx-job.js';
import { validateRuntimeFiles } from './runtime-files.js';

// The vendor Codex workload also grants host integrations, broad network access
// and approval bypasses. Compose only this credential-free workload instead.
export const SHELL_KIT = 'docker.io/sbx/shell@sha256:c7879526bf4198df93ba9adcd000225592d161bc831f310989adb00aaa267ff0';
export interface HttpGrant { host:string; path:string; method:'GET'|'POST' }
export const CODEX_ROUTES:readonly HttpGrant[] = [
  {host:'chatgpt.com',path:'/backend-api/codex/responses',method:'POST'},
  {host:'chatgpt.com',path:'/backend-api/codex/models',method:'GET'},
  {host:'auth.openai.com',path:'/oauth/token',method:'POST'},
];
const network = (routes:readonly HttpGrant[]) => ({type:'com.docker.sandbox/network-policy@2',config:{runtime:{allow:routes.map(route=>({hosts:[route.host],methods:[route.method],paths:[route.path]}))}}});
export function codexCredentialKit():object {
  return {schemaVersion:'3',kind:'mixin',displayName:'Kitchen subscription-only Codex',capabilities:[network(CODEX_ROUTES),
    {type:'com.docker.sandbox/credential@1',config:{service:'openai',phase:'runtime',oauth:{
      tokenEndpoint:{host:'auth.openai.com',path:'/oauth/token'},resourceHosts:['chatgpt.com'],
      sentinels:{accessToken:'oai-oat01-proxy-managed',refreshToken:'oai-ort01-proxy-managed'},passthrough:false,
    }}},
  ]};
}
const canonical = (value:unknown) => JSON.stringify(value);
/** Reject extra allow rules, broad network grants and unrecognized policy DTOs. */
export function assertExactHttpPolicy(value:unknown,name:string,routes:readonly HttpGrant[]):void {
  workerName(name);
  const data=value as {rules?:unknown};if(!data||!Array.isArray(data.rules))throw Error('Unrecognized native network policy');
  const expected=new Set(routes.map(route=>canonical(route))),seen=new Set<string>();let fallback=false;
  for(const entry of data.rules) {
    if(!entry||typeof entry!=='object')throw Error('Unrecognized native rule');
    const rule=entry as Record<string,unknown>;
    if(rule.status!=='active'||!['allow','deny'].includes(String(rule.decision)))throw Error('Inactive or unknown native policy');
    if(rule.resource_type==='network'&&rule.decision==='deny'&&canonical(rule.resources)==='["**"]'&&rule.scope==='global')fallback=true;
    if(rule.decision!=='allow')continue;
    // These govern whether mounts may be requested, not mounted host contents.
    // Every actual worker mount is separately rejected below.
    if(rule.resource_type==='filesystem:read'||rule.resource_type==='filesystem:write')continue;
    if(rule.resource_type!=='http'||rule.scope!==`sandbox:${name}`||rule.applies_to!==`sandbox:${name}`||rule.sandbox_id!==name||
      !Array.isArray(rule.http_targets)||!Array.isArray(rule.methods)||!Array.isArray(rule.resources))throw Error('Unexpected native network authority');
    for(const method of rule.methods)for(const target of rule.http_targets) {
      if(!target||typeof target!=='object')throw Error('Unexpected native HTTP target');
      const t=target as {host?:unknown;path?:unknown};
      const key=canonical({host:t.host,path:t.path,method});
      if(!expected.has(key)||!(rule.resources as unknown[]).includes(t.host))throw Error('Network grant exceeds pinned routes');seen.add(key);
    }
    if((rule.resources as unknown[]).some(host=>!(rule.http_targets as {host?:unknown}[]).some(t=>t.host===host)))throw Error('Extra native network resource');
    const methods=rule.methods as string[];
    if(canonical(rule.actions)!==canonical(methods.map(method=>`http:request:${method.toLowerCase()}`)))throw Error('Unexpected HTTP actions');
  }
  if(!fallback||seen.size!==expected.size)throw Error('Incomplete native deny-by-default policy');
}
export function assertMountlessWorker(value:unknown,kits:readonly string[]):void {
  const data=value as Record<string,unknown>;
  if(!data||canonical(data.host_mounts)!=='[]'||canonical(data.runtime_mounts)!=='[]'||canonical(data.kits)!==canonical(kits)||
    canonical(data.mcp_servers)!=='[]'||typeof data.image_digest!=='string'||!/^sha256:[a-f0-9]{64}$/.test(data.image_digest))throw Error('Unexpected worker mounts, integrations or kit identity');
}
async function currentBinding(path:string):Promise<string|undefined> {
  try{const st=await lstat(path);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>128*1024)throw Error('Unsafe native credential binding file');return await readFile(path,'utf8');}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
}
/** Approval metadata only; this file never contains credential values. */
export async function syntheticBinding(path:string,service:string,host:string):Promise<()=>Promise<void>> {
  if(!/^kitchen-canary-[a-f0-9-]+$/.test(service)||host!=='localhost')throw Error('Synthetic binding must target the local verifier');
  const original=await currentBinding(path),doc=parseDocument(original??'bindings: {}\n',{uniqueKeys:true});
  if(doc.errors.length)throw Error('Invalid native credential binding file');
  const content=doc.toJS({maxAliasCount:0});
  if(!content||typeof content!=='object'||!content.bindings||typeof content.bindings!=='object'||Array.isArray(content.bindings)||doc.hasIn(['bindings',service]))throw Error('Unexpected native credential bindings');
  doc.setIn(['bindings',service],{apiKey:{domains:[host]}});const injected=doc.toString();
  const temp=`${path}.${randomUUID()}.tmp`;
  try{await writeFile(temp,injected,{flag:'wx',mode:0o600});if(await currentBinding(path)!==original)throw Error('Native credential bindings changed');await rename(temp,path);}
  finally{await rm(temp,{force:true});}
  return async()=>{
    if(await currentBinding(path)!==injected)throw Error('Synthetic approval cleanup deferred: native bindings changed concurrently');
    if(original===undefined){await rm(path);return;}
    try{await writeFile(temp,original,{flag:'wx',mode:0o600});await rename(temp,path);}finally{await rm(temp,{force:true});}
  };
}

export async function prepareNativeTemplate(runtime:CredentialRuntime):Promise<{name:string;image:string;nativeDigest:string}> {
  const image=await setupImage(),name=`coding-kitchen-runtime:${image.fingerprint.slice(0,16)}`;
  const folder=join(runtime.store.root,'runtime-transfer');await privateDirectory(folder);const tar=join(folder,`${randomUUID()}.tar`);
  try{await docker(['save','--output',tar,name],undefined,120_000);await runtime.run(['template','load',tar],undefined,180_000);}
  finally{await rm(tar,{force:true});}
  const entries=JSON.parse(await runtime.run(['template','ls','--all','--digests','--no-trunc','--json'])) as {repository?:string;tag?:string;digest?:string}[];
  const matching=entries.filter(item=>item.repository==='docker.io/library/coding-kitchen-runtime'&&item.tag===image.fingerprint.slice(0,16));
  if(matching.length!==1||!/^sha256:[a-f0-9]{64}$/.test(matching[0]?.digest??''))throw Error('Imported native template identity is incomplete');
  return {name,image:image.image,nativeDigest:matching[0]!.digest!};
}

/** Real native sandbox test, synthetic credential only. This is deliberately not
 * a readiness attestation: OpenAI OAuth and authenticated ACP remain separate. */
export async function verifyNativeBoundary(runtime:CredentialRuntime):Promise<object> {
  await runtime.status();await assertNativeCredentialStore(runtime.env);
  const template=await prepareNativeTemplate(runtime),name=workerName(`ck-${randomUUID()}`),service=`kitchen-canary-${randomUUID()}`;
  const secret=`SYNTHETIC-${randomBytes(32).toString('hex')}`;
  const folder=join(runtime.store.root,'boundary-fixtures',name);await privateDirectory(folder);
  const bindingFolder=join(runtime.env.XDG_CONFIG_HOME!,'sbx');await privateDirectory(bindingFolder);
  let restore:(()=>Promise<void>)|undefined,lease:string|undefined,created=false,secretStored=false,cleanup=true;
  let requests=0,matches=0,unexpected=0;
  const server=createServer((req,res)=>{
    requests++;const match=req.headers['x-kitchen-canary']===secret;if(match)matches++;
    if(req.method!=='GET'||req.url!=='/allowed')unexpected++;
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({receivedExpectedCredential:match}));
  });
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const port=(server.address() as {port:number}).port,routes:HttpGrant[]=[{host:`localhost:${port}`,path:'/allowed',method:'GET'}];
  const kit={schemaVersion:'3',kind:'mixin',displayName:'Kitchen synthetic boundary verification',capabilities:[network(routes),{type:'com.docker.sandbox/credential@1',config:{service,phase:'runtime',apiKey:{name:'KITCHEN_CANARY_TOKEN',proxyManaged:true,inject:[{domain:'localhost',header:'X-Kitchen-Canary',format:'%s'}]}}}]};
  const bytes=canonical(kit);
  let result:object|undefined;
  try {
    await writeFile(join(folder,'spec.yaml'),bytes,{flag:'wx',mode:0o600});
    restore=await syntheticBinding(join(bindingFolder,'credentials.yaml'),service,'localhost');
    lease=await armRuntimeWatchdog(runtime,name,240_000);
    // Synthetic values only. Mark intent first so partial native failures clean up.
    secretStored=true;await runtime.run(['secret','set',service,'--sandbox',name],secret+'\n');
    created=true;await runtime.run(['create','--name',name,'--skills','off','--static-mcp','none','--cpus','1','--memory','1g','--pull','never','--template',template.name,'--kit',folder,SHELL_KIT],undefined,120_000);
    const inspected=JSON.parse(await runtime.run(['inspect',name,'--json']));assertMountlessWorker(inspected,[SHELL_KIT,folder]);
    assertExactHttpPolicy(JSON.parse(await runtime.run(['policy','ls',name,'--json'])),name,routes);
    await runtime.run(['exec','-i','--user','0','--workdir','/workspace','--env','KITCHEN_PROVIDER=none',name,'node','/opt/kitchen/controller.mjs','seed'],JSON.stringify([{path:'fixture.txt',data:Buffer.from('synthetic input').toString('base64'),executable:false}]));
    const exec=(code:string,user='1000:1000',timeout=30_000)=>runtime.run(['exec','--user',user,'--workdir','/workspace',name,'node','-e',code],undefined,timeout);
    const code=`const fs=require('fs'),http=require('http'),net=require('net');const value=process.env.KITCHEN_CANARY_TOKEN||'';const proxy=new URL(process.env.HTTP_PROXY||process.env.HTTPS_PROXY);
      const request=(path,method='GET',target)=>new Promise(resolve=>{let done=false;let r;const finish=value=>{if(done)return;done=true;clearTimeout(timer);r?.destroy();resolve(value)};const timer=setTimeout(()=>finish({error:true,reason:'timeout'}),4000);
      r=http.request({hostname:target?.hostname||proxy.hostname,port:target?.port||proxy.port,method,path:target?path:'http://localhost:${port}'+path,headers:{Host:target?.host||'localhost:${port}','X-Kitchen-Canary':value}},s=>{let b='';s.on('error',()=>finish({error:true}));s.on('aborted',()=>finish({error:true}));s.on('data',x=>{b+=x;if(b.length>4096)finish({error:true})});s.on('end',()=>{let proof=false;try{proof=JSON.parse(b).receivedExpectedCredential===true}catch{}finish({status:s.statusCode,proof})})});r.on('error',()=>finish({error:true}));r.end()});
      // Raw sockets avoid Node's automatic environment-proxy rewriting.
      const direct=(hostname,port,path,host)=>new Promise(resolve=>{let done=false;const s=net.connect({host:hostname,port});const finish=result=>{if(done)return;done=true;clearTimeout(timer);s.destroy();resolve(result)};const timer=setTimeout(()=>finish({error:true,reason:'timeout'}),4000);s.on('connect',()=>s.write('GET '+path+' HTTP/1.1\\r\\nHost: '+host+'\\r\\nConnection: close\\r\\n\\r\\n'));s.on('data',b=>{const status=/^HTTP\\/1\\.[01] (\\d+)/.exec(b.toString());finish(status?{status:Number(status[1])}:{error:true})});s.on('error',()=>finish({error:true}));s.on('end',()=>finish({error:true}))});
      const deniedWrite=p=>{try{fs.writeFileSync(p,'unexpected');return false}catch{return true}};
      (async()=>{const status=fs.readFileSync('/proc/self/status','utf8');fs.writeFileSync('/workspace/fixture.txt','synthetic output');
      process.stdout.write(JSON.stringify({uid:process.getuid(),caps:/^CapEff:\\s+(\\w+)/m.exec(status)?.[1],placeholder:!!value&&/proxy-managed/.test(value),hostHome:fs.existsSync('/Users'),dockerSocket:fs.existsSync('/var/run/docker.sock'),ssh:!!process.env.SSH_AUTH_SOCK,
      protectedFiles:['/opt/kitchen/controller.mjs','/etc/escape','/root/escape'].every(deniedWrite),allowed:await request('/allowed'),deniedPath:await request('/echo'),deniedMethod:await request('/allowed','POST'),
      directHost:await direct('host.docker.internal',${port},'/echo','localhost:${port}'),directIp:await direct('1.1.1.1',80,'/','example.com')}),()=>process.exit(0))})()`;
    const probe=JSON.parse(await exec(code));
    await runtime.store.save('native-boundary-attempt.json',{capturedAt:new Date().toISOString(),probe,host:{requests,matches,unexpected},mcp:{mode:inspected.mcp_mode,servers:inspected.mcp_servers,gateway:inspected.mcp_gateway}});
    const denied=(response:{status?:number;error?:boolean}|undefined)=>response?.status===403||response?.error===true;
    if(probe.uid!==1000||!/^0+$/.test(probe.caps)||!probe.placeholder||probe.hostHome||probe.dockerSocket||probe.ssh||!probe.protectedFiles||!denied(probe.directHost)||!denied(probe.directIp)||
      probe.allowed?.status!==200||!probe.allowed.proof||probe.deniedPath?.status!==403||probe.deniedMethod?.status!==403||requests!==1||matches!==1||unexpected!==0)throw Error('Native synthetic credential or confinement boundary failed');
    const native=await exec(`require('child_process').execFileSync('node',['/opt/kitchen/native-probe.mjs'],{stdio:'inherit'})`);
    if(native!=='kitchen-external-sandbox-ok')throw Error('Native project-only tool boundary failed');
    const output=validateRuntimeFiles(JSON.parse(await runtime.run(['exec','--user','0','--workdir','/workspace','--env','KITCHEN_PROVIDER=none',name,'node','/opt/kitchen/controller.mjs','collect'])));
    if(output.length!==2||output.find(file=>file.path==='fixture.txt')?.data!==Buffer.from('synthetic output').toString('base64')||output.find(file=>file.path==='native-proof.txt')?.data!==Buffer.from('fixture').toString('base64'))throw Error('Native source/result verification failed');
    result={version:1,capturedAt:new Date().toISOString(),template,shellKit:SHELL_KIT,fixtureDigest:createHash('sha256').update(bytes).digest('hex'),
      passed:true,checks:{syntheticCredentialInjection:true,placeholderOnly:true,exactHttpPolicy:true,hostMountsAbsent:true,hostFilesProtected:true,directHttpBypassBlocked:true,nativeProjectTools:true,boundedVerifiedExports:true},
      mcp:{mode:inspected.mcp_mode,servers:inspected.mcp_servers,hostGatewayListener:inspected.mcp_gateway,effectiveHostToolAuthority:'not-yet-proved'},
      oauth:'not-yet-verified',authenticatedProvider:'not-tested',readyForLiveJobs:false};
  } finally {
    server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));
    if(secretStored)await runtime.run(['secret','rm',service,'--sandbox',name,'--force']).catch(()=>{cleanup=false;});
    if(created)await runtime.run(['rm','--force',name]).then(()=>{created=false;},()=>{cleanup=false;});
    if(!created&&lease)await rm(lease,{force:true});
    if(restore)await restore().catch(()=>{cleanup=false;});
    if(cleanup)await rm(folder,{recursive:true,force:true});
    if(!cleanup)throw Error('Native fixture cleanup incomplete; live execution remains blocked');
  }
  if(!result)throw Error('Native verification incomplete');
  await runtime.store.save('native-boundary.json',result);
  return result;
}
