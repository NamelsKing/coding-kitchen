import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonical, digest, loadIdentity, newIdentity, sign, verify } from '../src/identity.js';
import { encodeFrame, FrameDecoder, MAX_FRAME_BYTES } from '../src/framing.js';

test('signatures bind the exact domain, payload and approved public key', () => {
  const cook = newIdentity(), outsider = newIdentity();
  const message = { kitchen: 'demo', epoch: 1, action: 'lock' };
  const signature = sign('membership/v1', message, cook);
  assert.ok(verify('membership/v1', message, signature, cook.key));
  assert.ok(!verify('task/v1', message, signature, cook.key));
  assert.ok(!verify('membership/v1', { ...message, epoch: 2 }, signature, cook.key));
  assert.ok(!verify('membership/v1', message, signature, outsider.key));
});

test('canonical signed data ignores object key order but rejects ambiguous non-JSON values', () => {
  assert.equal(digest({ b: 2, a: ['x', 1] }), digest({ a: ['x', 1], b: 2 }));
  for (const invalid of [undefined, NaN, Infinity, new Date(), { a: undefined }]) {
    assert.throws(() => canonical(invalid));
  }
});

test('persistent identity survives restart and refuses shared or redirected seeds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'coding-kitchen-identity-'));
  try {
    const first = await loadIdentity(join(dir, 'cook'));
    assert.equal((await loadIdentity(join(dir, 'cook'))).key, first.key);
    await symlink(join(dir, 'cook'), join(dir, 'redirect'));
    await assert.rejects(loadIdentity(join(dir, 'redirect')), /symlink/);
    if (process.platform !== 'win32') {
      await chmod(join(dir, 'cook/identity.seed'), 0o644);
      await assert.rejects(loadIdentity(join(dir, 'cook')), /0600/);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('framing handles fragmented headers, Unicode and multiple messages', () => {
  const decoder = new FrameDecoder();
  const bytes = Buffer.concat([encodeFrame({ type: 'ping', name: '🍳' }), encodeFrame({ type: 'pong' })]);
  const received: unknown[] = [];
  for (let i = 0; i < bytes.length; i += 3) received.push(...decoder.push(bytes.subarray(i, i + 3)));
  assert.deepEqual(received, [{ type: 'ping', name: '🍳' }, { type: 'pong' }]);
});

test('framing rejects oversized declarations before receiving the payload', () => {
  const header = Buffer.alloc(4); header.writeUInt32BE(MAX_FRAME_BYTES + 1);
  assert.throws(() => new FrameDecoder().push(header), /length/);
  assert.throws(() => encodeFrame({ data: 'x'.repeat(MAX_FRAME_BYTES) }), /limit/);
  const invalid = Buffer.from('000000046e756c6c', 'hex');
  assert.throws(() => new FrameDecoder().push(invalid), /object/);
});
