import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { readBoundedLines, boundedWriter, rootChannel } from '../runtime/contained-channel.mjs';

class Blocked extends Writable {
  release?: (error?: Error | null) => void;
  writes = 0;
  constructor() { super({ highWaterMark: 1 }); }
  _write(_chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) { this.writes++; this.release = callback; }
}

test('byte framing preserves fragmented UTF8 and multiline batches at exact line limits', () => {
  const input = new PassThrough(), lines: string[] = []; let errors = 0;
  const text = JSON.stringify({ message: '🥘 café' }), bytes = Buffer.from(text);
  const reader = readBoundedLines(input, bytes.length, (line: string) => lines.push(line), () => errors++);
  for (const byte of bytes) input.write(Buffer.from([byte]));
  input.write('\n' + text + '\n\n' + text + '\n');
  assert.deepEqual(lines, [text, text, '', text]); assert.equal(errors, 0);
  reader.close(); input.destroy();
});

test('maximum request framing handles one-byte fragments without prefix rescans', () => {
  const input = new PassThrough(); let accepted = 0, errors = 0;
  const limit = 2 * 1024 * 1024;
  const reader = readBoundedLines(input, limit, (line: string) => { assert.equal(Buffer.byteLength(line), limit); accepted++; }, () => errors++);
  const byte = Buffer.from('x');
  for (let i = 0; i < limit; i++) input.write(byte);
  input.write('\n'); assert.equal(accepted, 1); assert.equal(errors, 0);
  reader.close(); input.destroy();
});

test('framing fails once on byte overflow, invalid callback data, source error and truncated EOF', async () => {
  for (const kind of ['overflow', 'callback', 'error', 'eof']) {
    const input = new PassThrough(); let errors = 0, lines = 0;
    const reader = readBoundedLines(input, 4, () => { lines++; if (kind === 'callback') throw Error('invalid'); }, () => errors++);
    if (kind === 'overflow') { input.write(Buffer.from('éé')); input.write('x\n'); }
    if (kind === 'callback') input.write('bad\n');
    if (kind === 'error') input.emit('error', Error('synthetic'));
    if (kind === 'eof') { input.end('x'); await new Promise<void>(resolve => input.once('end', resolve)); }
    input.write('z\n'); assert.equal(errors, 1); assert.equal(lines, kind === 'callback' ? 1 : 0);
    reader.close(); input.destroy();
  }
});

test('decoded writer caps blocked sink bytes before accepting excess data', () => {
  const output = new Blocked(); let errors = 0;
  const writer = boundedWriter(output, () => errors++, { limit: 8 });
  assert.equal(writer.write(Buffer.alloc(4)), true);
  assert.equal(writer.write(Buffer.alloc(4)), true);
  assert.equal(output.writableLength, 8);
  assert.equal(writer.write(Buffer.alloc(1)), false);
  assert.equal(output.writableLength, 8); assert.equal(errors, 1);
  writer.close(); output.destroy();
});

test('decoded writer bounds tiny-chunk count and fails a stalled sink', async () => {
  const output = new Blocked(); let errors = 0;
  const writer = boundedWriter(output, () => errors++, { limit: 1024, maxMessages: 2 });
  writer.write(Buffer.from('a')); writer.write(Buffer.from('b')); writer.write(Buffer.from('c'));
  assert.equal(errors, 1); assert.equal(output.writableLength, 2);
  writer.close(); output.destroy();
  const stalled = new Blocked();
  let fail!: () => void; const failed = new Promise<void>(resolve => { fail = resolve; });
  const timed = boundedWriter(stalled, fail, { stallMs: 10 }); timed.write(Buffer.from('x'));
  // Keep a bounded active handle while the production stall timer is unref'ed.
  const deadline = setTimeout(() => fail(), 1000);
  await failed; clearTimeout(deadline);
  assert.equal(timed.write(Buffer.from('y')), false);
  timed.close(); stalled.destroy();
});

test('decoded completion clears stalled-drain timer even after ending the sink', async () => {
  const output = new Blocked(); let errors = 0;
  const writer = boundedWriter(output, () => errors++, { stallMs: 10 });
  writer.write(Buffer.from('x')); writer.end(); output.release!();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(errors, 0);
  writer.close(); output.destroy();
});

test('blocked decoded ACP does not pause multiplexed control processing', () => {
  const input = new PassThrough(), wireOutput = new PassThrough(), decoded = new Blocked();
  let errors = 0;
  const writer = boundedWriter(decoded, () => errors++);
  const channel = rootChannel(input, wireOutput, '/unused-fixed-socket', (chunk: Buffer) => writer.write(chunk), () => errors++);
  input.write(JSON.stringify({ type: 'acp', id: 0, chunk: Buffer.from('abc').toString('base64') }) + '\n');
  assert.equal(decoded.writableLength, 3);
  assert.equal(input.isPaused(), false);
  input.write(JSON.stringify({ type: 'acp-end', id: 0 }) + '\n');
  assert.equal(errors, 1, 'control frame is handled while decoded ACP remains blocked');
  channel.close(); writer.close(); input.destroy(); wireOutput.destroy(); decoded.destroy();
});
