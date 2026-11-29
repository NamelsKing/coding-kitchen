import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { rootChannel, workerLifecycle } from '../runtime/contained-channel.mjs';

const closedPipe = () => new Writable({ write(_chunk, _encoding, callback) {
  callback(Object.assign(new Error('Synthetic closed pipe'), { code: 'EPIPE' }));
} });

test('final ACP is preserved when a successful worker closes stdin before late control writes', async () => {
  for (const status of [0, 7]) {
    const script = `import fs from 'node:fs';
      process.stdout.write(JSON.stringify({type:'acp',id:0,chunk:Buffer.from('final-safe-payload').toString('base64')})+'\\n',()=>{
        fs.closeSync(0);setTimeout(()=>process.exit(${status}),30);
      });`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'ignore'] });
    let faults = 0, pipeClosures = 0, text = '', channel: ReturnType<typeof rootChannel>;
    const lifecycle = workerLifecycle(child, () => faults++, { onExit: () => channel.stopWrites() });
    channel = rootChannel(child.stdout, closedPipe(), '/unused-fixed-proxy', (chunk: Buffer) => {
      text += chunk.toString();
      // This is a transport frame already scheduled by host input or an HTTP
      // close. The worker has stopped reading but its exit event is not here yet.
      channel.acp(Buffer.alloc(64 * 1024)); channel.end();
    }, (error: NodeJS.ErrnoException) => { if (error?.code === 'EPIPE') pipeClosures++; lifecycle.transportError(error); });
    assert.equal(await lifecycle.result, status);
    assert.equal(pipeClosures, 1, 'the injected pipe closure occurs before process exit');
    assert.equal(faults, 0); assert.equal(text, 'final-safe-payload');
    channel.close();
  }
});

test('pipe closure does not suppress trailing malformed output from an exit-zero worker', async () => {
  const script = `import fs from 'node:fs';fs.closeSync(0);
    process.stdout.write(JSON.stringify({type:'acp',id:0,chunk:'YQ=='})+'\\n');
    setTimeout(()=>process.stdout.write('malformed\\n',()=>process.exit(0)),30);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'ignore'] });
  let faults = 0, pipeClosures = 0, channel: ReturnType<typeof rootChannel>;
  const lifecycle = workerLifecycle(child, () => faults++, { onExit: () => channel.stopWrites() });
  channel = rootChannel(child.stdout, closedPipe(), '/unused-fixed-proxy', () => channel.acp(Buffer.alloc(64 * 1024)), (error: NodeJS.ErrnoException) => { if (error?.code === 'EPIPE') pipeClosures++; lifecycle.transportError(error); });
  assert.equal(await lifecycle.result, 0);
  assert.equal(faults, 1);
  assert.equal(pipeClosures, 1);
  channel.close();
});

test('non-exiting closed pipes expire their grace and protocol/queue faults fail immediately', async () => {
  const worker = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  let faults = 0;
  const lifecycle = workerLifecycle(worker, () => faults++, { graceMs: 10 });
  lifecycle.transportError(Object.assign(Error('synthetic'), { code: 'EPIPE' }));
  assert.equal(faults, 0);
  await new Promise(resolve => setTimeout(resolve, 25)); assert.equal(faults, 1);
  lifecycle.transportError(); assert.equal(faults, 2);
  worker.emit('exit', 9); worker.emit('close', 9);
  assert.equal(await lifecycle.result, 9);
});
