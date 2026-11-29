import test from 'node:test';
import assert from 'node:assert/strict';
import {allowedRequest,allowedConnect,confinedPayload} from '../runtime/contained-proxy.mjs';
import {validFrame,rootChannel} from '../runtime/contained-channel.mjs';
import {PassThrough} from 'node:stream';

test('contained transport denies host/path/method confusion, raw tunnels and credential endpoints',()=>{
  assert.equal(allowedRequest('POST','/backend-api/codex/responses','chatgpt.com'),true);
  assert.equal(allowedRequest('GET','/backend-api/codex/models?client_version=0.172.0','chatgpt.com:443'),true);
  for(const [method,path,host]of [
    ['POST','/mcp','chatgpt.com'],['POST','/oauth/token','auth.openai.com'],['GET','/backend-api/codex/responses','chatgpt.com'],
    ['POST','https://chatgpt.com/backend-api/codex/responses','chatgpt.com'],['POST','//mcp-gateway/mcp','chatgpt.com'],
    ['POST','/backend-api/codex/responses','mcp-gateway'],['POST','/backend-api/codex/responses','chatgpt.com.evil.test'],
    ['POST','/backend-api/codex/responses#fragment','chatgpt.com'],['POST','/backend-api/codex/%72esponses','chatgpt.com'],
  ])assert.equal(allowedRequest(method,path,host),false,`${method} ${path} ${host}`);
  for(const target of ['mcp-gateway:443','chatgpt.com:80','127.0.0.1:443','chatgpt.com:443@evil.test','evil.test:443','chatgpt.com:443/','chatgpt.com.:443'])assert.equal(allowedConnect(target),false);
  assert.equal(allowedConnect('chatgpt.com:443'),true);
});
test('wire guard preserves local function/custom/namespace and client tool discovery while forcing stateless storage',()=>{
  const tools=[{type:'function',name:'exec_command',parameters:{}},{type:'custom',name:'apply_patch',format:{type:'grammar'}},{type:'namespace',name:'functions',tools:[{type:'function',name:'write_stdin',parameters:{}}]},{type:'tool_search',execution:'client'}];
  const source={input:[{type:'message',role:'user',content:[{type:'input_text',text:'Keep the literal previous_response_id and https://example.com in this source file.'}]},{type:'additional_tools',tools},{type:'tool_search_output',tools}],tools,store:true};
  const result=confinedPayload(source);assert.equal(result.store,false);assert.equal(source.store,true);assert.deepEqual(result.input,source.input);assert.deepEqual(result.tools,tools);
});
test('wire guard rejects hosted tools across all actual declaration locations and cross-session/provider-file references',()=>{
  for(const type of ['web_search','mcp','code_interpreter','file_search','image_generation','computer_use_preview']){
    const tools=[{type}];
    for(const payload of [{tools},{tools:[{type:'namespace',name:'x',tools}]},{input:[{type:'additional_tools',tools}]},{input:[{type:'tool_search_output',tools}]}])assert.throws(()=>confinedPayload(payload),/Hosted tools/);
  }
  for(const value of [{previous_response_id:'resp_other_job'},{conversation:'other_job'},{prompt:{id:'stored_personal_prompt'}},{background:true},{input:[{type:'item_reference',id:'other_job'}]},{tools:[{type:'tool_search',execution:'server'}]},
    {tool_choice:{type:'web_search'}},{tool_choice:{type:'mcp',server_label:'personal'}},
    {input:[{type:'message',content:[{type:'input_file',file_id:'file_personal'}]}]},
    {input:[{type:'message',content:[{type:'input_image',file_id:'file_personal'}]}]},{input:[{type:'message',content:[{type:'input_image',image_url:'https://remote.test/image'}]}]}])assert.throws(()=>confinedPayload(value));
  assert.doesNotThrow(()=>confinedPayload({input:[{type:'message',content:[{type:'input_image',image_url:'data:image/png;base64,YQ=='}]}]}));
});

test('untrusted transport frames cannot choose a file, destination, credential or command',()=>{
  for(const type of ['open','end','close'])assert.equal(validFrame({type,id:1}),true);
  assert.equal(validFrame({type:'acp',id:0,chunk:Buffer.from('opaque protocol bytes').toString('base64')}),true);
  for(const frame of [null,[],{type:'exec',id:1},{type:'open',id:0},{type:'acp',id:1,chunk:''},{type:'data',id:0,chunk:''},
    {type:'data',id:1,chunk:'not base64'},{type:'data',id:1,chunk:'A'.repeat(90*1024)},
    {type:'open',id:1,path:'/root/secret'},{type:'open',id:1,host:'mcp-gateway'},
    {type:'acp',id:0,chunk:'',command:'sh'},{type:'open',id:-1},{type:'open',id:Infinity},{type:'open',id:2147483648},
  ])assert.equal(validFrame(frame),false);
});

test('malformed or oversized frames fail closed without forwarding ACP',()=>{
  for(const line of ['not json\n',JSON.stringify({type:'acp',id:0,chunk:'',path:'/etc/shadow'})+'\n','x'.repeat(128*1024+1)+'\n']){
    const input=new PassThrough(),output=new PassThrough();let rejected=0,forwarded=0;
    const channel=rootChannel(input,output,'/nonexistent-fixed-filter',()=>forwarded++,()=>rejected++);
    input.write(line);assert.equal(rejected,1);assert.equal(forwarded,0);channel.close();input.destroy();output.destroy();
  }
});
