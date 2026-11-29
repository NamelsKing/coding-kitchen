import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { KitchenStore } from '../src/store.js';
import { ProjectSources, nativeSourceGit, type SourceGit } from '../src/project-sources.js';
import { git } from '../src/workspace.js';

async function fixture() {
  const scratch = join(tmpdir(), 'codex-scratch', 'coding-kitchen', 'source-mirrors');
  await mkdir(scratch, { recursive: true });
  const root = await realpath(await mkdtemp(join(scratch, 'case-'))), repo = join(root, 'repo');
  await mkdir(repo);
  await git(repo, ['init', '--quiet', '--initial-branch=main']);
  await git(repo, ['remote', 'add', 'origin', 'https://github.com/fixture/source.git']);
  const commit = async (text: string) => {
    await writeFile(join(repo, 'source.txt'), text); await git(repo, ['add', '.']);
    await git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '--quiet', '-m', text]);
    return (await git(repo, ['rev-parse', 'HEAD:source.txt'])).toString().trim();
  };
  const firstBlob = await commit('first');
  const store = new KitchenStore(join(root, 'state')); await store.open();
  const run: SourceGit = async (directory, args, authenticate) => {
    if (args[0] === 'fetch') {
      assert.equal(authenticate, true);
      assert.equal(args.at(-2), 'https://github.com/fixture/source.git');
      assert.equal(args.at(-1), '+refs/heads/main:refs/kitchen/source');
      return (await git(directory, ['-c', 'protocol.file.allow=always', ...args.slice(0, -2), repo, args.at(-1)!])).toString().trim();
    }
    return nativeSourceGit(directory, args, authenticate);
  };
  const sources = new ProjectSources(store, run); await sources.add('app', repo);
  return { root, repo, store, run, sources, firstBlob, commit, async close() { await store.close(); await rm(root, { recursive: true, force: true }); } };
}

test('changing shallow tips exclude historical objects and leases survive concurrent refresh', async () => {
  const f = await fixture();
  try {
    const first = await f.sources.sync('app');
    await f.commit('second');
    const [second, third] = await Promise.all([new ProjectSources(f.store, f.run).sync('app'), f.sources.sync('app')]);
    assert.notEqual(second.repository, first.repository);
    assert.notEqual(third.repository, second.repository);
    await assert.rejects(nativeSourceGit(second.repository, ['cat-file', '-e', f.firstBlob], false));
    assert.equal(await nativeSourceGit(first.repository, ['cat-file', 'blob', f.firstBlob], false), 'first');
    await Promise.all([second.release(), third.release()]);
    assert.equal(await nativeSourceGit(first.repository, ['rev-parse', '--verify', 'refs/kitchen/source^{commit}'], false), first.base);
    await first.release(); await first.release();
    assert.deepEqual(await readdir(join(f.store.root, 'sources')), []);
    for (let i = 0; i < 4; i++) { await f.commit(`tip-${i}`); await f.sources.snapshot('app', randomUUID()); }
    assert.deepEqual(await readdir(join(f.store.root, 'sources')), []);
  } finally { await f.close(); }
});

test('failed refresh removes its mirror without substituting stale code', async () => {
  const f = await fixture();
  try {
    await f.sources.snapshot('app', randomUUID());
    const before = (await f.sources.get('app')).lastCommit;
    const broken = new ProjectSources(f.store, async (directory, args, auth) => {
      if (args[0] === 'fetch') throw new Error('synthetic fetch failure');
      return f.run(directory, args, auth);
    });
    await assert.rejects(broken.sync('app'), /synthetic fetch failure/);
    assert.equal((await f.sources.get('app')).lastCommit, before);
    assert.deepEqual(await readdir(join(f.store.root, 'sources')), []);
    await writeFile(join(f.repo, 'too-big.bin'), Buffer.alloc(4 * 1024 * 1024 + 1));
    await git(f.repo, ['add', '.']);
    await git(f.repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '--quiet', '-m', 'oversized']);
    await assert.rejects(f.sources.sync('app'), /size limit/);
    assert.equal((await f.sources.get('app')).lastCommit, before);
    assert.deepEqual(await readdir(join(f.store.root, 'sources')), []);
  } finally { await f.close(); }
});

test('first use after restart removes owned orphans and legacy caches only', async () => {
  const f = await fixture();
  let reopened: KitchenStore | undefined;
  try {
    const orphan = await f.sources.sync('app');
    const parent = join(f.store.root, 'sources'), legacy = join(parent, 'app.git');
    await mkdir(legacy, { mode: 0o700 }); await nativeSourceGit(legacy, ['init', '--bare', '--quiet'], false);
    const unrelated = join(parent, 'keep.git'); await mkdir(unrelated, { mode: 0o700 });
    await writeFile(join(unrelated, 'keep'), 'untouched');
    const unmarked = join(parent, `app-${randomUUID()}.git`); await mkdir(unmarked, { mode: 0o700 });
    const retired = join(parent, `retired-${randomUUID()}.git`); await mkdir(retired, { mode: 0o700 });
    await writeFile(join(retired, 'kitchen-source.json'), JSON.stringify({ version: 1, projectId: 'retired' }), { mode: 0o600 });
    await f.store.close();
    reopened = new KitchenStore(f.store.root); await reopened.open();
    const current = await new ProjectSources(reopened, f.run).sync('app');
    await assert.rejects(readFile(join(orphan.repository, 'kitchen-source.json')));
    await assert.rejects(readdir(legacy));
    await assert.rejects(readdir(retired));
    assert.equal(await readFile(join(unrelated, 'keep'), 'utf8'), 'untouched');
    assert.deepEqual(await readdir(unmarked), []);
    await current.release();
  } finally { if (reopened) await reopened.close(); await f.close(); }
});
