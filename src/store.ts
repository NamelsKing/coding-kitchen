import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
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
  const file = await open(temp, 'wx', 0o600);
  try { await file.writeFile(`${JSON.stringify(data, null, 2)}\n`); await file.sync(); }
  finally { await file.close(); }
  try { await rename(temp, path); } finally { await rm(temp, { force: true }); }
}

/** One process owns a state directory. Runtime data never belongs in the shared source tree. */
export class KitchenStore {
  readonly root: string;
  readonly logs: AuditLog;
  identity!: Identity;
  private lockToken: string | null = null;
  private writes = Promise.resolve();
  constructor(root: string, options: LogOptions = {}) { this.root = resolve(root); this.logs = new AuditLog(join(this.root, 'logs'), options); }
  async open(lock = true): Promise<void> {
    await privateDirectory(this.root);
    this.identity = await loadIdentity(this.root);
    if (!lock) return;
    const path = join(this.root, 'process.lock');
    const token = randomUUID();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const file = await open(path, 'wx', 0o600);
        try { await file.writeFile(JSON.stringify({ pid: process.pid, token })); } finally { await file.close(); }
        this.lockToken = token;
        try { await this.logs.open(); this.logs.record('store.open'); }
        catch (failure) { await rm(path); this.lockToken = null; throw failure; }
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const saved = z.object({ pid: z.number().int().positive(), token: z.string().uuid() }).parse(await readPrivateJson(path));
        try { process.kill(saved.pid, 0); }
        catch (check) {
          if ((check as NodeJS.ErrnoException).code !== 'ESRCH') throw new Error('Cannot verify state-directory owner');
          await rm(path); continue;
        }
        throw new Error('This state directory is already open in another kitchen process');
      }
    }
    throw new Error('Could not acquire state-directory lock');
  }
  async settings(): Promise<Settings | null> {
    try { return SettingsSchema.parse(await readPrivateJson(join(this.root, 'kitchen.json'))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  }
  saveSettings(settings: Settings): Promise<void> { return this.save('kitchen.json', SettingsSchema.parse(settings)); }
  save(name: string, value: unknown): Promise<void> {
    if (!/^[a-z0-9][a-z0-9.-]*\.json$/.test(name)) throw new Error('Invalid state record name');
    const snapshot = structuredClone(value);
    const next = this.writes.then(() => atomicJson(join(this.root, name), snapshot));
    this.writes = next.catch(() => {}); return next;
  }
  async read(name: string): Promise<unknown | null> {
    if (!/^[a-z0-9][a-z0-9.-]*\.json$/.test(name)) throw new Error('Invalid state record name');
    try { return await readPrivateJson(join(this.root, name)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  }
  async close(): Promise<void> {
    await this.writes;
    if (!this.lockToken) return;
    this.logs.record('store.close'); await this.logs.close();
    const path = join(this.root, 'process.lock');
    const saved = await readPrivateJson(path) as { token?: string };
    if (saved.token === this.lockToken) await rm(path);
    this.lockToken = null;
  }
}
