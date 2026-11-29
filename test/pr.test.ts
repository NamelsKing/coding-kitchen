import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, copyFile, chmod, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execute = promisify(execFile);
test('explicit PR creation passes literal arguments and refuses unrelated changes before committing', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kitchen-pr-')));
  try {
    for (const binary of ['git', 'gh']) { await copyFile('test/fixtures/git-mock.mjs', join(root, binary)); await chmod(join(root, binary), 0o755); }
    const log = join(root, 'arguments.jsonl'), sentinel = join(root, 'MUST_NOT_EXIST');
    const options = { branch: 'kitchen/test', title: `literal $(touch ${sentinel})`, bodyFile: join(root, 'body.md'), paths: ['safe.txt'], expectedBase: 'a'.repeat(40) };
    await writeFile(options.bodyFile, 'Reviewed changes');
    const source = `import {createPullRequest} from './src/workspace.ts'; console.log(await createPullRequest(${JSON.stringify(root)},${JSON.stringify(options)}));`;
    const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, KITCHEN_ARG_LOG: log };
    const result = await execute(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], { env });
    assert.ok(result.stdout.includes('/pull/1')); await assert.rejects(readFile(sentinel));
    const entries = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.ok(entries.some(entry => entry.args.includes(options.title))); assert.ok(entries.some(entry => entry.args.includes('--body-file')));
    const bad = source.replace('"safe.txt"', '"other.txt"'); await assert.rejects(execute(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', bad], { env }), /Unrelated/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
