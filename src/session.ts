import { EventEmitter } from 'node:events';
import { z } from 'zod';
import { digest, type PeerKey } from './identity.js';
import { Membership, ProposalSchema, VoteSchema, type Proposal, type Vote, type MembershipAction } from './membership.js';
import { KitchenNetwork, type NetworkOptions, type PublicControl } from './network.js';
import { KitchenStore, type Settings } from './store.js';
import { AcpHarness, unknownAllowance, type Harness } from './harness.js';
import { ContainerJob, RuntimeProfile, runtimeReady, authVolume, CLOUD_LIMIT, isolatedCommand } from './container-runtime.js';
import { TaskEngine, type EngineOptions } from './engine.js';
import { ProjectPolicySchema, denyAllProjects, type ProjectPolicy } from './project-policy.js';

const Pending = z.object({ proposal: ProposalSchema, votes: z.array(VoteSchema).max(128) });
export class KitchenSession extends EventEmitter {
  readonly membership: Membership; readonly network: KitchenNetwork; readonly engine: TaskEngine;
  readonly joining = new Map<PeerKey, string>();
  readonly proposals = new Map<string, { proposal: Proposal; votes: Vote[] }>();
  private serial = Promise.resolve();
  private persistence = Promise.resolve();
  constructor(readonly store: KitchenStore, readonly settings: Settings, harness: Harness, options: { network?: NetworkOptions; engine?: EngineOptions } = {}) {
    super();
    store.logs.on('warning', message => this.emit('notice', message));
    this.membership = new Membership(settings.invite, settings.history, settings.ballots, settings.frozen);
    this.network = new KitchenNetwork(store.identity, this.membership, options.network, () => this.persist());
    this.engine = new TaskEngine(this.network, store, harness, { auto: settings.auto, discloseAllowance: settings.discloseAllowance, dailyHours: settings.dailyHours ?? null, autoReassign: settings.autoReassign ?? false, projectPolicy: settings.projectPolicy ?? denyAllProjects(), ...(settings.cookTimeZone ? { timeZone: settings.cookTimeZone } : {}), ...options.engine });
    this.network.on('join-request', ({ key, name }: { key: string; name: string }) => { store.logs.record('peer.join', { peer: key }); if (this.joining.size < 128) this.joining.set(key, name); this.emit('change'); });
    this.network.on('warning', error => { store.logs.record('network.warning'); this.emit('notice', error.message); });
    this.network.on('audit', data => store.logs.record('network.rejected', data));
    this.network.on('connected', ({ key, approved }: { key: string; approved: boolean }) => store.logs.record('peer.connected', { peer: key, approved }));
    this.network.on('disconnected', key => store.logs.record('peer.disconnected', { peer: key }));
    this.engine.on('notice', text => this.emit('notice', text)); this.engine.on('change', () => this.emit('change'));
    this.network.on('control', ({ from, message }: { from: string; message: PublicControl }) => {
      this.serial = this.serial.then(() => this.governance(from, message)).catch(error => { store.logs.record('network.rejected', { peer: from }); this.emit('notice', error.message); });
    });
    this.network.on('membership', () => { this.prune(); this.emit('change'); void this.engine.membershipChanged().then(() => this.engine.announce()).catch(error => this.emit('notice', error.message)); });
    this.network.on('connected', () => { if (!this.membership.has(this.store.identity.key)) void this.network.requestAdmission(settings.name).catch(error => this.emit('notice', error.message)); });
  }
  private savedSettings = '';
  private savedMembership = '';
  persist(ballots = this.membership.savedBallots): Promise<void> {
    const next = this.persistence.then(() => this.persistNow(ballots)); this.persistence = next.catch(() => {}); return next;
  }
  private async persistNow(ballots: Record<string, string>): Promise<void> {
    this.settings.history = this.membership.history; this.settings.ballots = ballots; this.settings.frozen = this.membership.frozen;
    this.settings.dailyHours = this.engine.worktime.limitHours; this.settings.cookTimeZone = this.engine.worktime.timeZone; this.settings.autoReassign = this.engine.autoReassign;
    this.settings.auto = this.engine.auto; this.settings.discloseAllowance = this.engine.discloseAllowance;
    this.settings.projectPolicy = this.engine.projectPolicy;
    await this.store.saveSettings(this.settings);
    const safe = { harness: this.settings.harness, auto: this.settings.auto, discloseAllowance: this.settings.discloseAllowance, dailyHours: this.settings.dailyHours ?? null, autoReassign: this.settings.autoReassign ?? false };
    const value = JSON.stringify(safe);
    if (this.savedSettings !== value) { this.store.logs.record('settings.changed', safe); this.savedSettings = value; }
    const membership = { epoch: this.membership.state.epoch, members: this.membership.state.members.length, locked: this.membership.state.locked };
    const roster = JSON.stringify(membership);
    if (this.savedMembership !== roster) { this.store.logs.record('membership.changed', membership); this.savedMembership = roster; }
  }
  private prune(): void {
    for (const [id, pending] of this.proposals) if (pending.proposal.body.epoch <= this.membership.state.epoch) this.proposals.delete(id);
    for (const key of this.joining.keys()) if (this.membership.has(key)) this.joining.delete(key);
  }
  private saveProposals(): Promise<void> { return this.store.save('proposals.json', [...this.proposals.values()]); }
  async start(): Promise<void> {
    this.store.logs.record('session.starting', { harness: this.settings.harness });
    const saved = await this.store.read('proposals.json');
    if (saved) for (const pending of z.array(Pending).max(32).parse(saved)) {
      try {
        const proposal = this.membership.checkProposal(pending.proposal);
        pending.votes.forEach(vote => this.membership.checkVote(proposal, vote)); this.proposals.set(digest(proposal), pending);
      } catch { /* Historical/stale proposals do not override verified membership. */ }
    }
    try { await this.engine.start(); await this.network.start(); this.store.logs.record('session.started'); }
    catch (error) { this.store.logs.record('session.failed'); throw error; }
  }
  async propose(action: MembershipAction): Promise<string> {
    const proposal = this.membership.propose(this.store.identity, action), id = digest(proposal);
    if (this.proposals.size >= 32) throw new Error('Too many pending proposals');
    this.proposals.set(id, { proposal, votes: [] }); await this.saveProposals();
    this.store.logs.record('membership.proposal', { action: action.type });
    await this.network.broadcast({ type: 'governance.proposal', proposal });
    await this.vote(id, true); return id;
  }
  async vote(id: string, approve: boolean): Promise<void> {
    const pending = this.proposals.get(id); if (!pending) throw new Error('Unknown membership proposal');
    const vote = await this.membership.vote(this.store.identity, pending.proposal, approve, ballots => this.persist(ballots));
    await this.network.broadcast({ type: 'governance.vote', proposal: pending.proposal, vote }); await this.recordVote(pending.proposal, vote);
  }
  private async governance(from: string, message: PublicControl): Promise<void> {
    if (message.type === 'governance.suggest' && this.joining.size < 128) { this.joining.set(message.key, message.name); this.emit('change'); }
    if (message.type === 'governance.proposal') {
      const proposal = this.membership.checkProposal(message.proposal);
      if (proposal.body.proposer !== from || this.proposals.size >= 32) throw new Error('Invalid or excessive proposal');
      const id = digest(proposal); if (!this.proposals.has(id)) this.proposals.set(id, { proposal, votes: [] });
      this.store.logs.record('membership.proposal', { action: proposal.body.action.type, peer: from });
      await this.saveProposals(); this.emit('change');
    }
    if (message.type === 'governance.vote') await this.recordVote(message.proposal, message.vote);
  }
  private async recordVote(proposal: Proposal, vote: Vote): Promise<void> {
    this.membership.checkVote(proposal, vote);
    const id = digest(proposal);
    const pending = this.proposals.get(id) ?? { proposal, votes: [] };
    const previous = pending.votes.find(item => item.key === vote.key);
    if (previous && previous.approve !== vote.approve) throw new Error('Cook sent contradictory membership votes');
    if (!previous) { pending.votes.push(vote); this.store.logs.record('membership.vote', { peer: vote.key, approved: vote.approve, action: proposal.body.action.type }); }
    if (!this.proposals.has(id) && this.proposals.size >= 32) throw new Error('Too many membership proposals');
    this.proposals.set(id, pending); await this.saveProposals();
    const majority = this.membership.state.locked ? Math.floor(this.membership.state.members.length / 2) + 1 : 1;
    if ([true, false].some(approved => pending.votes.filter(item => item.approve === approved).length >= majority)) {
      this.membership.commit(this.membership.certify(proposal, pending.votes)); await this.persist();
      this.prune(); await this.saveProposals(); await this.network.syncMembership();
    }
    this.emit('change');
  }
  async setHarness(id: Settings['harness']): Promise<void> {
    if ([...this.engine.tasks.values()].some(task => task.worker === this.store.identity.key && ['offered', 'cooking'].includes(task.state))) throw new Error('Finish or decline current work before switching harness');
    this.engine.harness = await configuredHarness(id, this.store, this.settings.execution); this.settings.harness = id; await this.persist(); await this.engine.refreshAllowance();
  }
  setProjectPolicy(policy: ProjectPolicy): Promise<void> {
    const value = ProjectPolicySchema.parse(policy);
    // Commit the local choice before installing it; an I/O failure cannot silently grant work.
    const next = this.persistence.then(async () => {
      await this.store.saveSettings({ ...this.settings, projectPolicy: value });
      this.settings.projectPolicy = value; await this.engine.setProjectPolicy(value);
    });
    this.persistence = next.catch(() => {}); return next;
  }
  async stop(): Promise<void> {
    this.store.logs.record('session.stopping');
    try { await this.engine.stop(); await this.serial; await this.persist(); await this.network.stop(); this.store.logs.record('session.stopped'); }
    finally { await this.store.close(); }
  }
}

export async function configuredHarness(id: Settings['harness'], store?: KitchenStore, mode: Settings['execution'] = 'cloud-preferred'): Promise<Harness> {
  try {
    if (typeof mode !== 'string' || !['cloud-preferred', 'cloud-only', 'container'].includes(mode)) throw new Error('Unsupported execution mode; execution disabled');
    if (mode === 'cloud-only') throw new Error(CLOUD_LIMIT);
    if (!store) throw new Error('Execution disabled: configure and verify the isolated runtime first');
    const profile = RuntimeProfile.safeParse(id);
    if (!profile.success) throw new Error(`${id} remains blocked pending a verified container adapter`);
    const state = await runtimeReady(await store.read('runtime.json'));
    if (!state.authenticated[profile.data]) throw new Error(`Run coding-kitchen runtime login ${id} in your terminal for its separate container account`);
    // Claude's bridge reads project settings before native startup. Keep it blocked
    // until that additional path has a verified strict-source configuration.
    if (id === 'claude') throw new Error('Claude container adapter remains blocked pending bridge customization isolation tests');
    return new AcpHarness(id, isolatedCommand(profile.data), async () => unknownAllowance('Container account allowance is unknown; host account quotas are not reused.'),
      (_command, workspace, timeoutMs, signal) => new ContainerJob(state.image, Math.min(3900, Math.ceil(timeoutMs / 1000) + 45), profile.data, authVolume(store.identity.key, profile.data)).launch(workspace, timeoutMs, signal));
  }
  catch (error) {
    const message = (error as Error).message;
    return { id, executionReady: false, executionNote: message, async allowance() { return unknownAllowance(message); }, async run() { throw new Error(message); } };
  }
}
