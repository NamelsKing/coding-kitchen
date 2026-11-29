import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { git, preparePullRequest } from '../src/workspace.js';

test('PR preparation does not activate configured filters and commits the exact file bytes', async () => {
  const scratch = join(tmpdir(), 'codex-scratch', 'coding-kitchen'); await mkdir(scratch, { recursive: true });
  const root = await realpath(await mkdtemp(join(scratch, 'pr-filter-')));
  try {
    const repo = join(root, 'repo'); await mkdir(repo); await git(repo, ['init', '--quiet']);
    await git(repo, ['config', 'user.name', 'Fixture']); await git(repo, ['config', 'user.email', 'fixture@localhost']);
    await writeFile(join(repo, 'data.txt'), 'base\n'); await git(repo, ['add', '.']); await git(repo, ['commit', '--quiet', '-m', 'base']);
    const base = (await git(repo, ['rev-parse', 'HEAD'])).toString().trim();
    const sentinel = join(root, 'filter-ran'), script = join(root, 'filter.cjs');
    await writeFile(script, `require('fs').writeFileSync(${JSON.stringify(sentinel)},'ran');process.exit(87);`);
    const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
    await git(repo, ['config', 'filter.fixture.clean', `${quote(process.execPath)} ${quote(script)}`]);
    await git(repo, ['config', 'filter.fixture.smudge', `${quote(process.execPath)} ${quote(script)}`]);
    await git(repo, ['config', 'filter.fixture.required', 'true']);
    await writeFile(join(repo, '.gitattributes'), '* filter=fixture text eol=lf\n');
    const bytes = Buffer.from('changed\r\n'); await writeFile(join(repo, 'data.txt'), bytes);
    await preparePullRequest(repo, { branch: 'kitchen/fixture', title: 'Exact files', paths: ['data.txt', '.gitattributes'], expectedBase: base });
    await assert.rejects(readFile(sentinel));
    assert.deepEqual(await git(repo, ['show', 'HEAD:data.txt']), bytes);
    assert.equal((await git(repo, ['branch', '--show-current'])).toString().trim(), 'kitchen/fixture');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('PR preparation preserves unrelated staged content and includes explicitly selected ignored additions', async () => {
  const scratch = join(tmpdir(), 'codex-scratch', 'coding-kitchen'); await mkdir(scratch, { recursive: true });
  const root = await realpath(await mkdtemp(join(scratch, 'pr-index-')));
  try {
    await git(root, ['init', '--quiet']); await git(root, ['config', 'user.name', 'Fixture']); await git(root, ['config', 'user.email', 'fixture@localhost']);
    await writeFile(join(root, '.gitignore'), 'generated.txt\n'); await writeFile(join(root, 'other.txt'), 'base\n');
    await git(root, ['add', '.']); await git(root, ['commit', '--quiet', '-m', 'base']);
    const base = (await git(root, ['rev-parse', 'HEAD'])).toString().trim();
    await writeFile(join(root, 'other.txt'), 'unrelated staged edit\n'); await git(root, ['add', 'other.txt']); await writeFile(join(root, 'other.txt'), 'base\n');
    await writeFile(join(root, 'selected.txt'), 'wanted\n');
    await assert.rejects(preparePullRequest(root, { branch: 'kitchen/reject', title: 'Rejected', paths: ['selected.txt'], expectedBase: base }), /Unrelated changes/);
    assert.equal((await git(root, ['show', ':other.txt'])).toString(), 'unrelated staged edit\n');
    assert.equal((await git(root, ['rev-parse', 'HEAD'])).toString().trim(), base);
    await git(root, ['reset', '--hard', '--quiet', 'HEAD']); await rm(join(root, 'selected.txt'));
    await git(root, ['config', 'diff.renames', 'true']); await git(root, ['mv', 'other.txt', 'selected.txt']);
    await assert.rejects(preparePullRequest(root, { branch: 'kitchen/reject-rename', title: 'Rejected', paths: ['selected.txt'], expectedBase: base }), /Unrelated changes/);
    assert.equal((await git(root, ['rev-parse', 'HEAD'])).toString().trim(), base);
    assert.deepEqual((await git(root, ['diff', '--cached', '--no-renames', '--name-only', 'HEAD'])).toString().trim().split('\n').sort(), ['other.txt', 'selected.txt']);
    await git(root, ['reset', '--hard', '--quiet', 'HEAD']);
    await writeFile(join(root, 'generated.txt'), 'explicitly selected\n');
    await preparePullRequest(root, { branch: 'kitchen/ignored', title: 'Selected files', paths: ['generated.txt'], expectedBase: base });
    assert.equal((await git(root, ['show', 'HEAD:generated.txt'])).toString(), 'explicitly selected\n');
    assert.equal((await git(root, ['show', 'HEAD:other.txt'])).toString(), 'base\n');
  } finally { await rm(root, { recursive: true, force: true }); }
});
