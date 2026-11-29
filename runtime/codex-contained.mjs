#!/usr/bin/env node
// Trusted bridge -> native app-server boundary, only inside the verified container.
// externalSandbox is the documented BYO-isolation API; no dangerous CLI flags.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const FEATURES = ['hooks','plugins','apps','browser_use','browser_use_external','computer_use','in_app_browser','multi_agent','multi_agent_v2','remote_plugin','enable_request_compression'];
export const PRIVATE_CONFIG = Object.freeze({
  memories: { generate_memories: false, use_memories: false, dedicated_tools: false },
  history: { persistence: 'none' }, web_search: 'disabled', notify: [], project_doc_max_bytes: 0,
  features: Object.fromEntries(FEATURES.map(name=>[name,false])),
});
export function containedRequest(message, scope) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) throw Error('Invalid RPC');
  if(message.method==='initialize')return {...message,params:{...message.params,capabilities:{...message.params?.capabilities,experimentalApi:true}}};
  if (['thread/resume','thread/fork','thread/rollback','thread/compact/start','config/value/write','config/batchWrite','mcpServer/oauth/login'].includes(message.method)) throw Error('Kitchen requires a fresh project-only session');
  if (['thread/start','thread/resume','thread/fork','turn/start','command/exec'].includes(message.method)) {
    const params = { ...message.params, cwd: '/workspace' };
    delete params.collaborationMode;
    if (message.method === 'command/exec') {
      params.disableTimeout = false; params.timeoutMs = Math.min(120_000, Number.isSafeInteger(params.timeoutMs) && params.timeoutMs > 0 ? params.timeoutMs : 120_000);
      params.disableOutputCap = false; params.outputBytesCap = 1024 * 1024;
    } else { params.approvalPolicy = 'untrusted'; params.approvalsReviewer = 'user'; }
    if (message.method === 'turn/start' || message.method === 'command/exec') {
      delete params.permissions; delete params.permissionProfile;
      params.sandboxPolicy = { type: 'externalSandbox', networkAccess: 'restricted' };
    } else {
      params.sandbox = 'workspace-write'; params.developerInstructions = scope;
      params.baseInstructions = null; params.ephemeral = true; params.persistExtendedHistory = false;
      params.dynamicTools = []; params.config = structuredClone(PRIVATE_CONFIG);
    }
    return { ...message, params };
  }
  return message;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args=process.argv.slice(2), appServer=args.includes('app-server');
  const flags=appServer ? [...FEATURES.flatMap(name=>['-c',`features.${name}=false`]),'-c','notify=[]','-c','project_doc_max_bytes=0','-c','web_search="disabled"','-c','history.persistence="none"',
    ...['generate_memories','use_memories','dedicated_tools'].flatMap(name=>['-c',`memories.${name}=false`]),'-c','projects."/workspace".trust_level="untrusted"'] : [];
  const child=spawn('/opt/kitchen/node_modules/.bin/codex',[...flags,...args],{stdio:appServer?['pipe','inherit','inherit']:'inherit'});
  child.on('error',()=>process.exit(1)); child.on('exit',(code)=>process.exit(code??1));
  if(appServer) {
    const scope=readFileSync('/opt/kitchen/scope.txt','utf8'); let buffer='';
    process.stdin.setEncoding('utf8'); child.stdin.on('error',()=>process.exit(1));
    process.stdin.on('data',chunk=>{
      buffer+=chunk;
      if(Buffer.byteLength(buffer)>2*1024*1024){child.kill();process.exit(1)}
      let end;
      while((end=buffer.indexOf('\n'))>=0){
        const line=buffer.slice(0,end);buffer=buffer.slice(end+1); if(!line.trim())continue;
        try { if(!child.stdin.write(JSON.stringify(containedRequest(JSON.parse(line),scope))+'\n'))process.stdin.pause(); }
        catch {child.kill();process.exit(1)}
      }
    });
    child.stdin.on('drain',()=>process.stdin.resume()); process.stdin.on('end',()=>child.stdin.end());
  }
}
