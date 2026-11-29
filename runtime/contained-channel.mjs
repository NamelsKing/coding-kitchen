import net from 'node:net';
const LIMIT=128*1024;
export function validFrame(frame) {
  if(!frame||typeof frame!=='object'||Array.isArray(frame)||!Number.isSafeInteger(frame.id)||frame.id<0||frame.id>2147483647)return false;
  const keys=Object.keys(frame).sort().join(',');
  if(frame.type==='acp-end')return frame.id===0&&keys==='id,type';
  if(['open','end','close'].includes(frame.type))return frame.id>0&&keys==='id,type';
  return ['data','acp'].includes(frame.type)&&(frame.type==='acp'?frame.id===0:frame.id>0)&&keys==='chunk,id,type'&&typeof frame.chunk==='string'&&frame.chunk.length<=88*1024&&Buffer.from(frame.chunk,'base64').toString('base64')===frame.chunk;
}
function frames(input,output,onFrame,onError) {
  let buffer='';input.setEncoding('utf8');input.on('data',chunk=>{
    buffer+=chunk;if(buffer.length>4*LIMIT){onError();return;}
    let end;while((end=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);try{if(line.length>LIMIT)throw Error();const frame=JSON.parse(line);if(!validFrame(frame))throw Error();onFrame(frame);}catch{onError();return;}}
  });input.on('error',onError);output.on('error',onError);
  const send=frame=>{if(output.destroyed||output.writableEnded)return;if(output.writableLength>512*1024){onError();return;}output.write(JSON.stringify(frame)+'\n');};
  const data=(type,id,chunk)=>{for(let i=0;i<chunk.length;i+=48*1024)send({type,id,chunk:chunk.subarray(i,i+48*1024).toString('base64')});};
  return {send,data};
}
/** This privileged side opens only a fixed filtered transport, never a path or
 * destination chosen by a frame. ACP is opaque bytes, not commands to execute. */
export function rootChannel(input,output,path,onAcp,onError) {
  const peers=new Map();let opened=0;
  const wire=frames(input,output,frame=>{
    if(frame.type==='acp'){onAcp(Buffer.from(frame.chunk,'base64'));return;}
    if(frame.type==='acp-end'){onError();return;}
    if(frame.type==='open'){
      if(peers.has(frame.id)||peers.size>=32||++opened>1024){onError();return;}
      const socket=net.connect(path);peers.set(frame.id,socket);
      socket.on('data',chunk=>wire.data('data',frame.id,chunk));socket.on('end',()=>wire.send({type:'end',id:frame.id}));
      socket.on('error',()=>socket.destroy());socket.on('close',()=>{peers.delete(frame.id);wire.send({type:'close',id:frame.id})});
    }else {
      const socket=peers.get(frame.id);if(!socket)return;
      if(frame.type==='data'){socket.write(Buffer.from(frame.chunk,'base64'));if(socket.writableLength>512*1024)socket.destroy();}
      else if(frame.type==='end')socket.end();else socket.destroy();
    }
  },onError);
  return {acp:chunk=>wire.data('acp',0,chunk),end:()=>wire.send({type:'acp-end',id:0}),close(){for(const socket of peers.values())socket.destroy();}};
}
export async function localRelay(onAcp,onEnd) {
  const peers=new Map();let next=0;
  const die=()=>process.exit(1);
  const wire=frames(process.stdin,process.stdout,frame=>{
    if(frame.type==='acp'){onAcp(Buffer.from(frame.chunk,'base64'));return;}
    if(frame.type==='acp-end'){onEnd();return;}
    const socket=peers.get(frame.id);if(!socket)return;
    if(frame.type==='data'){socket.write(Buffer.from(frame.chunk,'base64'));if(socket.writableLength>512*1024)socket.destroy();}
    else if(frame.type==='end')socket.end();else if(frame.type==='close')socket.destroy();else die();
  },die);
  const server=net.createServer(socket=>{
    const id=++next;peers.set(id,socket);wire.send({type:'open',id});
    socket.on('data',chunk=>wire.data('data',id,chunk));socket.on('end',()=>wire.send({type:'end',id}));socket.on('error',()=>socket.destroy());
    socket.on('close',()=>{peers.delete(id);wire.send({type:'close',id})});
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(5111,'127.0.0.1',resolve)});
  return {acp:chunk=>wire.data('acp',0,chunk),server};
}
