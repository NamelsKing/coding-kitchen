import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, unlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

const DAY = 86_400_000;
export const DEFAULT_LOG_POLICY = Object.freeze({ retentionDays: 7, maxFileBytes: 1_048_576, maxLines: 10_000, maxFiles: 14, maxTotalBytes: 10_485_760 });
const Policy = z.object({
  retentionDays: z.number().int().min(1).max(365), maxFileBytes: z.number().int().min(512).max(16 * 1024 * 1024),
  maxLines: z.number().int().min(1).max(100_000), maxFiles: z.number().int().min(1).max(100),
  maxTotalBytes: z.number().int().min(512).max(100 * 1024 * 1024),
}).strict().refine(p => p.maxTotalBytes >= p.maxFileBytes, 'Total log budget must fit one segment');
export type LogPolicy = z.infer<typeof Policy>;
export interface LogOptions { policy?: Partial<LogPolicy>; now?(): number; maintenanceMs?: number }

export const AUDIT_COMMANDS = ['followup', 'close', 'stage', 'submit', 'to', 'help', 'config', 'settings', 'logs', 'refresh', 'quit', 'use', 'sync', 'repo', 'files', 'question', 'project', 'projects', 'questions', 'file-tasks', 'title', 'share-title', 'show', 'allow', 'deny', 'auto', 'limits', 'hours', 'recovery', 'export', 'usage', 'harness', 'accept', 'decline', 'cancel', 'handoff', 'offer', 'claim', 'admit', 'suggest', 'remove', 'lock', 'vote', 'apply', 'pr', 'invite', 'unknown'] as const;
const EventName = z.enum(['store.open', 'store.close', 'session.starting', 'session.started', 'session.stopping', 'session.stopped', 'session.failed',
  'peer.connected', 'peer.disconnected', 'peer.join', 'network.warning', 'network.rejected', 'membership.changed', 'membership.proposal', 'membership.vote',
  'settings.changed', 'policy.changed', 'policy.denied', 'command.finished', 'task.changed', 'task.run.started', 'task.run.finished', 'task.permission', 'task.tool', 'task.handoff',
  'transfer.started', 'transfer.finished', 'transfer.failed', 'engine.warning', 'log.dropped', 'log.invalid']);
export type AuditEvent = z.infer<typeof EventName>;
// No free-form strings: even a valid remote task can contain secrets in its title or errors.
const Metadata = z.object({
  taskId: z.string().uuid().optional(), attempt: z.string().uuid().optional(), peer: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  kind: z.enum(['question', 'code', 'files', 'auto', 'source', 'checkpoint', 'result', 'response']).optional(),
  state: z.enum(['queued', 'offered', 'cooking', 'done', 'declined', 'cancelled', 'interrupted', 'failed']).optional(),
  delivery: z.enum(['pending', 'acknowledged', 'discarded']).optional(), offline: z.boolean().optional(),
  direction: z.enum(['in', 'out']).optional(), outcome: z.enum(['success', 'failure', 'interrupted', 'allowed', 'denied', 'cancelled']).optional(),
  harness: z.enum(['codex', 'claude', 'cursor', 'pi', 'custom']).optional(), command: z.enum(AUDIT_COMMANDS).optional(),
  action: z.enum(['admit', 'remove', 'lock']).optional(), approved: z.boolean().optional(), auto: z.boolean().optional(),
  autoReassign: z.boolean().optional(), discloseAllowance: z.boolean().optional(), dailyHours: z.number().min(0).max(24).nullable().optional(),
  epoch: z.number().int().nonnegative().optional(), members: z.number().int().min(0).max(128).optional(), locked: z.boolean().optional(),
  bytes: z.number().int().min(0).max(16 * 1024 * 1024).optional(), count: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
});
export type AuditMetadata = z.infer<typeof Metadata>;
const MANAGED = /^events-(\d{8}T\d{9}Z)-[a-f0-9-]{36}\.jsonl$/;
export const LOG_WARNING = 'Operational logging failed; some events may be missing. Check the private logs directory and available disk space.';
interface Segment { name: string; created: number; size: number; ino: number; dev: number }
interface Active extends Segment { handle: FileHandle; lines: number; day: string }

/** Best-effort local diagnostics, never a transcript or a tamper-proof audit trail. */
export class AuditLog extends EventEmitter {
  readonly policy: LogPolicy;
  private now: () => number;
  private serial = Promise.resolve(); private pending = 0; private dropped = 0;
  private active: Active | undefined; private directory?: { ino: number; dev: number }; private timer?: NodeJS.Timeout;
  private opened = false; private closing = false; private failed = false;
  constructor(readonly root: string, private options: LogOptions = {}) {
    super(); this.policy = Policy.parse({ ...DEFAULT_LOG_POLICY, ...options.policy }); this.now = options.now ?? Date.now;
  }
  async open(): Promise<void> {
    if (this.opened || this.closing) throw new Error('Log is already open or closed');
    try {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      const info = await lstat(this.root);
      if (!info.isDirectory() || info.isSymbolicLink() || process.platform !== 'win32' && (info.mode & 0o077)) throw new Error();
      this.directory = { ino: info.ino, dev: info.dev };
      await this.prune(); this.opened = true;
      const interval = this.options.maintenanceMs ?? 60_000;
      if (!Number.isFinite(interval) || interval < 1 || interval > 60_000) throw new Error();
      this.timer = setInterval(() => { void this.maintain(); }, interval); this.timer.unref();
    } catch { this.opened = false; throw new Error(LOG_WARNING); }
  }
  record(event: AuditEvent, data: AuditMetadata = {}): void {
    if (!this.opened || this.closing) return;
    if (this.pending >= 1024) { this.dropped = Math.min(Number.MAX_SAFE_INTEGER, this.dropped + 1); return; }
    const name = EventName.safeParse(event), metadata = Metadata.safeParse(data);
    const candidate = this.line(name.success && metadata.success ? name.data : 'log.invalid', name.success && metadata.success ? metadata.data : {});
    const line = Buffer.byteLength(candidate) <= this.policy.maxFileBytes ? candidate : this.line('log.invalid', {});
    this.enqueue(async () => {
      if (this.dropped) { const count = this.dropped; this.dropped = 0; await this.append(this.line('log.dropped', { count })); }
      await this.append(line);
    });
  }
  private line(event: AuditEvent, data: AuditMetadata): string { return `${JSON.stringify({ version: 1, time: new Date(this.now()).toISOString(), event, ...data })}\n`; }
  private enqueue(operation: () => Promise<void>): Promise<void> {
    this.pending++;
    this.serial = this.serial.then(operation).then(() => { this.failed = false; }).catch(() => {
      if (!this.failed) { this.failed = true; this.emit('warning', LOG_WARNING); }
    }).finally(() => { this.pending--; });
    return this.serial;
  }
  async flush(): Promise<void> { await this.serial; }
  maintain(): Promise<void> {
    if (!this.opened || this.closing || this.pending >= 1024) return this.serial;
    return this.enqueue(() => this.prune());
  }
  private async checkDirectory(): Promise<void> {
    const info = await lstat(this.root);
    if (!info.isDirectory() || info.isSymbolicLink() || info.ino !== this.directory?.ino || info.dev !== this.directory.dev || process.platform !== 'win32' && (info.mode & 0o077)) throw new Error();
  }
  private async segments(): Promise<Segment[]> {
    await this.checkDirectory();
    const entries: Segment[] = [];
    for (const name of await readdir(this.root)) {
      const match = MANAGED.exec(name); if (!match) continue;
      const info = await lstat(join(this.root, name));
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || process.platform !== 'win32' && (info.mode & 0o077)) throw new Error();
      const stamp = match[1]!, iso = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}.${stamp.slice(15, 18)}Z`;
      const created = Date.parse(iso); if (!Number.isFinite(created) || new Date(created).toISOString() !== iso) throw new Error();
      entries.push({ name, created, size: info.size, ino: info.ino, dev: info.dev });
    }
    return entries.sort((a, b) => a.created - b.created || a.name.localeCompare(b.name));
  }
  private async closeSegment(): Promise<void> { const active = this.active; this.active = undefined; await active?.handle.close(); }
  private async prune(reserveBytes = 0): Promise<void> {
    const entries = await this.segments();
    if (this.active && this.now() - this.active.created >= this.policy.retentionDays * DAY) await this.closeSegment();
    let count = entries.length, bytes = entries.reduce((sum, entry) => sum + entry.size, 0);
    for (const entry of entries) {
      if (entry.name === this.active?.name) continue;
      if (this.now() - entry.created < this.policy.retentionDays * DAY && entry.size <= this.policy.maxFileBytes && count <= this.policy.maxFiles && bytes + reserveBytes <= this.policy.maxTotalBytes) continue;
      // unlink does not follow a symlink; recheck identity to preserve replaced files.
      const info = await lstat(join(this.root, entry.name));
      if (!info.isFile() || info.nlink !== 1 || info.ino !== entry.ino || info.dev !== entry.dev) throw new Error();
      await unlink(join(this.root, entry.name)); count--; bytes -= entry.size;
    }
    if (count > this.policy.maxFiles || bytes + reserveBytes > this.policy.maxTotalBytes) throw new Error();
  }
  private async append(line: string): Promise<void> {
    const size = Buffer.byteLength(line), day = new Date(this.now()).toISOString().slice(0, 10);
    if (size > this.policy.maxFileBytes) throw new Error();
    if (this.active && (this.active.day !== day || this.active.lines >= this.policy.maxLines || this.active.size + size > this.policy.maxFileBytes)) await this.closeSegment();
    await this.prune();
    if (!this.active) {
      const created = this.now(), stamp = new Date(created).toISOString().replace(/[-:.]/g, '');
      const name = `events-${stamp}-${randomUUID()}.jsonl`, handle = await open(join(this.root, name), 'wx', 0o600);
      try { const info = await handle.stat(); this.active = { name, handle, created, day, lines: 0, size: 0, ino: info.ino, dev: info.dev }; }
      catch (error) { await handle.close(); throw error; }
    }
    await this.prune(size);
    const active = this.active!, info = await lstat(join(this.root, active.name));
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.ino !== active.ino || info.dev !== active.dev || info.size !== active.size) throw new Error();
    try { await active.handle.writeFile(line); }
    catch (error) {
      // A failed write may already have appended bytes. Never append to that
      // segment again; retain it for normal retention and start fresh later.
      await this.closeSegment().catch(() => {});
      throw error;
    }
    active.size += size; active.lines++;
  }
  async close(): Promise<void> {
    if (this.closing) return this.flush();
    this.closing = true; clearInterval(this.timer); await this.flush();
    try { await this.active?.handle.sync(); } catch { this.emit('warning', LOG_WARNING); }
    try { await this.closeSegment(); } catch { this.emit('warning', LOG_WARNING); }
    this.opened = false;
  }
}
