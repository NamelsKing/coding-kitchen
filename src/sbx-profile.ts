import {createHash,randomUUID} from 'node:crypto';
import {lstat,readFile,writeFile,rename,rm,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {parseDocument} from 'yaml';
import {privateDirectory} from './store.js';
import {codexCredentialKit} from './sbx-config.js';
import {CODEX_ROUTES,OAUTH_GRANT_ROUTE} from './sbx-config.js';
import {assertExactHttpPolicy} from './sbx-policy.js';
import type {CredentialRuntime} from './credential-runtime.js';

/** All configuration is public static data. No host login file is ever read. */
export const CODEX_PROXY_CONFIG = `model_provider="sandboxd"
[model_providers.sandboxd]
name="Kitchen subscription proxy"
base_url="https://chatgpt.com/backend-api/codex"
experimental_bearer_token="oai-oat01-proxy-managed"
requires_openai_auth=false
wire_api="responses"
supports_websockets=false
request_max_retries=0
stream_max_retries=0
stream_idle_timeout_ms=15000
`;
const profileBytes=()=>JSON.stringify(codexCredentialKit());
export const codexProfileDigest=()=>createHash('sha256').update(profileBytes()).digest('hex');
export function codexProfileDirectory(root:string,digest:string):string {
  if(digest!==codexProfileDigest())throw Error('Provider kit changed; rerun runtime verification');
  return join(root,'credential-kits','codex',digest);
}
export async function prepareCodexProfile(runtime:CredentialRuntime):Promise<{digest:string}> {
  const digest=codexProfileDigest(),directory=codexProfileDirectory(runtime.store.root,digest);await privateDirectory(directory);
  try{await writeFile(join(directory,'spec.yaml'),profileBytes(),{flag:'wx',mode:0o600});}
  catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
  await assertCodexProfile(runtime,digest);return {digest};
}
export async function assertCodexProfile(runtime:CredentialRuntime,digest:string):Promise<string> {
  const directory=codexProfileDirectory(runtime.store.root,digest),file=join(directory,'spec.yaml');
  const [dir,info,entries]=await Promise.all([lstat(directory),lstat(file),readdir(directory)]);
  if(!dir.isDirectory()||dir.isSymbolicLink()||(dir.mode&0o077)||!info.isFile()||info.isSymbolicLink()||info.nlink!==1||(info.mode&0o077)||entries.length!==1||entries[0]!=='spec.yaml'||await readFile(file,'utf8')!==profileBytes())throw Error('Provider kit integrity changed; runtime blocked');
  return directory;
}
async function bindingBytes(file:string):Promise<string|undefined> {
  try{const st=await lstat(file);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>128*1024)throw Error('Unsafe native credential bindings');return await readFile(file,'utf8');}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
}
function parseBindings(value:string|undefined) {
  const doc=parseDocument(value??'bindings: {}\n',{uniqueKeys:true});if(doc.errors.length)throw Error('Invalid native credential bindings');
  const data=doc.toJS({maxAliasCount:0});if(!data||typeof data!=='object'||!data.bindings||typeof data.bindings!=='object'||Array.isArray(data.bindings))throw Error('Invalid native credential bindings');
  return {doc,data};
}
const approvedBinding={oauth:{domains:['auth.openai.com','chatgpt.com']}};
function exactBinding(value:unknown):boolean {
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const v=value as {oauth?:{domains?:unknown}};
  return Object.keys(value).length===1&&!!v.oauth&&Object.keys(v.oauth).length===1&&Array.isArray(v.oauth.domains)&&v.oauth.domains.length===2&&v.oauth.domains.includes('auth.openai.com')&&v.oauth.domains.includes('chatgpt.com');
}
/** Provision only the subscription mechanism/domains in Kitchen's private native
 * profile. Preserve unrelated approvals and never locate or import a secret. */
export async function configureCodexBinding(runtime:CredentialRuntime):Promise<void> {
  const folder=join(runtime.env.XDG_CONFIG_HOME!,'sbx');await privateDirectory(folder);const file=join(folder,'credentials.yaml');
  const original=await bindingBytes(file),{doc,data}=parseBindings(original);
  if(data.bindings.openai!==undefined){if(!exactBinding(data.bindings.openai))throw Error('Existing OpenAI binding exceeds the subscription profile; runtime blocked');return;}
  doc.setIn(['bindings','openai'],approvedBinding);const temp=`${file}.${randomUUID()}.tmp`;
  try{await writeFile(temp,doc.toString(),{flag:'wx',mode:0o600});if(await bindingBytes(file)!==original)throw Error('Native bindings changed concurrently');await rename(temp,file);}
  finally{await rm(temp,{force:true});}
}
export async function assertCodexBinding(runtime:CredentialRuntime):Promise<void> {
  const {data}=parseBindings(await bindingBytes(join(runtime.env.XDG_CONFIG_HOME!,'sbx','credentials.yaml')));
  if(!exactBinding(data.bindings.openai))throw Error('Subscription credential binding changed; runtime blocked');
}
export async function assertNativeTemplate(runtime:CredentialRuntime,template:{name:string;nativeDigest:string}):Promise<void> {
  const entries=JSON.parse(await runtime.run(['template','ls','--all','--digests','--no-trunc','--json'])) as {repository?:string;tag?:string;digest?:string}[];
  if(!Array.isArray(entries)||entries.filter(e=>`${e.repository?.replace('docker.io/library/','')}:${e.tag}`===template.name&&e.digest===template.nativeDigest).length!==1)throw Error('Pinned native template changed or is unavailable');
}
export async function configureCodexWorker(runtime:CredentialRuntime,name:string):Promise<void> {
  const {workerName}=await import('./sbx-name.js');workerName(name);
  const program=`const fs=require('fs');const root='/home/cook/.codex';fs.mkdirSync(root,{recursive:true,mode:0o700});fs.chownSync(root,1000,1000);fs.writeFileSync(root+'/config.toml',${JSON.stringify(CODEX_PROXY_CONFIG)},{mode:0o600});fs.writeFileSync(root+'/auth.json',JSON.stringify({OPENAI_API_KEY:'proxy-managed'}),{mode:0o600});for(const p of [root+'/config.toml',root+'/auth.json'])fs.chownSync(p,1000,1000);`;
  await runtime.run(['exec','--user','0','--workdir','/workspace',name,'node','-e',program]);
  const proof=JSON.parse(await runtime.run(['exec','--user','1000:1000','--workdir','/workspace',name,'node','-e',`const fs=require('fs');const auth=JSON.parse(fs.readFileSync('/home/cook/.codex/auth.json','utf8'));console.log(JSON.stringify({oauth:process.env.SBX_CRED_OPENAI_MODE==='oauth',placeholder:auth.OPENAI_API_KEY==='proxy-managed',unexpectedKey:!!process.env.OPENAI_API_KEY&&process.env.OPENAI_API_KEY!=='proxy-managed'}))`]));
  if(proof.oauth!==true||proof.placeholder!==true||proof.unexpectedKey!==false)throw Error('Subscription-only credential presentation failed');
}
/** Deny guest OAuth grant requests. Native local policies do not isolate MCP;
 * the separate task network namespace enforces that boundary. */
export async function restrictCodexWorker(runtime:CredentialRuntime,name:string):Promise<void> {
  const {workerName}=await import('./sbx-name.js');workerName(name);
  await runtime.run(['policy','deny','network','--sandbox',name,'auth.openai.com','--method','POST','--path','/oauth/token']);
  const policy=JSON.parse(await runtime.run(['policy','ls',name,'--json']));assertExactHttpPolicy(policy,name,CODEX_ROUTES,[OAUTH_GRANT_ROUTE]);
}
