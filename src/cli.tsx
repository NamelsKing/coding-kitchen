#!/usr/bin/env node
import React from 'react';
import { parseArgs } from 'node:util';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { render, renderToString } from 'ink';
import { KitchenStore, type Settings } from './store.js';
import { createInvite, decodeInvite, encodeInvite } from './membership.js';
import { configuredHarness, KitchenSession } from './session.js';
import { ProjectSources } from './project-sources.js';
import { Dashboard, LiveDashboard, PermissionGate } from './ui.js';
import { demoView } from './demo.js';
import { commandHandler } from './commands.js';
import { terminalText } from './harness.js';
import { CLOUD_LIMIT } from './container-runtime.js';
import { CredentialRuntime, credentialRuntimeAttested, CREDENTIAL_RUNTIME_LIMIT } from './credential-runtime.js';
import { verifyNativeBoundary } from './sbx-boundary.js';
import { verifyCodexRuntime } from './sbx-verification.js';
import {checkRequirements,formatRequirements} from './requirements.js';
import {AGENT_IDS,type AgentId} from './agent-adapters.js';

const HELP = `Coding Kitchen — private P2P tasks for your team's own coding CLIs

  coding-kitchen create NAME --name COOK [--harness codex|claude|cursor|pi]
  coding-kitchen join INVITE --name COOK [--harness codex|claude|cursor|pi]
  coding-kitchen start                  Open the kitchen dashboard
  coding-kitchen status                 Read local kitchen/recipe status
  coding-kitchen doctor [--json]        Check requirements; --harness selects one agent
  coding-kitchen invite                 Print your private team invite
  coding-kitchen runtime setup          Configure an independent sbx profile (--sbx PATH)
  coding-kitchen runtime login docker|codex   Native host-side OAuth; no token import
  coding-kitchen runtime status         Report runtime and cloud adapter capability
  coding-kitchen runtime verify         Test native isolation with a synthetic credential; no model
  coding-kitchen runtime verify codex   Bounded subscription coding/cancel + isolation verification
  coding-kitchen runtime mode MODE      cloud-preferred (default), cloud-only, container
  coding-kitchen project add ID PATH    Pin a project once (--branch REF, --remote NAME)
  coding-kitchen project clone ID URL PATH  Clone into a new chosen folder (--branch REF)
  coding-kitchen project add ID PATH --local   Committed local source; no network fetch
  coding-kitchen project list|sync|remove [ID]  Manage approved sources; never push
  coding-kitchen demo [--snapshot] [--served]   Mock dashboard; no network/model

  --state PATH   Separate identity/config directory (default: user data directory)
  --headless     Start without a TUI; permissions default to denied
  --help         Show help

First use offers create/join. In the dashboard: /help. Manual pickup and private
allowance are defaults. One kitchen per state directory. No npm publication yet.
`;
async function main(): Promise<void> {
  const parsed = parseArgs({ options: { state: { type: 'string' }, name: { type: 'string' }, harness: { type: 'string' },
    help: { type: 'boolean' }, json: { type: 'boolean' }, snapshot: { type: 'boolean' }, served: { type: 'boolean' }, headless: { type: 'boolean' }, version: { type: 'boolean' },
    branch: { type: 'string' }, remote: { type: 'string' }, local: { type: 'boolean' }, sbx: { type: 'string' } }, allowPositionals: true });
  const [first, value] = parsed.positionals, flags = parsed.values;
  if (flags.help) { console.log(HELP); return; }
  if (flags.version) { console.log('0.1.0'); return; }
  if (first === 'demo') {
    if (flags.snapshot || !process.stdin.isTTY) { console.log(renderToString(<Dashboard view={demoView(flags.served)} columns={108} />, { columns: 108 })); return; }
    const initial = render(<Dashboard view={demoView(false)} columns={Math.min(process.stdout.columns || 108, 108)} />);
    const timer = setTimeout(() => initial.rerender(<Dashboard view={demoView(true)} columns={Math.min(process.stdout.columns || 108, 108)} />), 3500);
    await initial.waitUntilExit(); clearTimeout(timer); return;
  }
  let command = first ?? 'start', target = value, cookName = flags.name;
  const stateRoot = flags.state ?? process.env.CODING_KITCHEN_HOME ?? join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'coding-kitchen');
  if(command==='doctor'){
    const agent=flags.harness??'codex';if(!AGENT_IDS.includes(agent as AgentId))throw Error('Unknown harness');
    const report=await checkRequirements({agent:agent as AgentId,stateRoot,...(flags.sbx?{sbxPath:flags.sbx}:{})});
    console.log(flags.json?JSON.stringify(report,null,2):formatRequirements(report));
    if(!report.dependenciesPresent)process.exitCode=1;return;
  }
  const store = new KitchenStore(stateRoot);
  let session: KitchenSession | null = null;
  store.logs.on('warning', message => { if (!session) console.error(message); });
  const readOnly = ['status', 'invite'].includes(command) || command==='runtime' && target==='status' || command === 'project' && target === 'list';
  await store.open(!readOnly);
  try {
    let saved = await store.settings();
    if (command === 'project') {
      const sources = new ProjectSources(store), id = parsed.positionals[2];
      if (target === 'list') { console.log(JSON.stringify(await sources.list(), null, 2)); return; }
      if (!id) throw new Error('Provide a local project ID');
      if (target === 'clone') {
        const remote = parsed.positionals[3], path = parsed.positionals[4];
        if (!remote || !path) throw new Error('Use project clone ID REMOTE NEW_FOLDER');
        const project = await sources.clone(id, remote, resolve(path), { ...(flags.branch ? { branch: flags.branch } : {}) });
        console.log(`Cloned and pinned ${project.id}. Use /use ${project.id} in the kitchen.`); return;
      }
      if (target === 'add') {
        const path = parsed.positionals[3]; if (!path) throw new Error('Provide the repository root');
        const project = await sources.add(id, resolve(path), { ...(flags.branch ? { branch: flags.branch } : {}), ...(flags.remote ? { remoteName: flags.remote } : {}), ...(flags.local ? { local: true } : {}) });
        console.log(`Pinned ${project.id}. ${project.autoRefresh ? 'New tasks fetch its approved branch automatically.' : 'New tasks use its committed local branch.'} Incoming requester grants remain separate.`); return;
      }
      if (target === 'sync') { const result = await sources.sync(id); console.log(`${id}: ${result.base}. Host working tree unchanged.`); return; }
      if (target === 'remove') { await sources.remove(id); console.log(`Removed project ${id}. Existing task bases and staged results remain unchanged.`); return; }
      throw new Error('Use project add|clone|list|sync|remove');
    }
    if (command === 'runtime') {
      if (target === 'setup') {
        const runtime=await CredentialRuntime.open(store,flags.sbx), state=await runtime.setup();
        console.log(`Independent credential runtime: ${state.stage}. No task or provider login was started.`);
        console.log(state.stage==='needs-docker-login'?'Run coding-kitchen runtime login docker, then runtime setup again.':CREDENTIAL_RUNTIME_LIMIT);return;
      }
      if (target === 'status') {
        try { const state=await (await CredentialRuntime.open(store)).status();console.log(JSON.stringify({backend:state.backend,version:state.versionString,stage:state.stage,ready:credentialRuntimeAttested(state),checks:state.checks},null,2)); }
        catch { console.log(CREDENTIAL_RUNTIME_LIMIT); }
        console.log(CLOUD_LIMIT); return;
      }
      if(target==='verify') {
        const runtime=await CredentialRuntime.open(store,flags.sbx);
        if(parsed.positionals[2]==='codex') {console.log(JSON.stringify(await verifyCodexRuntime(runtime),null,2));return;}
        if(parsed.positionals[2])throw Error('Use runtime verify or runtime verify codex');
        console.log(JSON.stringify(await verifyNativeBoundary(runtime),null,2));
        console.log('Synthetic boundary verified. OAuth and authenticated provider execution are still unverified; live jobs remain blocked.');return;
      }
      if (target === 'login') {
        const profile=parsed.positionals[2];if(!['docker','codex','claude'].includes(profile??''))throw new Error('Choose docker, codex or claude');
        await (await CredentialRuntime.open(store,flags.sbx)).login(profile as 'docker'|'codex'|'claude');
        console.log('Native sign-in finished. Runtime boundary verification is still required; no task was launched.');return;
      }
      if (target === 'mode') {
        const mode = parsed.positionals[2];
        if (!saved || !['cloud-preferred', 'cloud-only', 'container'].includes(mode ?? '')) throw new Error('Create/join a kitchen and select cloud-preferred, cloud-only or container');
        saved.execution = mode as Settings['execution']; await store.saveSettings(saved); console.log(`Execution mode: ${mode}. ${mode === 'cloud-only' ? CLOUD_LIMIT : 'Only a verified, separately authenticated container can execute locally.'}`); return;
      }
      throw new Error('Use coding-kitchen runtime setup|verify|status|login docker|codex|claude|mode MODE');
    }
    if(!saved&&['start','create','join'].includes(command)){
      const agent=flags.harness??'codex';if(!AGENT_IDS.includes(agent as AgentId))throw Error('Unknown harness');
      console.log(formatRequirements(await checkRequirements({agent:agent as AgentId,stateRoot,...(flags.sbx?{sbxPath:flags.sbx}:{})})));
    }
    if (!saved && command === 'start') {
      if (!process.stdin.isTTY) { console.log(HELP); return; }
      const input = createInterface({ input: process.stdin, output: process.stdout });
      try {
        console.log('Welcome to Coding Kitchen. Create a kitchen or join your team.');
        const choice = (await input.question('[c]reate / [j]oin: ')).trim().toLowerCase();
        if (!['c', 'j', 'create', 'join'].includes(choice)) throw new Error('Choose create or join');
        command = choice.startsWith('c') ? 'create' : 'join';
        target = await input.question(command === 'create' ? 'Kitchen name: ' : 'Private invite: ');
        cookName = await input.question('Your cook name: ');
      } finally { input.close(); }
    }
    if (command === 'create' || command === 'join') {
      if (saved) throw new Error('This identity already has a kitchen. Use its existing invite or a separate --state directory.');
      if (!target || !cookName) throw new Error('Provide a kitchen name/invite and --name COOK');
      const harness = flags.harness ?? 'codex';
      if (!['codex', 'claude', 'cursor', 'pi'].includes(harness)) throw new Error('Unknown harness');
      const invite = command === 'create' ? createInvite(store.identity, target, cookName) : decodeInvite(target);
      saved = { version: 1, name: cookName, harness: harness as Settings['harness'], auto: false, discloseAllowance: false, invite, history: [], ballots: {}, frozen: false };
      await store.saveSettings(saved);
      console.log(`${command === 'create' ? 'Created' : 'Joined; waiting for admission to'} ${invite.genesis.body.name}.\nCook key: ${store.identity.key}`);
      if (command === 'create') console.log(`Private invite (treat as a team secret):\n${encodeInvite(invite)}`);
      console.log('Run coding-kitchen start on each cook. The creator admits new keys in the dashboard.'); return;
    }
    if (!saved) throw new Error('No kitchen yet. Run coding-kitchen create or coding-kitchen join.');
    if (command === 'invite') { console.log(encodeInvite(saved.invite)); return; }
    if (command === 'status') {
      const recipes = await store.read('recipes.json');
      console.log(JSON.stringify({ name: saved.invite.genesis.body.name, cook: saved.name, key: store.identity.key,
        harness: saved.harness, auto: saved.auto, frozen: saved.frozen, membershipDecisions: saved.history.length,
        recipes: recipes && typeof recipes === 'object' && 'recipes' in recipes ? recipes.recipes : [] }, null, 2)); return;
    }
    if (command !== 'start') throw new Error('Unknown command. Use --help.');
    if (!process.stdin.isTTY && !flags.headless) throw new Error('Interactive start needs a terminal. Use --headless for an unattended process.');
    const gate = new PermissionGate();
    session = new KitchenSession(store, saved, await configuredHarness(saved.harness, store, saved.execution), { engine: flags.headless ? {} : { onPermission: request => gate.ask(request) } });
    const running = session;
    let resolveQuit!: () => void;
    const ended = new Promise<void>(resolve => { resolveQuit = resolve; });
    const quit = (): void => { gate.resolve(false); resolveQuit(); };
    process.once('SIGINT', quit); process.once('SIGTERM', quit);
    if (flags.headless) {
      session.on('notice', text => console.error(terminalText(text)));
      console.log(`Opening ${saved.invite.genesis.body.name} as ${saved.name}; manual acceptance ${saved.auto ? 'off (auto enabled)' : 'on'}.`);
      await Promise.race([running.start(), ended]); await ended;
    } else {
      const app = render(<LiveDashboard session={running} gate={gate} onCommand={commandHandler(running, gate, quit)} />, { exitOnCtrlC: false });
      try { await Promise.race([running.start(), ended]); await ended; } finally { app.unmount(); }
    }
    process.off('SIGINT', quit); process.off('SIGTERM', quit);
  } finally { if (session) await session.stop(); else await store.close(); }
}
main().catch(error => { console.error(`Kitchen: ${terminalText((error as Error).message)}`); process.exitCode = 1; });
