import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { AcpHarness, remainingPercent, unknownAllowance, type HarnessEvent } from '../src/harness.js';

const fixture = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
// This local fake agent has no model/tools. Production launchers need OS isolation.
const harness = () => new AcpHarness('custom', { command: process.execPath, args: [fixture] }, undefined,
  (command, cwd) => spawn(command.command, command.args, { cwd, env: {}, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' }));

test('production ACP fails closed without a local isolation launcher', async () => {
  const blocked = new AcpHarness('codex', { command: '/must-not-launch', args: [] });
  assert.equal(blocked.executionReady, false);
  await assert.rejects(blocked.run({ prompt: 'execute outside', cwd: process.cwd(), onEvent() {} }), /Execution disabled.*OS isolation/);
});

test('ACP streams answer text without relaying reasoning or terminal escape sequences', async () => {
  const events: HarnessEvent[] = [];
  const result = await harness().run({ prompt: 'hello', cwd: process.cwd(), onEvent: event => events.push(event), timeoutMs: 3000 });
  assert.equal(result.text, 'hello kitchen');
  assert.equal(result.completed, true);
  assert.equal(events.filter(event => event.type === 'text').length, 2);
  assert.ok(!JSON.stringify(events).includes('PRIVATE_REASONING_SENTINEL'));
  assert.ok(!JSON.stringify(events).includes('31m'));
});

test('ACP permissions require a local decision and cannot become durable grants', async () => {
  const task = { prompt: 'permission', cwd: process.cwd(), onEvent: () => {}, timeoutMs: 3000 };
  assert.equal((await harness().run(task)).text, 'denied');
  assert.equal((await harness().run({ ...task, onPermission: async () => 'always' })).text, 'denied');
  assert.equal((await harness().run({ ...task, onPermission: async () => 'once' })).text, 'approved');
});

test('ACP delivers trusted project policy in the new session without host tools, MCP or parent memory environment', async () => {
  const previous=process.env.SYNTHETIC_PERSONAL_MEMORY;process.env.SYNTHETIC_PERSONAL_MEMORY='SYNTHETIC_PARENT_ONLY';
  try { assert.equal((await harness().run({prompt:'verify-project-privacy',cwd:process.cwd(),onEvent(){},timeoutMs:3000})).text,'project-policy-verified'); }
  finally { if(previous===undefined)delete process.env.SYNTHETIC_PERSONAL_MEMORY;else process.env.SYNTHETIC_PERSONAL_MEMORY=previous; }
});

test('a refusal is not task completion and an uncooperative harness has a finite timeout', async () => {
  assert.equal((await harness().run({ prompt: 'refuse', cwd: process.cwd(), onEvent: () => {}, timeoutMs: 3000 })).completed, false);
  await assert.rejects(harness().run({ prompt: 'hang', cwd: process.cwd(), onEvent: () => {}, timeoutMs: 100 }), /timed out/);
});

test('unknown quotas stay unknown and invalid utilization cannot influence scheduling', () => {
  assert.equal(remainingPercent(unknownAllowance()), null);
  assert.equal(remainingPercent({ ...unknownAllowance(), source: 'snapshot', windows: [{ label: 'weekly', usedPercent: 15, resetsAt: null, minutes: 10080 }, { label: 'five-hour', usedPercent: 80, resetsAt: null, minutes: 300 }] }), 20);
  assert.equal(remainingPercent({ ...unknownAllowance(), windows: [{ label: 'bad', usedPercent: -4, resetsAt: null, minutes: null }] }), null);
});
