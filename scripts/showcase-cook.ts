import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { KitchenStore, type Settings } from '../src/store.js';
import { createInvite, decodeInvite, encodeInvite } from '../src/membership.js';
import { KitchenSession } from '../src/session.js';
import { defaultHarness } from '../src/harness.js';
import { commandHandler } from '../src/commands.js';
import { PermissionGate } from '../src/ui.js';
import { sessionView } from '../src/view.js';
import { initialNavigation, navigate } from '../src/navigation.js';
import { readArtifact } from '../src/artifacts.js';

let session: KitchenSession | undefined;
let handler: ReturnType<typeof commandHandler>;
let repository: string | null = null, titleShared = false, selected: string | null = null, notice = '', destinationName: string | null = null;
let navigation = initialNavigation();
const gate = new PermissionGate();
function view() { return { ...sessionView(session!, notice, repository, selected, titleShared), destinationName }; }
async function command(text: string): Promise<unknown> {
  const result = await handler(text); notice = result.notice ?? 'Ready.';
  if ('repository' in result) repository = result.repository ?? null;
  if ('titleShared' in result) titleShared = result.titleShared ?? false;
  if ('destinationName' in result) destinationName = result.destinationName ?? null;
  if ('selected' in result) {
    selected = result.selected ?? null;
    const row = view().recipes.find(row => row.id === selected);
    if (row) { navigation.panel = row.direction; navigation.rows[row.direction] = view().recipes.filter(r => r.direction === row.direction).findIndex(r => r.id === selected); navigation.anchors = { ...navigation.anchors, [row.direction]: row.id }; navigation.screen = 'dashboard'; }
  }
  if (result.screen) navigation.screen = result.screen;
  return result;
}
async function handle(message: any): Promise<unknown> {
  if (message.action === 'init') {
    const store = new KitchenStore(message.root); await store.open();
    const invite = message.invite ? decodeInvite(message.invite) : createInvite(store.identity, 'Weekend Kitchen', message.name);
    const settings: Settings = { version: 1, name: message.name, harness: 'codex', auto: false, discloseAllowance: false, invite, history: [], ballots: {}, frozen: false };
    await store.saveSettings(settings);
    const DHT = createRequire(import.meta.url)('hyperdht');
    const dht = new DHT({ ephemeral: true, firewalled: false, bootstrap: message.bootstrap, host: '127.0.0.1' });
    session = new KitchenSession(store, settings, await defaultHarness('codex'), { network: { dht } });
    handler = commandHandler(session, gate, () => {});
    session.on('notice', text => { notice = text; });
    await session.start();
    return { pid: process.pid, key: store.identity.key, invite: encodeInvite(invite) };
  }
  if (!session) throw new Error('Cook has not started');
  if (message.action === 'command') return command(message.text);
  if (message.action === 'key') {
    const result = navigate(navigation, message.key, view()); navigation = result.navigation;
    if (result.selected) selected = result.selected;
    if (result.command) await command(result.command);
    return { view: view(), navigation };
  }
  if (message.action === 'snapshot') return { view: view(), navigation, pid: process.pid };
  if (message.action === 'result') {
    const task = session.engine.own(message.taskId);
    if (!task.resultPath || !task.baseCommit) throw new Error('Verified result not available');
    const artifact = await readArtifact(await readFile(task.resultPath), { taskId: task.id, baseCommit: task.baseCommit });
    return { files: artifact.manifest.files.map(file => file.path), sha256: artifact.sha256, completed: task.state === 'done' };
  }
  if (message.action === 'stop') { await session.stop(); session = undefined; return { stopped: true }; }
  throw new Error('Unknown showcase action');
}
let serial = Promise.resolve();
process.on('message', (message: any) => {
  serial = serial.then(async () => {
    try { const result = await handle(message); process.send?.({ id: message.id, result }); }
    catch (error) { process.send?.({ id: message.id, error: (error as Error).message }); }
  });
});
process.on('disconnect', () => { void session?.stop().finally(() => process.exit()); });
