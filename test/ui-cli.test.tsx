import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToString } from 'ink';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Dashboard, PermissionGate } from '../src/ui.js';
import { dashboardFixture } from './support/dashboard.js';
import { uniqueId } from '../src/commands.js';
const execute = promisify(execFile);
test('CLI help describes the P2P product and retired demo commands cannot create state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kitchen-cli-help-'));
  try {
    const cli = ['--import', 'tsx', 'src/cli.tsx'];
    const help = (await execute(process.execPath, [...cli, '--help'])).stdout;
    assert.match(help, /No kitchen server is required/);
    assert.ok(!help.includes('Mock dashboard')); assert.ok(!help.includes('cloud-preferred'));
    const state = join(root, 'not-created');
    await assert.rejects(execute(process.execPath, [...cli, 'demo', '--state', state]), /Unknown command/);
    await assert.rejects(access(state));
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('real dashboard renders both cooking and review states, with no provider/network access', () => {
  const cooking = renderToString(<Dashboard view={dashboardFixture()} columns={108} />, { columns: 108 });
  const served = renderToString(<Dashboard view={dashboardFixture(true)} columns={108} />, { columns: 108 });
  for (const word of ['CODING KITCHEN', 'COOKS', 'OUTGOING', 'INCOMING', 'manual pickup', 'TEST FIXTURE']) assert.ok(cooking.includes(word));
  assert.ok(cooking.includes('working')); assert.ok(served.includes('Your checkout is untouched'));
  assert.ok(served.includes('/apply')); assert.notEqual(cooking, served);
  const narrow = renderToString(<Dashboard view={dashboardFixture()} columns={76} />, { columns: 76 });
  assert.ok(narrow.includes('COOKS'));
});
test('UI permission can select only a local one-time decision', async () => {
  const gate = new PermissionGate();
  const answer = gate.ask({ sessionId: 'test', toolCall: { toolCallId: 'tool', title: 'Write test file', status: 'pending' },
    options: [{ optionId: 'once', name: 'Once', kind: 'allow_once' }, { optionId: 'always', name: 'Always', kind: 'allow_always' }] });
  gate.resolve(true); assert.equal(await answer, 'once'); assert.equal(gate.current, null);
  assert.throws(() => uniqueId('abcd', ['abcd1', 'abcd2']), /ambiguous/);
});
test('CLI creates one kitchen, persists its identity and reads status without a model or network', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kitchen-cli-'));
  try {
    const cli = ['--import', 'tsx', 'src/cli.tsx'];
    const created = await execute(process.execPath, [...cli, 'create', 'Test Kitchen', '--name', 'Alex', '--state', root]);
    assert.ok(created.stdout.includes('CK1.')); assert.ok(created.stdout.includes('Created'));
    const status = JSON.parse((await execute(process.execPath, [...cli, 'status', '--state', root])).stdout);
    assert.equal(status.cook, 'Alex'); assert.equal(status.auto, false); assert.equal(status.harness, 'codex');
    await assert.rejects(execute(process.execPath, [...cli, 'create', 'Other', '--name', 'Alex', '--state', root]), /already has a kitchen/);
    const invite = (await execute(process.execPath, [...cli, 'invite', '--state', root])).stdout.trim(); assert.ok(invite.startsWith('CK1.'));
    assert.equal(JSON.parse((await execute(process.execPath, [...cli, 'status', '--state', root])).stdout).key, status.key);
  } finally { await rm(root, { recursive: true, force: true }); }
});
