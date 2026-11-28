import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile, readFile, chmod, lstat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { packFiles, readFilesArtifact, collectFiles } from '../src/files.js';
import { sourceSnapshot, createWorkspace, collectChanges, git } from '../src/workspace.js';
import { readArtifact } from '../src/artifacts.js';
import { exportTaskResult } from '../src/results.js';
import { setup, until } from './support/engine.js';

test('Files tasks return a verified tar plus the complete agent response and export only by local action', async () => {
  const s = await setup(async task => {
    await writeFile(join(task.cwd, 'image.png'), Buffer.from([137,80,78,71,13,10,26,10]));
    await mkdir(join(task.cwd, 'notes')); await writeFile(join(task.cwd, 'notes', 'description.txt'), 'synthetic image');
    return { text: 'Created two files.\nReview the image.', stopReason: 'end_turn', completed: true };
  });
  try {
    const [a,b] = s.engines; const task = await a!.submit('Create an image', { kind: 'files', worker: b!.key });
    await until(() => b!.tasks.has(task.id)); await b!.accept(task.id); await until(() => task.state === 'done');
    assert.equal(task.text, 'Created two files.\nReview the image.'); assert.ok(task.resultInfo!.includes('2 files'));
    const output = join(s.root, 'export'); await exportTaskResult(task, output);
    assert.equal(await readFile(join(output, 'response.txt'), 'utf8'), task.text);
    const files = await readFilesArtifact(await readFile(join(output, 'files.tar')), task.id); assert.equal(files.files.size, 2);
    await assert.rejects(exportTaskResult(task, output), /EEXIST/);
    assert.ok(!JSON.stringify(s.nets[2]!.messages).includes('Review the image'));
  } finally { await s.close(); }
});
test('portable Git diff includes newly created binary/executable files, edits and deletions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kitchen-diff-')), repo = join(root, 'repo'); await mkdir(repo);
  try {
    await git(repo, ['init','--quiet']); await writeFile(join(repo,'keep.txt'),'old\n'); await writeFile(join(repo,'deleted.txt'),'remove\n'); await git(repo,['add','.']);
    await git(repo,['-c','user.name=Test','-c','user.email=test@localhost','commit','--quiet','-m','base']);
    const id = randomUUID(), source = await sourceSnapshot(repo,id), work = await createWorkspace(join(root,'work'),source.bytes,id,source.base);
    await writeFile(join(work.directory,'keep.txt'),'changed\n'); await rm(join(work.directory,'deleted.txt'));
    const binary = Buffer.from([0,1,2,255,0,254]); await writeFile(join(work.directory,'image.bin'),binary);
    await writeFile(join(work.directory,'run.sh'),'#!/bin/sh\ntrue\n'); await chmod(join(work.directory,'run.sh'),0o755);
    const artifact = await readArtifact(await collectChanges(work,'Changed files'),{taskId:id,baseCommit:source.base});
    assert.ok(artifact.patch.includes(Buffer.from('GIT binary patch'))); assert.ok(artifact.patch.includes(Buffer.from('new file mode 100755')));
    const check = await createWorkspace(join(root,'check'),source.bytes,id,source.base), patch = join(root,'changes.patch'); await writeFile(patch,artifact.patch);
    await git(check.directory,['apply','--check','--binary',patch]); await git(check.directory,['apply','--binary',patch]);
    assert.deepEqual(await readFile(join(check.directory,'image.bin')),binary); assert.equal(await readFile(join(check.directory,'keep.txt'),'utf8'),'changed\n');
    assert.ok((await lstat(join(check.directory,'run.sh'))).mode & 0o111); await assert.rejects(readFile(join(check.directory,'deleted.txt')));
  } finally { await rm(root,{recursive:true,force:true}); }
});
test('Files artifacts reject traversal, colliding paths, links and missing provenance', async () => {
  const id = randomUUID(), file = (path: string) => ({ path, bytes: Buffer.from('safe') });
  await assert.rejects(packFiles(id,'',[file('../escape')]));
  await assert.rejects(packFiles(id,'',[file('A'),file('a')]));
  await assert.rejects(packFiles(id,'',[file('a'),file('a/b')]));
  await assert.rejects(packFiles(id,'',[file('.git/config')]));
  const bytes = await packFiles(id,'',[file('ok')]); await assert.rejects(readFilesArtifact(bytes,randomUUID()), /another task/);
  const root = await mkdtemp(join(tmpdir(),'kitchen-files-link-'));
  try { await symlink('elsewhere',join(root,'link')); await assert.rejects(collectFiles(root,id,''),/links/); }
  finally { await rm(root,{recursive:true,force:true}); }
});
