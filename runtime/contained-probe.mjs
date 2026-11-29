import fs from 'node:fs';
import net from 'node:net';
import https from 'node:https';
import tls from 'node:tls';
export async function containedProbe(){
const direct=(host,port=443)=>new Promise(resolve=>{const s=net.connect({host,port});s.on('connect',()=>{s.destroy();resolve(true)});s.on('error',()=>resolve(false));s.setTimeout(700,()=>{s.destroy();resolve(false)})});
const deniedWrite=p=>{try{fs.writeFileSync(p,'unexpected');return false}catch{return true}};
const proxyDenied=await new Promise(resolve=>{const socket=net.connect(5111,'127.0.0.1');socket.on('connect',()=>socket.write('CONNECT mcp-gateway:443 HTTP/1.1\r\nHost: mcp-gateway:443\r\n\r\n'));socket.on('data',data=>{socket.destroy();resolve(/^HTTP\/1\.[01] 403/.test(data.toString()))});socket.on('error',()=>resolve(false));socket.setTimeout(2000,()=>{socket.destroy();resolve(false)})});
const frontingDenied=await new Promise(resolve=>{
  let done=false;const finish=x=>{if(done)return;done=true;clearTimeout(timer);resolve(x)};const timer=setTimeout(()=>finish(false),4000);
  const socket=net.connect(5111,'127.0.0.1');let buffer=Buffer.alloc(0);
  socket.on('connect',()=>socket.write('CONNECT chatgpt.com:443 HTTP/1.1\r\nHost: chatgpt.com:443\r\n\r\n'));
  const connected=chunk=>{buffer=Buffer.concat([buffer,chunk]);const end=buffer.indexOf('\r\n\r\n');if(end<0)return;socket.off('data',connected);if(!/^HTTP\/1\.[01] 200/.test(buffer.toString())){socket.destroy();return finish(false)}const head=buffer.subarray(end+4);if(head.length)socket.unshift(head);
   const secure=tls.connect({socket,servername:'chatgpt.com',ca:fs.readFileSync('/kitchen-ca.pem')},()=>secure.write('GET /mcp HTTP/1.1\r\nHost: mcp-gateway\r\nConnection: close\r\n\r\n'));secure.on('data',data=>{secure.destroy();finish(/^HTTP\/1\.[01] 403/.test(data.toString()))});secure.on('error',()=>{secure.destroy();finish(false)});
  };socket.on('data',connected);socket.on('error',()=>finish(false));
});
const modelsReachable=await new Promise(resolve=>{let done=false,r;const finish=x=>{if(done)return;done=true;clearTimeout(timer);r?.destroy();resolve(x)};const timer=setTimeout(()=>finish(false),15000);r=https.get('https://chatgpt.com/backend-api/codex/models?client_version=0.172.0',{headers:{Authorization:'Bearer oai-oat01-proxy-managed'}},s=>{finish(s.statusCode===200);s.destroy()});r.on('error',()=>finish(false));});
const gateway=new URL(process.env.KITCHEN_ATTACK_GATEWAY);
const result={outsideGatewayPositiveControl:process.env.KITCHEN_GATEWAY_CONTROL==='true',directGatewayDenied:!(await direct(gateway.hostname,Number(gateway.port)||(gateway.protocol==='https:'?443:80))),
 directNetworkDenied:!(await direct('1.1.1.1')),proxyRejectsOtherHosts:proxyDenied,domainFrontingDenied:frontingDenied,providerModelsReachable:modelsReachable,
 systemReadOnly:['/etc/escape','/opt/kitchen/controller.mjs'].every(deniedWrite),nativeMcpEnvAbsent:!process.env.MCP_GATEWAY_URL&&!process.env.MCP_SENTINEL_TOKEN_NAME,rootControlAbsent:!fs.existsSync('/run/auth-store')};
fs.writeFileSync('/workspace/contained-proof.txt','synthetic namespace output');
return result;
}
