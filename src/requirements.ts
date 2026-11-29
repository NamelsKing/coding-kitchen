import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {isAbsolute,join} from 'node:path';
import {discoverAgents,type AgentId,type AgentDiscovery} from './agent-adapters.js';
import {findExecutable,type ExecutableLookup} from './executables.js';
import {SBX_VERSION} from './credential-runtime.js';
import {readPrivateJson} from './store.js';
const execute=promisify(execFile);
export interface Requirement {id:string;name:string;ok:boolean;detail:string;help?:string}
export interface RequirementsReport {checks:Requirement[];agents:AgentDiscovery[];selectedAgent:AgentId;dependenciesPresent:boolean;executionCheck:'not-performed'}
export interface RequirementOptions {
  agent?:AgentId;stateRoot?:string;sbxPath?:string;nodeVersion?:string;
  find?:ExecutableLookup;dockerProbe?:()=>Promise<unknown>;versionProbe?:(path:string)=>Promise<string>;
}
const commandEnvironment=()=>({PATH:process.env.PATH,HOME:process.env.HOME,...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{}),...(process.env.DOCKER_CONTEXT?{DOCKER_CONTEXT:process.env.DOCKER_CONTEXT}:{}),...(process.env.DOCKER_HOST?{DOCKER_HOST:process.env.DOCKER_HOST}:{})});
async function localDocker(path:string):Promise<void>{
  if(process.env.DOCKER_HOST&&!/^(unix:\/\/|npipe:\/\/)/.test(process.env.DOCKER_HOST))throw Error('Local engine required');
  const options={timeout:3000,maxBuffer:8192,encoding:'utf8' as const,env:commandEnvironment()};
  const endpoint=(await execute(path,['context','inspect','--format','{{.Endpoints.docker.Host}}'],options)).stdout.trim();
  if(!/^(unix:\/\/|npipe:\/\/)/.test(endpoint))throw Error('Local engine required');
  const server=JSON.parse((await execute(path,['version','--format','{{json .Server}}'],{...options,timeout:5000})).stdout);
  if(server?.Os!=='linux')throw Error('Linux engine required');
}
const versionProbe=async(path:string)=>(await execute(path,['--version'],{timeout:3000,maxBuffer:4096,encoding:'utf8',env:{PATH:process.env.PATH,HOME:process.env.HOME,...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{})}})).stdout;
function nodeSupported(version:string):boolean{
  const m=/^v?(\d+)\.(\d+)\.(\d+)$/.exec(version);if(!m)return false;
  return Number(m[1])>22||Number(m[1])===22&&Number(m[2])>=20;
}
async function savedRuntimeBinary(root?:string):Promise<string|null>{
  if(!root)return null;
  try{const value=await readPrivateJson(join(root,'credential-runtime.json')) as {backend?:unknown;binary?:unknown};return value?.backend==='sbx'&&typeof value.binary==='string'&&isAbsolute(value.binary)?value.binary:null;}catch{return null;}
}
/** Read-only, bounded discovery. It never runs an agent, starts a daemon,
 * installs anything, or reads provider credentials/history. */
export async function checkRequirements(options:RequirementOptions={}):Promise<RequirementsReport>{
  const find=options.find??findExecutable,selectedAgent=options.agent??'codex',node=options.nodeVersion??process.version;
  const [git,npm,docker,sbx,agents]=await Promise.all([find('git'),find('npm'),find('docker'),options.sbxPath??await savedRuntimeBinary(options.stateRoot)??find('sbx'),discoverAgents(find)]);
  const checks:Requirement[]=[
    {id:'node',name:'Node.js 22.20+',ok:nodeSupported(node),detail:node,help:'Install a supported Node.js release: https://nodejs.org/en/download'},
    {id:'git',name:'Git',ok:!!git,detail:git?'Found on PATH':'Not found on PATH',help:'Install Git: https://git-scm.com/downloads'},
    {id:'npm',name:'npm',ok:!!npm,detail:npm?'Found on PATH':'Needed to install/build Coding Kitchen',help:'npm is included with Node.js: https://nodejs.org/en/download'},
  ];
  let engine=false;if(docker)try{await (options.dockerProbe??(()=>localDocker(docker)))();engine=true;}catch{}
  checks.push({id:'docker',name:'Local Docker-compatible Linux engine',ok:engine,detail:!docker?'Docker CLI not found':engine?'Engine is reachable':'Engine unavailable or not a local Linux engine',help:'Install/start Docker Engine, Docker Desktop or OrbStack: https://docs.docker.com/get-started/get-docker/'});
  let native=false;if(sbx)try{native=(await (options.versionProbe??versionProbe)(sbx)).startsWith(`sbx version ${SBX_VERSION} `);}catch{}
  checks.push({id:'sbx',name:`Docker Sandboxes ${SBX_VERSION}`,ok:native,detail:!sbx?'sbx not found':native?'Installed':'Missing, unreachable or unsupported version',help:'Install Docker Sandboxes: https://docs.docker.com/ai/sandboxes/install/ (or runtime setup --sbx /absolute/path/to/sbx)'});
  const selected=agents.find(a=>a.definition.id===selectedAgent);if(!selected)throw Error('Unknown coding-agent adapter');
  if(!selected.definition.workerCliBundled)checks.push({id:'agent',name:selected.definition.name+' adapter',ok:selected.commandAvailable,detail:selected.commandAvailable?'CLI/bridge commands found':`Missing ${selected.missing.join(' and ')}`,help:`Install the selected CLI: ${selected.definition.installUrl}${selectedAgent==='pi'?'; bridge: https://github.com/svkozak/pi-acp (pi-acp@0.0.35)':''}`});
  return {checks,agents,selectedAgent,dependenciesPresent:checks.every(c=>c.ok),executionCheck:'not-performed'};
}
export function formatRequirements(report:RequirementsReport):string{
  const lines=['Kitchen requirements',...report.checks.map(c=>`${c.ok?'✓':'!'} ${c.name}: ${c.detail}${!c.ok&&c.help?'\n  '+c.help:''}`),'',
    'Agent commands: '+report.agents.map(a=>`${a.definition.name} ${a.commandAvailable?'found':'not installed'}`).join(' · '),
    'Codex and Claude bridges/CLIs are bundled in the worker image; host installs are optional for those runtime profiles.',
    'Choose one agent; installing every CLI is not required. Command discovery does not enable execution.',
    report.dependenciesPresent?'Next: runtime setup, native sign-in, then runtime verify codex.':'Install the missing cook requirements above, then run coding-kitchen doctor again.',
    'Requester-only use: create/join a kitchen and send work without a local cook runtime.'];
  return lines.join('\n');
}
