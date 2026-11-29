import net from 'node:net';
const LIMIT=128*1024;
export function validFrame(frame) {
  if(!frame||typeof frame!=='object'||Array.isArray(frame)||!Number.isSafeInteger(frame.id)||frame.id<0||frame.id>2147483647)return false;
  const keys=Object.keys(frame).sort().join(',');
  if(frame.type==='acp-end')return frame.id===0&&keys==='id,type';
  if(['open','end','close'].includes(frame.type))return frame.id>0&&keys==='id,type';
  return ['data','acp'].includes(frame.type)&&(frame.type==='acp'?frame.id===0:frame.id>0)&&keys==='chunk,id,type'&&typeof frame.chunk==='string'&&frame.chunk.length<=88*1024&&Buffer.from(frame.chunk,'base64').toString('base64')===frame.chunk;
}
/** Incremental byte framing: one fixed line buffer, no retained chunk list or
 * rescanning of a fragmented prefix. Limits exclude the newline delimiter. */
export function readBoundedLines(input,limit,onLine,onError) {
  const buffer=Buffer.allocUnsafe(limit);let used=0,failed=false;
  const fail=()=>{if(failed)return;failed=true;onError();};
  const data=value=>{
    if(failed)return;
    const chunk=Buffer.isBuffer(value)?value:Buffer.from(value);
    let offset=0;
    while(offset<chunk.length&&!failed){
      const end=chunk.indexOf(10,offset),stop=end<0?chunk.length:end,size=stop-offset;
      if(used+size>limit){fail();return;}
      chunk.copy(buffer,used,offset,stop);used+=size;
      if(end<0)return;
      const line=buffer.toString('utf8',0,used);used=0;offset=end+1;
      try{onLine(line);}catch{fail();}
    }
  };
  const end=()=>{if(used)fail();};
  input.on('data',data);input.on('end',end);input.on('error',fail);
  return {close(){failed=true;input.off('data',data);input.off('end',end);input.off('error',fail);}};
}
/** Bound the decoded sink independently of the multiplexed wire. Never pause
 * that wire: HTTP/control frames must remain live while ACP is backpressured. */
export function boundedWriter(output,onError,{limit=2*1024*1024,maxMessages=1024,stallMs=5000}={}) {
  let failed=false,timer,pending=0;
  const clear=()=>{if(timer)clearTimeout(timer);timer=undefined;};
  const fail=()=>{if(failed)return;failed=true;clear();onError();};
  const drain=()=>clear();
  output.on('drain',drain);output.on('error',fail);
  return {
    write(chunk){
      if(failed)return false;
      if(output.destroyed||output.writableEnded||output.writableLength+chunk.length>limit||pending>=maxMessages){fail();return false;}
      try{
        pending++;
        if(!output.write(chunk,error=>{pending--;if(error)fail();else if(!pending)clear();})&&!timer){timer=setTimeout(fail,stallMs);timer.unref();}
      }catch{fail();return false;}
      return !failed;
    },
    end(){if(!failed)output.end();},
    close(){failed=true;clear();output.off('drain',drain);output.off('error',fail);},
  };
}
function frames(input,output,onFrame,onError) {
  let failed=false;
  const fail=()=>{if(!failed){failed=true;onError();}};
  const reader=readBoundedLines(input,LIMIT,line=>{
    if(failed)return;
    const frame=JSON.parse(line);if(!validFrame(frame))throw Error();onFrame(frame);
  },fail);
  const writer=boundedWriter(output,fail,{limit:512*1024});
  const send=frame=>{if(!failed)writer.write(Buffer.from(JSON.stringify(frame)+'\n'));};
  const data=(type,id,chunk)=>{for(let i=0;i<chunk.length&&!failed;i+=48*1024)send({type,id,chunk:chunk.subarray(i,i+48*1024).toString('base64')});};
  return {send,data,close(){reader.close();writer.close();}};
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
  return {acp:chunk=>wire.data('acp',0,chunk),end:()=>wire.send({type:'acp-end',id:0}),close(){wire.close();for(const socket of peers.values())socket.destroy();}};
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
