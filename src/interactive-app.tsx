import React, { useState } from 'react';
import { Box, Text, render } from 'ink';
import { KitchenStore, type Settings } from './store.js';
import { KitchenSession, configuredHarness } from './session.js';
import { commandHandler } from './commands.js';
import { LiveDashboard, PermissionGate } from './ui.js';
import { FlowPanel, form, menu, type Flow } from './workflow.js';
import { archiveKitchen, enterKitchen } from './kitchen-lifecycle.js';
import { CHEF_HEAD_PIXELS, PixelSprite } from './brand.js';

export function welcomeFlow(store: KitchenStore, done: (settings: Settings | null) => void, harness?: Settings['harness']): Flow {
  const setup = (mode: 'create' | 'join'): Flow => form(mode === 'create' ? 'CREATE KITCHEN' : 'JOIN KITCHEN', [
    { label: 'Your cook name' }, { label: mode === 'create' ? 'Kitchen name' : 'Private invite', secret: mode === 'join' },
  ], async values => { const settings = await enterKitchen(store, mode, values[1]!, values[0]!); if (harness) { settings.harness = harness; await store.saveSettings(settings); } done(settings); return null; }, mode === 'join' ? 'Paste the one invite your teammate shared. Admission and public-key exchange happen automatically.' : 'Create one kitchen, copy its invite and admit your teammates by name.');
  return menu('WELCOME TO CODING KITCHEN', [
    { label: 'Create a kitchen', run: () => setup('create') },
    { label: 'Join a kitchen', run: () => setup('join') },
    { label: 'Quit', run: () => { done(null); return null; } },
  ], 'No server to set up. A backend is only required if you want to cook tasks.');
}
function Welcome({ store, done, harness }: { store: KitchenStore; done(settings: Settings | null): void; harness?: Settings['harness'] }): React.JSX.Element {
  const home = (): Flow => welcomeFlow(store, done, harness), [flow, setFlow] = useState(home), [version, setVersion] = useState(0);
  return <Box flexDirection="column" padding={1}><Box gap={2} marginBottom={1}><PixelSprite pixels={CHEF_HEAD_PIXELS} /><Box justifyContent="center"><Text bold color="yellow">CODING KITCHEN · private P2P</Text></Box></Box>
    <FlowPanel key={version} flow={flow} onChange={next => { setFlow(next ?? home()); setVersion(v => v + 1); }} />
  </Box>;
}
async function onboarding(store: KitchenStore, harness?: Settings['harness']): Promise<Settings | null> {
  let finish!: (settings: Settings | null) => void;
  const ended = new Promise<Settings | null>(resolve => { finish = resolve; });
  const quit = (): void => finish(null);
  process.once('SIGINT', quit); process.once('SIGTERM', quit);
  const app = render(<Welcome store={store} done={finish} {...(harness ? { harness } : {})} />, { exitOnCtrlC: false, alternateScreen: true });
  const exited = app.waitUntilExit();
  try { return await Promise.race([ended, exited.then(() => null)]); }
  finally { app.cleanup(); await exited; process.off('SIGINT', quit); process.off('SIGTERM', quit); }
}

/** The same terminal remains the app across leaving and joining; no subprocess or app project. */
export async function runInteractive(initial: KitchenStore, harness?: Settings['harness']): Promise<void> {
  let store = initial, session: KitchenSession | undefined;
  try {
    while (true) {
      const settings = await store.settings() ?? await onboarding(store, harness);
      harness = undefined;
      if (!settings) return;
      const gate = new PermissionGate();
      session = new KitchenSession(store, settings, await configuredHarness(settings.harness, store, settings.execution), { engine: { onPermission: request => gate.ask(request) } });
      let finish!: (leave: boolean) => void;
      const ended = new Promise<boolean>(resolve => { finish = resolve; });
      const quit = (): void => { gate.resolve(false); finish(false); };
      process.once('SIGINT', quit); process.once('SIGTERM', quit);
      let leave = false;
      try {
        await Promise.race([session.start(), ended]);
        const app = render(<LiveDashboard session={session} gate={gate} onCommand={commandHandler(session, gate, quit)} onLeave={() => { gate.resolve(false); finish(true); }} />, { exitOnCtrlC: false, alternateScreen: true });
        const exited = app.waitUntilExit();
        try { leave = await Promise.race([ended, exited.then(() => false)]); } finally { app.cleanup(); await exited; }
      } finally {
        process.off('SIGINT', quit); process.off('SIGTERM', quit);
        await session.stop(); session = undefined;
      }
      if (!leave) return;
      store = new KitchenStore(store.root); await store.open();
      await archiveKitchen(store, settings);
    }
  } finally { if (session) await session.stop(); else await store.close(); }
}
