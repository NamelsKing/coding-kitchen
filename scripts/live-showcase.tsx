import React from 'react';
import { fork, type ChildProcess } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { renderToString } from 'ink';
import createTestnet from '@hyperswarm/testnet';
import { Dashboard } from '../src/ui.js';
import type { DashboardView } from '../src/view.js';
import type { Navigation } from '../src/navigation.js';
import { git } from '../src/workspace.js';
import { terminalImage } from './terminal-image.js';

if (!process.argv.includes('--allow-live')) throw new Error('Use --allow-live to record real Codex activity in three local peer processes.');
const root = resolve('.local', `showcase-${randomUUID()}`); await mkdir(root, { recursive: true, mode: 0o700 });
const frames = join(root, 'frames'); await mkdir(frames, { mode: 0o700 });
const net = await createTestnet(3, { host: '127.0.0.1' });
interface Snapshot { view: DashboardView; navigation: Navigation; pid: number }
interface Cook { child: ChildProcess; call(action: string, value?: object): Promise<any>; name: string }
const cooks: Cook[] = [], scenes: { file: string; label: string; capturedAt: string; pid: number; duration: number }[] = [];
const secrets: string[] = [];
function spawnCook(name: string): Cook {
  const child = fork(fileURLToPath(new URL('./showcase-cook.ts', import.meta.url)), [], {
    cwd: process.cwd(), execArgv: ['--import', 'tsx'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let sequence = 0, stderr = '';
  child.stdout?.on('data', () => {}); child.stderr?.on('data', data => { stderr = (stderr + data).slice(-2000); });
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  child.on('message', (message: any) => {
    const request = pending.get(message.id); if (!request) return;
    clearTimeout(request.timer); pending.delete(message.id);
    message.error ? request.reject(new Error(`${name}: ${message.error}`)) : request.resolve(message.result);
  });
  child.on('exit', () => { for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error(`${name} exited unexpectedly: ${stderr}`)); } pending.clear(); });
  child.on('error', error => { for (const request of pending.values()) { clearTimeout(request.timer); request.reject(error); } pending.clear(); });
  const cook: Cook = { name, child, call: (action, value = {}) => new Promise((resolve, reject) => {
    if ('id' in value || 'action' in value) { reject(new Error('Reserved showcase RPC field')); return; }
    if (!child.connected) { reject(new Error(`${name} is not connected`)); return; }
    const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(new Error(`${name}: ${action} deadline exceeded`)); }, 25_000);
    pending.set(id, { resolve, reject, timer }); child.send({ id, action, ...value });
  }) };
  cooks.push(cook); return cook;
}
async function until(check: () => Promise<boolean>, timeout = 20_000): Promise<void> {
  const end = Date.now() + timeout;
  while (!(await check())) { if (Date.now() >= end) throw new Error('Live showcase condition timed out'); await new Promise(resolve => setTimeout(resolve, 100)); }
}
async function capture(cook: Cook, label: string, duration = 2.5): Promise<void> {
  const snapshot: Snapshot = await cook.call('snapshot');
  if (snapshot.view.fixture || snapshot.navigation.revealInvite) throw new Error('Cannot record fixture data or a revealed invite');
  const text = renderToString(<Dashboard view={snapshot.view} navigation={snapshot.navigation} columns={112} />, { columns: 112 });
  const plain = text.replace(/\x1b\[[0-9;]*m/g, '');
  const aliases = ['Mia', 'Sam', 'Leo'];
  if (!aliases.includes(snapshot.view.self) || snapshot.view.cooks.some(cook => !aliases.includes(cook.name)) || /MOCK DEMO|TEST FIXTURE|\/Users\/|\/home\//i.test(plain) || secrets.some(secret => plain.includes(secret))) throw new Error('Unexpected identity, personal path or invite secret appeared in the capture');
  const file = `${String(scenes.length).padStart(2, '0')}.png`;
  await writeFile(join(frames, file), terminalImage(text, 112, 44));
  await writeFile(join(frames, file.replace('.png', '.txt')), text, { mode: 0o600 });
  await writeFile(join(frames, file.replace('.png', '.view.json')), JSON.stringify({ ...snapshot, view: { ...snapshot.view, inviteCode: '' } }), { mode: 0o600 });
  scenes.push({ file, label, capturedAt: new Date().toISOString(), pid: snapshot.pid, duration });
  await writeFile(join(root, 'capture-progress.json'), JSON.stringify(scenes, null, 2), { mode: 0o600 });
  console.log(`Captured ${scenes.length}: ${cook.name} — ${label}`);
}
async function selectCook(cook: Cook, name: string): Promise<void> {
  await cook.call('key', { key: { name: 'escape' } });
  let snapshot: Snapshot = await cook.call('snapshot');
  while (snapshot.navigation.panel !== 'cooks') snapshot = await cook.call('key', { key: { name: 'tab' } });
  const target = snapshot.view.cooks.findIndex(row => row.name === name); if (target < 0) throw new Error('Cook is not visible');
  while (snapshot.navigation.rows.cooks !== target) snapshot = await cook.call('key', { key: { name: snapshot.navigation.rows.cooks < target ? 'down' : 'up' } });
}
let success = false;
try {
  const mia = spawnCook('Mia');
  const m = await mia.call('init', { name: 'Mia', root: join(root, 'mia'), bootstrap: net.bootstrap }); secrets.push(m.invite);
  await mia.call('key', { key: { name: 'i' } }); await capture(mia, 'Create and share a private invite');
  const sam = spawnCook('Sam'), leo = spawnCook('Leo');
  const [s, l] = await Promise.all([sam.call('init', { name: 'Sam', root: join(root, 'sam'), bootstrap: net.bootstrap, invite: m.invite }), leo.call('init', { name: 'Leo', root: join(root, 'leo'), bootstrap: net.bootstrap, invite: m.invite })]);
  if (new Set([m.pid, s.pid, l.pid]).size !== 3 || new Set([m.key, s.key, l.key]).size !== 3) throw new Error('Showcase requires three independent peer processes and identities');
  await until(async () => (await mia.call('snapshot')).view.cooks.filter((row: any) => row.pending).length === 2);
  await selectCook(mia, 'Sam'); await capture(mia, 'Sam and Leo request admission');
  await mia.call('key', { key: { name: 'a' } }); await selectCook(mia, 'Leo'); await mia.call('key', { key: { name: 'a' } });
  await until(async () => (await Promise.all(cooks.map(cook => cook.call('snapshot')))).every(snapshot => snapshot.view.cooks.filter((row: any) => !row.pending).length === 3));
  await capture(mia, 'Three approved cooks');
  await leo.call('key', { key: { name: 's' } }); await leo.call('key', { key: { name: 'down' } }); await leo.call('key', { key: { name: 'enter' } });
  if (!(await leo.call('snapshot')).view.auto) throw new Error('Configuration did not enable automatic pickup');
  await capture(leo, 'Configure automatic pickup');
  const source = join(root, 'recipe-scaler'); await mkdir(source);
  await git(source, ['init', '--quiet', '--initial-branch=main']);
  await writeFile(join(source, 'portions.ts'), 'export function scalePortions(quantity: number, servings: number): number { return quantity + servings; }\n');
  await git(source, ['add', '.']); await git(source, ['-c', 'user.name=Kitchen Fixture', '-c', 'user.email=fixture@localhost', 'commit', '--quiet', '-m', 'Synthetic recipe scaler']);
  await mia.call('command', { text: `/repo ${source}` }); await mia.call('command', { text: '/title Fix recipe portions' });
  await mia.call('command', { text: `/to ${s.key}` });
  const question = 'Fix scalePortions in portions.ts to multiply quantity by servings instead of adding them. Change only this file. Do not run commands or access the network. Reply in one short sentence without absolute paths.';
  const submitted = await mia.call('command', { text: question });
  const taskId = submitted.selected;
  let snapshot: Snapshot = await mia.call('snapshot');
  const task = snapshot.view.recipes.find(r => r.id === taskId)!;
  if (task.counterparty !== 'Sam') throw new Error('Explicit cook selection did not assign Sam');
  await until(async () => (await sam.call('snapshot')).view.recipes.some((r: any) => r.id === taskId && r.state === 'offered'));
  await sam.call('key', { key: { name: 'tab' } }); await capture(sam, 'Incoming code task from Mia', 3);
  await sam.call('key', { key: { name: 'a' } }); await capture(sam, 'Codex works in Sam’s local workspace');
  await mia.call('command', { text: '/question' }); await mia.call('command', { text: '/title Boundary-case ideas' });
  await mia.call('command', { text: `/to ${l.key}` });
  const second = await mia.call('command', { text: 'Suggest three boundary cases for testing a function that multiplies ingredient quantity by servings. Return three short bullet points. Do not read files, call tools or run commands.' });
  await capture(mia, 'Two tasks delegated to real Codex');
  await until(async () => {
    const state: Snapshot = await mia.call('snapshot');
    const tasks = state.view.recipes.filter(r => [taskId, second.selected].includes(r.id));
    if (tasks.some(r => ['failed', 'interrupted'].includes(r.state))) throw new Error(`Real task failed: ${tasks.map(r => r.note).join('; ')}`);
    return tasks.length === 2 && tasks.every(r => r.state === 'done');
  }, 150_000);
  const result = await mia.call('result', { taskId });
  if (!result.completed || result.files.length !== 1 || result.files[0] !== 'portions.ts') throw new Error('Unexpected returned code');
  const untouched = (await readFile(join(source, 'portions.ts'), 'utf8')).includes('quantity + servings');
  await mia.call('command', { text: `/show ${taskId}` }); await capture(mia, 'Verified code returned for local review', 4);
  await mia.call('command', { text: `/apply ${taskId} yes` });
  const code = await import(join(source, 'portions.ts')) as { scalePortions(a: number, b: number): number };
  const verified = untouched && code.scalePortions(50, 3) === 150 && code.scalePortions(50, 0) === 0;
  if (!verified) throw new Error('Returned source failed the local semantic checks');
  const evidence = { passed: true, localDemonstration: true, realHarness: 'codex', peerCount: 3, processIds: [m.pid, s.pid, l.pid],
    aliases: ['Mia', 'Sam', 'Leo'], independentIdentities: true, sharedLocalAccount: true, sourceUntouchedBeforeApply: untouched,
    codeChecks: [150, 0], returnedFiles: result.files, scenes, capturedAt: new Date().toISOString() };
  await writeFile(join(root, 'verified-showcase.json'), JSON.stringify(evidence, null, 2), { mode: 0o600 });
  await writeFile(join(root, 'frames.ffconcat'), `ffconcat version 1.0\n${scenes.map(scene => `file 'frames/${scene.file}'\nduration ${scene.duration}\n`).join('')}file 'frames/${scenes.at(-1)!.file}'\n`);
  console.log(JSON.stringify({ passed: true, root, frames: scenes.length, checks: evidence.codeChecks })); success = true;
} finally {
  await Promise.allSettled(cooks.map(async cook => { await cook.call('stop'); cook.child.disconnect(); }));
  for (const cook of cooks) { if (cook.child.exitCode === null) cook.child.kill('SIGTERM'); }
  await net.destroy();
  if (!success) process.exitCode = 1;
}
