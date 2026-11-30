import { createInterface } from 'node:readline/promises';
import { resolve } from 'node:path';
import type { KitchenSession } from './session.js';
import type { CommandResult } from './commands.js';
import { ProjectSources, projectSourceKey } from './project-sources.js';
import { projectAllowed, setKitchenScope, setRequesterPermission, setLocalSource } from './project-policy.js';
import { encodeInvite } from './membership.js';
import { copyText } from './clipboard.js';
import { CredentialRuntime, credentialRuntimeAttested } from './credential-runtime.js';
import { verifyCodexRuntime } from './sbx-verification.js';
import { checkRequirements, formatRequirements } from './requirements.js';
import { form, menu, confirm, type Flow, type Choice } from './workflow.js';

export interface ActionOptions {
  command(line: string): Promise<CommandResult>;
  result(result: CommandResult): void;
  leave(): void;
  suspend(action: () => Promise<void>): Promise<void>;
}
/** Only local UI actions reach configuration. Peer messages cannot invoke this controller. */
const peerLabel = (name: string, key: string): string => `${name} · ${key.slice(0, 8)}`;
export class AppActions {
  constructor(readonly session: KitchenSession, private options: ActionOptions) {}
  private async command(line: string): Promise<null> { this.options.result(await this.options.command(line)); return null; }
  private async scope(kind: 'code' | 'question' | 'files', enabled: boolean, id?: string, sourceDisclosureReviewed = false): Promise<null> {
    await this.session.store.operation(() => this.session.updateProjectPolicy(current => { if (kind === 'code' && enabled && current.localSources?.some(source => source.projectId === id) && !sourceDisclosureReviewed) throw new Error('Local-source sharing is configured. Reopen this permission and review its disclosure before granting access.'); return setKitchenScope(current, kind, enabled, id); }));
    this.options.result({ notice: enabled ? 'Enabled for admitted kitchen members. Manual acceptance stays on unless you choose Automatic.' : 'Cook permission disabled.' }); return null;
  }
  home(): Flow {
    return menu('KITCHEN MENU', [
      { label: 'New recipe', hint: 'Send work; no local backend required', run: () => this.recipe() },
      { label: 'Recipe options', hint: 'Choose project, task type or cook explicitly', run: () => this.recipeOptions() },
      { label: 'Projects', hint: 'Add a folder, clone, choose source or allow incoming work', run: () => this.projects() },
      { label: 'Cooks & membership', hint: 'Admit, remove and vote by name; keys sync automatically', run: () => this.members() },
      { label: 'Invite & kitchen', hint: 'Copy invite, lock or leave this kitchen', run: () => this.kitchen() },
      { label: 'Backend', hint: 'Health check, isolated setup and native sign-in', run: () => this.backend() },
      { label: 'Settings', hint: 'Pickup, daily hours, privacy and recovery', run: () => this.settings() },
    ]);
  }
  kitchen(): Flow {
    return menu('INVITE & KITCHEN', [
      { label: 'Copy private invite', run: async () => { await copyText(encodeInvite(this.session.membership.invite)); this.options.result({ notice: 'Private invite copied. Teammate: open app → Join → paste.' }); return null; } },
      { label: 'Reveal invite for manual copying', hint: 'Fallback when no clipboard helper is installed', run: async () => { await this.options.suspend(async () => { const input = createInterface({ input: process.stdin, output: process.stdout }); try { process.stdout.write(`\x1b[?1049h\x1b[2J\x1b[HPrivate kitchen invite — select and copy the entire CK1 line:\n\n${encodeInvite(this.session.membership.invite)}\n`); await input.question('Press Enter to hide and return to the app. ', { signal: this.session.signal }); } finally { input.close(); process.stdout.write('\x1b[2J\x1b[H\x1b[?1049l'); } }); return null; } },
      ...(!this.session.membership.state.locked ? [{ label: 'Lock kitchen', hint: 'Future membership changes require a majority', run: () => confirm('LOCK KITCHEN', 'After locking, adding/removing cooks needs a majority of approved members.', () => this.command('/lock')) }] : []),
      { label: 'Leave kitchen', hint: 'Disconnect here, keep local history, then Create or Join', run: () => confirm('LEAVE KITCHEN', 'Stop this computer’s work and disconnect? Local recipes are archived; source folders and sign-in stay. This does not remove other cooks or erase their history.', () => { this.options.leave(); return null; }) },
    ], `${this.session.membership.state.name} · Private identity keys never leave this computer.`);
  }
  members(): Flow {
    const s = this.session, choices: Choice[] = [];
    for (const [key, name] of s.joining) if (!s.membership.has(key)) choices.push({ label: `Admit ${peerLabel(name, key)}`, hint: s.membership.state.locked ? 'Propose admission; majority vote required' : 'Creator approval', run: () => confirm(`ADMIT ${peerLabel(name, key)}`, `Approve the applicant you expected? Verify their public fingerprint if names overlap:\n${key}`, () => this.command(`/admit ${key}`)) });
    for (const [id, pending] of s.proposals) {
      const action = pending.proposal.body.action, label = action.type === 'admit' ? `Admit ${peerLabel(action.member.name, action.member.key)}` : action.type === 'remove' ? `Remove ${peerLabel(s.membership.state.members.find(m => m.key === action.key)?.name ?? 'member', action.key)}` : 'Lock kitchen';
      choices.push({ label: `Vote: ${label}`, hint: `${pending.votes.filter(v => v.approve).length} approvals`, run: () => menu(label, [{ label: 'Approve', run: () => this.command(`/vote ${id} yes`) }, { label: 'Reject', run: () => this.command(`/vote ${id} no`) }]) });
    }
    for (const member of s.membership.state.members.filter(m => m.key !== s.store.identity.key)) choices.push({ label: peerLabel(member.name, member.key), hint: s.network.isConnected(member.key) ? 'Connected' : 'Offline', run: () => menu(peerLabel(member.name, member.key), [
      { label: 'Send a recipe', run: () => this.recipe(member.key) },
      { label: 'Incoming access from this cook', run: () => this.memberAccess(member.key, member.name) },
      { label: 'Remove from kitchen', run: () => confirm(`REMOVE ${member.name}`, 'Revoke this member through the signed membership process?', () => this.command(`/remove ${member.key}`)) },
    ]) });
    return menu('COOKS & MEMBERSHIP', choices.length ? choices : [{ label: 'Copy an invite to bring a teammate in', run: () => this.kitchen() }], 'Choose by name. Membership and public keys synchronize over encrypted peer connections.');
  }
  private memberAccess(key: string, name: string): Flow {
    const policy = this.session.engine.projectPolicy;
    const projects = [...new Set([...(policy.kitchen?.projects ?? []), ...policy.rules.flatMap(r => r.projects), ...(policy.denied?.flatMap(r => r.projects) ?? [])])];
    const scopes = [{ kind: 'question' as const, label: 'Text questions' }, { kind: 'files' as const, label: 'Standalone files' }, ...projects.map(id => ({ kind: 'code' as const, label: `Project ${id}`, id }))];
    return menu(`INCOMING ACCESS · ${peerLabel(name, key)}`, scopes.map(scope => {
      const id = 'id' in scope ? scope.id : undefined, shared = !!policy.localSources?.some(source => source.projectId === id), allowed = projectAllowed(policy, key, scope.kind, id);
      return { label: `${allowed ? 'Disable' : 'Enable'} ${scope.label}`, run: () => confirm('MEMBER PERMISSION', `Change project access for ${peerLabel(name, key)}? ${shared && !allowed ? 'This also permits receiving the consented committed local source.' : 'Explicit denials override kitchen-wide access.'}`, async () => { await this.session.store.operation(() => this.session.updateProjectPolicy(current => { if (!allowed && scope.kind === 'code' && !shared && current.localSources?.some(source => source.projectId === id)) throw new Error('Local-source sharing changed. Reopen member permissions before granting access.'); return setRequesterPermission(current, key, scope.kind, !allowed, id); })); return this.memberAccess(key, name); }) };
    }));
  }
  async projects(): Promise<Flow> {
    const projects = await new ProjectSources(this.session.store).list();
    return menu('PROJECTS', [
      { label: 'Add existing project folder', run: () => this.addProject(false) },
      { label: 'Clone a project into a new folder', run: () => this.addProject(true) },
      { label: 'Allow project requests by ID', hint: 'No local checkout required for incoming snapshots', run: () => form('ALLOW PROJECT REQUESTS', [{ label: 'Project ID agreed with your kitchen' }], async values => {
        const id = values[0]!.trim(), shared = !!this.session.engine.projectPolicy.localSources?.some(source => source.projectId === id);
        return confirm('ALLOW PROJECT REQUESTS', shared ? 'Allow all admitted members to send snapshots AND receive this project’s consented committed local source?' : 'Allow all admitted members to offer their own snapshots for this project? Local-source sharing is off.', () => this.scope('code', true, id, shared));
      }) },
      ...projects.map(project => ({ label: project.id, hint: `${project.directory} · ${project.branch}`, run: () => this.project(project.id) })),
      ...((this.session.engine.projectPolicy.kitchen?.projects ?? []).filter(id => !projects.some(p => p.id === id)).map(id => ({ label: `Incoming: ${id}`, hint: 'Source comes privately from the chief', run: () => confirm(`DISABLE ${id}`, 'Revoke incoming access for this project?', () => this.scope('code', false, id)) }))),
      { label: 'Text questions & standalone files', run: () => this.taskScopes() },
    ], 'Local folders and Git credentials stay on this computer. Use the same project ID across your kitchen.');
  }
  private addProject(clone: boolean): Flow {
    return form(clone ? 'CLONE PROJECT' : 'ADD PROJECT', [
      { label: 'Project ID · same short name on each computer' },
      ...(clone ? [{ label: 'Repository URL · HTTPS or git@host:path' }] : []),
      { label: clone ? 'New local folder · absolute path' : 'Existing repository folder · paste path' },
      { label: 'Branch · blank uses current/default branch' },
      ...(!clone ? [{ label: 'Source refresh · remote or local', value: 'remote' }] : []),
    ], async values => {
      const sources = new ProjectSources(this.session.store), id = values[0]!.trim(), offset = clone ? 1 : 0;
      const path = values[1 + offset]!.trim(), branch = values[2 + offset]!.trim();
      if (!path) throw new Error('Choose a local folder');
      if (clone) await sources.clone(id, values[1]!.trim(), resolve(path), branch ? { branch } : {});
      else { const mode = values[3]!.trim(); if (!['remote', 'local'].includes(mode)) throw new Error('Choose remote or local'); await sources.add(id, resolve(path), { ...(branch ? { branch } : {}), local: mode === 'local' }); }
      return this.project(id);
    }, 'Registration does not execute work or grant incoming access. Only committed source is shared after acceptance.');
  }
  async project(id: string): Promise<Flow> {
    const project = await new ProjectSources(this.session.store).get(id), policy = this.session.engine.projectPolicy;
    const enabled = policy.localSources?.some(source => source.projectId === id && source.registration === projectSourceKey(project)) ?? false;
    const shared = !!policy.localSources?.some(source => source.projectId === id);
    const incoming = !!policy.kitchen?.projects.includes(id) || policy.rules.some(r => r.projects.includes(id));
    return menu(`PROJECT · ${id}`, [
      { label: 'Send a code recipe', run: () => this.chooseCook('code', id) },
      { label: `${enabled ? 'Disable' : 'Enable'} cooking from this project`, hint: 'Agent routing can use its committed source for authorized kitchen requests', run: () => confirm(`${enabled ? 'DISABLE' : 'ENABLE'} LOCAL SOURCE · ${id}`, enabled ? 'Stop sharing this local source? Incoming snapshot permissions stay separate.' : `${incoming ? 'Allow currently authorized requesters' : 'Allow all admitted kitchen members'} to request this committed source privately? Uncommitted files and credentials stay local. Manual pickup remains separate.`, async () => { await this.session.store.operation(() => this.session.updateProjectPolicy(current => setLocalSource(!enabled && !incoming ? setKitchenScope(current, 'code', true, id) : current, id, !enabled, projectSourceKey(project)))); this.options.result({ notice: enabled ? 'Local project sharing disabled.' : 'Project available to the cook’s agent for automatic routing.' }); return this.project(id); }) },
      { label: `${incoming ? 'Disable' : 'Enable'} project request permission`, hint: shared ? 'Controls incoming snapshots and consented local-source access' : 'Incoming snapshots · local-source sharing is off', run: () => confirm('PROJECT REQUEST PERMISSION', incoming ? 'Revoke project requests, including local-source access where configured?' : shared ? 'Allow all admitted members to send snapshots AND receive this project’s consented committed local source?' : 'Allow all admitted members to send their own snapshots? Local-source sharing is off.', () => this.scope('code', !incoming, id, shared)) },
      { label: 'Project description for routing', hint: project.description || 'Optional · help the agent distinguish your projects', run: () => form('PROJECT DESCRIPTION', [{ label: 'What this project does', value: project.description ?? '' }], async values => { await new ProjectSources(this.session.store).describe(id, values[0]!.trim()); return this.project(id); }) },
      { label: 'Refresh pinned source', run: async () => { const result = await new ProjectSources(this.session.store).sync(id); try { this.options.result({ notice: `Source refreshed: ${result.base}. Local checkout unchanged.` }); } finally { await result.release(); } return null; } },
      { label: 'Forget local project', hint: 'Keeps the original folder and recipe results', run: () => confirm(`FORGET ${id}`, 'Remove this source registration and its incoming grants?', async () => { await this.session.updateProjectPolicy(current => setKitchenScope(setLocalSource(current, id, false), 'code', false, id)); await new ProjectSources(this.session.store).remove(id); return this.projects(); }) },
    ], `${project.directory}\nBranch: ${project.branch} · ${project.autoRefresh ? 'refresh remote before new tasks' : 'committed local source'}`);
  }
  private taskScopes(): Flow {
    const policy = this.session.engine.projectPolicy;
    return menu('COOKING PERMISSIONS', (['question', 'files'] as const).map(kind => {
      const enabled = [...policy.rules, policy.kitchen].some(scope => scope && (kind === 'question' ? scope.questions : scope.files));
      return { label: `${enabled ? 'Disable' : 'Enable'} ${kind === 'question' ? 'text questions' : 'standalone-file tasks'}`, run: () => confirm('COOKING PERMISSION', 'This changes incoming access for admitted kitchen members. It does not enable automatic pickup.', () => this.scope(kind, !enabled)) };
    }));
  }
  async recipe(worker?: string): Promise<Flow> {
    return form('NEW RECIPE', [{ label: 'Task · type or paste, then Enter to send' }], async values => {
      const prompt = values[0]!; if (!prompt.trim()) throw new Error('Write a request first');
      const task = await this.session.engine.submit(prompt, { kind: 'auto', ...(worker ? { worker } : {}) });
      this.options.result({ selected: task.id, notice: 'Request sent. The cook’s agent chooses approved project context, if needed.' }); return null;
    }, worker ? `To ${peerLabel(this.session.membership.state.members.find(m => m.key === worker)?.name ?? 'cook', worker)} · agent chooses project context` : 'Available cook and project context are automatic. For overrides: Menu → Recipe options.');
  }
  async recipeOptions(worker?: string): Promise<Flow> {
    return menu('NEW RECIPE', [
      { label: 'Question', hint: 'Agent response only', run: () => this.chooseCook('question', undefined, worker) },
      { label: 'Code changes', hint: 'Committed source → isolated work → recipe Git worktree', run: async () => { const projects = await new ProjectSources(this.session.store).list(); return menu('CHOOSE PROJECT', projects.length ? projects.map(p => ({ label: p.id, hint: p.directory, run: () => this.chooseCook('code', p.id, worker) })) : [{ label: 'Add your project first', run: () => this.addProject(false) }]); } },
      { label: 'Standalone files', hint: 'Agent response plus verified file archive', run: () => this.chooseCook('files', undefined, worker) },
    ]);
  }
  private chooseCook(kind: 'code' | 'question' | 'files', projectId?: string, selected?: string): Flow {
    const write = (worker?: string): Flow => form('WRITE RECIPE', [{ label: 'Task · type or paste your request' }, { label: 'Shared title · optional; blank keeps it private' }], async values => {
      const prompt = values[0]!; if (!prompt.trim()) throw new Error('Write a task first');
      const project = projectId ? await new ProjectSources(this.session.store).get(projectId) : undefined;
      const title = values[1]?.trim();
      const task = await this.session.store.operation(() => this.session.engine.submit(prompt, { kind, ...(project ? { repository: project.directory, projectId: project.id } : {}), ...(worker ? { worker } : {}), ...(title ? { title, shareTitle: true } : {}) }));
      this.options.result({ selected: task.id, notice: `Recipe ${task.id.slice(0, 8)} ${task.state}. No backend is required to send work.` }); return null;
    }, worker ? `To ${this.session.membership.state.members.find(m => m.key === worker)?.name ?? 'cook'}\nPublic fingerprint: ${worker}` : 'An available admitted cook will be selected automatically.');
    if (selected) return write(selected);
    return menu('CHOOSE COOK', [{ label: 'Automatic · available cook', run: () => write() }, ...this.session.membership.state.members.filter(m => m.key !== this.session.store.identity.key).map(m => ({ label: peerLabel(m.name, m.key), hint: this.session.network.isConnected(m.key) ? 'Connected' : 'Offline', run: () => write(m.key) }))]);
  }
  settings(): Flow {
    const e = this.session.engine;
    return menu('SETTINGS', [
      { label: `Task pickup: ${e.auto ? 'Automatic' : 'Manual'}`, run: () => e.harness.executionReady === false && !e.auto ? this.backend('Set up a backend before enabling automatic pickup.') : this.command(`/auto ${e.auto ? 'off' : 'on'}`) },
      { label: `Share allowance: ${e.discloseAllowance ? 'On' : 'Off'}`, run: () => this.command(`/limits ${e.discloseAllowance ? 'off' : 'on'}`) },
      { label: 'Daily cook hours', run: () => form('DAILY COOK HOURS', [{ label: 'Hours per day · 0–24 or unlimited', value: String(e.worktime.limitHours ?? 'unlimited') }], async values => this.command(`/hours ${values[0]!.trim()}`)) },
      { label: `Requester recovery: ${e.autoReassign ? 'Automatic' : 'Manual'}`, run: () => this.command(`/recovery ${e.autoReassign ? 'manual' : 'auto'}`) },
      { label: `Coding CLI: ${e.harness.id}`, run: () => menu('CODING CLI', ['codex', 'claude', 'cursor', 'pi'].map(id => ({ label: id, run: () => this.command(`/harness ${id}`) }))) },
      { label: 'Cooking permissions', run: () => this.projects() },
    ]);
  }
  async backend(message?: string): Promise<Flow> {
    const s = this.session;
    let status = 'Not configured';
    try { const state = await (await CredentialRuntime.open(s.store)).status(); status = credentialRuntimeAttested(state) && s.engine.harness.executionReady !== false ? `Ready · ${s.settings.harness} boundary verified` : s.engine.harness.executionReady === false ? `${s.settings.harness}: not ready. ${s.engine.harness.executionNote ?? state.stage}` : state.stage; } catch (error) { status = (error as Error).message; }
    const action = (run: (runtime: CredentialRuntime, signal: AbortSignal) => Promise<void>): Choice['run'] => async () => {
      if ([...s.engine.tasks.values()].some(t => t.worker === s.store.identity.key && t.state === 'cooking')) throw new Error('Finish or cancel your running cook task before changing the backend');
      await s.configureBackend(signal => this.options.suspend(async () => { await run(await CredentialRuntime.open(s.store), signal); }));
      return this.backend();
    };
    return menu('BACKEND', [
      { label: 'Health check / missing requirements', run: async () => menu('BACKEND HEALTH', [{ label: 'Back to backend setup', run: () => this.backend() }], formatRequirements(await checkRequirements({ agent: s.settings.harness, stateRoot: s.store.root }))) },
      { label: 'Set up isolated runtime', hint: 'Independent Docker Sandboxes profile; no host credentials mounted', run: action(async r => { await r.setup(); }) },
      { label: 'Choose runtime executable', hint: 'For sbx installed outside PATH', run: () => form('RUNTIME EXECUTABLE', [{ label: 'Absolute path to sbx' }], async values => { const path = values[0]!.trim(); if (!path.startsWith('/') && !/^[a-zA-Z]:[\\/]/.test(path)) throw new Error('Choose an absolute executable path'); await s.configureBackend(() => this.options.suspend(async () => { await (await CredentialRuntime.open(s.store, path)).setup(); })); return this.backend(); }) },
      { label: 'Sign in to Docker', hint: 'Native sign-in; return to this app afterwards', run: action((r, signal) => r.login('docker', signal)) },
      { label: 'Sign in to Codex', hint: 'Native subscription sign-in; credentials stay outside tasks', run: action((r, signal) => r.login('codex', signal)) },
      { label: 'Verify backend & refresh readiness', hint: 'Runs a bounded coding/cancel and isolation check using your allowance', run: () => confirm('VERIFY BACKEND', 'This runs a small real Codex task and cancellation test. Continue?', action(async r => { await verifyCodexRuntime(r); })) },
    ], `${message ? `${message}\n` : ''}${status}\nSending requests does not require a backend. Cooking requires a verified backend and local project permission.`);
  }
  async task(id: string): Promise<Flow> {
    const task = this.session.engine.tasks.get(id);
    if (!task) return menu('AVAILABLE TASK', [{ label: 'Claim private offer', run: () => this.session.engine.harness.executionReady === false ? this.backend('You need a ready backend to pick up work.') : this.command(`/claim ${id}`) }]);
    const offer = { record: task, baseCommit: task.baseCommit, stage: task.stage, attempt: task.attempt, requester: task.requester, kind: task.kind, projectId: task.projectId, title: task.title, timeoutMs: task.timeoutMs, createdAt: task.createdAt };
    const own = task.requester === this.session.store.identity.key;
    const choices: Choice[] = own ? [
      { label: 'Copy agent response', run: async () => { await copyText(task.text ?? ''); this.options.result({ notice: 'Agent response copied.' }); return null; } },
      ...((task.state === 'done' && task.stage && !task.closed) ? [{ label: 'Follow up in this recipe', run: () => form('FOLLOW-UP', [{ label: 'Next instruction' }], async values => { if (!values[0]?.trim()) throw new Error('Write an instruction'); return this.command(`/followup ${id} ${values[0]}`); }) }] : []),
      { label: 'Export response & result', run: () => form('EXPORT RESULT', [{ label: 'New output folder' }], async values => { if (!values[0]?.trim()) throw new Error('Choose a new folder'); return this.command(`/export ${id} ${values[0]}`); }) },
      ...(task.kind === 'code' && task.application?.state === 'conflict' ? [{ label: 'Retry applying returned changes', run: () => confirm('APPLY RESULT', 'Apply verified changes only if the recipe worktree is clean and matches its base?', () => this.command(`/apply ${id} yes`)) }] : []),
      ...(task.kind === 'code' && task.repository && task.state === 'done' && task.application?.state !== 'conflict' ? [{ label: 'Create pull request', run: () => confirm('CREATE PULL REQUEST', 'After reviewing and testing the result, apply it to your source checkout, commit and open a PR?', () => this.command(`/pr ${id} yes`)) }] : []),
      ...(['queued', 'interrupted', 'failed', 'declined'].includes(task.state) ? [{ label: 'Assign a cook', run: () => menu('ASSIGN COOK', this.session.membership.state.members.filter(m => m.key !== this.session.store.identity.key && (!task.sourceOwner || task.sourceOwner.key === m.key)).map(m => ({ label: peerLabel(m.name, m.key), run: () => this.command(`/offer ${id} ${m.key}`) }))) }] : []),
      ...(!task.closed && task.stage ? [{ label: 'Close recipe', run: () => confirm('CLOSE RECIPE', 'Close this recipe when you are finished with its stages?', () => this.command(`/close ${id}`)) }] : []),
      ...(['cooking', 'interrupted', 'failed', 'declined'].includes(task.state) ? [{ label: 'Hand off unfinished work', run: () => confirm('HAND OFF RECIPE', 'Request a portable checkpoint, then select another cook?', () => this.command(`/handoff ${id}`)) }] : []),
      ...(!['done', 'cancelled'].includes(task.state) ? [{ label: 'Cancel task', run: () => confirm('CANCEL TASK', 'Stop this task?', () => this.command(`/cancel ${id}`)) }] : []),
    ] : task.state === 'offered' ? [
      { label: 'Accept & cook', run: () => this.session.engine.harness.executionReady === false ? this.backend('No ready backend. Set it up before accepting this task; nothing was started.') : this.session.store.operation(async () => { await this.session.engine.accept(id, offer); this.options.result({ notice: 'Task accepted. Prompt and source transfer privately.' }); return null; }) },
      { label: 'Decline', run: () => this.command(`/decline ${id}`) },
    ] : [{ label: 'Back to recipes', run: () => null }];
    return menu('RECIPE ACTIONS', choices, task.sourceOwner ? `${task.title}\nSource was shared privately by ${this.session.membership.state.members.find(m => m.key === task.sourceOwner!.key)?.name ?? task.sourceOwner.key.slice(0, 8)}. Further work stays with that cook; export remains available.` : task.title);
  }
}
