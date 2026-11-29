import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';

const PATHS=new Map([['/backend-api/codex/models','GET'],['/backend-api/codex/responses','POST']]);
export function allowedRequest(method,target,host) {
  if(typeof target!=='string'||!target.startsWith('/')||target.startsWith('//')||target.length>4096||!['chatgpt.com','chatgpt.com:443'].includes(String(host).toLowerCase()))return false;
  try{const url=new URL(target,'https://chatgpt.com');return !url.hash&&PATHS.get(url.pathname)===method;}catch{return false}
}
function localTools(tools,depth=0) {
  if(!Array.isArray(tools)||depth>8)return false;
  return tools.every(tool=>{
    if(!tool||typeof tool!=='object'||['server_url','authorization','connector_id'].some(key=>key in tool))return false;
    if(['function','custom'].includes(tool.type))return true;
    if(tool.type==='tool_search')return tool.execution==='client';
    return tool.type==='namespace'&&localTools(tool.tools,depth+1);
  });
}
function checkContentReferences(content) {
  if (content?.file_id != null || ['input_file', 'input_audio'].includes(content?.type)) throw Error('Stored file references are disabled');
  if (content?.type === 'input_image' && (typeof content.image_url !== 'string' || !content.image_url.startsWith('data:image/'))) throw Error('Stored or remote image references are disabled');
}
function checkToolOutput(output) {
  if (typeof output === 'string') return;
  if (!Array.isArray(output)) throw Error('Invalid tool output');
  for (const content of output) {
    checkContentReferences(content);
    if (content?.type === 'input_text' && typeof content.text === 'string' &&
        Object.keys(content).every(key => ['type', 'text'].includes(key))) continue;
    if (content?.type === 'input_image' && (content.detail == null || typeof content.detail === 'string') &&
        Object.keys(content).every(key => ['type', 'image_url', 'detail', 'file_id'].includes(key))) continue;
    throw Error('Unsupported tool output content');
  }
}
export function confinedPayload(value) {
  if(!value||typeof value!=='object'||Array.isArray(value)||value.previous_response_id!=null||value.conversation!=null||value.prompt!=null||value.background===true)throw Error('Cross-session context is disabled');
  if(value.tools!==undefined&&!localTools(value.tools))throw Error('Hosted tools are disabled');
  if(value.tool_choice!==undefined&&!(typeof value.tool_choice==='string'&&['auto','none','required'].includes(value.tool_choice))&&!(value.tool_choice&&typeof value.tool_choice==='object'&&['function','custom'].includes(value.tool_choice.type)))throw Error('Hosted tool choices are disabled');
  if(Array.isArray(value.input))for(const item of value.input){
    if(!item||typeof item!=='object')throw Error('Invalid input item');
    if(item.type==='item_reference')throw Error('Cross-session references are disabled');
    if(['additional_tools','tool_search_output'].includes(item.type)&&!localTools(item.tools))throw Error('Hosted tools are disabled');
    if (Array.isArray(item.content)) item.content.forEach(checkContentReferences);
    if (['function_call_output', 'custom_tool_call_output'].includes(item.type)) checkToolOutput(item.output);
    else if (item.output !== null && typeof item.output === 'object') throw Error('Unsupported structured output');
  }
  return {...value,store:false};
}
export const allowedConnect=target=>String(target).toLowerCase()==='chatgpt.com:443';
/** Trusted transport only. It holds an ephemeral TLS key, never provider tokens,
 * and never interprets prompts, tools, repository files or model output. */
export function createContainedProxy(key,cert) {
  const sockets=new Set();
  const reject=(res,code=403)=>{res.writeHead(code,{'Content-Type':'text/plain'});res.end('Request denied');};
  const parsed=http.createServer((req,res)=>{
    if(!allowedRequest(req.method,req.url,req.headers.host))return reject(res);
    const headers={host:'chatgpt.com',authorization:'Bearer oai-oat01-proxy-managed'};
    for(const [name,value]of Object.entries(req.headers))if(value!==undefined&&(/^(x-codex-|x-openai-|openai-)/.test(name)||['accept','accept-encoding','content-type','content-encoding','user-agent','originator','session_id','thread_id','conversation_id','x-request-id','traceparent','tracestate'].includes(name)))headers[name]=value;
    const forward=body=>{
      if(body){headers['content-type']='application/json';headers['content-length']=String(body.length);delete headers['content-encoding'];}
      const upstream=https.request({hostname:'chatgpt.com',port:443,method:req.method,path:req.url,headers},response=>{
        const outgoing={};for(const name of ['content-type','content-encoding','cache-control','x-request-id'])if(response.headers[name]!==undefined)outgoing[name]=response.headers[name];
        res.writeHead(response.statusCode??502,outgoing);let received=0;
        response.on('data',chunk=>{received+=chunk.length;if(received>32*1024*1024){response.destroy();res.destroy();}});response.on('error',()=>res.destroy());response.pipe(res);
      });
      req.on('aborted',()=>upstream.destroy());res.on('close',()=>upstream.destroy());upstream.on('error',()=>{if(!res.headersSent)reject(res,502);else res.destroy();});upstream.setTimeout(30000,()=>upstream.destroy());upstream.end(body);
    };
    if(req.method==='GET'){req.resume();forward();return;}
    if(req.headers['content-encoding']&&req.headers['content-encoding']!=='identity')return reject(res,415);
    let size=0;const chunks=[];req.on('data',chunk=>{size+=chunk.length;if(size>8*1024*1024){req.destroy();return;}chunks.push(chunk)});
    req.on('end',()=>{try{forward(Buffer.from(JSON.stringify(confinedPayload(JSON.parse(Buffer.concat(chunks).toString('utf8'))))))}catch{reject(res,400)}});
  });
  parsed.on('clientError',(_error,socket)=>socket.destroy());
  const secure=tls.createServer({key,cert,ALPNProtocols:['http/1.1'],SNICallback:(name,callback)=>name==='chatgpt.com'?callback(null,tls.createSecureContext({key,cert})):callback(Error('Destination denied'))},socket=>{
    if(socket.servername!=='chatgpt.com'){socket.destroy();return;}parsed.emit('connection',socket);
  });
  secure.on('tlsClientError',(_error,socket)=>socket.destroy());
  const server=http.createServer((_req,res)=>reject(res));
  server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));socket.setTimeout(60000,()=>socket.destroy());});
  server.on('connect',(req,socket,head)=>{
    if(!allowedConnect(req.url)){socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');return;}
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)socket.unshift(head);secure.emit('connection',socket);
  });
  server.on('clientError',(_error,socket)=>socket.destroy());
  return {server,close(){for(const socket of sockets)socket.destroy();server.close(()=>{});}};
}
