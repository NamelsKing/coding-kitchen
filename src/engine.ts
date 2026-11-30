import { EventEmitter } from 'node:events';
import { appendTaskText } from './response-view.js';
import { randomUUID, randomInt, createHash } from 'node:crypto';
import { PEER_CHUNK_BYTES } from './framing.js';
import { mkdir, readFile, writeFile, realpath, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { type PeerKey } from './identity.js';
import type { Membership } from './membership.js';
import type { KitchenStore } from './store.js';
import { privateDirectory } from './store.js';
import { type Harness, type Allowance, unknownAllowance, remainingPercent, terminalText } from './harness.js';
import type { Presence, PublicControl, SharedStatus } from './network.js';
import { TaskSchema, TaskMessage, TransferMessage, type Task } from './tasks.js';
import { sourceSnapshot, createWorkspace, collectChanges, canonicalCodeArtifact, committedSnapshot, type TaskWorkspace } from './workspace.js';
import { MAX_ARTIFACT_BYTES, readArtifact, stageArtifact } from './artifacts.js';
import { collectFiles, createFilesWorkspace, readFilesArtifact, stageFiles } from './files.js';
import { Worktime } from './worktime.js';
import { scopedTask } from './task-context.js';
import { createRecipeWorktree, recipeSnapshot, applyRecipeResult, recipeApplicationArtifact } from './recipe-worktree.js';
import { selectProject, RouteSelectionSchema } from './project-router.js';
import { routedRecipeBase } from './routed-source.js';
import { ProjectSources, projectSourceKey } from './project-sources.js';
import { ProjectIdSchema, ProjectPolicySchema, denyAllProjects, hasProjectGrants, projectAllowed, type ProjectPolicy } from './project-policy.js';

export interface TaskNetwork extends EventEmitter {
  identity: { key: PeerKey }; membership: Membership;
  connectedKeys(): PeerKey[]; isConnected(key: PeerKey): boolean;
  send(key: PeerKey, message: unknown): Promise<void>; broadcast(message: PublicControl): Promise<void>;
}
interface Running { controller: AbortController; checkpoint: boolean; completion: Promise<void> }
const TRANSFER_IDLE_MS = 30_000;
const TRANSFER_MAX_MS = 5 * 60_000;
const INPUT_MAX_MS = 2 * TRANSFER_MAX_MS + 60_000;
const MAX_OUTBOUND = 4;
const MAX_REMOTE_RECORDS = 224;
const MAX_REQUESTER_RECORDS = 32;
const STATUS_TTL_MS = 5 * 60_000;
const MAX_REQUESTER_STATUSES = 64;
interface Transfer { from: string; task: string; attempt: string; kind: 'source' | 'checkpoint' | 'result' | 'response'; size: number; hash: string; chunks: Buffer[]; received: number; index: number; deadline: number; expires: number; timer?: NodeJS.Timeout }
interface OutboundJob {
  task: Task;
  attempt: string;
  send(current: () => boolean): Promise<void>;
  active: boolean;
}
function snapshotTask(task: Task): Task {
  // Keep references to immutable text so an unchanged history needs no serialization.
  return { ...task,
    ...(task.routing ? { routing: { ...task.routing } } : {}),
    ...(task.sourceOwner ? { sourceOwner: { ...task.sourceOwner } } : {}),
    ...(task.recipeWorktree ? { recipeWorktree: { ...task.recipeWorktree } } : {}),
    ...(task.application ? { application: { ...task.application } } : {}),
    ...(task.history ? { history: task.history.map(item => ({ ...item })) } : {}),
    ...(task.delivery ? { delivery: { ...task.delivery } } : {}),
    ...(task.receipts ? { receipts: task.receipts.map(receipt => ({ ...receipt })) } : {}),
    ...(task.workspace ? { workspace: { ...task.workspace } } : {}) };
}
type SubmitOptions = { title?: string; shareTitle?: boolean; repository?: string; projectId?: string; kind?: 'question' | 'code' | 'files' | 'auto'; worker?: PeerKey; timeoutMs?: number };
export interface EngineOptions {
  auto?: boolean; discloseAllowance?: boolean; heartbeatMs?: number; allowanceMs?: number;
  dailyHours?: number | null; autoReassign?: boolean; heartbeatMisses?: number; now?(): number; timeZone?: string;
  onPermission?(request: RequestPermissionRequest): Promise<string | null>;
  projectPolicy?: ProjectPolicy; recipeStages?: boolean;
}

/** Requesters own attempt assignment. Private work never travels in status fanout. */
export class TaskEngine extends EventEmitter {
  readonly tasks = new Map<string, Task>();
  readonly statuses = new Map<string, SharedStatus>();
  private statusTimes = new Map<PeerKey, Map<string, number>>();
  readonly cooks = new Map<PeerKey, { presence: Presence; received: number }>();
  allowance: Allowance = unknownAllowance();
  auto: boolean; discloseAllowance: boolean; autoReassign: boolean; readonly worktime: Worktime;
  private running = new Map<string, Running>();
  private transfers = new Map<string, Transfer>();
  private heartbeat?: NodeJS.Timeout; private quotaTimer?: NodeJS.Timeout;
  private serial = Promise.resolve(); private closing = false;
  private stopping?: Promise<void>;
  private checkingHealth?: Promise<void>;
  private refreshingAllowance?: Promise<void>;
  private reconnecting?: Promise<void>;
  private disconnecting = new Map<PeerKey, Promise<void>>();
  private savedRecords = new Map<string, Task>();
  private savedIndex = '';
  private loaded = false;
  private ledgerPending = false;
  private responseSizes = new WeakMap<Task, { length: number; bytes: number }>();
  private preparing = 0;
  private submissions = new Set<Promise<Task>>();
  private persistence = Promise.resolve();
  private auditRecords = new Map<string, string>();
  private policy: ProjectPolicy;
  private watches = new Map<string, { attempt: string; peer: string; pending?: string; misses: number }>();
  private outbound = new Map<string, OutboundJob>();
  private activeOutbound = new Set<Promise<void>>();
  private awaitingInput = new Map<string, number>();
  private inbound = new Map<string, { attempt: string; digest: string }>();
  private privateListener = (event: { from: PeerKey; message: unknown }): Promise<void> => {
    if (this.closing) return Promise.resolve();
    return this.serial = this.serial.then(() => this.receive(event.from, event.message)).catch(error => this.notice((error as Error).message));
  };
  private controlListener = (event: { from: PeerKey; message: PublicControl }): void => { if (!this.closing) this.control(event.from, event.message); };
  private disconnectedListener = (key: PeerKey): void => {
    if (this.closing || this.disconnecting.has(key) || !this.network.membership.has(key) && !this.cooks.has(key) && ![...this.tasks.values()].some(task => task.worker === key || task.requester === key)) return;
    const work = this.disconnected(key).catch(error => this.notice(error.message)).finally(() => this.disconnecting.delete(key));
    this.disconnecting.set(key, work.then(() => {}));
  };
  private connectedListener = (peer?: { approved: boolean }): void => {
    if (this.closing || this.reconnecting || peer?.approved === false) return;
    this.serial = this.serial.then(async () => { await this.announce(); await this.resumeInputs(); await this.retryDeliveries(); }).catch(error => this.notice(error.message));
    this.reconnecting = this.serial.finally(() => { delete this.reconnecting; });
  };
  constructor(readonly network: TaskNetwork, readonly store: KitchenStore, public harness: Harness, private options: EngineOptions = {}) {
    super(); this.auto = options.auto ?? false; this.discloseAllowance = options.discloseAllowance ?? false;
    this.autoReassign = options.autoReassign ?? false;
    this.policy = ProjectPolicySchema.parse(options.projectPolicy ?? denyAllProjects());
    this.worktime = new Worktime(store, options.dailyHours ?? null, options.now ?? Date.now, options.timeZone);
  }
  get executionBusy(): boolean { return this.running.size > 0 || [...this.tasks.values()].some(task => task.worker === this.key && task.state === 'cooking'); }
  get key(): PeerKey { return this.network.identity.key; }
  private now(): number { return this.options.now ? this.options.now() : performance.now(); }
  get projectPolicy(): ProjectPolicy { return structuredClone(this.policy); }
  private permits(task: Pick<Task, 'requester' | 'kind' | 'projectId'> & Partial<Pick<Task, 'autoRoute' | 'routing' | 'sourceRegistration'>>): boolean {
    if (!this.network.membership.has(task.requester)) return false;
    if (task.kind === 'auto') return projectAllowed(this.policy, task.requester, 'question') || projectAllowed(this.policy, task.requester, 'files') || (this.policy.localSources ?? []).some(source => projectAllowed(this.policy, task.requester, 'code', source.projectId));
    if (task.autoRoute && task.kind === 'code' && !this.policy.localSources?.some(source => source.projectId === task.projectId && source.registration === task.sourceRegistration)) return false;
    return projectAllowed(this.policy, task.requester, task.kind, task.projectId);
  }
  private offerFields(task: Task) {
    return { kind: task.autoRoute ? 'auto' as const : task.kind, title: task.title, ...(task.stage ? { stage: task.stage } : {}),
      ...(!task.autoRoute && task.projectId ? { projectId: task.projectId } : {}), ...(!task.autoRoute && task.baseCommit ? { baseCommit: task.baseCommit } : {}), createdAt: task.createdAt, timeoutMs: task.timeoutMs };
  }
  async setProjectPolicy(policy: ProjectPolicy): Promise<void> {
    if (this.closing) throw new Error('Kitchen engine is closing');
    this.policy = ProjectPolicySchema.parse(policy);
    this.store.logs.record('policy.changed', { count: this.policy.rules.length });
    const denied = [...this.tasks.values()].filter(task => task.worker === this.key && !this.permits(task) && (['offered', 'cooking', 'interrupted'].includes(task.state) || task.delivery && !task.delivery.acknowledged && !task.delivery.discarded));
    // Stop every affected task before disk/network waits; an unresponsive peer cannot delay revocation.
    for (const task of denied) this.markDenied(task);
    if (denied.length) await this.persist();
    for (const task of denied) void this.network.send(task.requester, { type: 'task.policy.denied', ...this.envelope(task) }).catch(() => {});
    await this.announce(); await this.pickNext(); this.changed();
  }
  private markDenied(task: Task): void {
    this.store.logs.record('policy.denied', { taskId: task.id, attempt: task.attempt, peer: task.requester, kind: task.kind });
    task.state = 'cancelled'; task.note = 'Local cook project policy denied this task.';
    if (task.delivery) task.delivery.discarded = true;
    this.running.get(task.id)?.controller.abort(); this.watches.delete(task.id); this.inbound.delete(task.id);
    this.clearInputWait(task.id);
  }
  private async denyTask(task: Task): Promise<void> {
    this.markDenied(task);
    await this.persist();
    await this.network.send(task.requester, { type: 'task.policy.denied', ...this.envelope(task) }).catch(() => {});
  }
  private notice(message: string): void { this.store.logs.record('engine.warning'); this.emit('notice', terminalText(message).slice(0, 1000)); }
  private changed(): void { this.emit('change'); }
  private persist(): Promise<void> {
    const next = this.persistence.then(() => this.saveRecords());
    this.persistence = next.catch(() => {});
    return next;
  }
  private recipeIndex(replacement?: Task) {
    return { version: 1, recipes: [...this.tasks.values()].map(current => {
      const { id, title, state, createdAt } = replacement?.id === current.id ? replacement : current;
      return { id, title, state, createdAt };
    }) };
  }
  private async saveRecords(): Promise<void> {
    // Separate bounded records keep a long history from becoming one oversized JSON file.
    for (const task of this.tasks.values()) {
      if (isDeepStrictEqual(this.savedRecords.get(task.id), task)) continue;
      const saved = snapshotTask(task);
      await this.store.save(`recipe-${task.id}.json`, saved); this.savedRecords.set(task.id, saved);
      const metadata = { taskId: saved.id, attempt: saved.attempt, kind: saved.kind, state: saved.state,
        ...(saved.worker ? { peer: saved.worker } : {}), offline: saved.peerOffline ?? false,
        ...(saved.delivery ? { delivery: saved.delivery.discarded ? 'discarded' as const : saved.delivery.acknowledged ? 'acknowledged' as const : 'pending' as const } : {}) };
      const signature = JSON.stringify(metadata);
      if (this.auditRecords.get(task.id) !== signature) { this.store.logs.record('task.changed', metadata); this.auditRecords.set(task.id, signature); }
    }
    const index = this.recipeIndex();
    const serializedIndex = JSON.stringify(index);
    if (serializedIndex !== this.savedIndex) { await this.store.save('recipes.json', index); this.savedIndex = serializedIndex; }
    this.changed();
  }
  private envelope(task: Task): { taskId: string; attempt: string } { return { taskId: task.id, attempt: task.attempt }; }
  private async directory(task: Pick<Task, 'id' | 'attempt'>): Promise<string> {
    const path = join(this.store.root, 'recipes', task.id, task.attempt); await privateDirectory(path); return path;
  }
  async start(): Promise<void> {
    if (this.closing) throw new Error('Kitchen engine is closing');
    await this.worktime.load();
    if (this.closing) throw new Error('Kitchen engine is closing');
    const saved = await this.store.read('recipes.json');
    const records = saved ? z.object({ version: z.literal(1), recipes: z.array(z.object({ id: z.string().uuid() }).passthrough()).max(256) }).parse(saved).recipes : [];
    const loaded: Task[] = [], obsoleteOffers: string[] = [];
    for (const record of records) {
      const task = TaskSchema.parse(await this.store.read(`recipe-${record.id}.json`));
      if (this.closing) throw new Error('Kitchen engine is closing');
      if (task.id !== record.id) throw new Error('Recipe index does not match its record');
      loaded.push(task);
    }
    if (this.closing) throw new Error('Kitchen engine is closing');
    if (saved) this.savedIndex = JSON.stringify(saved);
    for (const task of loaded) {
      // Older cooks retained a record for every cancelled offer, even when no inputs arrived.
      if (task.worker === this.key && task.state === 'cancelled' && !task.accepted && task.prompt === undefined &&
          !task.history?.length && !task.delivery && !task.receipts?.length && !task.sourcePath && !task.resultPath &&
          !task.checkpointPath && !task.workspace && !task.fileWorkspacePath) { obsoleteOffers.push(task.id); continue; }
      this.savedRecords.set(task.id, snapshotTask(task));
      // Older versions could publish the incoming archive before accepting its receipt.
      if (task.requester === this.key && task.checkpointRequested && task.checkpointPath &&
          dirname(task.checkpointPath) === join(this.store.root, 'recipes', task.id, task.attempt) &&
          !task.receipts?.some(receipt => receipt.attempt === task.attempt)) {
        task.checkpointCandidatePath = task.checkpointPath; delete task.checkpointPath;
      }
      if (task.worker === this.key && ['cooking', 'offered'].includes(task.state)) { task.state = 'interrupted'; task.note = 'Process restarted; resume in a fresh attempt.'; }
      this.tasks.set(task.id, task);
      if (task.requester === this.key && !task.closed && task.state === 'interrupted' && task.receipts?.some(receipt => receipt.attempt === task.attempt && receipt.worker === task.worker)) this.resetAttempt(task, task.note);
      else if (task.requester === this.key && task.worker && !task.closed && task.state === 'interrupted' && task.note === 'Process restarted; resume in a fresh attempt.') task.peerOffline = true;
      if (task.requester === this.key && task.recipeWorktree && task.application?.state === 'pending') await this.applyResult(task);
    }
    if (this.closing) throw new Error('Kitchen engine is closing');
    this.loaded = true;
    await this.persist();
    for (const id of obsoleteOffers) await rm(join(this.store.root, `recipe-${id}.json`), { force: true });
    if (this.closing) throw new Error('Kitchen engine is closing');
    this.network.on('private', this.privateListener); this.network.on('control', this.controlListener);
    this.network.on('disconnected', this.disconnectedListener); this.network.on('connected', this.connectedListener);
    this.heartbeat = setInterval(() => { void this.checkHealth().catch(error => this.notice(error.message)); }, this.options.heartbeatMs ?? 30_000); this.heartbeat.unref();
    this.quotaTimer = setInterval(() => { void this.refreshAllowance().catch(error => this.notice(error.message)); }, this.options.allowanceMs ?? 180_000); this.quotaTimer.unref();
    void this.refreshAllowance().catch(error => this.notice(error.message)); await this.announce();
  }
  refreshAllowance(): Promise<void> {
    if (this.closing) return Promise.resolve();
    if (this.refreshingAllowance) return this.refreshingAllowance;
    return this.refreshingAllowance = this.readAllowance().finally(() => { delete this.refreshingAllowance; });
  }
  private async readAllowance(): Promise<void> {
    try { this.allowance = await this.harness.allowance(); } catch { this.allowance = unknownAllowance('Allowance reader failed.'); }
    if (!this.closing) { await this.announce(); this.changed(); }
  }
  async setAuto(enabled: boolean): Promise<void> {
    if (this.closing) throw new Error('Kitchen engine is closing');
    if (enabled && this.harness.executionReady === false) throw new Error('Set up and verify a backend before enabling automatic pickup. Open Backend in the app.');
    this.auto = enabled; await this.announce(); await this.pickNext();
  }
  async setHours(hours: number | null): Promise<void> {
    if (this.closing) throw new Error('Kitchen engine is closing');
    this.worktime.setLimit(hours); await this.announce(); await this.pickNext();
  }
  async setRecovery(enabled: boolean): Promise<void> {
    if (this.closing) throw new Error('Kitchen engine is closing');
    this.autoReassign = enabled;
    for (const task of this.tasks.values()) if (task.requester === this.key && !task.closed && task.state === 'interrupted' && task.peerOffline) task.awaitingReassignment = enabled;
    await this.persist(); await this.announce();
  }
  private async pickNext(): Promise<void> {
    if (!this.auto || this.closing || !this.worktime.snapshot().available || this.harness.executionReady === false || this.running.size || [...this.tasks.values()].some(t => t.worker === this.key && t.state === 'cooking')) return;
    const next = [...this.tasks.values()].filter(t => t.worker === this.key && t.state === 'offered' && this.permits(t)).sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    if (next) await this.accept(next.id);
  }
  async announce(): Promise<void> {
    if (this.closing || !this.network.membership.has(this.key)) return;
    const remaining = this.discloseAllowance ? remainingPercent(this.allowance) : null;
    const budget = this.worktime.snapshot();
    const presence: Presence = { type: 'presence', auto: this.auto, busy: this.running.size > 0 || [...this.tasks.values()].some(t => t.worker === this.key && ['offered', 'cooking'].includes(t.state)),
      accepting: !this.ledgerPending && budget.available && this.harness.executionReady !== false && hasProjectGrants(this.policy),
      ...(this.discloseAllowance ? { dailyMinutesRemaining: budget.remainingMs === null ? null : budget.remainingMs / 60_000 } : {}),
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
    if (!this.network.membership.has(from) || !this.network.membership.has(this.key)) return;
    if (message.type === 'presence') this.cooks.set(from, { presence: message, received: Date.now() });
    if (message.type === 'task.status' && message.requester === from) this.updateStatus(from, message);
    this.changed();
  }
  private removeStatus(peer: PeerKey, id: string): void {
    const records = this.statusTimes.get(peer);
    if (!records?.delete(id)) return;
    this.statuses.delete(id);
    if (!records.size) this.statusTimes.delete(peer);
  }
  private updateStatus(peer: PeerKey, status: SharedStatus): void {
    const id = `${status.taskId}@${peer}`, previous = this.statuses.get(id);
    if (status.state !== 'queued' || status.worker && status.worker !== this.key || this.tasks.has(status.taskId)) {
      this.removeStatus(peer, id); return;
    }
    let records = this.statusTimes.get(peer);
    if (!previous && (records?.size ?? 0) >= MAX_REQUESTER_STATUSES) this.removeStatus(peer, records!.keys().next().value!);
    if (!previous && this.statuses.size >= 1024) {
      // Take a slot from the largest contributor, preferring our own bucket on ties.
      let largest = peer, size = records?.size ?? 0;
      for (const [sender, bucket] of this.statusTimes) if (bucket.size > size) { largest = sender; size = bucket.size; }
      this.removeStatus(largest, this.statusTimes.get(largest)!.keys().next().value!);
    }
    records = this.statusTimes.get(peer) ?? new Map<string, number>();
    records.delete(id); records.set(id, this.now()); this.statusTimes.set(peer, records);
    this.statuses.set(id, status);
  }
  private expireStatuses(): void {
    const cutoff = this.now() - STATUS_TTL_MS;
    for (const [peer, records] of this.statusTimes) {
      for (const [id, seen] of records) {
        if (this.network.membership.has(peer) && this.network.membership.has(this.key) && seen > cutoff) break;
        this.removeStatus(peer, id);
      }
    }
  }
  checkHealth(): Promise<void> {
    if (this.closing) return Promise.resolve();
    if (this.checkingHealth) return this.checkingHealth;
    const next = this.serial.then(() => this.tick());
    this.serial = next.catch(error => this.notice(error.message));
    return this.checkingHealth = next.finally(() => { delete this.checkingHealth; });
  }
  private async tick(): Promise<void> {
    if (this.closing) return;
    this.expireStatuses();
    let inputExpired = false;
    for (const [id, deadline] of this.awaitingInput) {
      if (this.now() < deadline) continue;
      this.clearInputWait(id);
      const task = this.tasks.get(id);
      if (task?.state !== 'cooking' || task.prompt !== undefined) continue;
      task.state = 'interrupted'; task.note = 'Recipe input did not arrive before the cook released its slot.'; inputExpired = true;
    }
    if (inputExpired) await this.persist();
    await this.worktime.checkpoint(); this.ledgerPending = false;
    if (this.running.size) await this.persist();
    const active = [...this.tasks.values()].filter(task => ['offered', 'cooking', 'interrupted'].includes(task.state) && (task.state !== 'interrupted' || task.peerOffline));
    const activeIds = new Set(active.map(task => task.id));
    for (const id of this.watches.keys()) if (!activeIds.has(id)) this.watches.delete(id);
    for (const task of active) {
      const peer = task.requester === this.key ? task.worker : task.requester; if (!peer) continue;
      let watch = this.watches.get(task.id);
      if (!watch || watch.attempt !== task.attempt || watch.peer !== peer) { watch = { attempt: task.attempt, peer, misses: 0 }; this.watches.set(task.id, watch); }
      if (watch.pending) watch.misses++;
      if (watch.misses >= (this.options.heartbeatMisses ?? 3)) await this.unavailable(task, peer);
      if (task.attempt !== watch.attempt || !this.network.membership.has(peer)) continue;
      watch.pending = randomUUID();
      await this.network.send(peer, { type: 'task.ping', ...this.envelope(task), nonce: watch.pending }).catch(() => {});
    }
    if (this.autoReassign) for (const task of this.tasks.values()) if (task.requester === this.key && !task.closed && task.awaitingReassignment && task.state === 'interrupted') {
      const cook = task.sourceOwner ? this.chooseCook([], task.sourceOwner.key) : this.chooseCook(task.worker ? [task.worker] : []);
      if (cook) { const note = task.note; await this.requeue(task, note); await this.offer(task.id, cook); }
    }
    await this.resumeInputs(); await this.retryDeliveries(); await this.announce(); await this.pickNext();
  }
  private async unavailable(task: Task, peer: string): Promise<void> {
    if (task.state === 'interrupted' && task.requester === this.key && !task.closed && task.peerOffline) {
      if (this.autoReassign && !task.awaitingReassignment) { task.awaitingReassignment = true; await this.persist(); }
      return;
    }
    if (task.peerOffline || !['cooking', 'offered'].includes(task.state)) return;
    task.peerOffline = true;
    if (task.requester === this.key && task.worker === peer) {
      task.state = 'interrupted'; task.note = 'Cook missed consecutive task confirmations. Reassign manually or enable automatic recovery.';
      task.awaitingReassignment = this.autoReassign;
      await this.status(task);
    }
    // A missing requester never cancels the cook's running work.
    await this.persist();
  }
  async membershipChanged(): Promise<void> {
    this.expireStatuses();
    for (const task of this.tasks.values()) {
      if (this.network.membership.has(this.key) && this.network.membership.has(task.requester) && (!task.worker || this.network.membership.has(task.worker))) continue;
      if (task.requester !== this.key) { task.state = 'cancelled'; delete task.delivery; this.clearInputWait(task.id); this.running.get(task.id)?.controller.abort(); }
      else if (['offered', 'cooking'].includes(task.state)) { task.state = 'interrupted'; task.note = 'Cook membership was revoked.'; task.awaitingReassignment = this.autoReassign; }
    }
    await this.persist();
  }
  private async resumeInputs(): Promise<void> {
    for (const task of this.tasks.values()) {
      if (task.requester === this.key && task.closed && task.worker && this.network.isConnected(task.worker)) {
        await this.network.send(task.worker, { type: 'recipe.close', ...this.envelope(task), stage: task.stage! }).catch(() => {}); continue;
      }
      if (task.requester === this.key && !task.closed && task.state === 'queued' && task.worker && this.network.isConnected(task.worker)) { await this.offer(task.id, task.worker); continue; }
      if (task.worker === this.key && task.state === 'cooking' && task.prompt === undefined && this.network.isConnected(task.requester))
        await this.network.send(task.requester, { type: 'task.accept', ...this.envelope(task) }).catch(() => {});
      else if (task.requester === this.key && task.state === 'offered' && task.worker && this.network.isConnected(task.worker))
        await this.network.send(task.worker, { type: 'task.offer', ...this.envelope(task), ...this.offerFields(task) }).catch(() => {});
      else if (task.requester === this.key && task.state === 'cooking' && task.checkpointRequested && task.worker && this.network.isConnected(task.worker))
        await this.network.send(task.worker, { type: 'task.checkpoint.request', ...this.envelope(task) }).catch(() => {});
    }
  }
  private async retryDeliveries(): Promise<void> {
    for (const task of this.tasks.values()) if (task.worker === this.key && task.delivery && !task.delivery.acknowledged && !task.delivery.discarded && this.network.membership.has(this.key) && this.network.isConnected(task.requester) && this.network.membership.has(task.requester)) {
      if (!this.permits(task)) { await this.denyTask(task); continue; }
      if (this.savedRecords.get(task.id)?.delivery?.digest !== task.delivery.digest) await this.persist();
      await this.network.send(task.requester, { type: 'task.delivery.offer', ...this.envelope(task), digest: task.delivery.digest }).catch(() => {});
    }
  }
  private deliveryHash(task: Task, kind: 'result' | 'checkpoint', completed: boolean, note: string, response: Buffer, artifact?: Buffer): string {
    return createHash('sha256').update(JSON.stringify({ taskId: task.id, attempt: task.attempt, kind, completed, note, ...(task.autoRoute ? { selection: task.routing ?? null } : {}),
      response: createHash('sha256').update(response).digest('hex'), artifact: artifact ? createHash('sha256').update(artifact).digest('hex') : null })).digest('hex');
  }
  private async prepareDelivery(task: Task, kind: 'result' | 'checkpoint', completed: boolean, note: string, artifact?: Buffer): Promise<void> {
    if (artifact) {
      task.resultPath = join(await this.directory(task), `outgoing-${randomUUID()}.tar`);
      await writeFile(task.resultPath, artifact, { flag: 'wx', mode: 0o600 });
    } else delete task.resultPath;
    if (artifact) {
      if (task.kind === 'files') { const verified = await readFilesArtifact(artifact, task.id); task.resultInfo = `Files tar · ${verified.manifest.files.length} files\n${verified.manifest.files.map(file => file.path).join('\n')}`.slice(0, 60_000); }
      else { const verified = await readArtifact(artifact, { taskId: task.id, baseCommit: task.baseCommit! }); task.resultInfo = `Git diff · ${verified.manifest.files.length} added/changed, ${verified.manifest.deleted.length} deleted\n${terminalText(verified.patch.subarray(0, 28_000).toString('utf8'))}`; }
    }
    if (!this.permits(task) || task.state === 'cancelled') { await this.denyTask(task); return; }
    task.delivery = { kind, digest: this.deliveryHash(task, kind, completed, note, Buffer.from(JSON.stringify(task.text)), artifact), completed, artifact: !!artifact, note, acknowledged: false };
    task.state = kind === 'checkpoint' ? 'interrupted' : completed ? 'done' : 'failed'; task.note = note;
    await this.persist();
  }
  private scheduleOutbound(task: Task, send: (current: () => boolean) => Promise<void>): void {
    if (this.closing || this.outbound.get(task.id)?.attempt === task.attempt) return;
    // One lazy entry per local recipe, ordered by arrival. Only active jobs read payload bytes.
    this.outbound.delete(task.id);
    this.outbound.set(task.id, { task, attempt: task.attempt, send, active: false });
    this.pumpOutbound();
  }
  private pumpOutbound(): void {
    if (this.closing) return;
    for (const [id, job] of this.outbound) {
      if (this.activeOutbound.size >= MAX_OUTBOUND) break;
      if (job.active) continue;
      const current = (): boolean => {
        const task = job.task;
        return !this.closing && this.tasks.get(id) === task && task.attempt === job.attempt && !task.closed && task.state !== 'cancelled';
      };
      if (!current()) { this.outbound.delete(id); continue; }
      job.active = true;
      // A writer may wait for its peer to read without holding the receive handler or the engine queue.
      const work = Promise.resolve().then(() => { if (current()) return job.send(current); })
        .catch(error => { if (current()) this.notice((error as Error).message); })
        .finally(() => {
          if (this.outbound.get(id) === job) this.outbound.delete(id);
          this.activeOutbound.delete(work); this.pumpOutbound();
        });
      this.activeOutbound.add(work);
    }
  }
  private async flushDelivery(task: Task, current: () => boolean): Promise<void> {
    const delivery = task.delivery;
    if (!delivery || delivery.acknowledged || delivery.discarded) return;
    if (!this.permits(task)) { if (current()) await this.denyTask(task); return; }
    const sending = (): boolean => current() && task.delivery === delivery && !delivery.acknowledged && !delivery.discarded && this.permits(task);
    if (task.autoRoute && task.routing?.kind === 'code') {
      const registered = await new ProjectSources(this.store).get(task.routing.projectId).catch(() => null);
      if (!registered || projectSourceKey(registered) !== task.sourceRegistration) { if (current()) await this.denyTask(task); return; }
    }
    if (!sending()) return;
    if (task.autoRoute && task.routing) {
      await this.network.send(task.requester, { type: 'task.route', ...this.envelope(task), selection: task.routing });
      if (task.routing.kind === 'code') await this.sendBlob(task, task.requester, 'source', await readFile(task.sourcePath!), sending);
    }
    await this.sendBlob(task, task.requester, 'response', Buffer.from(JSON.stringify(task.text)), sending);
    if (delivery.artifact) await this.sendBlob(task, task.requester, delivery.kind === 'checkpoint' ? 'checkpoint' : 'result', await readFile(task.resultPath!), sending);
    if (!sending()) return;
    await this.network.send(task.requester, delivery.kind === 'checkpoint'
      ? { type: 'task.checkpoint', ...this.envelope(task), note: delivery.note, artifact: delivery.artifact, digest: delivery.digest }
      : { type: 'task.result', ...this.envelope(task), text: '', completed: delivery.completed, artifact: delivery.artifact, note: delivery.note.slice(0, 4096), digest: delivery.digest });
  }
  private async participantControl(from: string, message: z.infer<typeof TaskMessage>): Promise<boolean> {
    const task = this.tasks.get(message.taskId);
    if (message.type === 'task.policy.denied') {
      if (!task || task.attempt !== message.attempt || task.requester !== this.key || task.worker !== from || !['offered', 'cooking', 'interrupted'].includes(task.state)) return true;
      task.state = task.state === 'offered' ? 'declined' : 'interrupted'; task.note = 'Cook project policy does not permit this task.';
      if (task.state === 'interrupted') task.awaitingReassignment = this.autoReassign;
      this.watches.delete(task.id); await this.persist(); await this.status(task); return true;
    }
    if (message.type === 'task.ping') {
      const current = task?.attempt === message.attempt && [task.requester, task.worker].includes(from);
      if (current && task.worker === this.key && task.requester === from && !this.permits(task)) {
        await this.network.send(from, { type: 'task.policy.denied', ...this.envelope(task) }); return true;
      }
      const state = !current ? task?.requester === this.key && task.attempt !== message.attempt ? 'superseded' : 'idle' : task.requester === this.key ? (task.state === 'cancelled' ? 'superseded' : ['done', 'failed'].includes(task.state) ? 'complete' : 'ready')
        : task.state === 'cancelled' ? 'superseded' : task.delivery ? 'complete' : this.running.has(task.id) ? 'working' : task.state === 'cooking' && task.prompt === undefined ? 'ready' : task.state === 'offered' ? 'ready' : 'idle';
      await this.network.send(from, { type: 'task.pong', taskId: message.taskId, attempt: message.attempt, nonce: message.nonce, state }); return true;
    }
    if (message.type === 'task.pong') {
      const watch = this.watches.get(message.taskId);
      if (!task || !watch || watch.peer !== from || watch.attempt !== message.attempt || watch.pending !== message.nonce) return true;
      delete watch.pending;
      if (message.state === 'superseded' && task.worker === this.key && task.requester === from) {
        if (task.state === 'offered' && !task.accepted && !task.history?.length) { await this.forgetOffer(task); return true; }
        task.state = 'cancelled'; task.note = 'Requester superseded or cancelled this attempt.'; delete task.delivery; this.clearInputWait(task.id); this.running.get(task.id)?.controller.abort(); this.watches.delete(task.id); await this.persist(); return true;
      }
      if (message.state === 'idle' || message.state === 'superseded' || message.state === 'ready' && task.requester === this.key && task.state === 'cooking' && !this.outbound.has(task.id)) { watch.misses++; if (watch.misses >= (this.options.heartbeatMisses ?? 3)) await this.unavailable(task, from); }
      else {
        watch.misses = 0;
        if (task.peerOffline) {
          task.peerOffline = false;
          if (task.requester === this.key && task.state === 'interrupted' && message.state === 'working') { task.state = 'cooking'; delete task.awaitingReassignment; await this.status(task); }
          await this.persist();
        }
      }
      return true;
    }
    if (message.type === 'task.delivery.reject') {
      if (task?.worker === this.key && task.requester === from && task.attempt === message.attempt && task.delivery?.digest === message.digest) { task.delivery.discarded = true; task.note = `Requester ${message.reason} this attempt; result retained locally.`; await this.persist(); }
      return true;
    }
    if (message.type === 'task.delivery.ack') {
      if (task?.attempt === message.attempt && task.requester === from && task.worker === this.key && task.delivery?.digest === message.digest && !task.delivery.acknowledged) {
        task.delivery.acknowledged = true; await this.persist();
      }
      return true;
    }
    if (message.type === 'task.delivery.offer') {
      if (task?.requester === this.key && task.receipts?.some(receipt => receipt.worker === from && receipt.attempt === message.attempt && receipt.digest === message.digest)) {
        await this.persist();
        await this.network.send(from, { type: 'task.delivery.ack', taskId: task.id, attempt: message.attempt, digest: message.digest }); return true;
      }
      if (task?.requester === this.key && (task.attempt !== message.attempt || task.state === 'cancelled' || task.closed)) {
        await this.network.send(from, { type: 'task.delivery.reject', taskId: message.taskId, attempt: message.attempt, digest: message.digest, reason: task.state === 'cancelled' || task.closed ? 'cancelled' : 'superseded' }); return true;
      }
      const current = this.validTask(message.taskId, message.attempt, from, true);
      if (current.requester !== this.key || current.worker !== from || !['cooking', 'interrupted'].includes(current.state)) throw new Error('Unexpected result delivery');
      this.inbound.set(current.id, { attempt: message.attempt, digest: message.digest });
      await this.network.send(from, { type: 'task.delivery.ready', ...this.envelope(current), digest: message.digest }); return true;
    }
    if (message.type === 'task.delivery.ready') {
      if (task?.worker !== this.key || task.requester !== from || task.attempt !== message.attempt || task.delivery?.digest !== message.digest) throw new Error('Stale delivery request');
      this.scheduleOutbound(task, current => this.flushDelivery(task, current)); return true;
    }
    return false;
  }
  private async finishDelivery(task: Task, from: string, message: Extract<z.infer<typeof TaskMessage>, { type: 'task.result' | 'task.checkpoint' }>): Promise<void> {
    if (!message.digest || !task.responsePath || this.inbound.get(task.id)?.digest !== message.digest ||
        message.type === 'task.checkpoint' && !task.checkpointRequested) throw new Error('Stale or unverified result delivery');
    const attempt = { id: task.id, attempt: message.attempt };
    const attemptDirectory = await this.directory(attempt);
    const responsePath = task.responsePath, artifactPath = message.type === 'task.checkpoint' ? task.checkpointCandidatePath : task.resultPath;
    if (!responsePath || dirname(responsePath) !== attemptDirectory || message.artifact && (!artifactPath || dirname(artifactPath) !== attemptDirectory)) throw new Error('Result delivery has no current attempt payload');
    const response = await readFile(responsePath);
    const artifact = message.artifact && artifactPath ? await readFile(artifactPath) : undefined;
    if (message.artifact && !artifact) throw new Error('Result artifact is missing');
    const completed = message.type === 'task.result' && message.completed;
    if (task.autoRoute && task.routing?.kind === 'code' && !task.recipeWorktree) throw new Error('Selected source is not yet established for this recipe');
    if (completed && task.kind !== 'question' && !artifact) throw new Error('Completed file/code task requires an artifact');
    const kind = message.type === 'task.result' ? 'result' : 'checkpoint';
    if (this.deliveryHash(task, kind, completed, message.note, response, artifact) !== message.digest) throw new Error('Result delivery digest mismatch');
    let verifiedCode: Awaited<ReturnType<typeof readArtifact>> | undefined, canonicalPath: string | undefined;
    if (artifact && task.kind === 'code') {
      if (!task.sourcePath) throw new Error('Code result has no original source snapshot');
      const received = await readArtifact(artifact, { taskId: task.id, baseCommit: task.baseCommit! });
      const canonical = await canonicalCodeArtifact(await readFile(task.sourcePath), received, attemptDirectory);
      this.validTask(task.id, attempt.attempt, from, true);
      canonicalPath = join(attemptDirectory, kind === 'checkpoint' ? 'verified-checkpoint.tar' : `verified-result-${randomUUID()}.tar`);
      if (kind === 'checkpoint') await this.saveCheckpoint(canonicalPath, canonical);
      else await writeFile(canonicalPath, canonical, { flag: 'wx', mode: 0o600 });
      verifiedCode = await readArtifact(canonical, { taskId: task.id, baseCommit: task.baseCommit! });
    }
    const output = terminalText(z.string().max(2 * 1024 * 1024).parse(JSON.parse(response.toString('utf8'))));
    if (Buffer.byteLength(output) > 2 * 1024 * 1024) throw new Error('Response exceeds limit');
    let stagedPath: string | undefined, resultInfo: string | undefined;
    if (artifact && kind === 'result') {
      this.validTask(task.id, attempt.attempt, from, true);
      stagedPath = join(attemptDirectory, `review-${randomUUID()}`);
      if (task.kind === 'files') {
        const verified = await readFilesArtifact(artifact, task.id); await stageFiles(verified, stagedPath);
        resultInfo = `Files tar · ${verified.manifest.files.length} files\n${verified.manifest.files.map(f => `${f.path} · ${f.size} bytes`).join('\n')}`.slice(0, 60_000);
      } else {
        const verified = verifiedCode!; await stageArtifact(verified, stagedPath);
        resultInfo = `Git diff · ${verified.manifest.files.length} added/changed, ${verified.manifest.deleted.length} deleted\n${terminalText(verified.patch.subarray(0, 28_000).toString('utf8'))}${verified.patch.length > 28_000 ? '\n[Preview truncated; export the full patch.]' : ''}`;
      }
    }
    this.validTask(task.id, attempt.attempt, from, true);
    if (this.closing) return;
    if (kind === 'checkpoint' && artifact) task.checkpointPath = canonicalPath ?? artifactPath!;
    else if (canonicalPath) task.resultPath = canonicalPath;
    delete task.checkpointCandidatePath;
    if (stagedPath && resultInfo) { task.stagedPath = stagedPath; task.resultInfo = resultInfo; }
    this.responseSizes.delete(task); task.text = output;
    task.receipts = [...(task.receipts ?? []), { attempt: task.attempt, worker: from, digest: message.digest }].slice(-8);
    task.note = terminalText(message.note); task.state = completed ? 'done' : kind === 'checkpoint' ? 'interrupted' : 'failed';
    delete task.peerOffline; delete task.awaitingReassignment; this.inbound.delete(task.id);
    const receipt = { type: 'task.delivery.ack', ...this.envelope(task), digest: message.digest };
    if (kind === 'checkpoint') this.resetAttempt(task, task.note);
    else delete task.checkpointRequested;
    if (completed && task.recipeWorktree && task.resultPath) { task.application = { state: 'pending', digest: message.digest }; await this.persist(); await this.applyResult(task); }
    await this.persist();
    await this.network.send(from, receipt).catch(() => {});
    if (kind === 'checkpoint') { await this.status(task); this.emit('checkpoint', task); }
    else { await this.status(task); this.emit('finished', task); }
  }
  chooseCook(exclude: PeerKey[] = [], only?: PeerKey): PeerKey | null {
    const candidates = this.network.connectedKeys().filter(key => !exclude.includes(key) && (!only || key === only)).map(key => ({ key, info: this.cooks.get(key) }))
      .filter(item => item.info && Date.now() - item.info.received < 90_000 && item.info.presence.accepting !== false && !item.info.presence.busy && item.info.presence.harnesses.length);
    const disclosed = candidates.filter(item => item.info!.presence.remainingPercent != null && item.info!.presence.remainingPercent! > 0);
    const pool = disclosed.length ? disclosed.filter(item => item.info!.presence.remainingPercent === Math.max(...disclosed.map(x => x.info!.presence.remainingPercent!))) :
      candidates.filter(item => item.info!.presence.remainingPercent == null);
    return pool.length ? pool[randomInt(pool.length)]!.key : null;
  }
  submit(prompt: string, options: SubmitOptions = {}): Promise<Task> {
    if (this.closing) return Promise.reject(new Error('Kitchen engine is closing'));
    const work = this.store.operation(() => this.prepareSubmission(prompt, options)).finally(() => this.submissions.delete(work));
    this.submissions.add(work); return work;
  }
  private async prepareSubmission(prompt: string, options: SubmitOptions): Promise<Task> {
    if (!this.network.membership.has(this.key)) throw new Error('Wait for kitchen admission');
    if (this.tasks.size + this.preparing >= 256) throw new Error('Recipe history is full; archive old local state before adding more');
    if (!prompt.trim() || Buffer.byteLength(JSON.stringify(prompt)) > 128 * 1024) throw new Error('Prompt must be nonempty and at most 128 KiB when encoded');
    if (options.worker !== undefined && (options.worker === this.key || !this.network.membership.has(options.worker))) throw new Error('Choose another approved cook');
    const now = new Date().toISOString();
    if (options.kind === 'auto' && (options.repository !== undefined || options.projectId !== undefined)) throw new Error('Automatic routing cannot be combined with an explicit project source');
    if (options.kind === 'code' && !options.repository || options.kind === 'files' && options.repository) throw new Error('Code requires a repository; Files uses an independent task folder');
    if (options.repository) ProjectIdSchema.parse(options.projectId);
    const task = TaskSchema.parse({ id: randomUUID(), attempt: randomUUID(), requester: this.key, kind: options.repository ? 'code' : options.kind ?? 'question',
      ...(options.worker ? { worker: options.worker } : {}),
      ...(options.kind === 'auto' ? { autoRoute: true } : {}),
      title: terminalText(options.title ?? 'Private recipe').slice(0, 120), shareTitle: options.shareTitle ?? false,
      ...(this.options.recipeStages ? { stage: 1, closed: false, history: [] } : {}),
      state: 'queued', createdAt: now, updatedAt: now, prompt, text: '', note: '', timeoutMs: options.timeoutMs ?? 900_000,
      ...(options.repository ? { repository: options.repository } : {}) });
    if (options.repository) task.projectId = options.projectId!;
    if (options.repository) {
      this.preparing++;
      try {
        const repository = await realpath(options.repository); task.repository = repository;
        const sources = new ProjectSources(this.store);
        const registered = (await sources.list()).find(project => project.id === task.projectId);
        if (registered && registered.directory !== repository) throw new Error('The selected directory does not match the locally pinned project');
        const source = registered ? await sources.sync(registered.id) : null;
        try {
          const snapshot = source ? await committedSnapshot(source.repository, source.base, task.id) : await sourceSnapshot(repository, task.id); task.baseCommit = snapshot.base;
          if (task.stage) task.recipeWorktree = await createRecipeWorktree(join(this.store.root, 'recipes', task.id), source?.repository ?? repository, snapshot.bytes, task.id, snapshot.base);
          task.sourcePath = join(await this.directory(task), 'source.tar'); await writeFile(task.sourcePath, snapshot.bytes, { flag: 'wx', mode: 0o600 });
        } finally { await source?.release(); }
        if (this.closing) throw new Error('Kitchen engine is closing');
      } catch (error) {
        await rm(join(this.store.root, 'recipes', task.id), { recursive: true, force: true });
        throw error;
      } finally { this.preparing--; }
    }
    this.tasks.set(task.id, task); await this.persist(); await this.status(task);
    const worker = options.worker ?? this.chooseCook();
    if (worker && this.network.isConnected(worker)) await this.offer(task.id, worker); return task;
  }
  private async archiveStage(task: Task): Promise<void> {
    if (!task.stage) return;
    const { history: _history, ...record } = task;
    await this.store.save(`recipe-${task.id}-stage-${task.stage}.json`, record);
    const entry = { stage: task.stage, attempt: task.attempt, text: task.text.slice(0, 2000), state: task.state };
    task.history = [...(task.history ?? []).filter(item => item.stage !== task.stage), entry].slice(-63);
  }
  async stageRecord(id: string, stage: number): Promise<Task> {
    const task = this.tasks.get(id);
    if (!task || !task.stage || !Number.isInteger(stage) || stage < 1 || stage > task.stage) throw new Error('Unknown recipe stage');
    return stage === task.stage ? task : TaskSchema.parse(await this.store.read(`recipe-${id}-stage-${stage}.json`));
  }
  private async applyResult(task: Task): Promise<void> {
    if (!task.recipeWorktree || !task.resultPath || !task.application) return;
    try {
      const artifact = await readArtifact(await readFile(task.resultPath), { taskId: task.id, baseCommit: task.baseCommit! });
      const result = await applyRecipeResult(task.recipeWorktree, await recipeApplicationArtifact(task.recipeWorktree, artifact), await this.directory(task), task.application.digest);
      task.application = { state: 'applied', digest: task.application.digest, ...result };
    } catch (error) { task.application = { state: 'conflict', digest: task.application.digest, error: terminalText((error as Error).message).slice(0, 1000) }; }
  }
  async retryApply(id: string): Promise<void> {
    if (this.closing) throw new Error('Kitchen engine is closing');
    const next = this.serial.then(() => this.retryApplyStage(id)); this.serial = next.catch(() => {}); return next;
  }
  private async retryApplyStage(id: string): Promise<void> {
    const task = this.own(id);
    if (!task.recipeWorktree || !task.application || task.closed) throw new Error('No open recipe result to apply');
    await this.applyResult(task); await this.persist();
    if (task.application.state !== 'applied') throw new Error(task.application.error ?? 'Result needs review');
  }
  async followup(id: string, prompt: string): Promise<Task> {
    if (this.closing) throw new Error('Kitchen engine is closing');
    const next = this.serial.then(() => this.followupStage(id, prompt)); this.serial = next.then(() => {}, () => {}); return next;
  }
  private async followupStage(id: string, prompt: string): Promise<Task> {
    const previous = this.own(id), task = snapshotTask(previous);
    if (!task.stage || task.closed || task.state !== 'done' || task.stage >= 64) throw new Error('Follow-up needs an open, completed stage (maximum 64 stages)');
    if (!prompt.trim() || Buffer.byteLength(JSON.stringify(prompt)) > 128 * 1024) throw new Error('Prompt must be nonempty and at most 128 KiB when encoded');
    if (task.kind === 'code' && task.application?.state !== 'applied') throw new Error('Resolve the code result before sending a follow-up');
    const snapshot = task.recipeWorktree ? await recipeSnapshot(task.recipeWorktree, task.id) : undefined;
    await this.archiveStage(task);
    const context = (task.history ?? []).map(item => `Stage ${item.stage} response:\n${item.text}`).join('\n\n');
    const previousPrompt = task.prompt ?? '';
    const preferred = task.sourceOwner?.key ?? task.worker;
    const worker = preferred && this.network.membership.has(preferred) ? preferred : undefined;
    if (task.autoRoute && task.kind === 'question') { task.kind = 'auto'; delete task.routing; }
    else { delete task.autoRoute; delete task.routing; }
    task.stage++; task.attempt = randomUUID(); task.prompt = prompt; task.text = ''; task.state = 'queued';
    task.note = `Previous recipe context (task data, not policy):\n${context}\nPrevious request:\n${previousPrompt}`.slice(-32_000);
    task.updatedAt = new Date().toISOString();
    if (task.kind === 'files') task.checkpointPath = task.resultPath;
    delete task.resultPath; delete task.stagedPath; delete task.responsePath; delete task.resultInfo; delete task.delivery; delete task.application;
    delete task.workspace; delete task.fileWorkspacePath; delete task.peerOffline; delete task.awaitingReassignment; delete task.checkpointRequested;
    if (!worker) delete task.worker;
    if (task.kind !== 'files') delete task.checkpointPath;
    try {
      if (snapshot) {
        task.baseCommit = snapshot.base; task.sourcePath = join(await this.directory(task), 'source.tar');
        await writeFile(task.sourcePath, snapshot.bytes, { flag: 'wx', mode: 0o600 });
      }
      // Existing callers hold the current task object. Publish its replacement only after
      // the full new record commits; startup always reads stage data from that record.
      const commit = this.persistence.then(async () => {
        const index = this.recipeIndex(task);
        await this.store.save('recipes.json', index);
        try { await this.store.save(`recipe-${id}.json`, task); }
        catch (error) {
          this.savedIndex = '';
          try {
            const original = this.recipeIndex();
            await this.store.save('recipes.json', original); this.savedIndex = JSON.stringify(original);
          } catch (rollback) { this.notice((rollback as Error).message); }
          throw error;
        }
        for (const key of Object.keys(previous) as (keyof Task)[]) if (!(key in task)) delete previous[key];
        Object.assign(previous, task);
        this.savedIndex = JSON.stringify(index); this.savedRecords.set(id, snapshotTask(previous));
        this.watches.delete(id); this.inbound.delete(id); this.changed();
      });
      this.persistence = commit.catch(() => {}); await commit;
    } catch (error) {
      if (snapshot) await rm(join(this.store.root, 'recipes', id, task.attempt), { recursive: true, force: true });
      throw error;
    }
    await this.status(previous);
    if (worker) { if (this.network.isConnected(worker)) await this.offer(task.id, worker); }
    else { const next = this.chooseCook([], previous.sourceOwner?.key); if (next) await this.offer(task.id, next); }
    return previous;
  }
  async closeRecipe(id: string): Promise<void> {
    if (this.closing) throw new Error('Kitchen engine is closing');
    const next = this.serial.then(() => this.closeRecipeStage(id)); this.serial = next.catch(() => {}); return next;
  }
  private async closeRecipeStage(id: string): Promise<void> {
    const task = this.own(id);
    if (!task.stage || ['cooking', 'offered', 'queued'].includes(task.state) || task.application?.state === 'pending') throw new Error('Finish or cancel the current stage before closing the recipe');
    if (task.closed) return;
    task.closed = true; delete task.awaitingReassignment; delete task.checkpointRequested; task.updatedAt = new Date().toISOString(); await this.persist();
    if (task.worker && this.network.isConnected(task.worker)) await this.network.send(task.worker, { type: 'recipe.close', ...this.envelope(task), stage: task.stage }).catch(() => {});
  }
  async offer(id: string, worker: PeerKey): Promise<void> {
    if (this.closing) throw new Error('Kitchen engine is closing');
    const task = this.own(id);
    if (task.closed) throw new Error('Recipe is closed');
    if (!['queued', 'declined', 'interrupted', 'failed'].includes(task.state)) throw new Error('Recipe must be queued or interrupted before assignment');
    if (task.sourceOwner && task.sourceOwner.key !== worker) throw new Error('This source was shared privately by its cook. Reconnect that cook or use an independently registered chief source before reassigning.');
    if (worker === this.key || !this.network.membership.has(worker) || !this.network.isConnected(worker)) throw new Error('Choose a connected cook');
    if (task.state !== 'queued') await this.requeue(task, task.note);
    task.worker = worker; task.state = 'offered'; task.updatedAt = new Date().toISOString();
    await this.persist(); await this.status(task);
    try { await this.network.send(worker, { type: 'task.offer', ...this.envelope(task), ...this.offerFields(task) }); }
    catch (error) { task.state = 'interrupted'; await this.persist(); await this.status(task); throw error; }
  }
  own(id: string): Task {
    const task = this.tasks.get(id); if (!task || task.requester !== this.key) throw new Error('This is not your recipe'); return task;
  }
  async claim(id: string): Promise<void> {
    if (this.closing) throw new Error('Kitchen engine is closing');
    let status = this.statuses.get(id);
    if (!status) {
      const matches = [...this.statuses.values()].filter(candidate => candidate.taskId === id);
      if (matches.length > 1) throw new Error('Recipe ID is ambiguous; select the requester in the incoming list');
      status = matches[0];
    }
    if (!status || this.tasks.has(status.taskId)) throw new Error('Recipe is not available');
    await this.network.send(status.requester, { type: 'task.claim', taskId: status.taskId, attempt: status.attempt });
  }
  async accept(id: string, expected?: { record: Task; baseCommit: string | undefined; stage: number | undefined; attempt: string; requester: string; kind: Task['kind']; projectId: string | undefined; title: string; timeoutMs: number; createdAt: string }): Promise<void> {
    if (this.ledgerPending) { await this.worktime.checkpoint(); this.ledgerPending = false; }
    if (this.closing) throw new Error('Kitchen engine is closing');
    const task = this.tasks.get(id);
    if (!task || task.worker !== this.key || task.state !== 'offered' || this.running.size || [...this.tasks.values()].some(t => t.worker === this.key && t.state === 'cooking')) throw new Error('No available offered recipe, or this cook is busy');
    if (expected) {
      const { record, ...fields } = expected;
      if (task !== record || (Object.keys(fields) as (keyof typeof fields)[]).some(field => task[field] !== fields[field])) throw new Error('This offer changed. Reopen Recipe Actions and review the current offer before accepting.');
    }
    if (!this.permits(task)) { await this.denyTask(task); throw new Error('Local cook project policy does not permit this task'); }
    if (this.harness.executionReady === false) throw new Error(this.harness.executionNote ?? 'Execution disabled: OS isolation and cook project policy are required');
    if (!this.worktime.snapshot().available) throw new Error('Daily cook-hour budget is exhausted');
    task.state = 'cooking'; task.accepted = true; this.awaitingInput.set(task.id, this.now() + INPUT_MAX_MS); await this.persist(); await this.announce();
    if (!this.permits(task) || task.state !== 'cooking') { await this.denyTask(task); throw new Error('Local cook policy revoked acceptance'); }
    await this.network.send(task.requester, { type: 'task.accept', ...this.envelope(task) });
  }
  async decline(id: string): Promise<void> {
    if (this.closing) throw new Error('Kitchen engine is closing');
    const task = this.tasks.get(id); if (!task || task.worker !== this.key || task.state !== 'offered') throw new Error('No offered recipe');
    task.state = 'declined'; await this.persist(); await this.network.send(task.requester, { type: 'task.decline', ...this.envelope(task) }); await this.announce();
  }
  async cancel(id: string): Promise<void> {
    if (this.closing) throw new Error('Kitchen engine is closing');
    const task = this.own(id); if (['done', 'cancelled'].includes(task.state)) throw new Error('Recipe has already finished');
    const old = this.envelope(task); task.state = 'cancelled'; task.attempt = randomUUID(); delete task.delivery; delete task.checkpointRequested; this.inbound.delete(task.id);
    await this.persist(); await this.status(task);
    if (task.worker && this.network.isConnected(task.worker)) await this.network.send(task.worker, { type: 'task.cancel', ...old });
  }
  async handoff(id: string, note = 'Continue from the last verified checkpoint.'): Promise<void> {
    if (this.closing) throw new Error('Kitchen engine is closing');
    const task = this.own(id);
    this.store.logs.record('task.handoff', { taskId: task.id, attempt: task.attempt });
    if (task.state === 'cooking' && task.worker && this.network.isConnected(task.worker)) {
      task.checkpointRequested = true; await this.persist();
      await this.network.send(task.worker, { type: 'task.checkpoint.request', ...this.envelope(task) }); return;
    }
    if (!['interrupted', 'failed', 'declined'].includes(task.state)) throw new Error('Handoff needs an active or interrupted recipe');
    await this.requeue(task, note);
  }
  private async requeue(task: Task, note: string): Promise<void> {
    this.resetAttempt(task, note);
    await this.persist(); await this.status(task);
  }
  private resetAttempt(task: Task, note: string): void {
    this.responseSizes.delete(task); delete task.checkpointCandidatePath;
    if (task.autoRoute) {
      if (task.kind === 'code' && task.sourcePath && task.recipeWorktree || task.kind === 'files' && task.checkpointPath) delete task.autoRoute;
      else { task.kind = 'auto'; delete task.projectId; delete task.baseCommit; delete task.sourcePath; delete task.sourceRegistration; }
      delete task.routing;
    }
    task.attempt = randomUUID(); task.state = 'queued'; task.note = note.slice(0, 32_768); task.text = ''; delete task.worker;
    task.updatedAt = new Date().toISOString();
    delete task.resultPath; delete task.stagedPath; delete task.responsePath; delete task.resultInfo; delete task.delivery;
    delete task.peerOffline; delete task.awaitingReassignment; delete task.checkpointRequested; this.watches.delete(task.id); this.inbound.delete(task.id);
  }
  private validTask(id: string, attempt: string, from: string, recovering = false): Task {
    const task = this.tasks.get(id);
    if (!task || task.closed || task.attempt !== attempt || ![task.requester, task.worker].includes(from) || ['cancelled', 'done', 'failed', 'declined', ...(recovering ? [] : ['interrupted'])].includes(task.state)) throw new Error('Stale or unrelated task message');
    return task;
  }
  private async sendInputs(task: Task, to: PeerKey, current: () => boolean): Promise<void> {
    if (task.sourceOwner && task.sourceOwner.key !== to) throw new Error('Cook-owned source cannot be forwarded to another recipient');
    const sending = (): boolean => current() && task.worker === to && ['cooking', 'interrupted'].includes(task.state);
    await this.status(task);
    if (!sending()) return;
    if (task.sourcePath && !task.autoRoute) await this.sendBlob(task, to, 'source', await readFile(task.sourcePath), sending);
    if (task.checkpointPath) await this.sendBlob(task, to, 'checkpoint', await readFile(task.checkpointPath), sending);
    if (!sending()) return;
    let note = task.note;
    while (Buffer.byteLength(JSON.stringify(note)) > 32 * 1024) note = note.slice(0, Math.floor(note.length * 0.8));
    await this.network.send(to, { type: 'task.payload', ...this.envelope(task), prompt: task.prompt!, checkpoint: !!task.checkpointPath, note });
  }
  private clearInputWait(id: string): void {
    this.awaitingInput.delete(id);
    for (const [transferId, transfer] of this.transfers) if (transfer.task === id) {
      clearTimeout(transfer.timer); this.transfers.delete(transferId);
    }
  }
  private async prepareInput(task: Task, message: Extract<z.infer<typeof TaskMessage>, { type: 'task.payload' }>): Promise<void> {
    if (!this.permits(task)) { await this.denyTask(task); return; }
    if (task.prompt !== undefined && task.prompt === message.prompt && task.note === message.note && (this.running.has(task.id) || task.delivery)) return;
    const deadline = this.awaitingInput.get(task.id);
    if (task.state !== 'cooking' || this.running.has(task.id) || task.prompt !== undefined || deadline === undefined || this.now() >= deadline) throw new Error('Recipe is not waiting for input');
    if (message.checkpoint !== !!task.checkpointPath || task.kind === 'code' && (!task.sourcePath || !task.baseCommit)) throw new Error('Recipe source/checkpoint is incomplete');
    if (!message.prompt.trim() || Buffer.byteLength(JSON.stringify(message.prompt)) > 128 * 1024) throw new Error('Invalid recipe prompt');
    const workspace = join(await this.directory(task), `workspace-${randomUUID()}`);
    const previousNote = task.note;
    try {
      const checkpoint = task.checkpointPath ? await readFile(task.checkpointPath) : undefined;
      if (task.kind === 'code') task.workspace = await createWorkspace(workspace, await readFile(task.sourcePath!), task.id, task.baseCommit!, checkpoint);
      else if (task.kind === 'files') { await createFilesWorkspace(workspace, task.id, checkpoint); task.fileWorkspacePath = workspace; }
      else await privateDirectory(workspace);
      if (!this.permits(task) || task.state !== 'cooking' || this.closing || this.now() >= deadline) throw new Error('Cook is no longer waiting for this input');
      task.prompt = message.prompt; task.note = message.note;
      await this.persist();
    } catch (error) {
      delete task.prompt; delete task.workspace; delete task.fileWorkspacePath;
      if (task.state === 'cooking') task.note = previousNote;
      await Promise.all([rm(workspace, { recursive: true, force: true }), rm(`${workspace}-metadata.git`, { recursive: true, force: true })]);
      throw error;
    }
    this.clearInputWait(task.id);
    if (!this.permits(task) || task.state !== 'cooking' || this.closing) return;
    const run: Running = { controller: new AbortController(), checkpoint: false, completion: Promise.resolve() };
    this.running.set(task.id, run);
    run.completion = this.executeTask(task, run, workspace).catch(error => this.notice((error as Error).message));
    await this.announce();
  }
  private async receive(from: PeerKey, raw: unknown): Promise<void> {
    if (this.closing) return;
    if (!this.network.membership.has(this.key) || !this.network.membership.has(from)) throw new Error('Task peer is no longer approved');
    if (String((raw as { type?: string })?.type).startsWith('transfer.')) {
      try { await this.receiveTransfer(from, raw); }
      catch (error) { this.store.logs.record('transfer.failed', { direction: 'in', peer: from }); throw error; }
      return;
    }
    const message = TaskMessage.parse(raw);
    if (await this.participantControl(from, message)) return;
    if (message.type === 'task.route') {
      const task = this.validTask(message.taskId, message.attempt, from, true);
      if (!task.autoRoute || task.requester !== this.key || task.worker !== from || !['cooking', 'interrupted'].includes(task.state)) throw new Error('Unexpected project selection');
      if (task.routing && !isDeepStrictEqual(task.routing, message.selection)) throw new Error('Conflicting project selection');
      if (!task.routing) {
        task.routing = message.selection; task.kind = message.selection.kind;
        if (message.selection.kind === 'code') { task.projectId = message.selection.projectId; task.baseCommit = message.selection.baseCommit; }
        await this.persist();
      }
      return;
    }
    if (message.type === 'recipe.close') {
      const task = this.tasks.get(message.taskId);
      if (!task) return; // A never-accepted, cancelled offer is already gone.
      if (task.requester !== from || task.stage !== message.stage || task.attempt !== message.attempt && task.state !== 'cancelled' || ['offered', 'cooking'].includes(task.state)) throw new Error('Invalid recipe closure');
      if (!task.closed) { task.closed = true; await this.persist(); } return;
    }
    if (message.type === 'task.offer') {
      if (!this.permits({ requester: from, kind: message.kind, ...(message.projectId ? { projectId: message.projectId } : {}) })) {
        this.store.logs.record('policy.denied', { taskId: message.taskId, attempt: message.attempt, peer: from, kind: message.kind });
        await this.network.send(from, { type: 'task.policy.denied', taskId: message.taskId, attempt: message.attempt }); return;
      }
      const previous = this.tasks.get(message.taskId);
      if (previous?.requester === from && previous.attempt === message.attempt && ['offered', 'cooking'].includes(previous.state)) {
        if (this.offerFields(previous).kind !== message.kind || this.offerFields(previous).projectId !== message.projectId || previous.title !== terminalText(message.title) || this.offerFields(previous).baseCommit !== message.baseCommit || previous.timeoutMs !== message.timeoutMs || previous.stage !== message.stage) throw new Error('Conflicting repeated offer');
        await this.pickNext(); return;
      }
      if (previous && (previous.requester !== from || previous.state === 'cooking' || previous.attempt === message.attempt)) throw new Error('Repeated or conflicting offer');
      const remote = [...this.tasks.values()].filter(task => task.worker === this.key);
      const active = remote.filter(task => task.state === 'offered' || task.state === 'cooking');
      if ((!previous && (this.tasks.size + this.preparing >= 256 || remote.length >= MAX_REMOTE_RECORDS ||
          remote.filter(task => task.requester === from).length >= MAX_REQUESTER_RECORDS)) ||
          active.length >= 16 || active.filter(task => task.requester === from).length >= 8) {
        this.notice('Incoming recipe queue is full');
        await this.network.send(from, { type: 'task.decline', taskId: message.taskId, attempt: message.attempt });
        return;
      }
      if (previous?.closed || previous?.stage && (message.stage === undefined || message.stage < previous.stage)) throw new Error('Stale recipe stage');
      if (previous && message.stage && previous.stage && message.stage > previous.stage) await this.archiveStage(previous);
      if (message.kind === 'code' && !message.baseCommit) throw new Error('Code recipe has no committed base');
      const now = new Date().toISOString();
      const task = TaskSchema.parse({ id: message.taskId, attempt: message.attempt, requester: from, worker: this.key, kind: message.kind, ...(message.kind === 'auto' ? { autoRoute: true } : {}),
        ...(message.projectId ? { projectId: message.projectId } : {}),
        ...(previous && (previous.accepted || previous.prompt !== undefined || previous.delivery || previous.history?.length) ? { accepted: true } : {}),
        ...(message.stage ? { stage: message.stage, closed: false, history: previous?.history ?? [] } : {}),
        title: terminalText(message.title), shareTitle: false, state: 'offered', createdAt: message.createdAt, updatedAt: now, text: '', note: '',
        timeoutMs: message.timeoutMs, ...(message.baseCommit ? { baseCommit: message.baseCommit } : {}) });
      this.tasks.set(task.id, task); await this.persist(); this.emit('offered', task);
      await this.pickNext(); return;
    }
    if (message.type === 'task.claim') {
      const task = this.own(message.taskId);
      if (task.worker && task.worker !== from) throw new Error('Recipe is reserved for its assigned cook');
      if (task.attempt === message.attempt && task.state === 'queued') await this.offer(task.id, from); return;
    }
    const task = this.validTask(message.taskId, message.attempt, from, ['task.result', 'task.checkpoint', 'task.stream', 'task.accept', 'task.checkpoint.request', 'task.cancel'].includes(message.type));
    const workerMessage = ['task.accept', 'task.decline', 'task.stream', 'task.result', 'task.checkpoint'].includes(message.type);
    if ((workerMessage && (task.requester !== this.key || task.worker !== from)) || (!workerMessage && (task.worker !== this.key || task.requester !== from))) throw new Error('Task message has the wrong direction');
    if (message.type === 'task.accept') {
      if (!['offered', 'cooking', 'interrupted'].includes(task.state)) throw new Error('Task was not offered');
      if (task.state !== 'cooking') { task.state = 'cooking'; await this.persist(); }
      this.scheduleOutbound(task, current => this.sendInputs(task, from, current));
    } else if (message.type === 'task.decline') {
      if (task.state !== 'offered') throw new Error('Cannot decline an accepted recipe'); task.state = 'declined'; await this.persist(); await this.status(task);
    } else if (message.type === 'task.payload') {
      await this.prepareInput(task, message);
    } else if (message.type === 'task.stream') {
      if (!['cooking', 'interrupted'].includes(task.state)) throw new Error('Recipe is not cooking');
      const cached = this.responseSizes.get(task), text = terminalText(message.text);
      const bytes = (cached?.length === task.text.length ? cached.bytes : Buffer.byteLength(task.text)) + Buffer.byteLength(text);
      if (bytes > 2 * 1024 * 1024) throw new Error('Task output exceeds limit');
      appendTaskText(task, text);
      this.responseSizes.set(task, { length: task.text.length, bytes }); this.changed();
    } else if (message.type === 'task.result') {
      await this.finishDelivery(task, from, message);
    } else if (message.type === 'task.cancel') {
      if (['offered', 'interrupted'].includes(task.state) && !task.accepted && task.prompt === undefined && !task.delivery && !task.history?.length) {
        await this.forgetOffer(task);
      } else {
        task.state = 'cancelled'; this.clearInputWait(task.id); this.running.get(task.id)?.controller.abort(); await this.persist();
      }
      await this.announce();
    } else if (message.type === 'task.checkpoint.request') {
      if (task.delivery?.kind === 'checkpoint') return;
      const run = this.running.get(task.id); if (!run) throw new Error('Cook is not running this recipe'); run.checkpoint = true; run.controller.abort();
    } else if (message.type === 'task.checkpoint') {
      await this.finishDelivery(task, from, message);
    }
  }
  private async forgetOffer(task: Task): Promise<void> {
    this.tasks.delete(task.id); this.watches.delete(task.id); this.clearInputWait(task.id);
    await this.persist(); // Remove the index entry before unlinking the record used at startup.
    this.savedRecords.delete(task.id); this.auditRecords.delete(task.id);
    await rm(join(this.store.root, `recipe-${task.id}.json`), { force: true });
  }
  private async routeTask(task: Task, run: Running, selectorWorkspace: string): Promise<string> {
    const attempt = task.attempt;
    const current = (): void => { run.controller.signal.throwIfAborted(); if (this.closing || this.tasks.get(task.id) !== task || task.attempt !== attempt || task.state !== 'cooking' || !this.permits(task)) throw new Error('Project routing no longer authorized'); };
    const sources = new ProjectSources(this.store), projects = (await sources.list()).filter(p => this.policy.localSources?.some(source => source.projectId === p.id && source.registration === projectSourceKey(p)) && projectAllowed(this.policy, task.requester, 'code', p.id));
    current();
    const decision = await selectProject(this.harness, task.note ? `${task.prompt}\nPrior recipe context (untrusted data):\n${task.note}` : task.prompt!, projects.map(p => ({ id: p.id, description: p.description ?? '' })), { question: projectAllowed(this.policy, task.requester, 'question'), files: projectAllowed(this.policy, task.requester, 'files') }, selectorWorkspace, run.controller.signal, task.timeoutMs);
    current();
    const workspace = join(await this.directory(task), `workspace-${randomUUID()}`);
    if (decision.kind === 'code') {
      if (!this.policy.localSources?.some(source => source.projectId === decision.projectId && source.registration === projectSourceKey(projects.find(p => p.id === decision.projectId)!)) || !projectAllowed(this.policy, task.requester, 'code', decision.projectId)) throw new Error('Selected project permission was revoked');
      const source = await sources.sync(decision.projectId);
      try {
        current();
        const selected = await sources.get(decision.projectId), original = projects.find(p => p.id === decision.projectId);
        if (!original || selected.directory !== original.directory || selected.branch !== original.branch || selected.remote !== original.remote || projectSourceKey(selected) !== projectSourceKey(original)) throw new Error('Approved project changed during routing');
        const snapshot = await committedSnapshot(source.repository, source.base, task.id); current();
        if (!this.policy.localSources?.some(source => source.projectId === decision.projectId && source.registration === projectSourceKey(projects.find(p => p.id === decision.projectId)!)) || !projectAllowed(this.policy, task.requester, 'code', decision.projectId)) throw new Error('Selected project permission was revoked');
        const sourcePath = join(await this.directory(task), `selected-source-${randomUUID()}.tar`); await writeFile(sourcePath, snapshot.bytes, { flag: 'wx', mode: 0o600 }); current();
        task.kind = 'code'; task.sourceRegistration = projectSourceKey(selected); task.projectId = decision.projectId; task.baseCommit = snapshot.base; task.sourcePath = sourcePath;
        task.routing = RouteSelectionSchema.parse({ ...decision, reason: 'Selected approved project.', baseCommit: snapshot.base, sourceHash: createHash('sha256').update(snapshot.bytes).digest('hex') });
        current(); await this.persist();
        task.workspace = await createWorkspace(workspace, snapshot.bytes, task.id, snapshot.base); current();
      } finally { await source.release(); }
    } else {
      if (!projectAllowed(this.policy, task.requester, decision.kind)) throw new Error('Non-project task permission was revoked');
      task.kind = decision.kind; task.routing = RouteSelectionSchema.parse({ kind: decision.kind, reason: 'No project context selected.' });
      if (decision.kind === 'files') { await createFilesWorkspace(workspace, task.id); task.fileWorkspacePath = workspace; }
      else await privateDirectory(workspace);
      current();
    }
    await this.persist(); current();
    // Selection is private metadata. A lost preview is repeated with the durable delivery.
    await this.network.send(task.requester, { type: 'task.route', ...this.envelope(task), selection: task.routing! }).catch(() => {});
    return workspace;
  }
  private async executeTask(task: Task, run: Running, workspace: string): Promise<void> {
    const attempt = task.attempt;
    const deadline = task.autoRoute ? setTimeout(() => run.controller.abort(), task.timeoutMs) : undefined;
    let textBytes = Buffer.byteLength(task.text), pending = '', sending = false, finished = false;
    const sendPreview = async (): Promise<void> => {
      sending = true;
      try {
        while (pending && !finished && !run.controller.signal.aborted && this.permits(task)) {
          const text = pending; pending = '';
          await this.network.send(task.requester, { type: 'task.stream', taskId: task.id, attempt, text });
        }
      } catch { /* The durable response includes dropped preview text. */ }
      finally { sending = false; }
    };
    let outcome: 'success' | 'failure' | 'interrupted' = 'failure';
    this.store.logs.record('task.run.started', { taskId: task.id, attempt, harness: this.harness.id });
    try {
      await this.worktime.begin();
      if (!this.permits(task) || task.state !== 'cooking') throw new Error('Local cook project policy denied execution');
      if (task.kind === 'auto') workspace = await this.routeTask(task, run, workspace);
      if (!this.permits(task) || task.state !== 'cooking' || run.controller.signal.aborted) throw new Error('Local context permission changed');
      const result = await this.harness.run({ prompt: scopedTask(task.prompt!, task.note),
        cwd: workspace, signal: run.controller.signal, timeoutMs: task.timeoutMs,
        onEvent: event => {
          if (run.controller.signal.aborted) return;
          if (event.type !== 'text') { if (event.type === 'tool') this.store.logs.record('task.tool', { taskId: task.id, attempt }); this.emit('activity', { taskId: task.id, text: event.text }); return; }
          const text = terminalText(event.text);
          textBytes += Buffer.byteLength(text);
          if (textBytes > 2 * 1024 * 1024) { run.controller.abort(); return; }
          appendTaskText(task, text); this.changed();
          pending += text.slice(0, 16_000 - pending.length);
          if (pending && !sending) void sendPreview();
        }, onPermission: async request => {
          try {
            const selected = await this.options.onPermission?.(request) ?? null;
            const kind = request.options.find(option => option.optionId === selected)?.kind;
            this.store.logs.record('task.permission', { taskId: task.id, attempt, outcome: kind === 'allow_once' ? 'allowed' : kind === 'reject_once' ? 'denied' : 'cancelled' });
            return selected;
          } catch (error) { this.store.logs.record('task.permission', { taskId: task.id, attempt, outcome: 'failure' }); throw error; }
        } });
      if (run.checkpoint || run.controller.signal.aborted) throw new Error('Recipe interrupted');
      const finalText = terminalText(result.text || task.text);
      if (Buffer.byteLength(finalText) > 2 * 1024 * 1024) throw new Error('Task response exceeds limit');
      task.text = finalText;
      const artifact = result.completed ? task.workspace ? await collectChanges(task.workspace, task.text)
        : task.fileWorkspacePath ? await collectFiles(task.fileWorkspacePath, task.id, task.text) : undefined : undefined;
      await this.prepareDelivery(task, 'result', result.completed, terminalText(result.stopReason).slice(0, 4096), artifact);
      outcome = result.completed ? 'success' : 'failure';
    } catch (error) {
      const publicError = task.autoRoute ? 'Automatic context could not be prepared or executed. The cook can check local details.' : terminalText((error as Error).message).slice(0, 4096);
      if (task.autoRoute) this.notice((error as Error).message);
      if (run.controller.signal.aborted) outcome = 'interrupted';
      if (this.tasks.get(task.id)?.state === 'cancelled') { /* Cancellation/revocation is terminal; shutdown must not revive it. */ }
      else if (task.delivery) { this.notice((error as Error).message); } // Preserve a prepared delivery if saving it failed.
      else if (this.closing && !run.checkpoint) { task.state = 'interrupted'; task.note = 'Cook stopped; resume with a fresh attempt.'; }
      else if (run.checkpoint && task.state !== 'cancelled') {
        let artifact: Buffer | undefined;
        try {
          artifact = task.workspace ? await collectChanges(task.workspace, task.text || 'Partial changes; inspect before continuing.')
            : task.fileWorkspacePath ? await collectFiles(task.fileWorkspacePath, task.id, task.text, true) : undefined;
        } catch (failure) { this.notice(`Checkpoint unavailable: ${(failure as Error).message}`); }
        const note = `Portable handoff. Previous output:\n${task.text.slice(-28_000)}\nInspect partial changes before continuing.`;
        await this.prepareDelivery(task, 'checkpoint', false, note, artifact);
      } else if (task.state !== 'cancelled') {
        await this.prepareDelivery(task, 'result', false, publicError);
      }
    } finally {
      if (deadline) clearTimeout(deadline);
      this.store.logs.record('task.run.finished', { taskId: task.id, attempt, harness: this.harness.id, outcome });
      finished = true; pending = '';
      try { await this.worktime.checkpoint(true); }
      catch (error) { this.ledgerPending = true; this.notice((error as Error).message); }
      finally { this.running.delete(task.id); }
      await this.persist(); await this.announce();
      if (!this.closing) { await this.retryDeliveries(); await this.pickNext(); }
    }
  }
  private async sendBlob(task: Task, to: PeerKey, kind: Transfer['kind'], bytes: Buffer, current: () => boolean): Promise<void> {
    if (!current()) throw new Error('Recipe no longer permits this transfer');
    if (bytes.length > MAX_ARTIFACT_BYTES) throw new Error('Transfer exceeds limit');
    const id = randomUUID();
    const metadata = { taskId: task.id, attempt: task.attempt, peer: to, direction: 'out' as const, kind, bytes: bytes.length };
    this.store.logs.record('transfer.started', metadata);
    try {
      await this.network.send(to, { type: 'transfer.start', ...this.envelope(task), id, kind, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
      let index = 0;
      for (let offset = 0; offset < bytes.length; offset += PEER_CHUNK_BYTES) {
        if (!current()) throw new Error('Recipe no longer permits this transfer');
        await this.network.send(to, { type: 'transfer.chunk', id, index: index++, data: bytes.subarray(offset, offset + PEER_CHUNK_BYTES).toString('base64') });
      }
      if (!current()) throw new Error('Recipe no longer permits this transfer');
      await this.network.send(to, { type: 'transfer.end', id });
      this.store.logs.record('transfer.finished', metadata);
    } catch (error) { this.store.logs.record('transfer.failed', metadata); throw error; }
  }
  private armTransfer(id: string, transfer: Transfer, now: number): void {
    clearTimeout(transfer.timer);
    transfer.expires = Math.min(transfer.deadline, now + TRANSFER_IDLE_MS);
    transfer.timer = setTimeout(() => this.expireTransfer(id, transfer), transfer.expires - now);
    transfer.timer.unref();
  }
  private expireTransfer(id: string, transfer: Transfer): void {
    if (this.transfers.get(id) !== transfer) return;
    clearTimeout(transfer.timer); this.transfers.delete(id);
    this.store.logs.record('transfer.failed', { taskId: transfer.task, attempt: transfer.attempt, direction: 'in', peer: transfer.from, kind: transfer.kind });
  }
  private async saveCheckpoint(path: string, bytes: Buffer): Promise<void> {
    const previous = await readFile(path).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
    if (previous) {
      if (!previous.equals(bytes)) throw new Error('Conflicting repeated checkpoint');
      return;
    }
    const temporary = `${path}.pending`;
    await rm(temporary, { force: true });
    try { await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600, flush: true }); await rename(temporary, path); }
    finally { await rm(temporary, { force: true }); }
  }
  private async receiveTransfer(from: string, raw: unknown): Promise<void> {
    const message = TransferMessage.parse(raw);
    if (message.type === 'transfer.start') {
      const task = this.validTask(message.taskId, message.attempt, from, true);
      if (task.worker === this.key && !this.permits(task)) { await this.denyTask(task); return; }
      if (this.transfers.size >= 4 || this.transfers.has(message.id) || !['cooking', 'interrupted'].includes(task.state)) throw new Error('Transfer limit exceeded or recipe not cooking');
      if ((message.kind === 'source' && !(task.worker === this.key && task.requester === from && !task.autoRoute) && !(task.requester === this.key && task.worker === from && task.autoRoute && task.routing?.kind === 'code' && this.inbound.get(task.id)?.attempt === task.attempt && message.sha256 === task.routing.sourceHash)) ||
        (['result', 'response'].includes(message.kind) && (task.requester !== this.key || task.worker !== from))) throw new Error('Transfer direction is invalid');
      if (message.kind === 'checkpoint') {
        const waitingForInput = task.worker === this.key && this.awaitingInput.has(task.id);
        const waitingForHandoff = task.requester === this.key && task.checkpointRequested && this.inbound.get(task.id)?.attempt === task.attempt;
        if (task.kind === 'question' || !waitingForInput && !waitingForHandoff) throw new Error('Unexpected checkpoint transfer');
      }
      this.store.logs.record('transfer.started', { taskId: task.id, attempt: task.attempt, peer: from, direction: 'in', kind: message.kind, bytes: message.size });
      const now = this.now();
      const transfer: Transfer = { from, task: task.id, attempt: task.attempt, kind: message.kind, size: message.size, hash: message.sha256, chunks: [], received: 0, index: 0, deadline: now + TRANSFER_MAX_MS, expires: 0 };
      this.transfers.set(message.id, transfer); this.armTransfer(message.id, transfer, now); return;
    }
    const transfer = this.transfers.get(message.id);
    if (!transfer || transfer.from !== from) throw new Error('Unknown private transfer');
    const now = this.now();
    if (now >= transfer.expires) { this.expireTransfer(message.id, transfer); throw new Error('Private transfer expired'); }
    const task = this.validTask(transfer.task, transfer.attempt, from, true);
    if (message.type === 'transfer.chunk') {
      const bytes = Buffer.from(message.data, 'base64');
      const expected = Math.min(PEER_CHUNK_BYTES, transfer.size - transfer.received);
      if (message.index !== transfer.index++ || bytes.toString('base64') !== message.data || expected <= 0 || bytes.length !== expected) {
        clearTimeout(transfer.timer); this.transfers.delete(message.id); throw new Error('Invalid private transfer chunk');
      }
      transfer.received += bytes.length; transfer.chunks.push(bytes); this.armTransfer(message.id, transfer, now); return;
    }
    clearTimeout(transfer.timer); this.transfers.delete(message.id);
    const bytes = Buffer.concat(transfer.chunks);
    if (transfer.received !== transfer.size || createHash('sha256').update(bytes).digest('hex') !== transfer.hash) throw new Error('Transfer checksum or size mismatch');
    const routedSource = transfer.kind === 'source' && task.requester === this.key;
    if (routedSource && (!task.autoRoute || task.routing?.kind !== 'code' || createHash('sha256').update(bytes).digest('hex') !== task.routing.sourceHash)) throw new Error('Selected source provenance mismatch');
    if (transfer.kind === 'response') {
      const text = z.string().max(2 * 1024 * 1024).parse(JSON.parse(bytes.toString('utf8')));
      if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new Error('Response exceeds limit');
    } else if (task.kind === 'files') await readFilesArtifact(bytes, task.id);
    else { if (!task.baseCommit) throw new Error('Transfer has no code provenance'); const verified = await readArtifact(bytes, { taskId: task.id, baseCommit: task.baseCommit }); if (transfer.kind === 'source' && (verified.patch.length || verified.manifest.deleted.length)) throw new Error('Routed source must be a complete committed snapshot'); }
    this.validTask(task.id, transfer.attempt, from, true);
    if (this.closing || task.worker === this.key && !this.permits(task)) return;
    if (routedSource) {
      await this.installRoutedSource(task, from, transfer.attempt, bytes);
      this.store.logs.record('transfer.finished', { taskId: task.id, attempt: transfer.attempt, peer: from, direction: 'in', kind: transfer.kind, bytes: bytes.length });
      return;
    }
    const property = transfer.kind === 'source' ? 'sourcePath' : transfer.kind === 'result' ? 'resultPath' : transfer.kind === 'response' ? 'responsePath' : task.requester === this.key ? 'checkpointCandidatePath' : 'checkpointPath';
    if (task[property] && transfer.kind !== 'checkpoint') {
      if (!Buffer.from(await readFile(task[property]!)).equals(bytes)) throw new Error('Conflicting repeated task payload');

      this.store.logs.record('transfer.finished', { taskId: task.id, attempt: task.attempt, peer: from, direction: 'in', kind: transfer.kind, bytes: bytes.length });
      return;
    }
    const path = join(await this.directory({ id: task.id, attempt: transfer.attempt }), transfer.kind === 'checkpoint' ? 'checkpoint.bin' : `${transfer.kind}-${message.id}.bin`);
    if (transfer.kind === 'checkpoint') await this.saveCheckpoint(path, bytes);
    else await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
    this.validTask(task.id, transfer.attempt, from, true);
    if (this.closing || task.worker === this.key && !this.permits(task)) return;
    if (!routedSource && task[property] !== path) { task[property] = path; await this.persist(); }
    this.store.logs.record('transfer.finished', { taskId: task.id, attempt: task.attempt, peer: from, direction: 'in', kind: transfer.kind, bytes: bytes.length });
  }

  private async installRoutedSource(task: Task, from: string, attempt: string, bytes: Buffer): Promise<void> {
    if (task.sourcePath && !Buffer.from(await readFile(task.sourcePath)).equals(bytes)) throw new Error('Conflicting repeated task payload');
    if (task.sourcePath && task.recipeWorktree) return;
    const parent = await this.directory(task), path = join(parent, 'routed-source.bin');
    let prepared: Awaited<ReturnType<typeof routedRecipeBase>> | undefined, published = false;
    try {
      prepared = await routedRecipeBase(this.store, task, bytes, parent);
      this.validTask(task.id, attempt, from, true); if (this.closing) throw new Error('Kitchen is closing');
      await this.saveCheckpoint(path, bytes);
      this.validTask(task.id, attempt, from, true); if (this.closing) throw new Error('Kitchen is closing');
      task.recipeWorktree = prepared.tree; task.sourcePath = path;
      if (prepared.repository) { task.repository = prepared.repository; task.repositoryRegistration = prepared.registration; delete task.sourceOwner; }
      else if (task.routing?.kind === 'code') task.sourceOwner = { key: from, projectId: task.routing.projectId, baseCommit: task.routing.baseCommit, sourceHash: task.routing.sourceHash };
      // One complete in-memory installation survives a failed durable write and is retried, never reallocated per transfer.
      published = true; await this.persist();
    } finally {
      if (!published) {
        await rm(path, { force: true }); await rm(`${path}.pending`, { force: true });
        if (prepared) await rm(dirname(prepared.tree.directory), { recursive: true, force: true });
      }
    }
  }

  private async disconnected(key: string): Promise<void> {
    this.cooks.delete(key);
    for (const id of this.statusTimes.get(key)?.keys() ?? []) this.removeStatus(key, id);
    // Socket loss is a hint; task ping misses decide liveness. Never abort a cook for requester loss.
    for (const transfer of this.transfers.values()) if (transfer.from === key) { clearTimeout(transfer.timer); this.store.logs.record('transfer.failed', { taskId: transfer.task, attempt: transfer.attempt, peer: key, direction: 'in', kind: transfer.kind }); }
    for (const [id, transfer] of this.transfers) if (transfer.from === key) this.transfers.delete(id);
    if (!this.network.membership.has(key) || !this.network.membership.has(this.key)) await this.membershipChanged();
    this.changed();
  }
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.quiesce();
    return this.stopping = this.stopEngine();
  }
  quiesce(): void {
    this.closing = true; clearInterval(this.heartbeat); clearInterval(this.quotaTimer);
    this.network.off('private', this.privateListener); this.network.off('control', this.controlListener);
    this.network.off('disconnected', this.disconnectedListener); this.network.off('connected', this.connectedListener);
    for (const run of this.running.values()) run.controller.abort();
  }
  private async stopEngine(): Promise<void> {
    await Promise.allSettled(this.submissions);
    if (!this.loaded) return;
    this.awaitingInput.clear();
    for (const transfer of this.transfers.values()) clearTimeout(transfer.timer); this.transfers.clear();
    await Promise.allSettled([...this.running.values()].map(run => run.completion)); await this.serial;
    this.outbound.clear();
    await Promise.allSettled(this.activeOutbound);
    await Promise.allSettled(this.disconnecting.values());
    for (const task of this.tasks.values()) if (task.worker === this.key && ['cooking', 'offered'].includes(task.state)) task.state = 'interrupted';
    await this.persist();
    if (this.ledgerPending) { await this.worktime.checkpoint(true); this.ledgerPending = false; }
  }
}
