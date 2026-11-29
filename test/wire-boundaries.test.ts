import test from 'node:test';
import assert from 'node:assert/strict';
import { confinedPayload } from '../runtime/contained-proxy.mjs';
import { encodeFrame, FrameDecoder, MAX_FRAME_BYTES } from '../src/framing.js';

test('local function and custom tool results preserve text and inline images', () => {
  for (const type of ['function_call_output', 'custom_tool_call_output']) {
    for (const output of ['plain text', [
      { type: 'input_text', text: 'A URL can appear as literal text.' },
      { type: 'input_image', image_url: 'data:image/png;base64,YQ==', detail: 'auto' },
    ]]) {
      const input = [{ type, call_id: 'local-call', output }];
      assert.deepEqual(confinedPayload({ input }), { input, store: false });
    }
  }
});

test('tool-result content cannot carry stored references or unknown structured outputs', () => {
  for (const type of ['function_call_output', 'custom_tool_call_output']) {
    for (const output of [
      [{ type: 'input_file', file_id: 'fixture' }],
      [{ type: 'input_image', image_url: 'https://example.invalid/image' }],
      [{ type: 'input_image', image_url: 'data:image/png;base64,YQ==', file_id: 'fixture' }],
      [{ type: 'input_text', text: { file_id: 'fixture' } }],
      [{ type: 'input_text', text: 'sample', extra: { file_id: 'fixture' } }],
      [{ type: 'unknown' }], [null], { type: 'input_text', text: 'sample' },
    ]) {
      assert.throws(() => confinedPayload({ input: [{ type, output }] }));
    }
  }
  assert.throws(() => confinedPayload({ input: [{ type: 'unknown', output: [] }] }));
});

test('a fragmented maximum-sized frame decodes without repeatedly concatenating its prefix', t => {
  const expected = { data: 'x'.repeat(MAX_FRAME_BYTES - Buffer.byteLength(JSON.stringify({ data: '' }))) };
  const frame = encodeFrame(expected);
  const following = encodeFrame({ name: '🍳' });
  const decoder = new FrameDecoder();
  const concat = Buffer.concat;
  let concatenatedBytes = 0;
  t.mock.method(Buffer, 'concat', (chunks: readonly Uint8Array[], length?: number) => {
    concatenatedBytes += length ?? chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    assert.ok(concatenatedBytes <= 2 * frame.length, 'partial frame was repeatedly concatenated');
    return concat(chunks, length);
  });
  for (let i = 0; i < frame.length - 1; i++) {
    assert.equal(decoder.push(frame.subarray(i, i + 1)).length, 0);
  }
  // Finish one frame, consume a second, and begin a third header in the same read.
  const chunk = Buffer.concat([frame.subarray(-1), following, following.subarray(0, 2)]);
  assert.deepEqual(decoder.push(chunk), [expected, { name: '🍳' }]);
  assert.deepEqual(decoder.push(following.subarray(2)), [{ name: '🍳' }]);
});

test('fragmented invalid lengths, oversized reads and non-object JSON are rejected', () => {
  for (const size of [0, MAX_FRAME_BYTES + 1]) {
    const header = Buffer.alloc(4);
    header.writeUInt32BE(size);
    const decoder = new FrameDecoder();
    assert.deepEqual(decoder.push(header.subarray(0, 3)), []);
    assert.throws(() => decoder.push(header.subarray(3)), /length/);
  }
  assert.throws(() => new FrameDecoder().push(Buffer.alloc(2 * MAX_FRAME_BYTES + 1)), /chunk/);
  assert.throws(() => new FrameDecoder().push(encodeFrame([])), /object/);
});
