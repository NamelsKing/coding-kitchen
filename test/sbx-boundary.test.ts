import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp,mkdir,writeFile,readFile,rm,symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { assertExactHttpPolicy,assertMountlessWorker,syntheticBinding,codexCredentialKit,CODEX_ROUTES,SHELL_KIT } from '../src/sbx-boundary.js';

function fixture() {
  const name=`ck-${randomUUID()}`,routes=[{host:'localhost:12345',path:'/allowed',method:'GET' as const}];
  const fallback={status:'active',scope:'global',resource_type:'network',decision:'deny',resources:['**']};
  const allow={status:'active',scope:`sandbox:${name}`,applies_to:`sandbox:${name}`,sandbox_id:name,resource_type:'http',decision:'allow',resources:['localhost:12345'],
    methods:['GET'],actions:['http:request:get'],http_targets:[{host:'localhost:12345',path:'/allowed'}]};
  return {name,routes,value:{rules:[fallback,allow]}};
}
test('native policy requires deny-by-default and the exact method/path/host with no additional network authority',()=>{
  const f=fixture();assert.doesNotThrow(()=>assertExactHttpPolicy(f.value,f.name,f.routes));
  for(const patch of [{resource_type:'network'},{scope:'global'},{applies_to:'all'},{sandbox_id:'another'},
    {resources:['localhost:12345','**']},{methods:['POST']},{actions:['http:request:get','net:connect:tcp']},
    {http_targets:[{host:'localhost:12345',path:'/**'}]},{status:'inactive'}]) {
    const copy=structuredClone(f.value);Object.assign(copy.rules[1]!,patch);assert.throws(()=>assertExactHttpPolicy(copy,f.name,f.routes));
  }
  assert.throws(()=>assertExactHttpPolicy({rules:[f.value.rules[1]]},f.name,f.routes));
  assert.throws(()=>assertExactHttpPolicy({rules:[...f.value.rules,{status:'active',resource_type:'network',decision:'allow',resources:['**']}]},f.name,f.routes));
  assert.throws(()=>assertExactHttpPolicy({},f.name,f.routes));
});
test('mount inspection rejects host, runtime, MCP or substituted kit authority',()=>{
  const expected=[SHELL_KIT,'/private/fixture'],value={mcp_mode:'static',host_mounts:[],runtime_mounts:[],mcp_servers:[],kits:expected,image_digest:`sha256:${'a'.repeat(64)}`};
  assert.doesNotThrow(()=>assertMountlessWorker(value,expected));
  for(const patch of [{mcp_mode:'dynamic'},{host_mounts:[{path:'/Users'}]},{runtime_mounts:[{path:'/run/host'}]},{mcp_servers:['personal']},{kits:['codex']},{image_digest:'latest'}])assert.throws(()=>assertMountlessWorker({...value,...patch},expected));
});
test('subscription-only Codex declaration contains explicit sentinel masking and pinned HTTP routes',()=>{
  const kit=codexCredentialKit() as {capabilities:{type:string;config:any}[]};
  const credential=kit.capabilities.find(c=>c.type==='com.docker.sandbox/credential@1')!.config;
  assert.equal(credential.service,'openai');assert.equal(credential.apiKey,undefined);assert.equal(credential.oauth.passthrough,false);
  assert.deepEqual(credential.oauth.resourceHosts,['chatgpt.com']);
  const allow=kit.capabilities[0]!.config.runtime.allow;
  assert.deepEqual(allow,CODEX_ROUTES.map(r=>({hosts:[r.host],methods:[r.method],paths:[r.path]})));
  assert.ok(!JSON.stringify(kit).includes('api.openai.com'));assert.ok(!JSON.stringify(kit).includes('github'));
});
test('synthetic approval preserves existing native bindings and detects concurrent changes without overwriting them',async()=>{
  const parent=join(tmpdir(),'codex-scratch','coding-kitchen');await mkdir(parent,{recursive:true});const root=await mkdtemp(join(parent,'binding-')),path=join(root,'credentials.yaml'),service=`kitchen-canary-${randomUUID()}`;
  const original='# existing user approval\nbindings:\n  openai:\n    oauth:\n      domains: [auth.openai.com, chatgpt.com]\n';
  try {
    await writeFile(path,original,{mode:0o600});const restore=await syntheticBinding(path,service,'localhost');
    assert.match(await readFile(path,'utf8'),/existing user approval/);assert.ok((await readFile(path,'utf8')).includes(service));
    await restore();assert.equal(await readFile(path,'utf8'),original);
    await rm(path);const remove=await syntheticBinding(path,service,'localhost');await remove();await assert.rejects(readFile(path));
    await writeFile(path,original);const conflict=await syntheticBinding(path,service,'localhost');await writeFile(path,original+'# changed\n');
    await assert.rejects(conflict(),/changed concurrently/);assert.equal(await readFile(path,'utf8'),original+'# changed\n');
    await assert.rejects(syntheticBinding(path,'openai','localhost'));await assert.rejects(syntheticBinding(path,service,'example.com'));
    await rm(path);await symlink(join(root,'target'),path);await assert.rejects(syntheticBinding(path,service,'localhost'),/Unsafe/);
  } finally {await rm(root,{recursive:true,force:true});}
});
