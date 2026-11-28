import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tar from 'tar-stream';
import { packChanges, readArtifact, stageArtifact, safeRelativePath } from '../src/artifacts.js';

const baseCommit = 'a'.repeat(40);
function maliciousTar(name: string, type: 'file' | 'symlink' | 'link' = 'file'): Promise<Buffer> {
  const pack = tar.pack(); const chunks: Buffer[] = [];
  const result = new Promise<Buffer>((resolve, reject) => {
    pack.on('data', chunk => chunks.push(chunk)); pack.on('end', () => resolve(Buffer.concat(chunks))); pack.on('error', reject);
  });
  pack.entry({ name, type, linkname: '../../escape', size: type === 'file' ? 1 : 0 }, type === 'file' ? Buffer.from('x') : Buffer.alloc(0));
  pack.finalize(); return result;
}

test('change archives verify provenance and content before staging', async () => {
  const taskId = randomUUID();
  const archive = await packChanges({ taskId, baseCommit, comment: 'Fixed the off-by-one.', patch: Buffer.from('example patch'), files: [{ path: 'src/example.ts', bytes: Buffer.from('export const answer = 42;') }] });
  const artifact = await readArtifact(archive, { taskId, baseCommit });
  assert.equal(artifact.manifest.comment, 'Fixed the off-by-one.');
  assert.equal(artifact.files.get('src/example.ts')?.toString(), 'export const answer = 42;');
  await assert.rejects(readArtifact(archive, { taskId: randomUUID(), baseCommit }), /requested task/);
  const directory = await mkdtemp(join(tmpdir(), 'kitchen-artifact-'));
  try {
    const destination = join(directory, 'received'); await stageArtifact(artifact, destination);
    assert.equal(await readFile(join(destination, 'files/src/example.ts'), 'utf8'), 'export const answer = 42;');
    await assert.rejects(stageArtifact(artifact, destination), /EEXIST/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('archive paths cannot traverse, target git metadata or collide across platforms', async () => {
  for (const name of ['../escape', '/tmp/escape', 'C:/escape', 'a\\b', 'a/../../escape', '.git/config', 'a/.GIT/config', 'a//b', 'a/./b', 'bad\u001bname']) assert.throws(() => safeRelativePath(name));
  const options = { taskId: randomUUID(), baseCommit, comment: '', patch: Buffer.alloc(0) };
  await assert.rejects(packChanges({ ...options, files: [{ path: 'A.ts', bytes: Buffer.alloc(0) }, { path: 'a.ts', bytes: Buffer.alloc(0) }] }), /conflicting/);
  await assert.rejects(packChanges({ ...options, files: [{ path: 'dir', bytes: Buffer.alloc(0) }, { path: 'dir/child', bytes: Buffer.alloc(0) }] }), /Conflicting/);
});

test('hostile raw tars cannot create links or escape before manifest validation', async () => {
  const expected = { taskId: randomUUID(), baseCommit };
  for (const [name, type] of [['../escape', 'file'], ['files/a', 'symlink'], ['files/b', 'link']] as const) {
    await assert.rejects(readArtifact(await maliciousTar(name, type), expected), /Unsafe|forbidden/);
  }
});
