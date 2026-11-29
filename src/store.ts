import { AsyncLocalStorage } from 'node:async_hooks';
import { chmod, link, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { HistorySchema, InviteSchema } from './membership.js';
import { loadIdentity, type Identity } from './identity.js';
import { AuditLog, type LogOptions } from './logging.js';
import { ProjectPolicySchema } from './project-policy.js';

export const SettingsSchema = z.object({
  version: z.literal(1), name: z.string().trim().min(1).max(48).regex(/^[^\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+$/),
  harness: z.enum(['codex', 'claude', 'cursor', 'pi']),
  auto: z.boolean(), discloseAllowance: z.boolean(),
  dailyHours: z.number().min(0).max(24).nullable().optional(), autoReassign: z.boolean().optional(), cookTimeZone: z.string().max(100).optional(),
  projectPolicy: ProjectPolicySchema.optional(),
  execution: z.enum(['cloud-preferred', 'cloud-only', 'container']).optional(),
  invite: InviteSchema, history: HistorySchema,
  ballots: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)), frozen: z.boolean(),
}).strict();
export type Settings = z.infer<typeof SettingsSchema>;

export async function privateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('State directory must be a real directory');
  if (process.platform !== 'win32' && (info.mode & 0o077)) throw new Error('State directory must have private permissions (0700)');
}
export async function readPrivateJson(path: string): Promise<unknown> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 16 * 1024 * 1024) throw new Error('Invalid state file');
  if (process.platform !== 'win32' && (info.mode & 0o077)) throw new Error('State file must have private permissions (0600)');
  return JSON.parse(await readFile(path, 'utf8')) as unknown;
}
export async function atomicJson(path: string, data: unknown): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temp, 'wx', 0o600);
    try { await file.writeFile(`${JSON.stringify(data, null, 2)}\n`); await file.sync(); }
    finally { await file.close(); }
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}

/** One process owns a state directory. Runtime data never belongs in the shared source tree. */
export class KitchenStore {
  readonly root: string;
  readonly logs: AuditLog;
  identity!: Identity;
  private lockToken: string | null = null;
  private ownership?: DatabaseSync;
  private writes = Promise.resolve();
  private acceptingOperations = true;
  private closing?: Promise<void>;
  private operations = new Set<Promise<unknown>>();
  private context = new AsyncLocalStorage<{ active: boolean }>();
  operation<T>(action: () => Promise<T>): Promise<T> {
    if (!this.acceptingOperations && !this.context.getStore()?.active) return Promise.reject(new Error('Kitchen store is closing'));
    const token = { active: true };
    const work = this.context.run(token, () => Promise.resolve().then(action)).finally(() => {
      token.active = false; this.operations.delete(work);
    });
    this.operations.add(work); return work;
  }
  quiesce(): void { this.acceptingOperations = false; }
  async drainOperations(): Promise<void> {
    while (this.operations.size) await Promise.allSettled(this.operations);
  }
  constructor(root: string, options: LogOptions = {}) { this.root = resolve(root); this.logs = new AuditLog(join(this.root, 'logs'), options); }
  async open(lock = true): Promise<void> {
    if (this.closing) throw new Error('Kitchen store is closed; create a new store instance');
    await privateDirectory(this.root);
    if (!lock) { this.identity = await loadIdentity(this.root); return; }
    if (this.ownership) throw new Error('This state directory is already open in another kitchen process');
    // A persistent SQLite inode supplies an OS-held exclusive lock across process crashes.
    // Never replace or unlink the database, including on clean shutdown.
    const dbPath = join(this.root, 'ownership.sqlite');
    const info = await lstat(dbPath).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
    if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)) throw new Error('Invalid state-directory ownership file');
    const { DatabaseSync } = await import('node:sqlite');
    const database = new DatabaseSync(dbPath);
    try {
      database.exec('BEGIN EXCLUSIVE');
    } catch (error) {
      database.close();
      if ((error as { errcode?: number }).errcode === 5) throw new Error('This state directory is already open in another kitchen process');
      throw error;
    }
    const path = join(this.root, 'process.lock'), token = randomUUID();
    const temporary = join(this.root, `owner-${token}.tmp`);
    try {
      await chmod(dbPath, 0o600);
      // Older releases own process.lock directly. Refuse service while their owner is alive.
      const owner = await readPrivateJson(path).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
      if (owner !== undefined) {
        const saved = z.object({ pid: z.number().int().positive(), token: z.string().uuid() }).parse(owner);
        let alive = true;
        try { process.kill(saved.pid, 0); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw new Error('Cannot verify state-directory owner');
          alive = false;
        }
        if (alive) throw new Error('This state directory is already open in another kitchen process');
        await rm(path);
      }
      const file = await open(temporary, 'wx', 0o600);
      try {
        try { await file.writeFile(JSON.stringify({ pid: process.pid, token })); await file.sync(); }
        finally { await file.close(); }
        await link(temporary, path); this.lockToken = token;
      } finally { await rm(temporary, { force: true }); }
      this.identity = await loadIdentity(this.root);
      await (await import('./kitchen-lifecycle.js')).finishKitchenArchive(this);
      await this.logs.open(); this.logs.record('store.open');
      this.ownership = database;
    } catch (error) {
      try { if (this.lockToken === token) await rm(path); }
      finally { this.lockToken = null; database.close(); }
      throw error;
    }
  }
  async settings(): Promise<Settings | null> {
    try { return SettingsSchema.parse(await readPrivateJson(join(this.root, 'kitchen.json'))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  }
  saveSettings(settings: Settings): Promise<void> { return this.save('kitchen.json', SettingsSchema.parse(settings)); }
  save(name: string, value: unknown): Promise<void> {
    if (!/^[a-z0-9][a-z0-9.-]*\.json$/.test(name)) throw new Error('Invalid state record name');
    if (this.closing && !this.context.getStore()?.active) return Promise.reject(new Error('Kitchen store is closing'));
    const snapshot = structuredClone(value);
    const next = this.writes.then(() => atomicJson(join(this.root, name), snapshot));
    this.writes = next.catch(() => {}); return next;
  }
  async read(name: string): Promise<unknown | null> {
    if (!/^[a-z0-9][a-z0-9.-]*\.json$/.test(name)) throw new Error('Invalid state record name');
    try { return await readPrivateJson(join(this.root, name)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  }
  close(): Promise<void> {
    this.quiesce();
    return this.closing ??= this.closeStore();
  }
  private async closeStore(): Promise<void> {
    await this.drainOperations();
    await this.writes;
    if (!this.lockToken) return;
    try {
      this.logs.record('store.close'); await this.logs.close();
      const path = join(this.root, 'process.lock');
      const saved = await readPrivateJson(path) as { token?: string };
      if (saved.token === this.lockToken) await rm(path);
    } finally {
      this.lockToken = null; this.ownership?.close(); delete this.ownership;
    }
  }
}
