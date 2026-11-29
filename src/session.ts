import { EventEmitter } from 'node:events';
import { z } from 'zod';
import { digest, type PeerKey } from './identity.js';
import { CookNameSchema, Membership, ProposalSchema, VoteSchema, type Proposal, type Vote, type MembershipAction } from './membership.js';
import { KitchenNetwork, type NetworkOptions, type PublicControl } from './network.js';
import { KitchenStore, type Settings } from './store.js';
import { AcpHarness, unknownAllowance, type Harness } from './harness.js';
import { CLOUD_LIMIT } from './container-runtime.js';
import { CredentialRuntime, CREDENTIAL_RUNTIME_LIMIT } from './credential-runtime.js';
import { SbxJob } from './sbx-job.js';
import { isolatedCommand } from './container-runtime.js';
import { TaskEngine, type EngineOptions } from './engine.js';
import { ProjectPolicySchema, denyAllProjects, type ProjectPolicy } from './project-policy.js';

const Pending = z.object({ proposal: ProposalSchema, votes: z.array(VoteSchema).max(128) });
const MAX_PENDING_CANDIDATES = 128;
export class KitchenSession extends EventEmitter {
  readonly membership: Membership; readonly network: KitchenNetwork; readonly engine: TaskEngine;
  readonly joining = new Map<PeerKey, string>();
  private directCandidates = new Set<PeerKey>();
  readonly proposals = new Map<string, { proposal: Proposal; votes: Vote[] }>();
  private serial = Promise.resolve();
  private persistence = Promise.resolve();
  private membershipPersistence = Promise.resolve();
  private durableMembershipEpoch: number;
  private voteWork = Promise.resolve();
  private closing = false;
  private lifecycle = new AbortController();
  private backendConfiguring = false;
  private backendChanges = Promise.resolve();
  get signal(): AbortSignal { return this.lifecycle.signal; }
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private membershipWork = new Set<Promise<void>>();
  constructor(readonly store: KitchenStore, readonly settings: Settings, harness: Harness, options: { network?: NetworkOptions; engine?: EngineOptions } = {}) {
    super();
    store.logs.on('warning', message => this.emit('notice', message));
    this.membership = new Membership(settings.invite, settings.history, settings.ballots, settings.frozen);
    this.durableMembershipEpoch = this.membership.state.epoch;
    this.network = new KitchenNetwork(store.identity, this.membership, options.network, () => this.persist());
    this.engine = new TaskEngine(this.network, store, harness, { recipeStages: true, auto: settings.auto, discloseAllowance: settings.discloseAllowance, dailyHours: settings.dailyHours ?? null, autoReassign: settings.autoReassign ?? false, projectPolicy: settings.projectPolicy ?? denyAllProjects(), ...(settings.cookTimeZone ? { timeZone: settings.cookTimeZone } : {}), ...options.engine });
    this.network.on('join-request', ({ key, name }: { key: string; name: string }) => {
      store.logs.record('peer.join', { peer: key });
      this.rememberCandidate(key, name, true);
    });
    this.network.on('warning', error => { store.logs.record('network.warning'); this.emit('notice', error.message); });
    this.network.on('audit', data => store.logs.record('network.rejected', data));
    this.network.on('connected', ({ key, approved }: { key: string; approved: boolean }) => store.logs.record('peer.connected', { peer: key, approved }));
    this.network.on('disconnected', key => {
      store.logs.record('peer.disconnected', { peer: key });
      this.directCandidates.delete(key);
      if (this.joining.delete(key)) this.emit('change');
    });
    this.engine.on('notice', text => this.emit('notice', text)); this.engine.on('change', () => this.emit('change'));
    this.network.on('control', ({ from, message }: { from: string; message: PublicControl }) => {
      if (this.closing) return Promise.resolve();
      return this.serial = this.serial.then(() => this.governance(from, message)).catch(error => { store.logs.record('network.rejected', { peer: from }); this.emit('notice', error.message); });
    });
    this.network.on('membership', () => {
      if (this.closing) return;
      this.prune(); this.emit('change');
      const work = this.engine.membershipChanged().then(() => this.engine.announce()).catch(error => this.emit('notice', error.message)).then(() => {});
      this.membershipWork.add(work); void work.finally(() => this.membershipWork.delete(work));
    });
    this.network.on('connected', () => { if (!this.closing && !this.membership.has(this.store.identity.key)) void this.network.requestAdmission(settings.name).catch(error => this.emit('notice', error.message)); });
  }
  private savedSettings = '';
  private savedMembership = '';
  rememberCandidate(key: PeerKey, name: string, direct = false): void {
    name = CookNameSchema.parse(name);
    if (this.membership.has(key) || (!direct && this.directCandidates.has(key))) return;
    if (!this.joining.has(key) && this.joining.size >= MAX_PENDING_CANDIDATES) {
      // A suggestion may concern an offline cook. Keep directly connected applicants first.
      const suggestion = [...this.joining.keys()].find(candidate => !this.directCandidates.has(candidate));
      if (!suggestion) { this.emit('notice', 'The admission queue is full.'); return; }
      this.joining.delete(suggestion);
    }
    this.joining.set(key, name);
    if (direct) this.directCandidates.add(key);
    this.emit('change');
  }
  persist(ballots = this.membership.savedBallots): Promise<void> {
    const next = this.persistence.then(() => this.persistNow(ballots)); this.membershipPersistence = next; this.persistence = next.catch(() => {}); return next;
  }
  private async persistNow(ballots: Record<string, string>): Promise<void> {
    const epoch = this.membership.state.epoch;
    this.settings.history = this.membership.history; this.settings.ballots = ballots; this.settings.frozen = this.membership.frozen;
    this.settings.dailyHours = this.engine.worktime.limitHours; this.settings.cookTimeZone = this.engine.worktime.timeZone; this.settings.autoReassign = this.engine.autoReassign;
    this.settings.auto = this.engine.auto; this.settings.discloseAllowance = this.engine.discloseAllowance;
    this.settings.projectPolicy = this.engine.projectPolicy;
    await this.store.saveSettings(this.settings);
    this.durableMembershipEpoch = Math.max(this.durableMembershipEpoch, epoch);
    const safe = { harness: this.settings.harness, auto: this.settings.auto, discloseAllowance: this.settings.discloseAllowance, dailyHours: this.settings.dailyHours ?? null, autoReassign: this.settings.autoReassign ?? false };
    const value = JSON.stringify(safe);
    if (this.savedSettings !== value) { this.store.logs.record('settings.changed', safe); this.savedSettings = value; }
    const membership = { epoch: this.membership.state.epoch, members: this.membership.state.members.length, locked: this.membership.state.locked };
    const roster = JSON.stringify(membership);
    if (this.savedMembership !== roster) { this.store.logs.record('membership.changed', membership); this.savedMembership = roster; }
  }
  private prune(): void {
    for (const [id, pending] of this.proposals) if (pending.proposal.body.epoch <= this.membership.state.epoch) this.proposals.delete(id);
    for (const key of this.joining.keys()) if (this.membership.has(key)) {
      this.joining.delete(key);
      this.directCandidates.delete(key);
    }
  }
  private saveProposals(): Promise<void> { return this.store.save('proposals.json', [...this.proposals.values()]); }
  start(): Promise<void> {
    if (this.closing) return Promise.reject(new Error('Kitchen session is closing'));
    return this.starting ??= this.startSession();
  }
  private async startSession(): Promise<void> {
    this.store.logs.record('session.starting', { harness: this.settings.harness });
    const saved = await this.store.read('proposals.json');
    if (this.closing) throw new Error('Kitchen session is closing');
    if (saved) for (const pending of z.array(Pending).max(32).parse(saved)) {
      try {
        const proposal = this.membership.checkProposal(pending.proposal);
        pending.votes.forEach(vote => this.membership.checkVote(proposal, vote)); this.proposals.set(digest(proposal), pending);
      } catch { /* Historical/stale proposals do not override verified membership. */ }
    }
    try { await this.engine.start(); if (this.closing) throw new Error('Kitchen session is closing'); await this.network.start(); if (this.closing) throw new Error('Kitchen session is closing'); this.store.logs.record('session.started'); }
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
    if (this.closing) return;
    if (message.type === 'governance.suggest') this.rememberCandidate(message.key, message.name);
    if (message.type === 'governance.proposal') {
      const proposal = this.membership.checkProposal(message.proposal);
      if (proposal.body.proposer !== from || this.proposals.size >= 32) throw new Error('Invalid or excessive proposal');
      const id = digest(proposal); if (!this.proposals.has(id)) this.proposals.set(id, { proposal, votes: [] });
      this.store.logs.record('membership.proposal', { action: proposal.body.action.type, peer: from });
      await this.saveProposals(); this.emit('change');
    }
    if (message.type === 'governance.vote') await this.recordVote(message.proposal, message.vote);
  }
  private recordVote(proposal: Proposal, vote: Vote): Promise<void> {
    const work = this.voteWork.then(() => this.applyVote(proposal, vote));
    this.voteWork = work.catch(() => {}); return work;
  }
  private async awaitCertificate(proposal: Proposal): Promise<void> {
    if (this.durableMembershipEpoch >= proposal.body.epoch) return;
    try { await this.membershipPersistence; }
    catch (error) { if (this.durableMembershipEpoch < proposal.body.epoch) throw error; }
    if (this.durableMembershipEpoch < proposal.body.epoch) throw new Error('Membership certificate has not been saved');
  }
  private async applyVote(proposal: Proposal, vote: Vote): Promise<void> {
    const id = digest(proposal);
    const finalized = () => this.membership.hasFinalized(proposal);
    if (finalized()) { await this.awaitCertificate(proposal); return; }
    this.membership.checkVote(proposal, vote);
    const pending = this.proposals.get(id) ?? { proposal, votes: [] };
    const previous = pending.votes.find(item => item.key === vote.key);
    if (previous && previous.approve !== vote.approve) throw new Error('Cook sent contradictory membership votes');
    if (!previous) { pending.votes.push(vote); this.store.logs.record('membership.vote', { peer: vote.key, approved: vote.approve, action: proposal.body.action.type }); }
    if (!this.proposals.has(id) && this.proposals.size >= 32) throw new Error('Too many membership proposals');
    this.proposals.set(id, pending); await this.saveProposals();
    // Local and received votes can yield to the same durable write. A valid
    // certificate or history sync may have finalized this exact proposal.
    if (finalized()) { await this.awaitCertificate(proposal); return; }
    const majority = this.membership.state.locked ? Math.floor(this.membership.state.members.length / 2) + 1 : 1;
    if ([true, false].some(approved => pending.votes.filter(item => item.approve === approved).length >= majority)) {
      this.membership.commit(this.membership.certify(proposal, pending.votes)); await this.persist();
      this.prune(); await this.saveProposals(); await this.network.syncMembership();
    }
    this.emit('change');
  }
  private backendChange(action: () => Promise<void>): Promise<void> {
    return this.store.operation(() => {
      const work = this.backendChanges.then(async () => { if (this.closing) throw new Error('Kitchen session is closing'); await action(); });
      this.backendChanges = work.catch(() => {}); return work;
    });
  }
  setHarness(id: Settings['harness']): Promise<void> {
    return this.backendChange(async () => {
      if (this.engine.executionBusy || [...this.engine.tasks.values()].some(task => task.worker === this.store.identity.key && task.state === 'offered')) throw new Error('Finish or decline current work before switching harness');
      await this.configureBackendNow(async () => { this.settings.harness = id; await this.persist(); });
    });
  }
  configureBackend(action: (signal: AbortSignal) => Promise<void>): Promise<void> {
    return this.backendChange(() => this.configureBackendNow(action));
  }
  private async configureBackendNow(action: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.closing || this.engine.executionBusy) throw new Error('Wait for running work and its sandbox cleanup before backend setup');
    this.backendConfiguring = true;
    this.engine.harness = { id: this.settings.harness, executionReady: false, executionNote: 'Backend setup in progress; incoming execution is paused.', allowance: async () => unknownAllowance('Backend setup in progress'), run: async () => { throw new Error('Backend setup in progress'); } };
    try { await this.engine.announce(); this.emit('change'); await action(this.signal); }
    finally {
      try { if (!this.closing) { this.engine.harness = await configuredHarness(this.settings.harness, this.store, this.settings.execution); await this.engine.refreshAllowance(); this.emit('change'); } }
      finally { this.backendConfiguring = false; }
    }
  }
  setProjectPolicy(policy: ProjectPolicy): Promise<void> { const value = ProjectPolicySchema.parse(policy); return this.updateProjectPolicy(() => value); }
  updateProjectPolicy(update: (current: ProjectPolicy) => ProjectPolicy): Promise<void> {
    // Derive and persist each local edit inside the same queue, so concurrent edits cannot undo a revocation.
    const next = this.persistence.then(async () => {
      const value = ProjectPolicySchema.parse(update(this.engine.projectPolicy));
      const saved = { ...this.settings, projectPolicy: value };
      await this.store.saveSettings(saved);
      this.durableMembershipEpoch = Math.max(this.durableMembershipEpoch, saved.history.length);
      this.settings.projectPolicy = value; await this.engine.setProjectPolicy(value);
    });
    this.persistence = next.catch(() => {}); return next;
  }
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.closing = true; this.lifecycle.abort(); this.store.quiesce(); this.engine.quiesce();
    return this.stopping = this.stopSession();
  }
  private async stopSession(): Promise<void> {
    this.store.logs.record('session.stopping');
    try {
      let networkError: unknown;
      try { await this.network.stop(); } catch (error) { networkError = error; }
      await this.starting?.catch(() => {});
      await Promise.allSettled(this.membershipWork);
      await this.store.drainOperations();
      await this.engine.stop(); await this.serial; await this.voteWork; await this.persist();
      this.store.logs.record('session.stopped');
      if (networkError) throw networkError;
    } finally { await this.store.close(); }
  }
}

export async function configuredHarness(id: Settings['harness'], store?: KitchenStore, mode: Settings['execution'] = 'container'): Promise<Harness> {
  try {
    if (typeof mode !== 'string' || !['cloud-preferred', 'cloud-only', 'container'].includes(mode)) throw new Error('Unsupported execution mode; execution disabled');
    if (mode === 'cloud-only') throw new Error(CLOUD_LIMIT);
    if (!store) throw new Error('Execution disabled: configure and verify the isolated runtime first');
    if(id!=='codex')throw new Error(`No credential-isolated runtime is configured for ${id}. Add a trusted runtime binding for this adapter.`);
    const runtime=await CredentialRuntime.open(store);await runtime.assertReady();
    return new AcpHarness(id,isolatedCommand('codex'),async()=>unknownAllowance('Provider allowance is not read from host history or other sessions.'),
      (_command,workspace,timeoutMs,signal)=>new SbxJob(runtime,'codex').launch(workspace,timeoutMs,signal));
  }
  catch (error) {
    const message = (error as Error).message;
    return { id, executionReady: false, executionNote: message, async allowance() { return unknownAllowance(message); }, async run() { throw new Error(message); } };
  }
}
