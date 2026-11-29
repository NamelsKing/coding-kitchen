import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { KitchenStore } from '../src/store.js';
import { ProjectSources, nativeSourceGit, sourceBranch, sourceRemote, type SourceGit } from '../src/project-sources.js';
import { git } from '../src/workspace.js';
import { readArtifact } from '../src/artifacts.js';

test('pinned sources reject credentials, arbitrary protocols, options, private hosts and malformed refs', () => {
  for (const value of ['https://github.com/team/repo.git', 'git@gitlab.com:team/repo.git']) assert.equal(sourceRemote(value), value);
  for (const value of ['file:///tmp/x','ext::sh -c bad','https://token@github.com/team/repo','https://github.com/team/repo?token=private','https://127.0.0.1/repo','https://localhost/repo','https://host.local/repo','git@github.com:../other','https://github.com/team/%2e%2e/x','--upload-pack=evil']) assert.throws(() => sourceRemote(value), undefined, value);
  for (const value of ['main','feature/one']) assert.equal(sourceBranch(value), value);
  for (const value of ['-x','main..bad','a//b','x.lock','a/.hidden','main@{0}','main\n']) assert.throws(() => sourceBranch(value));
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kitchen-sources-'))), repo = join(root, 'repo'); await mkdir(repo);
  await git(repo, ['init', '--quiet', '--initial-branch=main']);
  await writeFile(join(repo, 'code.txt'), 'base'); await git(repo, ['add', '.']);
  await git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '--quiet', '-m', 'base']);
  const store = new KitchenStore(join(root, 'state')); await store.open();
  return { root, repo, store, async close() { await store.close(); await rm(root, { recursive: true, force: true }); } };
}

test('one-time local registration survives restart, exports committed files only and preserves dirty host files', async () => {
  const f = await fixture();
  try {
    const sources = new ProjectSources(f.store); await sources.add('app', f.repo, { local: true });
    await writeFile(join(f.repo, 'code.txt'), 'LOCAL_UNCOMMITTED');
    await writeFile(join(f.repo, 'personal-memory.txt'), 'SYNTHETIC_PERSONAL_CANARY');
    const id = randomUUID(), result = await new ProjectSources(f.store).snapshot('app', id);
    const artifact = await readArtifact(result.bytes, { taskId: id, baseCommit: result.base });
    assert.equal(artifact.files.get('code.txt')?.toString(), 'base');
    assert.deepEqual([...artifact.files.keys()], ['code.txt']);
    assert.equal(await readFile(join(f.repo, 'code.txt'), 'utf8'), 'LOCAL_UNCOMMITTED');
    assert.equal((await sources.list())[0]!.lastCommit, result.base);
    await assert.rejects(sources.add('app', f.repo, { local: true }), /already registered/);
    await sources.remove('app'); await assert.rejects(sources.snapshot('app', randomUUID()), /Add this project locally/);
  } finally { await f.close(); }
});

test('host fetch uses pinned remote/ref, retains original task base, executes no hooks and never merges or pushes', async () => {
  const f = await fixture();
  try {
    await git(f.repo, ['remote', 'add', 'origin', 'https://github.com/fixture/source.git']);
    const calls: string[][] = [];
    // Route only this public synthetic endpoint to a local Git fixture. Production
    // never permits file transport and does not expose this dependency to peers.
    const run: SourceGit = async (cwd, args, authenticate) => {
      calls.push(args);
      if (args[0] === 'fetch') {
        assert.equal(authenticate, true); assert.equal(args.at(-2), 'https://github.com/fixture/source.git');
        return (await git(cwd, ['-c', 'protocol.file.allow=always', ...args.slice(0,-2), f.repo, args.at(-1)!])).toString().trim();
      }
      return nativeSourceGit(cwd,args,authenticate);
    };
    const sources = new ProjectSources(f.store, run); await sources.add('app',f.repo);
    const firstId = randomUUID(), first = await sources.snapshot('app', firstId);
    const marker = join(f.root, 'HOOK_EXECUTED');
    await writeFile(join(f.repo, '.gitattributes'), '*.txt filter=evil\n');
    await git(f.repo,['add','.']); await git(f.repo,['-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','--quiet','-m','second']);
    await writeFile(join(f.repo, 'code.txt'), 'new commit'); await git(f.repo,['add','.']);
    await git(f.repo,['-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','--quiet','-m','third']);
    await git(f.repo,['config','filter.evil.smudge',`touch ${marker}`]);
    await writeFile(join(f.repo, 'code.txt'), 'DIRTY_HOST');
    const secondId = randomUUID(), second = await sources.snapshot('app', secondId);
    assert.notEqual(first.base, second.base);
    const one = await readArtifact(first.bytes,{taskId:firstId,baseCommit:first.base});
    const two = await readArtifact(second.bytes,{taskId:secondId,baseCommit:second.base});
    assert.equal(one.files.get('code.txt')?.toString(),'base'); assert.equal(two.files.get('code.txt')?.toString(),'new commit');
    assert.equal(await readFile(join(f.repo,'code.txt'),'utf8'),'DIRTY_HOST'); await assert.rejects(readFile(marker));
    assert.ok(calls.filter(a=>a[0]==='fetch').every(a=>a.at(-1)==='+refs/heads/main:refs/kitchen/source'));
    assert.ok(!calls.some(a=>['push','pull','merge','commit','checkout'].includes(a[0]!)));
    const changed = (await sources.get('app')).lastCommit;
    const failing = new ProjectSources(f.store, async (cwd,args,auth) => { if(args[0]==='fetch') throw new Error('refresh failed'); return run(cwd,args,auth); });
    await assert.rejects(failing.snapshot('app',randomUUID()),/refresh failed/);
    assert.equal((await sources.get('app')).lastCommit,changed);
    await assert.rejects(sources.sync('../app'));
  } finally { await f.close(); }
});
