import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { EventEmitter } from 'node:events';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { terminalText } from './harness.js';
import type { KitchenSession } from './session.js';
import { CHEF_PIXELS, HAT_PIXELS, PixelSprite } from './brand.js';
import { sessionView, taskRows, type DashboardView } from './view.js';
import { editComposer, initialNavigation, navigate, type Navigation } from './navigation.js';
import { copyText } from './clipboard.js';
import { encodeInvite } from './membership.js';
import type { CommandResult } from './commands.js';
export { sessionView } from './view.js';
export type { DashboardView } from './view.js';

const tint = (state: string): string => state === 'done' ? 'green' : ['failed', 'cancelled'].includes(state) ? 'red' : state === 'cooking' ? 'yellow' : 'cyan';
const states: Record<string, string> = { cooking: 'working', done: 'done', offered: 'offered', queued: 'queued', interrupted: 'interrupted', failed: 'failed', declined: 'declined', cancelled: 'cancelled', available: 'available' };
function visible<T>(rows: T[], selected: number, count: number): { rows: T[]; offset: number } {
  const offset = Math.max(0, Math.min(Math.max(0, rows.length - count), selected - count + 1));
  return { rows: rows.slice(offset, offset + count), offset };
}
function RecipeTable({ view, panel, nav }: { view: DashboardView; panel: 'outgoing' | 'incoming'; nav: Navigation }): React.JSX.Element {
  const all = taskRows(view, panel), selected = Math.min(nav.rows[panel], all.length - 1), page = visible(all, selected, 3), focus = nav.panel === panel && !nav.composing;
  return <Box flexDirection="column" borderStyle="round" borderColor={focus ? 'cyan' : 'gray'} paddingX={1} minHeight={8}>
    <Box justifyContent="space-between"><Text bold color={focus ? 'cyan' : 'white'}>{panel === 'outgoing' ? 'OUTGOING · work I sent' : 'INCOMING · work for me'}</Text><Text dimColor>{all.length}</Text></Box>
    <Box><Text dimColor>{'  DATE   STATUS       '}{panel === 'outgoing' ? 'COOK       ' : 'FROM       '}TASK</Text></Box>
    {page.rows.length ? page.rows.map((task, i) => <Box key={task.id}>
      <Text color="cyan">{selected === page.offset + i ? '› ' : '  '}</Text>
      <Box width={7}><Text dimColor>{task.day === 'TODAY' ? 'today' : task.day.slice(5)}</Text></Box>
      <Box width={13}><Text color={tint(task.state)} wrap="truncate-end">{states[task.state]}</Text></Box>
      <Box width={11}><Text wrap="truncate-end">{task.counterparty}</Text></Box>
      <Box flexShrink={1}><Text bold={focus && selected === page.offset + i} wrap="truncate-end">{task.title}</Text></Box>
    </Box>) : <Text dimColor>{panel === 'outgoing' ? 'No requests yet. Press n to send a task.' : 'Offers and available work appear here.'}</Text>}
    {all.length > 3 && <Text dimColor>↑↓ scroll · {Math.max(0, selected) + 1}/{all.length}</Text>}
  </Box>;
}
function Settings({ view, nav }: { view: DashboardView; nav: Navigation }): React.JSX.Element {
  const rows = [
    ['Coding CLI', view.harness, 'Each cook uses its own local CLI sign-in. ←/→ chooses an installed CLI.'],
    ['Task pickup', view.auto ? 'Automatic' : 'Manual', 'Manual waits for your acceptance. Auto picks up the next offered task.'],
    ['Share allowance', view.discloseAllowance ? 'On' : 'Off', 'Only remaining percentage is shared; account credits stay private.'],
    ['Share task titles', view.titleShared ? 'On' : 'Off', 'Off keeps new task titles private to their participants.'],
    ['Source repository', view.repository ?? 'None · text questions', 'Enter to choose a clean committed repository for your next code task.'],
    ['Refresh allowance', 'Read now', 'Uses the selected CLI’s supported reader; unavailable stays unknown.'],
  ];
  return <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={2} paddingY={1} minHeight={25}>
    <Text bold color="cyan">SETTINGS · {view.self}</Text><Text dimColor>↑↓ choose · Enter toggle · Esc back</Text>
    {rows.map(([label, value], i) => <Box key={label} marginTop={1}><Box width={25}><Text color={i === nav.setting ? 'cyan' : 'white'} bold={i === nav.setting}>{i === nav.setting ? '› ' : '  '}{label}</Text></Box><Text color={i === nav.setting ? 'yellow' : 'white'}>{value}</Text></Box>)}
    <Box marginTop={2} flexDirection="column"><Text>{rows[nav.setting]?.[2]}</Text><Text dimColor>CLI, pickup and allowance save locally. Source/title choices apply to this session.</Text></Box>
  </Box>;
}
function Invite({ view, nav }: { view: DashboardView; nav: Navigation }): React.JSX.Element {
  return <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={2} paddingY={1} minHeight={25}>
    <Text bold color="cyan">INVITE A COOK</Text><Text dimColor>c copy private invite · v reveal/hide · Esc back</Text>
    <Box marginY={2} borderStyle="round" borderColor="yellow" padding={1}><Text wrap="wrap">{nav.revealInvite ? view.inviteCode : 'CK1. [private invite hidden]'}</Text></Box>
    <Text bold>1  Share the invite privately</Text><Text>   Teammate runs kitchen join INVITE --name NAME</Text>
    <Box marginTop={1} flexDirection="column"><Text bold>2  Approve the new cook</Text><Text>   Open Cooks, select their key and press a.</Text></Box>
    <Box marginTop={1} flexDirection="column"><Text bold>3  Lock the kitchen when your team is ready</Text><Text>   After locking, membership changes need a majority.</Text></Box>
    <Box marginTop={2} flexDirection="column"><Text color="green">Approved: {view.cooks.filter(c => !c.pending).map(c => c.name).join(', ')}</Text><Text color="yellow">Waiting: {view.cooks.filter(c => c.pending).map(c => c.name).join(', ') || 'nobody'}</Text></Box>
  </Box>;
}
function Help(): React.JSX.Element {
  return <Box flexDirection="column" borderStyle="round" borderColor="cyan" padding={2} minHeight={25}>
    <Text bold color="cyan">KITCHEN CONTROLS</Text><Text dimColor>Esc returns to tasks</Text>
    <Text>{'\nTab / ← →    switch Outgoing, Incoming, Cooks\n↑ ↓          select a row; the detail follows your selection\nn            write a new task\n/            type a command; Esc leaves the composer\ns / i / ?    Settings / Invite / this help\n\nIncoming: a accept · d decline · c claim available work\nOutgoing: o choose a cook · h request a portable handoff\nCooks: a approve a waiting cook · l prepare /lock\n\n/show ID     select a task by ID\n/apply ID yes   apply after reviewing returned files\n/pr ID yes      commit/push this recipe and open your PR\n/vote ID yes|no   vote on a locked-kitchen proposal\n/cancel ID      cancel your task\n/question       send text-only questions\n/quit           close this instance'}</Text>
  </Box>;
}
export function Dashboard({ view, navigation = initialNavigation(), input = '', columns = 112, interactive = false }: {
  view: DashboardView; navigation?: Navigation; input?: string; columns?: number; interactive?: boolean;
}): React.JSX.Element {
  const nav = navigation, rows = nav.panel === 'cooks' ? [] : taskRows(view, nav.panel);
  const active = view.recipes.find(task => task.id === view.selected) ?? rows[Math.min(nav.rows[nav.panel], Math.max(0, rows.length - 1))];
  const cookPage = visible(view.cooks, nav.rows.cooks, 4);
  const selectedTask = nav.panel === 'cooks' ? null : rows[nav.rows[nav.panel]];
  const chosenCook = view.cooks[nav.rows.cooks];
  const chars = Array.from(input), caret = Math.min(nav.cursor, chars.length), start = Math.max(0, caret - (columns - 18));
  const before = chars.slice(start, caret).join('').replaceAll('\n', '↵'), at = (chars[caret] ?? ' ').replaceAll('\n', '↵'), after = chars.slice(caret + 1, start + columns - 12).join('').replaceAll('\n', '↵');
  const cookActions = chosenCook?.pending ? 'a approve selected cook · i Invite' : chosenCook && chosenCook.key !== view.key ? `Enter send a task to ${chosenCook.name} · i Invite` : 'i Invite · l prepare kitchen lock';
  const actions = nav.screen !== 'dashboard' ? 'Esc back · / commands' : nav.panel === 'cooks' ? cookActions : selectedTask?.state === 'offered' && nav.panel === 'incoming' ? 'a accept · d decline' : selectedTask?.state === 'available' ? 'c claim task' : selectedTask?.state === 'done' && nav.panel === 'outgoing' && selectedTask.kind === 'code' ? '/apply ID yes after review · /pr ID yes after local tests' : nav.panel === 'outgoing' ? 'o assign cook · h handoff · / for commands' : '/ for task commands';
  return <Box flexDirection="column" width={columns} paddingX={1}>
    <Box marginY={1} gap={2}>
      <PixelSprite pixels={HAT_PIXELS} />
      <Box flexDirection="column" justifyContent="center" width={columns - 23} height={6}>
        <Box height={1} flexShrink={0} justifyContent="space-between"><Text bold color="yellow">CODING KITCHEN</Text><Text dimColor>v0.1.0 · {view.fixture ? 'TEST FIXTURE' : 'private P2P'}</Text></Box>
        <Box height={1} flexShrink={0}><Text>{view.kitchen} <Text dimColor>· {view.locked ? 'locked / majority votes' : 'setup / creator approval'}</Text></Text></Box>
        <Box height={1} flexShrink={0} marginTop={1} justifyContent="space-between"><Text><Text color="green">●</Text> {view.self} · {view.harness} · {view.auto ? 'auto pickup' : 'manual pickup'}</Text><Text dimColor>{view.quota}</Text></Box>
        <Box height={1} flexShrink={0}><Text color="cyan">[Tab] Tasks / Cooks    [s] Settings    [i] Invite    [?] Help</Text></Box>
      </Box>
    </Box>
    <Box>
      <Box flexDirection="column" width="73%">
        {nav.screen === 'settings' ? <Settings view={view} nav={nav} /> : nav.screen === 'invite' ? <Invite view={view} nav={nav} /> : nav.screen === 'help' ? <Help /> : <>
          <RecipeTable view={view} panel="outgoing" nav={nav} /><RecipeTable view={view} panel="incoming" nav={nav} />
          <Box flexDirection="column" borderStyle="round" borderColor="gray" paddingX={1} minHeight={9}>
            <Text bold>{active ? `${active.title} · ${active.id.slice(0, 8)}` : 'TASK DETAILS'}</Text>
            <Text color={active ? tint(active.state) : 'gray'}>{active ? `${active.direction === 'outgoing' ? `Sent to ${active.counterparty}` : `From ${active.counterparty}`} · ${active.kind} · ${states[active.state]}` : 'Select a task with ↑↓. Press n to write a new one.'}</Text>
            {active && <Text>{terminalText(active.text || active.note || (active.state === 'offered' && active.direction === 'incoming' ? 'Press a to accept or d to decline. The prompt and source arrive after acceptance.' : active.state === 'cooking' ? 'Task accepted. Waiting for Codex output…' : 'Waiting for the accepting cook.')).split('\n').filter(Boolean).slice(-5).join('\n').slice(-750)}</Text>}
          </Box>
        </>}
      </Box>
      <Box flexDirection="column" width="27%" borderStyle="round" borderColor={nav.panel === 'cooks' && nav.screen === 'dashboard' ? 'cyan' : 'gray'} paddingX={1} minHeight={25}>
        <Text bold color="yellow">COOKS · {view.cooks.filter(c => !c.pending).length}</Text>
        {cookPage.rows.map((cook, i) => <Box key={cook.key} flexDirection="column" marginTop={1}>
          <Text bold={nav.panel === 'cooks' && nav.rows.cooks === i + cookPage.offset} wrap="truncate-end"><Text color={cook.pending ? 'yellow' : cook.status === 'offline' ? 'gray' : 'green'}>{nav.panel === 'cooks' && nav.rows.cooks === i + cookPage.offset ? '›' : '●'}</Text> {cook.name} <Text dimColor>{cook.key.slice(0, 6)}</Text></Text>
          <Text dimColor wrap="truncate-end">{cook.status} · {cook.allowance}</Text>
        </Box>)}
        {view.proposals.map(proposal => <Text key={proposal.id} color="yellow">Vote {proposal.id.slice(0, 6)} · {proposal.summary} · {proposal.votes}</Text>)}
        <Box flexDirection="column" alignItems="center" marginTop={1}><PixelSprite pixels={CHEF_PIXELS} /><Text dimColor>Let’s get cooking.</Text></Box>
      </Box>
    </Box>
    {view.permission && <Box flexDirection="column" borderStyle="round" borderColor="red" paddingX={1}><Text bold color="red">LOCAL TOOL PERMISSION · /allow once or /deny</Text><Text>{view.permission}</Text></Box>}
    <Text color="cyan" wrap="truncate-end">{actions}</Text>
    <Text dimColor wrap="truncate-end">{view.notice || ' '}</Text>
    <Text dimColor>{nav.composing ? 'COMPOSER · Enter sends · Esc returns to navigation' : '↑↓ select · Tab panels · n new task · Esc back'}   {view.repository ? `Code: ${view.repository}` : 'Text question'}{view.destinationName ? ` → ${view.destinationName}` : ''}</Text>
    <Box borderStyle="round" borderColor={nav.composing ? 'yellow' : 'gray'} paddingX={1}><Text color="yellow">chef ❯ </Text><Text wrap="truncate-end">{interactive && nav.composing ? <>{before}<Text inverse>{at}</Text>{after}</> : input || 'Press n to write a task, / for a command'}</Text></Box>
  </Box>;
}

export class PermissionGate extends EventEmitter {
  current: RequestPermissionRequest | null = null;
  private decide: ((value: string | null) => void) | null = null;
  async ask(request: RequestPermissionRequest): Promise<string | null> {
    if (this.current) return null;
    this.current = request;
    return new Promise(resolve => {
      const timer = setTimeout(() => this.resolve(false), 60_000);
      this.decide = value => { clearTimeout(timer); this.current = null; this.decide = null; this.emit('change'); resolve(value); };
      this.emit('change');
    });
  }
  resolve(allow: boolean): void {
    const option = this.current?.options.find(item => item.kind === (allow ? 'allow_once' : 'reject_once'));
    this.decide?.(option?.optionId ?? null);
  }
}
export function LiveDashboard({ session, gate, onCommand }: { session: KitchenSession; gate: PermissionGate; onCommand(command: string): Promise<CommandResult> }): React.JSX.Element {
  const [, refresh] = useState(0), [nav, setNav] = useState(initialNavigation), [notice, setNotice] = useState(''), [repository, setRepository] = useState<string | null>(null), [selected, setSelected] = useState<string | null>(null), [titleShared, setTitleShared] = useState(false), [destinationName, setDestinationName] = useState<string | null>(null);
  useEffect(() => {
    const change = (): void => refresh(n => n + 1), message = (text: string): void => setNotice(terminalText(text));
    session.on('change', change); session.on('notice', message); gate.on('change', change);
    const timer = setInterval(change, 1000);
    return () => { clearInterval(timer); session.off('change', change); session.off('notice', message); gate.off('change', change); };
  }, [session, gate]);
  const view = sessionView(session, notice, repository, selected, titleShared);
  view.destinationName = destinationName;
  if (nav.screen === 'invite' && nav.revealInvite) view.inviteCode = encodeInvite(session.membership.invite);
  if (gate.current) {
    const raw = terminalText(JSON.stringify(gate.current.toolCall, null, 2));
    view.permission = raw.length > 1800 ? `${raw.slice(0, 1800)}\n[Details truncated; /deny if you cannot review this action.]` : raw;
  }
  // Ink refreshes hook subscriptions after rendering. Fast follow-up keys must read
  // the current navigation state rather than the previous listener's closure.
  const navigationRef = useRef(nav), viewRef = useRef(view);
  useLayoutEffect(() => { navigationRef.current = nav; viewRef.current = view; });
  const submit = (command: string, keepComposer = false): void => {
    setNav(current => ({ ...current, composing: keepComposer, input: '' })); setNotice('Working…');
    void onCommand(command).then(result => {
      setNotice(terminalText(result.notice ?? 'Ready.'));
      if ('repository' in result) setRepository(result.repository ?? null);
      if ('titleShared' in result) setTitleShared(result.titleShared ?? false);
      if ('destinationName' in result) setDestinationName(result.destinationName ?? null);
      if ('selected' in result) {
        setSelected(result.selected ?? null);
        const task = session.engine.tasks.get(result.selected ?? '');
        if (task) {
          const panel = task.requester === session.store.identity.key ? 'outgoing' : 'incoming';
          const siblings = sessionView(session).recipes.filter(row => row.direction === panel);
          setNav(current => ({ ...current, screen: 'dashboard', panel, rows: { ...current.rows, [panel]: Math.max(0, siblings.findIndex(row => row.id === task.id)) } }));
        }
      }
      if (result.screen) setNav(current => ({ ...current, screen: result.screen!, revealInvite: false }));
    }).catch(error => setNotice(terminalText((error as Error).message)));
  };
  useInput((input, key) => {
    const current = navigationRef.current;
    const name = key.upArrow ? 'up' : key.downArrow ? 'down' : key.leftArrow ? 'left' : key.rightArrow ? 'right' : key.home ? 'home' : key.end ? 'end' : key.backspace ? 'backspace' : key.delete ? 'delete' : key.tab ? 'tab' : key.escape ? 'escape' : key.return ? 'enter' : input.length > 1 ? 'paste' : input;
    const result = current.composing ? editComposer(current, input, { name, ctrl: key.ctrl, shift: key.shift }) : navigate(current, { name, ctrl: key.ctrl, shift: key.shift }, viewRef.current);
    navigationRef.current = result.navigation;
    setNav(result.navigation); if (result.selected) setSelected(result.selected);
    if (result.notice) setNotice(result.notice);
    if (result.command) submit(result.command, result.navigation.composing);
    if (result.copyInvite) void copyText(encodeInvite(session.membership.invite)).then(() => setNotice('Private invite copied.')).catch(error => setNotice(error.message));
  });
  return <Dashboard view={view} navigation={nav} input={nav.input} columns={Math.max(76, Math.min(132, process.stdout.columns || 112))} interactive />;
}
