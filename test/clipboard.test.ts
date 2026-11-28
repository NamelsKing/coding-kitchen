import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readText } from '../src/clipboard.js';

test('clipboard reader preserves text and bounds helper failures and oversized output without reading the real clipboard', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kitchen-clipboard-')), priorPath = process.env.PATH;
  const helper = join(root, process.platform === 'darwin' ? 'pbpaste' : 'wl-paste');
  const fixture = async (code: string): Promise<void> => { await writeFile(helper, `#!${process.execPath}\n${code}\n`, { mode: 0o700 }); };
  try {
    process.env.PATH = root;
    await assert.rejects(readText(), /No clipboard helper/);
    await fixture('process.stdout.write("first\\n🍳\\tlast\\n");');
    assert.equal(await readText(), 'first\n🍳\tlast\n');
    await fixture('process.stdout.write("x".repeat(140000));');
    await assert.rejects(readText(), /128 KiB/);
    await fixture('process.stderr.write("untrusted helper output"); process.exit(2);');
    await assert.rejects(readText(), error => error instanceof Error && error.message.includes('Clipboard paste failed') && !error.message.includes('untrusted'));
  } finally {
    if (priorPath === undefined) delete process.env.PATH; else process.env.PATH = priorPath;
    await rm(root, { recursive: true, force: true });
  }
});
