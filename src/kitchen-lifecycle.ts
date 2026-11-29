import { lstat, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { atomicJson, privateDirectory, readPrivateJson, SettingsSchema, type KitchenStore, type Settings } from './store.js';
import { createInvite, decodeInvite } from './membership.js';

const recordName = /^(?:kitchen\.json|recipes\.json|proposals\.json|recipe-[a-f0-9-]+(?:-stage-\d+)?\.json)$/;
const Journal = z.object({ version: z.literal(1), archive: z.string().uuid(), names: z.array(z.string().regex(recordName)).max(32768) }).strict();
const Preferences = z.object({ harness: z.enum(['codex', 'claude', 'cursor', 'pi']), dailyHours: z.number().min(0).max(24).nullable(), cookTimeZone: z.string().max(100).optional(), execution: z.enum(['cloud-preferred', 'cloud-only', 'container']).optional() }).strict();
const exists = async (path: string): Promise<boolean> => !!await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });

/** Complete an interrupted local leave before loading another kitchen. Never delete history. */
export async function finishKitchenArchive(store: KitchenStore): Promise<void> {
  const journalPath = join(store.root, 'leaving.json');
  if (!await exists(journalPath)) return;
  const journal = Journal.parse(await readPrivateJson(journalPath));
  const parent = join(store.root, 'kitchen-history'), archive = join(parent, journal.archive);
  await privateDirectory(parent); await privateDirectory(archive);
  for (const name of journal.names) {
    const source = join(store.root, name), destination = join(archive, name);
    if (await exists(source)) {
      if (await exists(destination)) throw new Error('Kitchen archive needs local recovery; refusing to overwrite history');
      await rename(source, destination);
    } else if (!await exists(destination)) throw new Error('Kitchen archive is incomplete; inspect local history before continuing');
  }
  await rm(journalPath);
}

/** Must run after the old session is stopped, under a new exclusive store owner. */
export async function archiveKitchen(store: KitchenStore, expected: Settings): Promise<string> {
  const current = await store.settings();
  if (!current || current.invite.genesis.signature !== expected.invite.genesis.signature) throw new Error('Active kitchen changed; leave cancelled');
  const names = (await readdir(store.root)).filter(name => recordName.test(name)).sort((a, b) => a === 'kitchen.json' ? 1 : b === 'kitchen.json' ? -1 : a.localeCompare(b));
  const archive = randomUUID();
  await store.save(`membership-${current.invite.genesis.body.kitchenId}.json`, current);
  await store.save('cook-preferences.json', Preferences.parse({ harness: current.harness, dailyHours: current.dailyHours ?? null, ...(current.cookTimeZone ? { cookTimeZone: current.cookTimeZone } : {}), ...(current.execution ? { execution: current.execution } : {}) }));
  await atomicJson(join(store.root, 'leaving.json'), Journal.parse({ version: 1, archive, names }));
  await finishKitchenArchive(store);
  return join(store.root, 'kitchen-history', archive);
}

export function enterKitchen(store: KitchenStore, mode: 'create' | 'join', target: string, name: string): Promise<Settings> {
  return store.operation(() => enterKitchenNow(store, mode, target, name));
}
async function enterKitchenNow(store: KitchenStore, mode: 'create' | 'join', target: string, name: string): Promise<Settings> {
  if (await store.settings()) throw new Error('Leave the current kitchen before joining another');
  const invite = mode === 'create' ? createInvite(store.identity, target.trim(), name.trim()) : decodeInvite(target.trim());
  const preferences = Preferences.parse(await store.read('cook-preferences.json') ?? { harness: 'codex', dailyHours: null });
  const checkpoint = await store.read(`membership-${invite.genesis.body.kitchenId}.json`);
  const previous = checkpoint ? SettingsSchema.parse(checkpoint) : null;
  if (previous && previous.invite.genesis.signature !== invite.genesis.signature) throw new Error('Kitchen checkpoint does not match this invite');
  const settings: Settings = { version: 1, name: name.trim(), ...preferences, auto: false, discloseAllowance: false, invite, history: previous?.history ?? [], ballots: previous?.ballots ?? {}, frozen: previous?.frozen ?? false };
  await store.saveSettings(settings); return settings;
}
