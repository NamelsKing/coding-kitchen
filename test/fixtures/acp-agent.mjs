import { writeFileSync } from 'node:fs';
let input = '', permissions = new Map(), initialized, session, authenticated=false;
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
const update = (kind, text) => send({ method: 'session/update', params: { sessionId: 'test-session', update: { sessionUpdate: kind, content: { type: 'text', text } } } });
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  input += chunk;
  let end;
  while ((end = input.indexOf('\n')) >= 0) {
    const line = input.slice(0, end); input = input.slice(end + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (!message.method) {
      const promptId = permissions.get(message.id);
      if (promptId && message.id!=='extension-1') {
        update('agent_message_chunk', message.result?.outcome?.optionId === 'once' ? 'approved' : 'denied');
        send({ id: promptId, result: { stopReason: 'end_turn' } }); permissions.delete(message.id);
      }
      if(message.id==='extension-1'){
        update('agent_message_chunk',message.error?.code===-32601?'extension-rejected':'extension-not-rejected');
        send({id:permissions.get('extension-1'),result:{stopReason:'end_turn'}});permissions.delete('extension-1');
      }
      continue;
    }
    if (message.method === 'initialize') { initialized=message.params;send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } }); }
    else if(message.method==='authenticate'){authenticated=message.params.methodId==='cursor_login';send({id:message.id,result:{}});}
    else if (message.method === 'session/new') { if(process.env.ACP_REQUIRE_AUTH&&!authenticated){send({id:message.id,error:{code:-32000,message:'Native auth handshake missing'}});continue;}session=message.params;send({ id: message.id, result: { sessionId: 'test-session' } }); }
    else if (message.method === 'session/prompt') {
      const text = message.params.prompt[0].text;
      if(text==='cursor-extension'){
        permissions.set('extension-1',message.id);send({id:'extension-1',method:'cursor/ask_question',params:{question:'fixture only'}});continue;
      }
      if (text === 'verify-project-privacy') {
        const ok=initialized?.clientCapabilities?.fs?.readTextFile===false && initialized?.clientCapabilities?.terminal===false && session?.mcpServers?.length===0 && session?.systemPrompt?.mode==='append' && session?.systemPrompt?.content?.[0]?.text.includes('personal memories') && !process.env.SYNTHETIC_PERSONAL_MEMORY;
        update('agent_message_chunk',ok?'project-policy-verified':'privacy-fixture-failed');send({id:message.id,result:{stopReason:'end_turn'}});continue;
      }
      if (text === 'write-file' || text === 'write-then-hang') writeFileSync('actual.txt','synthetic ACP result');
      if (text === 'write-then-hang') continue;
      if (text === 'diagnostic-error') { process.stderr.write('SYNTHETIC_PRIVATE_DIAGNOSTIC'); process.exitCode = 1; setImmediate(() => process.exit(1)); continue; }
      if (text === 'hang') continue;
      if (text === 'permission') {
        permissions.set('permission-1', message.id);
        send({ id: 'permission-1', method: 'session/request_permission', params: { sessionId: 'test-session', toolCall: { toolCallId: 'edit-1', title: 'Edit fixture file' }, options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'always', name: 'Always allow', kind: 'allow_always' }] } });
      } else {
        update('agent_thought_chunk', 'PRIVATE_REASONING_SENTINEL');
        update('agent_message_chunk', 'hello '); update('agent_message_chunk', 'kitchen\u001b[31m');
        send({ id: message.id, result: { stopReason: text === 'refuse' ? 'refusal' : 'end_turn' } });
      }
    }
  }
});
