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

export const OAUTH_GRANT_ROUTE:HttpGrant={host:"auth.openai.com",path:"/oauth/token",method:"POST"};
