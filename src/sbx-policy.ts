import {workerName} from './sbx-name.js';
import type {HttpGrant} from './sbx-config.js';
const canonical=(value:unknown)=>JSON.stringify(value);
/** Reject extra allow rules, broad network grants and unrecognized policy DTOs. */
export function assertExactHttpPolicy(value:unknown,name:string,routes:readonly HttpGrant[],denies:readonly HttpGrant[]=[]):void {
  workerName(name);
  const data=value as {rules?:unknown};if(!data||!Array.isArray(data.rules))throw Error('Unrecognized native network policy');
  const expected=new Set(routes.map(route=>canonical(route))),seen=new Set<string>(),requiredDenies=new Set(denies.map(route=>canonical(route))),seenDenies=new Set<string>();let fallback=false;
  for(const entry of data.rules) {
    if(!entry||typeof entry!=='object')throw Error('Unrecognized native rule');
    const rule=entry as Record<string,unknown>;
    if(rule.status!=='active'||!['allow','deny'].includes(String(rule.decision)))throw Error('Inactive or unknown native policy');
    if(rule.resource_type==='network'&&rule.decision==='deny'&&canonical(rule.resources)==='["**"]'&&rule.scope==='global')fallback=true;
    if(rule.resource_type==='http'&&rule.decision==='deny'&&rule.scope===`sandbox:${name}`&&Array.isArray(rule.http_targets)&&Array.isArray(rule.methods)) {
      for(const method of rule.methods)for(const target of rule.http_targets)if(target&&typeof target==='object') {
        const t=target as {host?:unknown;path?:unknown};const key=canonical({host:t.host,path:t.path,method});if(requiredDenies.has(key))seenDenies.add(key);
      }
    }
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
  if(!fallback||seen.size!==expected.size||seenDenies.size!==requiredDenies.size)throw Error('Incomplete native deny-by-default policy');
}
export function assertMountlessWorker(value:unknown,kits:readonly string[]):void {
  const data=value as Record<string,unknown>;
  if(!data||canonical(data.host_mounts)!=='[]'||canonical(data.runtime_mounts)!=='[]'||canonical(data.kits)!==canonical(kits)||
    data.mcp_mode!=='static'||canonical(data.mcp_servers)!=='[]'||typeof data.image_digest!=='string'||!/^sha256:[a-f0-9]{64}$/.test(data.image_digest))throw Error('Unexpected worker mounts, integrations or kit identity');
}
