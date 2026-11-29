import {createRequire} from 'node:module';
import {dirname,join} from 'node:path';
import {findExecutable,type ExecutableLookup} from './executables.js';
import type {AcpCommand} from './harness.js';

export const AGENT_IDS=Object.freeze(['codex','claude','cursor','pi'] as const);
export type AgentId=typeof AGENT_IDS[number];
export interface AgentAdapterDefinition {
  id:AgentId;name:string;transport:'acp';executables:readonly string[];installUrl:string;
  bridge:{kind:'bundled'|'native'|'external';package?:string;expectedVersion?:string;repository?:string};
  authentication:'native-cli-owned';loginHint:string;
  workerCliBundled:boolean;requiresIsolatedLauncher:true;
  blockingExtensions:readonly string[];
}
const definitions:Record<AgentId,AgentAdapterDefinition>={
  codex:{id:'codex',name:'Codex',transport:'acp',executables:['codex'],installUrl:'https://developers.openai.com/codex/cli/',bridge:{kind:'bundled',package:'@agentclientprotocol/codex-acp'},authentication:'native-cli-owned',loginHint:'coding-kitchen runtime login codex',workerCliBundled:true,requiresIsolatedLauncher:true,blockingExtensions:[]},
  claude:{id:'claude',name:'Claude Code',transport:'acp',executables:['claude'],installUrl:'https://code.claude.com/docs/en/setup',bridge:{kind:'bundled',package:'@agentclientprotocol/claude-agent-acp'},authentication:'native-cli-owned',loginHint:'Use native Claude /login in the cook-owned runtime.',workerCliBundled:true,requiresIsolatedLauncher:true,blockingExtensions:[]},
  cursor:{id:'cursor',name:'Cursor',transport:'acp',executables:['agent','cursor-agent'],installUrl:'https://cursor.com/docs/cli/installation',bridge:{kind:'native'},authentication:'native-cli-owned',loginHint:'Cursor owns cursor_login authentication in the cook-owned runtime.',workerCliBundled:false,requiresIsolatedLauncher:true,blockingExtensions:['cursor/ask_question','cursor/create_plan']},
  pi:{id:'pi',name:'Pi',transport:'acp',executables:['pi'],installUrl:'https://github.com/earendil-works/pi/tree/main/packages/coding-agent#getting-started',bridge:{kind:'external',package:'pi-acp',expectedVersion:'0.0.35',repository:'https://github.com/svkozak/pi-acp'},authentication:'native-cli-owned',loginHint:'Use Pi’s native provider login in the cook-owned runtime.',workerCliBundled:false,requiresIsolatedLauncher:true,blockingExtensions:[]},
};
export function agentAdapter(id:AgentId):AgentAdapterDefinition{
  if(!Object.hasOwn(definitions,id))throw Error('Unknown coding-agent adapter');
  return structuredClone(definitions[id]);
}
export interface AgentDiscovery {definition:AgentAdapterDefinition;executable:string|null;bridgeExecutable:string|null;commandAvailable:boolean;missing:readonly string[]}
export async function discoverAgent(id:AgentId,find:ExecutableLookup=findExecutable):Promise<AgentDiscovery>{
  const definition=agentAdapter(id);let executable:string|null=null;
  for(const name of definition.executables){executable=await find(name);if(executable)break;}
  const bridgeExecutable=id==='pi'?await find('pi-acp'):null;
  const missing=[...(!executable?[definition.name+' CLI']:[]),...(id==='pi'&&!bridgeExecutable?['pi-acp@0.0.35 bridge']:[])];
  return {definition,executable,bridgeExecutable,commandAvailable:missing.length===0,missing};
}
export async function discoverAgents(find:ExecutableLookup=findExecutable):Promise<AgentDiscovery[]>{
  return Promise.all(AGENT_IDS.map(id=>discoverAgent(id,find)));
}
function packageBin(name:string):string{
  const require=createRequire(import.meta.url);let path:string;
  try{path=require.resolve(name+'/package.json');}catch{path=join(dirname(require.resolve(name)),'..','package.json');}
  return join(dirname(path),'dist/index.js');
}
/** Command construction is not execution permission. No authentication, model
 * call, installation or trusted launcher is created by this API. */
export async function agentCommand(id:AgentId,find:ExecutableLookup=findExecutable):Promise<AcpCommand>{
  const found=await discoverAgent(id,find);
  if(!found.commandAvailable)throw Error(`Install ${found.missing.join(' and ')}. ${found.definition.installUrl}${id==='pi'?' Bridge: https://github.com/svkozak/pi-acp':''}`);
  if(id==='codex')return {command:process.execPath,args:[packageBin('@agentclientprotocol/codex-acp')],env:{CODEX_PATH:found.executable!,INITIAL_AGENT_MODE:'workspace-write'}};
  if(id==='claude')return {command:process.execPath,args:[packageBin('@agentclientprotocol/claude-agent-acp')],env:{CLAUDE_CODE_EXECUTABLE:found.executable!}};
  if(id==='cursor')return {command:found.executable!,args:['acp']};
  return {command:found.bridgeExecutable!,args:[]};
}
