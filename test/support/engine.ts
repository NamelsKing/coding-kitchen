import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskEngine, type EngineOptions, type TaskNetwork } from '../../src/engine.js';
import { KitchenStore } from '../../src/store.js';
import { createInvite, Membership } from '../../src/membership.js';
import { git } from '../../src/workspace.js';
import { unknownAllowance, type Harness, type HarnessTask } from '../../src/harness.js';
import type { PublicControl } from '../../src/network.js';
import type { ProjectPolicy } from '../../src/project-policy.js';

export function fixturePolicy(keys: string[]): ProjectPolicy { return { version: 1, rules: keys.map(requester => ({ requester, projects: ['fixture'], questions: true, files: true })) }; }

export async function until(check: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() >= end) throw new Error('Condition timed out'); await new Promise(resolve => setTimeout(resolve, 5)); }
}
export class BusNetwork extends EventEmitter implements TaskNetwork {
  links = new Map<string, BusNetwork>(); messages: unknown[] = []; dropped = new Set<string>();
  constructor(readonly identity: { key: string }, readonly membership: Membership) { super(); }
  connectedKeys(): string[] { return [...this.links.keys()]; }
  isConnected(key: string): boolean { return this.links.has(key); }
  async send(key: string, message: unknown): Promise<void> {
    if (this.dropped.has(String((message as any).type))) return;
    const target = this.links.get(key); if (!target) throw new Error('offline');
    target.messages.push(structuredClone(message)); queueMicrotask(() => target.emit('private', { from: this.identity.key, message: structuredClone(message) }));
  }
  async broadcast(message: PublicControl): Promise<void> {
    for (const target of this.links.values()) { target.messages.push(structuredClone(message)); queueMicrotask(() => target.emit('control', { from: this.identity.key, message: structuredClone(message) })); }
  }
}
export async function setup(run: (task: HarnessTask) => ReturnType<Harness['run']>, auto = false, options: (index: number) => EngineOptions = () => ({})) {
  const parent=join(tmpdir(),'codex-scratch','coding-kitchen');await mkdir(parent,{recursive:true});
  const root = await realpath(await realpath(await mkdtemp(join(parent, 'kitchen-engine-'))));
  const stores = [0, 1, 2].map(i => new KitchenStore(join(root, String(i)))); await Promise.all(stores.map(store => store.open()));
  const founder = stores[0]!.identity, invite = createInvite(founder, 'Test', 'A'), m = new Membership(invite);
  for (const [i, store] of stores.entries()) if (i) {
    const p = m.propose(founder, { type: 'admit', member: { key: store.identity.key, name: String(i) } });
    m.commit(m.certify(p, [await m.vote(founder, p, true, async () => {})]));
  }
  const nets = stores.map(store => new BusNetwork(store.identity, new Membership(invite, m.history)));
  for (const net of nets) for (const other of nets) if (net !== other) net.links.set(other.identity.key, other);
  let calls = 0;
  const harness: Harness = { id: 'custom', async allowance() { return unknownAllowance(); }, async run(task) { calls++; return run(task); } };
  const engines = stores.map((store, i) => new TaskEngine(nets[i]!, store, harness, { auto, projectPolicy: fixturePolicy(stores.filter(s => s !== store).map(s => s.identity.key)), ...options(i) }));
  const notices: string[] = []; engines.forEach(e => e.on('notice', note => notices.push(note)));
  await Promise.all(engines.map(e => e.start()));
  // Every listener must be registered before the initial scheduling snapshot.
  await Promise.all(engines.map(e => e.announce()));
  await until(() => engines.every(engine => engine.network.connectedKeys().every(key => engine.cooks.has(key))));
  return { root, stores, nets, engines, notices, calls: () => calls, async close() { await Promise.all(engines.map(e => e.stop())); await Promise.all(stores.map(s => s.close())); await rm(root, { recursive: true, force: true }); } };
}
