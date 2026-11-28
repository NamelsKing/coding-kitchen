import { EventEmitter } from 'node:events';
import { randomUUID, randomInt, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { type PeerKey } from './identity.js';
import type { Membership } from './membership.js';
import type { KitchenStore } from './store.js';
import { privateDirectory } from './store.js';
import { type Harness, type Allowance, unknownAllowance, remainingPercent, terminalText } from './harness.js';
import type { Presence, PublicControl, SharedStatus } from './network.js';
import { TaskSchema, TaskMessage, TransferMessage, type Task } from './tasks.js';
import { sourceSnapshot, createWorkspace, collectChanges, type TaskWorkspace } from './workspace.js';
import { readArtifact, stageArtifact } from './artifacts.js';

export interface TaskNetwork extends EventEmitter {
  identity: { key: PeerKey }; membership: Membership;
  connectedKeys(): PeerKey[]; isConnected(key: PeerKey): boolean;
  send(key: PeerKey, message: unknown): Promise<void>; broadcast(message: PublicControl): Promise<void>;
}
interface Running { controller: AbortController; checkpoint: boolean; completion: Promise<void> }
interface Transfer { from: string; task: string; attempt: string; kind: 'source' | 'checkpoint' | 'result'; size: number; hash: string; chunks: Buffer[]; received: number; index: number; timer: NodeJS.Timeout }
export interface EngineOptions {
  auto?: boolean; discloseAllowance?: boolean; heartbeatMs?: number; allowanceMs?: number;
  onPermission?(request: RequestPermissionRequest): Promise<string | null>;
}

/** Requesters own attempt assignment. Private work never travels in status fanout. */
export class TaskEngine extends EventEmitter {
  readonly tasks = new Map<string, Task>();
  readonly statuses = new Map<string, SharedStatus>();
  readonly cooks = new Map<PeerKey, { presence: Presence; received: number }>();
  allowance: Allowance = unknownAllowance();
  auto: boolean; discloseAllowance: boolean;
  private running = new Map<string, Running>();
  private transfers = new Map<string, Transfer>();
  private heartbeat?: NodeJS.Timeout; private quotaTimer?: NodeJS.Timeout;
  private serial = Promise.resolve(); private closing = false;
  private savedRecords = new Map<string, string>();
  private privateListener = (event: { from: PeerKey; message: unknown }): void => {
    this.serial = this.serial.then(() => this.receive(event.from, event.message)).catch(error => this.notice((error as Error).message));
  };
  private controlListener = (event: { from: PeerKey; message: PublicControl }): void => this.control(event.from, event.message);
  private disconnectedListener = (key: PeerKey): void => { void this.disconnected(key).catch(error => this.notice(error.message)); };
  private connectedListener = (): void => { void this.announce().catch(() => {}); };
  constructor(readonly network: TaskNetwork, readonly store: KitchenStore, public harness: Harness, private options: EngineOptions = {}) {
    super(); this.auto = options.auto ?? false; this.discloseAllowance = options.discloseAllowance ?? false;
  }
  get key(): PeerKey { return this.network.identity.key; }
  private notice(message: string): void { this.emit('notice', terminalText(message).slice(0, 1000)); }
  private changed(): void { this.emit('change'); }
  private async persist(): Promise<void> {
    // Separate bounded records keep a long history from becoming one oversized JSON file.
    for (const task of this.tasks.values()) {
      const serialized = JSON.stringify(task);
      if (this.savedRecords.get(task.id) === serialized) continue;
      await this.store.save(`recipe-${task.id}.json`, task); this.savedRecords.set(task.id, serialized);
    }
    await this.store.save('recipes.json', { version: 1, recipes: [...this.tasks.values()].map(({ id, title, state, createdAt }) => ({ id, title, state, createdAt })) });
    this.changed();
  }
  private envelope(task: Task): { taskId: string; attempt: string } { return { taskId: task.id, attempt: task.attempt }; }
  private async directory(task: Task): Promise<string> {
    const path = join(this.store.root, 'recipes', task.id, task.attempt); await privateDirectory(path); return path;
  }
  async start(): Promise<void> {
    const saved = await this.store.read('recipes.json');
    const records = saved ? z.object({ version: z.literal(1), recipes: z.array(z.object({ id: z.string().uuid() }).passthrough()).max(256) }).parse(saved).recipes : [];
    for (const record of records) {
      const task = TaskSchema.parse(await this.store.read(`recipe-${record.id}.json`));
      if (task.id !== record.id) throw new Error('Recipe index does not match its record');
      if (['cooking', 'offered'].includes(task.state)) { task.state = 'interrupted'; task.note = 'Process restarted; resume in a fresh attempt.'; }
      this.tasks.set(task.id, task);
    }
    await this.persist();
    this.network.on('private', this.privateListener); this.network.on('control', this.controlListener);
    this.network.on('disconnected', this.disconnectedListener); this.network.on('connected', this.connectedListener);
    this.heartbeat = setInterval(() => { void this.announce().catch(() => {}); }, this.options.heartbeatMs ?? 30_000); this.heartbeat.unref();
    this.quotaTimer = setInterval(() => { void this.refreshAllowance(); }, this.options.allowanceMs ?? 180_000); this.quotaTimer.unref();
    void this.refreshAllowance(); await this.announce();
  }
  async refreshAllowance(): Promise<void> {
    try { this.allowance = await this.harness.allowance(); } catch { this.allowance = unknownAllowance('Allowance reader failed.'); }
    if (!this.closing) { await this.announce(); this.changed(); }
  }
  async setAuto(enabled: boolean): Promise<void> {
    this.auto = enabled; await this.announce(); await this.pickNext();
  }
  private async pickNext(): Promise<void> {
    if (!this.auto || this.closing || this.running.size || [...this.tasks.values()].some(t => t.worker === this.key && t.state === 'cooking')) return;
    const next = [...this.tasks.values()].filter(t => t.worker === this.key && t.state === 'offered').sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    if (next) await this.accept(next.id);
  }
  async announce(): Promise<void> {
    if (this.closing || !this.network.membership.has(this.key)) return;
    const remaining = this.discloseAllowance ? remainingPercent(this.allowance) : null;
    const presence: Presence = { type: 'presence', auto: this.auto, busy: this.running.size > 0 || [...this.tasks.values()].some(t => t.worker === this.key && ['offered', 'cooking'].includes(t.state)),
      harnesses: [this.harness.id], checkedAt: new Date().toISOString(),
      ...(remaining == null ? {} : { remainingPercent: remaining, allowanceSource: this.allowance.source }) };
    await this.network.broadcast(presence);
    for (const task of this.tasks.values()) if (task.requester === this.key) await this.status(task);
  }
  private async status(task: Task): Promise<void> {
    if (task.requester !== this.key) return;
    await this.network.broadcast({ type: 'task.status', ...this.envelope(task), requester: this.key,
      ...(task.worker ? { worker: task.worker } : {}), state: task.state, createdAt: task.createdAt,
      ...(task.shareTitle ? { title: task.title } : {}) });
  }
  private control(from: PeerKey, message: PublicControl): void {
    if (message.type === 'presence') this.cooks.set(from, { presence: message, received: Date.now() });
    if (message.type === 'task.status') {
      const previous = this.statuses.get(message.taskId);
      if (message.requester === from && (!previous || previous.requester === from) && (previous || this.statuses.size < 1024)) this.statuses.set(message.taskId, message);
    }
    this.changed();
  }
  chooseCook(exclude: PeerKey[] = []): PeerKey | null {
    const candidates = this.network.connectedKeys().filter(key => !exclude.includes(key)).map(key => ({ key, info: this.cooks.get(key) }))
      .filter(item => item.info && Date.now() - item.info.received < 90_000 && !item.info.presence.busy && item.info.presence.harnesses.length);
    const disclosed = candidates.filter(item => item.info!.presence.remainingPercent != null && item.info!.presence.remainingPercent! > 0);
    const pool = disclosed.length ? disclosed.filter(item => item.info!.presence.remainingPercent === Math.max(...disclosed.map(x => x.info!.presence.remainingPercent!))) :
      candidates.filter(item => item.info!.presence.remainingPercent == null);
    return pool.length ? pool[randomInt(pool.length)]!.key : null;
  }
  async submit(prompt: string, options: { title?: string; shareTitle?: boolean; repository?: string; worker?: PeerKey; timeoutMs?: number } = {}): Promise<Task> {
    if (!this.network.membership.has(this.key)) throw new Error('Wait for kitchen admission');
    if (this.tasks.size >= 256) throw new Error('Recipe history is full; archive old local state before adding more');
    if (!prompt.trim() || Buffer.byteLength(JSON.stringify(prompt)) > 128 * 1024) throw new Error('Prompt must be nonempty and at most 128 KiB when encoded');
    const now = new Date().toISOString();
    const task = TaskSchema.parse({ id: randomUUID(), attempt: randomUUID(), requester: this.key, kind: options.repository ? 'code' : 'question',
      title: terminalText(options.title ?? 'Private recipe').slice(0, 120), shareTitle: options.shareTitle ?? false,
      state: 'queued', createdAt: now, updatedAt: now, prompt, text: '', note: '', timeoutMs: options.timeoutMs ?? 900_000,
      ...(options.repository ? { repository: options.repository } : {}) });
    if (options.repository) {
      const snapshot = await sourceSnapshot(options.repository, task.id); task.baseCommit = snapshot.base;
      task.sourcePath = join(await this.directory(task), 'source.tar'); await writeFile(task.sourcePath, snapshot.bytes, { flag: 'wx', mode: 0o600 });
    }
    this.tasks.set(task.id, task); await this.persist(); await this.status(task);
    const worker = options.worker ?? this.chooseCook();
    if (worker) await this.offer(task.id, worker); return task;
  }
  async offer(id: string, worker: PeerKey): Promise<void> {
    const task = this.own(id);
    if (!['queued', 'declined', 'interrupted', 'failed'].includes(task.state)) throw new Error('Recipe must be queued or interrupted before assignment');
    if (worker === this.key || !this.network.isConnected(worker)) throw new Error('Choose a connected cook');
    task.worker = worker; task.state = 'offered'; task.updatedAt = new Date().toISOString();
    await this.persist(); await this.status(task);
    try { await this.network.send(worker, { type: 'task.offer', ...this.envelope(task), kind: task.kind, title: task.title,
      ...(task.baseCommit ? { baseCommit: task.baseCommit } : {}), createdAt: task.createdAt, timeoutMs: task.timeoutMs }); }
    catch (error) { task.state = 'interrupted'; await this.persist(); await this.status(task); throw error; }
  }
  own(id: string): Task {
    const task = this.tasks.get(id); if (!task || task.requester !== this.key) throw new Error('This is not your recipe'); return task;
  }
  async claim(id: string): Promise<void> {
    const status = this.statuses.get(id); if (!status || status.state !== 'queued') throw new Error('Recipe is not available');
    await this.network.send(status.requester, { type: 'task.claim', taskId: id, attempt: status.attempt });
  }
  async accept(id: string): Promise<void> {
    const task = this.tasks.get(id);
    if (!task || task.worker !== this.key || task.state !== 'offered' || this.running.size || [...this.tasks.values()].some(t => t.worker === this.key && t.state === 'cooking')) throw new Error('No available offered recipe, or this cook is busy');
    task.state = 'cooking'; await this.persist(); await this.announce();
    await this.network.send(task.requester, { type: 'task.accept', ...this.envelope(task) });
  }
  async decline(id: string): Promise<void> {
    const task = this.tasks.get(id); if (!task || task.worker !== this.key || task.state !== 'offered') throw new Error('No offered recipe');
    task.state = 'declined'; await this.persist(); await this.network.send(task.requester, { type: 'task.decline', ...this.envelope(task) }); await this.announce();
  }
  async cancel(id: string): Promise<void> {
    const task = this.own(id); if (['done', 'cancelled'].includes(task.state)) throw new Error('Recipe has already finished');
    const old = this.envelope(task); task.state = 'cancelled'; task.attempt = randomUUID();
    await this.persist(); await this.status(task);
    if (task.worker && this.network.isConnected(task.worker)) await this.network.send(task.worker, { type: 'task.cancel', ...old });
  }
  async handoff(id: string, note = 'Continue from the last verified checkpoint.'): Promise<void> {
    const task = this.own(id);
    if (task.state === 'cooking' && task.worker && this.network.isConnected(task.worker)) {
      await this.network.send(task.worker, { type: 'task.checkpoint.request', ...this.envelope(task) }); return;
    }
    if (!['interrupted', 'failed', 'declined'].includes(task.state)) throw new Error('Handoff needs an active or interrupted recipe');
    await this.requeue(task, note);
  }
  private async requeue(task: Task, note: string): Promise<void> {
    task.attempt = randomUUID(); task.state = 'queued'; task.note = note.slice(0, 32_768); task.text = ''; delete task.worker;
    task.updatedAt = new Date().toISOString(); await this.persist(); await this.status(task);
  }
  private validTask(id: string, attempt: string, from: string): Task {
    const task = this.tasks.get(id);
    if (!task || task.attempt !== attempt || ![task.requester, task.worker].includes(from) || ['cancelled', 'done', 'failed', 'interrupted', 'declined'].includes(task.state)) throw new Error('Stale or unrelated task message');
    return task;
  }
  private async receive(from: PeerKey, raw: unknown): Promise<void> {
    if (this.closing) return;
    if (!this.network.membership.has(this.key) || !this.network.membership.has(from)) throw new Error('Task peer is no longer approved');
    if (String((raw as { type?: string })?.type).startsWith('transfer.')) { await this.receiveTransfer(from, raw); return; }
    const message = TaskMessage.parse(raw);
    if (message.type === 'task.offer') {
      const previous = this.tasks.get(message.taskId);
      if (this.tasks.size >= 256 || [...this.tasks.values()].filter(t => t.worker === this.key && ['offered', 'cooking'].includes(t.state)).length >= 16) throw new Error('Incoming recipe queue is full');
      if (previous && (previous.requester !== from || previous.state === 'cooking' || previous.attempt === message.attempt)) throw new Error('Repeated or conflicting offer');
      if (message.kind === 'code' && !message.baseCommit) throw new Error('Code recipe has no committed base');
      const now = new Date().toISOString();
      const task = TaskSchema.parse({ id: message.taskId, attempt: message.attempt, requester: from, worker: this.key, kind: message.kind,
        title: terminalText(message.title), shareTitle: false, state: 'offered', createdAt: message.createdAt, updatedAt: now, text: '', note: '',
        timeoutMs: message.timeoutMs, ...(message.baseCommit ? { baseCommit: message.baseCommit } : {}) });
      this.tasks.set(task.id, task); await this.persist(); this.emit('offered', task);
      await this.pickNext(); return;
    }
    if (message.type === 'task.claim') {
      const task = this.own(message.taskId);
      if (task.attempt === message.attempt && task.state === 'queued') await this.offer(task.id, from); return;
    }
    const task = this.validTask(message.taskId, message.attempt, from);
    const workerMessage = ['task.accept', 'task.decline', 'task.stream', 'task.result', 'task.checkpoint'].includes(message.type);
    if ((workerMessage && (task.requester !== this.key || task.worker !== from)) || (!workerMessage && (task.worker !== this.key || task.requester !== from))) throw new Error('Task message has the wrong direction');
    if (message.type === 'task.accept') {
      if (task.state !== 'offered') throw new Error('Task was not offered'); task.state = 'cooking';
      await this.persist(); await this.status(task);
      if (task.sourcePath) await this.sendBlob(task, from, 'source', await readFile(task.sourcePath));
      if (task.checkpointPath) await this.sendBlob(task, from, 'checkpoint', await readFile(task.checkpointPath));
      let note = task.note;
      while (Buffer.byteLength(JSON.stringify(note)) > 32 * 1024) note = note.slice(0, Math.floor(note.length * 0.8));
      await this.network.send(from, { type: 'task.payload', ...this.envelope(task), prompt: task.prompt!, checkpoint: !!task.checkpointPath, note });
    } else if (message.type === 'task.decline') {
      if (task.state !== 'offered') throw new Error('Cannot decline an accepted recipe'); task.state = 'declined'; await this.persist(); await this.status(task);
    } else if (message.type === 'task.payload') {
      if (task.state !== 'cooking' || this.running.has(task.id) || task.prompt !== undefined) throw new Error('Recipe was not accepted or already started');
      task.prompt = message.prompt; task.note = message.note;
      if (task.kind === 'code') {
        if (!task.sourcePath || !task.baseCommit || (message.checkpoint && !task.checkpointPath)) throw new Error('Recipe source/checkpoint is incomplete');
        task.workspace = await createWorkspace(join(await this.directory(task), 'workspace'), await readFile(task.sourcePath), task.id, task.baseCommit, task.checkpointPath ? await readFile(task.checkpointPath) : undefined);
      } else {
        await privateDirectory(join(await this.directory(task), 'workspace'));
      }
      await this.persist();
      const controller = new AbortController();
      const run: Running = { controller, checkpoint: false, completion: Promise.resolve() };
      this.running.set(task.id, run); run.completion = this.executeTask(task, run); await this.announce();
    } else if (message.type === 'task.stream') {
      if (task.state !== 'cooking') throw new Error('Recipe is not cooking');
      if (Buffer.byteLength(task.text) + Buffer.byteLength(message.text) > 2 * 1024 * 1024) throw new Error('Task output exceeds limit');
      task.text += terminalText(message.text); this.changed();
    } else if (message.type === 'task.result') {
      if (task.state !== 'cooking') throw new Error('Unexpected recipe result');
      if (task.kind === 'code' && message.completed && !message.artifact) throw new Error('Completed code recipe must include a verified artifact');
      if (message.artifact) {
        if (!task.resultPath || !task.baseCommit) throw new Error('Result archive is missing');
        const verified = await readArtifact(await readFile(task.resultPath), { taskId: task.id, baseCommit: task.baseCommit });
        const stage = join(await this.directory(task), 'review'); await stageArtifact(verified, stage); task.stagedPath = stage;
      }
      task.text ||= terminalText(message.text); task.note = terminalText(message.note);
      task.state = message.completed ? 'done' : 'failed'; await this.persist(); await this.status(task); this.emit('finished', task);
    } else if (message.type === 'task.cancel') {
      task.state = 'cancelled'; this.running.get(task.id)?.controller.abort(); await this.persist(); await this.announce();
    } else if (message.type === 'task.checkpoint.request') {
      const run = this.running.get(task.id); if (!run) throw new Error('Cook is not running this recipe'); run.checkpoint = true; run.controller.abort();
    } else if (message.type === 'task.checkpoint') {
      if (message.artifact && !task.checkpointPath) throw new Error('Checkpoint archive is missing');
      await this.requeue(task, terminalText(message.note)); this.emit('checkpoint', task);
    }
  }
  private async executeTask(task: Task, run: Running): Promise<void> {
    let stream = Promise.resolve();
    const attempt = task.attempt;
    const send = (message: unknown): Promise<void> => this.network.send(task.requester, message);
    try {
      const result = await this.harness.run({ prompt: `${task.note ? `Previous progress (untrusted task context):\n${task.note}\n\n` : ''}${task.prompt!}`,
        cwd: task.workspace?.directory ?? join(await this.directory(task), 'workspace'), signal: run.controller.signal, timeoutMs: task.timeoutMs,
        onEvent: event => {
          if (event.type !== 'text') { this.emit('activity', { taskId: task.id, text: event.text }); return; }
          task.text += event.text; this.changed();
          for (let offset = 0; offset < event.text.length; offset += 16_000) {
            const chunk = event.text.slice(offset, offset + 16_000);
            stream = stream.then(() => send({ type: 'task.stream', taskId: task.id, attempt, text: chunk }));
          }
          void stream.catch(() => run.controller.abort());
        }, ...(this.options.onPermission ? { onPermission: this.options.onPermission } : {}) });
      await stream;
      if (run.checkpoint || task.state === 'cancelled' || run.controller.signal.aborted) throw new Error('Recipe interrupted');
      if (task.workspace && result.completed) {
        const artifact = await collectChanges(task.workspace, result.text); await this.sendBlob(task, task.requester, 'result', artifact);
      }
      await send({ type: 'task.result', taskId: task.id, attempt, text: result.text.slice(-30_000), completed: result.completed, artifact: !!task.workspace && result.completed, note: result.stopReason });
      task.state = result.completed ? 'done' : 'failed'; task.note = result.stopReason;
    } catch (error) {
      if (run.checkpoint && task.state !== 'cancelled') {
        let artifact = false;
        if (task.workspace) {
          try { const bytes = await collectChanges(task.workspace, task.text || 'Partial changes; inspect before continuing.'); await this.sendBlob(task, task.requester, 'checkpoint', bytes); artifact = true; }
          catch (failure) { this.notice(`Checkpoint unavailable: ${(failure as Error).message}`); }
        }
        const note = `Portable handoff. Previous output:\n${task.text.slice(-28_000)}\nInspect partial changes before continuing.`;
        await send({ type: 'task.checkpoint', taskId: task.id, attempt, note, artifact }).catch(() => {}); task.state = 'interrupted';
      } else if (task.state !== 'cancelled') {
        task.state = 'failed'; task.note = terminalText((error as Error).message).slice(0, 4096);
        await send({ type: 'task.result', taskId: task.id, attempt, text: '', completed: false, artifact: false, note: task.note }).catch(() => {});
      }
    } finally { this.running.delete(task.id); await this.persist(); await this.announce(); await this.pickNext(); }
  }
  private async sendBlob(task: Task, to: PeerKey, kind: Transfer['kind'], bytes: Buffer): Promise<void> {
    if (bytes.length > 16 * 1024 * 1024) throw new Error('Transfer exceeds limit');
    const id = randomUUID();
    await this.network.send(to, { type: 'transfer.start', ...this.envelope(task), id, kind, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    let index = 0;
    for (let offset = 0; offset < bytes.length; offset += 16_384) {
      if (this.closing) throw new Error('Kitchen is closing');
      await this.network.send(to, { type: 'transfer.chunk', id, index: index++, data: bytes.subarray(offset, offset + 16_384).toString('base64') });
    }
    await this.network.send(to, { type: 'transfer.end', id });
  }
  private async receiveTransfer(from: string, raw: unknown): Promise<void> {
    const message = TransferMessage.parse(raw);
    if (message.type === 'transfer.start') {
      const task = this.validTask(message.taskId, message.attempt, from);
      if (this.transfers.size >= 4 || this.transfers.has(message.id) || task.state !== 'cooking') throw new Error('Transfer limit exceeded or recipe not cooking');
      if ((message.kind === 'source' && (task.worker !== this.key || task.requester !== from)) ||
        (message.kind === 'result' && (task.requester !== this.key || task.worker !== from))) throw new Error('Transfer direction is invalid');
      const timer = setTimeout(() => this.transfers.delete(message.id), 30_000); timer.unref();
      this.transfers.set(message.id, { from, task: task.id, attempt: task.attempt, kind: message.kind, size: message.size, hash: message.sha256, chunks: [], received: 0, index: 0, timer }); return;
    }
    const transfer = this.transfers.get(message.id);
    if (!transfer || transfer.from !== from) throw new Error('Unknown private transfer');
    const task = this.validTask(transfer.task, transfer.attempt, from);
    if (message.type === 'transfer.chunk') {
      const bytes = Buffer.from(message.data, 'base64'); transfer.received += bytes.length;
      if (message.index !== transfer.index++ || bytes.toString('base64') !== message.data || !bytes.length || transfer.received > transfer.size) {
        clearTimeout(transfer.timer); this.transfers.delete(message.id); throw new Error('Invalid private transfer chunk');
      }
      transfer.chunks.push(bytes); return;
    }
    clearTimeout(transfer.timer); this.transfers.delete(message.id);
    const bytes = Buffer.concat(transfer.chunks);
    if (transfer.received !== transfer.size || createHash('sha256').update(bytes).digest('hex') !== transfer.hash || !task.baseCommit) throw new Error('Transfer checksum, size or provenance mismatch');
    await readArtifact(bytes, { taskId: task.id, baseCommit: task.baseCommit });
    const property = transfer.kind === 'source' ? 'sourcePath' : transfer.kind === 'result' ? 'resultPath' : 'checkpointPath';
    if (task[property] && transfer.kind !== 'checkpoint') throw new Error('Repeated task archive');
    const path = join(await this.directory(task), `${transfer.kind}-${message.id}.tar`);
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600 }); task[property] = path; await this.persist();
  }
  private async disconnected(key: string): Promise<void> {
    this.cooks.delete(key);
    for (const task of this.tasks.values()) {
      if (!['cooking', 'offered'].includes(task.state) || ![task.worker, task.requester].includes(key)) continue;
      task.state = 'interrupted'; task.note = 'Cook disconnected; only the last received checkpoint is recoverable.';
      this.running.get(task.id)?.controller.abort();
    }
    await this.persist(); this.changed();
  }
  async stop(): Promise<void> {
    this.closing = true; clearInterval(this.heartbeat); clearInterval(this.quotaTimer);
    this.network.off('private', this.privateListener); this.network.off('control', this.controlListener);
    this.network.off('disconnected', this.disconnectedListener); this.network.off('connected', this.connectedListener);
    for (const transfer of this.transfers.values()) clearTimeout(transfer.timer); this.transfers.clear();
    for (const run of this.running.values()) run.controller.abort();
    await Promise.allSettled([...this.running.values()].map(run => run.completion)); await this.serial;
    for (const task of this.tasks.values()) if (['cooking', 'offered'].includes(task.state)) task.state = 'interrupted';
    await this.persist();
  }
}
