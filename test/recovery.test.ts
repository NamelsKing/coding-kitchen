import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, until, type BusNetwork } from './support/engine.js';
import { TaskEngine } from '../src/engine.js';
import type { HarnessResult, HarnessTask } from '../src/harness.js';
function hold(task: HarnessTask, assign: (finish: (result: HarnessResult) => void) => void): Promise<HarnessResult> {
  return new Promise((resolve, reject) => {
    const abort = (): void => reject(new Error('fixture cancelled'));
    task.signal?.addEventListener('abort', abort, { once: true });
    assign(result => { task.signal?.removeEventListener('abort', abort); resolve(result); });
    if (task.signal?.aborted) abort();
  });
}
function disconnect(a: BusNetwork, b: BusNetwork): void {
  a.links.delete(b.identity.key); b.links.delete(a.identity.key); a.emit('disconnected', b.identity.key); b.emit('disconnected', a.identity.key);
}
function reconnect(a: BusNetwork, b: BusNetwork): void {
  a.links.set(b.identity.key,b); b.links.set(a.identity.key,a); a.emit('connected',{key:b.identity.key,approved:true}); b.emit('connected',{key:a.identity.key,approved:true});
}
const options = () => ({ heartbeatMs: 60_000 });
test('requester loss never aborts work; completed response survives both peers restarting and delivers on return', { timeout: 15000 }, async () => {
  let finish!: (result: HarnessResult) => void, aborted = false, completed = false;
  const s = await setup(async task => { task.signal!.addEventListener('abort',()=>{if (!completed) aborted=true;}); return hold(task, resolve=>{finish=result=>{completed=true;resolve(result);};}); },false,options);
  try {
    let a=s.engines[0]!, b=s.engines[1]!; const task=await a.submit('finish while I am away',{worker:b.key});
    await until(()=>b.tasks.has(task.id)); await b.accept(task.id); await until(()=>s.calls()===1);
    disconnect(s.nets[0]!,s.nets[1]!); await a.stop();
    for(let i=0;i<4;i++) await b.checkHealth(); assert.equal(aborted,false);
    finish({text:'Complete response while requester was away.',completed:true,stopReason:'end_turn'});
    await until(()=>b.tasks.get(task.id)!.delivery!==undefined); assert.equal(b.tasks.get(task.id)!.delivery!.acknowledged,false);
    await b.stop();
    a=new TaskEngine(s.nets[0]!,s.stores[0]!,a.harness,{...options(),projectPolicy:a.projectPolicy}); b=new TaskEngine(s.nets[1]!,s.stores[1]!,b.harness,{...options(),projectPolicy:b.projectPolicy}); s.engines[0]=a; s.engines[1]=b;
    await a.start(); await b.start(); reconnect(s.nets[0]!,s.nets[1]!);
    await until(()=>a.tasks.get(task.id)!.state==='done' && b.tasks.get(task.id)!.delivery!.acknowledged);
    assert.equal(a.tasks.get(task.id)!.text,'Complete response while requester was away.'); assert.equal(s.calls(),1); assert.equal(aborted,false);
  } finally { await s.close(); }
});
test('lost receipt acknowledgment retries idempotently without re-emitting completion or duplicating the response', { timeout: 15000 }, async () => {
  const s=await setup(async()=>({text:'answer',completed:true,stopReason:'end_turn'}),false,options);
  try {
    const a=s.engines[0]!, b=s.engines[1]!; let finished=0; a.on('finished',()=>finished++); s.nets[0]!.dropped.add('task.delivery.ack');
    const task=await a.submit('question',{worker:b.key}); await until(()=>b.tasks.has(task.id)); await b.accept(task.id); await until(()=>task.state==='done');
    await until(()=>finished===1); await b.checkHealth(); assert.equal(finished,1); assert.equal(task.text,'answer');
    s.nets[0]!.dropped.delete('task.delivery.ack'); await b.checkHealth(); await until(()=>b.tasks.get(task.id)!.delivery!.acknowledged);
    assert.equal(finished,1); assert.equal(task.receipts!.length,1);
  } finally { await s.close(); }
});
test('worker loss waits for consecutive misses; manual reassignment uses a fresh attempt and late work is discarded', { timeout: 15000 }, async () => {
  let finishOld!: (result: HarnessResult)=>void, calls=0;
  const s=await setup(async task=>{ calls++; return calls===1 ? hold(task,resolve=>{finishOld=resolve;}) : {text:'replacement',completed:true,stopReason:'end_turn'}; },false,options);
  try {
    const a=s.engines[0]!,b=s.engines[1]!,c=s.engines[2]!; const task=await a.submit('work',{worker:b.key}); await until(()=>b.tasks.has(task.id)); await b.accept(task.id); await until(()=>calls===1);
    disconnect(s.nets[0]!,s.nets[1]!); await a.checkHealth(); await a.checkHealth(); assert.equal(task.state,'cooking');
    await a.checkHealth(); await a.checkHealth(); assert.equal(task.state,'interrupted');
    const old=task.attempt; await a.offer(task.id,c.key); assert.notEqual(task.attempt,old);
    await until(()=>c.tasks.has(task.id)); await c.accept(task.id); await until(()=>task.state==='done'); assert.equal(task.text,'replacement');
    finishOld({text:'obsolete',completed:true,stopReason:'end_turn'}); await until(()=>b.tasks.get(task.id)!.delivery!==undefined); reconnect(s.nets[0]!,s.nets[1]!);
    await until(()=>b.tasks.get(task.id)!.delivery!.discarded===true); assert.equal(task.text,'replacement');
  } finally { await s.close(); }
});
test('automatic recovery chooses another cook but does not enable that cook’s automatic acceptance', { timeout: 15000 }, async () => {
  let finish!: (result: HarnessResult)=>void;
  const s=await setup(async task=>hold(task,resolve=>{finish=resolve;}),false,options);
  try {
    const a=s.engines[0]!,b=s.engines[1]!,c=s.engines[2]!; const task=await a.submit('work',{worker:b.key}); await until(()=>b.tasks.has(task.id)); await b.accept(task.id); await until(()=>s.calls()===1);
    disconnect(s.nets[0]!,s.nets[1]!); for(let i=0;i<4;i++) await a.checkHealth();
    assert.equal(task.state,'interrupted'); assert.equal(c.tasks.has(task.id),false); await a.setRecovery(true); await a.checkHealth();
    await until(()=>c.tasks.has(task.id)); assert.equal(task.worker,c.key); assert.equal(c.tasks.get(task.id)!.state,'offered'); assert.equal(s.calls(),1);
    finish({text:'old',completed:true,stopReason:'end_turn'});
  } finally { await s.close(); }
});
test('daily runtime exhaustion lets the current task finish and blocks the next automatic start', { timeout: 15000 }, async () => {
  let now=Date.parse('2026-11-28T08:00:00Z'), finish!: (result: HarnessResult)=>void, calls=0;
  const s=await setup(async task=>{calls++;return calls===1?hold(task,resolve=>{finish=resolve;}):{text:'second',completed:true,stopReason:'end_turn'};},true,index=>({...options(),now:()=>now,timeZone:'UTC',dailyHours:index===1?0.0001:null}));
  try {
    const a=s.engines[0]!,b=s.engines[1]!; const first=await a.submit('first',{worker:b.key}); await until(()=>calls===1);
    now+=1000; await b.checkHealth(); assert.equal(first.state,'cooking'); assert.equal(b.worktime.snapshot().available,false);
    const second=await a.submit('second',{worker:b.key}); finish({text:'first done',completed:true,stopReason:'end_turn'}); await until(()=>first.state==='done');
    assert.equal(calls,1); assert.equal(b.tasks.get(second.id)!.state,'offered');
    await b.setHours(null); await until(()=>second.state==='done'); assert.equal(calls,2);
  } finally { await s.close(); }
});

test('accepted input lost before execution resumes on reconnect without starting a second harness', { timeout: 15000 }, async () => {
  const s=await setup(async()=>({text:'resumed input',completed:true,stopReason:'end_turn'}),false,options);
  try {
    const a=s.engines[0]!,b=s.engines[1]!; s.nets[0]!.dropped.add('task.payload');
    const task=await a.submit('input',{worker:b.key}); await until(()=>b.tasks.has(task.id)); await b.accept(task.id); await until(()=>task.state==='cooking');
    assert.equal(s.calls(),0); disconnect(s.nets[0]!,s.nets[1]!); s.nets[0]!.dropped.delete('task.payload'); reconnect(s.nets[0]!,s.nets[1]!);
    await until(()=>task.state==='done'); assert.equal(task.text,'resumed input'); assert.equal(s.calls(),1);
  } finally { await s.close(); }
});
test('retry after a lost final message reuses verified response and file payloads', { timeout: 15000 }, async () => {
  const {writeFile}=await import('node:fs/promises'),{join}=await import('node:path');
  const s=await setup(async task=>{await writeFile(join(task.cwd,'result.txt'),'file');return {text:'file response',completed:true,stopReason:'end_turn'};},false,options);
  try {
    const a=s.engines[0]!,b=s.engines[1]!; s.nets[1]!.dropped.add('task.result');
    const task=await a.submit('files',{kind:'files',worker:b.key}); await until(()=>b.tasks.has(task.id)); await b.accept(task.id);
    await until(()=>!!task.resultPath && !!task.responsePath); assert.equal(task.state,'cooking');
    const path=task.resultPath; s.nets[1]!.dropped.delete('task.result'); await b.checkHealth(); await until(()=>task.state==='done');
    assert.equal(task.resultPath,path); assert.equal(task.text,'file response'); assert.equal(task.receipts!.length,1);
  } finally { await s.close(); }
});
test('unresponsive application is detected even while its socket remains connected', { timeout: 15000 }, async () => {
  let finish!: (result: HarnessResult)=>void;
  const s=await setup(async task=>hold(task,resolve=>{finish=resolve;}),false,options);
  try {
    const a=s.engines[0]!,b=s.engines[1]!; const task=await a.submit('work',{worker:b.key}); await until(()=>b.tasks.has(task.id)); await b.accept(task.id); await until(()=>s.calls()===1);
    s.nets[1]!.dropped.add('task.pong'); for(let i=0;i<4;i++) await a.checkHealth();
    assert.equal(s.nets[0]!.isConnected(b.key),true); assert.equal(task.state,'interrupted');
    finish({text:'finished before reassignment',completed:true,stopReason:'end_turn'}); await until(()=>task.state==='done');
  } finally { await s.close(); }
});
test('revoking the requester immediately aborts its work and suppresses queued delivery', { timeout: 15000 }, async () => {
  let aborted=false;
  const s=await setup(async task=>new Promise((_resolve,reject)=>{task.signal!.addEventListener('abort',()=>{aborted=true;reject(new Error('revoked'));},{once:true});}),false,options);
  try {
    const a=s.engines[0]!,b=s.engines[1]!; const task=await a.submit('work',{worker:b.key}); await until(()=>b.tasks.has(task.id)); await b.accept(task.id); await until(()=>s.calls()===1);
    const m=s.nets[1]!.membership,founder=s.stores[0]!.identity;
    const lock=m.propose(founder,{type:'lock'}); m.commit(m.certify(lock,[await m.vote(founder,lock,true,async()=>{})]));
    const remove=m.propose(s.stores[1]!.identity,{type:'remove',key:a.key});
    const votes=await Promise.all([s.stores[1]!.identity,s.stores[2]!.identity].map(identity=>m.vote(identity,remove,true,async()=>{})));
    m.commit(m.certify(remove,votes)); await b.membershipChanged(); await until(()=>aborted);
    assert.equal(b.tasks.get(task.id)!.state,'cancelled'); assert.equal(b.tasks.get(task.id)!.delivery,undefined);
    assert.ok(!s.nets[0]!.messages.some((message:any)=>message.type==='task.delivery.offer'));
  } finally { await s.close(); }
});

test('a cook waiting for lost input releases its slot when the requester supersedes the attempt', { timeout: 15000 }, async () => {
  const s=await setup(async()=>({text:'unused',completed:true,stopReason:'end_turn'}),false,options);
  try {
    const a=s.engines[0]!,b=s.engines[1]!,c=s.engines[2]!; s.nets[0]!.dropped.add('task.payload');
    const task=await a.submit('input',{worker:b.key}); await until(()=>b.tasks.has(task.id)); await b.accept(task.id); await until(()=>task.state==='cooking');
    disconnect(s.nets[0]!,s.nets[1]!); for(let i=0;i<4;i++) await a.checkHealth(); await a.offer(task.id,c.key);
    reconnect(s.nets[0]!,s.nets[1]!); await b.checkHealth(); await until(()=>b.tasks.get(task.id)!.state==='cancelled'); assert.equal(s.calls(),0);
  } finally { await s.close(); }
});

test('a silently lost input message retries on a health pass without requiring socket reconnection', { timeout: 15000 }, async () => {
  const s=await setup(async()=>({text:'periodic retry',completed:true,stopReason:'end_turn'}),false,options);
  try {
    const a=s.engines[0]!,b=s.engines[1]!; s.nets[0]!.dropped.add('task.payload');
    const task=await a.submit('input',{worker:b.key}); await until(()=>b.tasks.has(task.id)); await b.accept(task.id); await until(()=>task.state==='cooking');
    assert.equal(s.calls(),0); s.nets[0]!.dropped.delete('task.payload'); await b.checkHealth(); await until(()=>task.state==='done'); assert.equal(s.calls(),1);
  } finally { await s.close(); }
});
