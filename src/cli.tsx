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
import { Dashboard, LiveDashboard, PermissionGate } from './ui.js';
import { demoView } from './demo.js';
import { commandHandler } from './commands.js';
import { terminalText } from './harness.js';

const HELP = `Coding Kitchen — private P2P tasks for your team's own coding CLIs

  kitchen create NAME --name COOK [--harness codex|claude|cursor|pi]
  kitchen join INVITE --name COOK [--harness codex|claude|cursor|pi]
  kitchen start                  Open the kitchen dashboard
  kitchen status                 Read local kitchen/recipe status
  kitchen invite                 Print your private team invite
  kitchen demo [--snapshot] [--served]   Mock dashboard; no network/model

  --state PATH   Separate identity/config directory (default: user data directory)
  --headless     Start without a TUI; permissions default to denied
  --help         Show help

First use offers create/join. In the dashboard: /help. Manual pickup and private
allowance are defaults. One kitchen per state directory. No npm publication yet.
`;
async function main(): Promise<void> {
  const parsed = parseArgs({ options: { state: { type: 'string' }, name: { type: 'string' }, harness: { type: 'string' },
    help: { type: 'boolean' }, snapshot: { type: 'boolean' }, served: { type: 'boolean' }, headless: { type: 'boolean' }, version: { type: 'boolean' } }, allowPositionals: true });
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
  const store = new KitchenStore(stateRoot);
  let session: KitchenSession | null = null;
  store.logs.on('warning', message => { if (!session) console.error(message); });
  const readOnly = ['status', 'invite'].includes(command);
  await store.open(!readOnly);
  try {
    let saved = await store.settings();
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
      console.log('Run kitchen start on each cook. The creator admits new keys in the dashboard.'); return;
    }
    if (!saved) throw new Error('No kitchen yet. Run kitchen create or kitchen join.');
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
    session = new KitchenSession(store, saved, await configuredHarness(saved.harness), { engine: flags.headless ? {} : { onPermission: request => gate.ask(request) } });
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
