import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Box, Text, useInput, usePaste, useApp } from 'ink';
import { EventEmitter } from 'node:events';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { terminalText } from './harness.js';
import type { KitchenSession } from './session.js';
import { CHEF_HEAD_PIXELS, PixelSprite } from './brand.js';
import { sessionView, taskRows, type DashboardView } from './view.js';
import { editComposer, initialNavigation, navigate, type Navigation } from './navigation.js';
import { copyText, readText } from './clipboard.js';
import { mousePress } from './terminal-mouse.js';
import { AppActions } from './app-actions.js';
import { FlowPanel, menu, type Flow } from './workflow.js';
import { encodeInvite } from './membership.js';
import type { CommandResult } from './commands.js';
import { activeRecipe, recipeWindow, reconcileNavigation, rowWindow, tableHeight, terminalLayout } from './viewport.js';
export { sessionView } from './view.js';
export type { DashboardView } from './view.js';

const tint = (state: string): string => ['done', 'awaiting follow-up', 'closed'].includes(state) ? 'green' : ['failed', 'cancelled', 'conflict'].includes(state) ? 'red' : state === 'cooking' ? 'yellow' : 'cyan';
const states: Record<string, string> = { cooking: 'working', done: 'done', 'awaiting follow-up': 'stage done', closed: 'closed', conflict: 'needs review', offered: 'offered', queued: 'queued', interrupted: 'interrupted', failed: 'failed', declined: 'declined', cancelled: 'cancelled', available: 'available' };
function RecipeTable({ view, panel, nav, capacity }: { view: DashboardView; panel: 'outgoing' | 'incoming'; nav: Navigation; capacity: number }): React.JSX.Element {
  const all = taskRows(view, panel), page = rowWindow(all, nav.rows[panel], capacity, nav.offsets?.[panel]), selected = page.index, focus = nav.panel === panel && !nav.composing;
  return <Box flexDirection="column" borderStyle="round" borderColor={focus ? 'cyan' : 'gray'} paddingX={1} height={tableHeight(all.length, capacity)}>
    <Text bold color={focus ? 'cyan' : 'white'}>{panel === 'outgoing' ? 'OUTGOING' : 'INCOMING'}</Text>
    <Box><Text dimColor>{'  DATE   STATUS       '}{panel === 'outgoing' ? 'COOK       ' : 'FROM       '}TASK</Text></Box>
    {page.rows.length ? page.rows.map((task, i) => <Box key={task.id}>
      <Text color="cyan">{focus && selected === page.offset + i ? '› ' : '  '}</Text>
      <Box width={7}><Text dimColor>{task.day === 'TODAY' ? 'today' : task.day.slice(5)}</Text></Box>
      <Box width={13}><Text color={tint(task.state)} wrap="truncate-end">{states[task.state]}</Text></Box>
      <Box width={11}><Text wrap="truncate-end">{task.counterparty}</Text></Box>
      <Box flexShrink={1}><Text bold={focus && selected === page.offset + i} wrap="truncate-end">{task.stage ? `[${task.stage}] ` : ''}{task.title}</Text></Box>
    </Box>) : <Text dimColor>{panel === 'outgoing' ? 'No requests yet. Press n to send a task.' : 'Offers and available work appear here.'}</Text>}
    <Text dimColor>{page.range}{all.length ? ` · selected ${selected + 1}` : ''}</Text>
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
    ['Daily cook hours', view.hours ?? 'Unlimited', 'Enter /hours unlimited or /hours 4. Current tasks finish; new starts wait after exhaustion.'],
    ['Requester recovery', view.autoReassign ? 'Automatic reassignment' : 'Manual reassignment', 'Only your outgoing tasks. This does not enable automatic acceptance on another cook.'],
    ['Cook project policy', view.projectPolicySummary ?? 'Deny all · no grants', 'Enter lists rules. /project allow KEY ID · /questions KEY on|off · /file-tasks KEY on|off.'],
  ];
  return <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={2} minHeight={24}>
    <Text bold color="cyan">SETTINGS · {view.self}</Text><Text dimColor>↑↓ choose · Enter toggle · Esc back</Text>
    {rows.map(([label, value], i) => <Box key={label} marginTop={i === 0 ? 1 : 0}><Box width={25}><Text color={i === nav.setting ? 'cyan' : 'white'} bold={i === nav.setting}>{i === nav.setting ? '› ' : '  '}{label}</Text></Box><Box flexShrink={1}><Text wrap="truncate-end" color={i === nav.setting ? 'yellow' : 'white'}>{value}</Text></Box></Box>)}
    <Box marginTop={1} flexDirection="column"><Text>{rows[nav.setting]?.[2]}</Text><Text dimColor>CLI, pickup, hours and recovery save locally.</Text><Text dimColor>Source/title choices apply to this session.</Text></Box>
  </Box>;
}
function Invite({ view, nav }: { view: DashboardView; nav: Navigation }): React.JSX.Element {
  return <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={2} minHeight={24}>
    <Text bold color="cyan">INVITE A COOK</Text><Text dimColor>c copy private invite · v reveal/hide · Esc back</Text>
    <Box marginY={1} borderStyle="round" borderColor="yellow" padding={1}><Text wrap="wrap">{nav.revealInvite ? view.inviteCode : 'CK1. [private invite hidden]'}</Text></Box>
    <Text bold>1  Share the invite privately</Text><Text>   Teammate opens app → Join kitchen → paste invite</Text>
    <Box marginTop={1} flexDirection="column"><Text bold>2  Approve the new cook</Text><Text>   Open Cooks, select their name and press a.</Text></Box>
    <Box marginTop={1} flexDirection="column"><Text bold>3  Lock the kitchen when your team is ready</Text><Text>   After locking, membership changes need a majority.</Text></Box>
    <Box marginTop={1} flexDirection="column"><Text wrap="truncate-end" color="green">Approved: {view.cooks.filter(c => !c.pending).map(c => c.name).join(', ')}</Text><Text wrap="truncate-end" color="yellow">Waiting: {view.cooks.filter(c => c.pending).map(c => c.name).join(', ') || 'nobody'}</Text></Box>
  </Box>;
}
function Help(): React.JSX.Element {
  return <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1} minHeight={24}>
    <Text bold color="cyan">KITCHEN CONTROLS</Text><Text dimColor>Esc returns to tasks</Text>
    <Text>{'\nm / n        Menu / New recipe\np / b        Projects / Backend\ns / i        Settings / Invite & kitchen\nt / /        Quick text / Advanced command\n\nTab / ← →    Tasks / Cooks\n↑↓ / PgUpDn  Select / Page\nEnter        Recipe or cook actions\nv            Response / Result\nCtrl+↑↓      Scroll response\nCtrl+V       Paste into the focused field\nEsc          Back to dashboard\nCtrl+C       Quit dashboard; copy in forms\n\nMenus support click or arrows + Enter.\nUse /help for advanced command reference.'}</Text>
  </Box>;
}
export function Dashboard({ view, navigation = initialNavigation(), input = '', columns = 112, rows: terminalRows = 44, interactive = false, workflow }: {
  view: DashboardView; navigation?: Navigation; input?: string; columns?: number; rows?: number; interactive?: boolean; workflow?: React.ReactNode;
}): React.JSX.Element {
  const layout = terminalLayout(terminalRows, columns, view.proposals.length), nav = reconcileNavigation(navigation, view, layout), rows = nav.panel === 'cooks' ? [] : taskRows(view, nav.panel);
  const active = activeRecipe(view, nav), cookPage = rowWindow(view.cooks, nav.rows.cooks, layout.cookRows, nav.offsets?.cooks);
  const detailHeight = layout.bodyRows - tableHeight(taskRows(view, 'outgoing').length, layout.taskRows) - tableHeight(taskRows(view, 'incoming').length, layout.taskRows);
  const output = !layout.tooSmall && nav.screen === 'dashboard' ? recipeWindow(active, view.harness, nav.detailTab, Math.floor((columns - 2) * .73) - 4, detailHeight - 5, nav.detailScroll) : { text: '', range: '' };
  const selectedTask = nav.panel === 'cooks' ? null : rows[nav.rows[nav.panel]];
  const chosenCook = view.cooks[nav.rows.cooks];
  const chars = Array.from(input), caret = Math.min(nav.cursor, chars.length), start = Math.max(0, caret - (columns - 18));
  const before = chars.slice(start, caret).join('').replaceAll('\n', '↵'), at = (chars[caret] ?? ' ').replaceAll('\n', '↵'), after = chars.slice(caret + 1, start + columns - 12).join('').replaceAll('\n', '↵');
  const cookActions = chosenCook?.pending ? 'a approve selected cook · i Invite' : chosenCook && chosenCook.key !== view.key ? `Enter send a task to ${chosenCook.name} · i Invite` : 'i Invite · l prepare kitchen lock';
  const actions = nav.screen !== 'dashboard' ? 'Esc back · / commands' : nav.panel === 'cooks' ? cookActions : selectedTask?.stage && nav.panel === 'outgoing' && selectedTask.state === 'awaiting follow-up' ? 'f follow-up · x close recipe · v Response/Result · e export' : selectedTask?.state === 'conflict' ? 'Result retained · /apply ID yes to retry after resolving local edits' : selectedTask?.state === 'closed' ? 'Recipe closed · v Response/Result · e export' : selectedTask?.state === 'offered' && nav.panel === 'incoming' ? 'a accept · d decline' : selectedTask?.state === 'available' ? 'c claim task' : selectedTask?.state === 'done' && nav.panel === 'outgoing' && selectedTask.kind === 'code' ? 'v Response/Result · e export · /apply ID yes · /pr ID yes' : selectedTask?.state === 'done' && nav.panel === 'outgoing' ? 'v Response/Result · e export result' : nav.panel === 'outgoing' ? 'o assign cook · h handoff · / for commands' : '/ for task commands';
  return <Box flexDirection="column">
    <Box display={layout.tooSmall ? 'flex' : 'none'} flexDirection="column" padding={1}><Text bold color="yellow">CODING KITCHEN</Text><Text>Resize to at least 76 columns × 36 rows.</Text><Text dimColor>Current: {columns} × {terminalRows}. Esc returns; Ctrl+C closes this instance.</Text></Box>
    <Box display={layout.tooSmall ? 'none' : 'flex'} flexDirection="column" width={columns} paddingX={1}>
    <Box marginBottom={1} gap={2}>
      <PixelSprite pixels={CHEF_HEAD_PIXELS} />
      <Box flexDirection="column" justifyContent="center" width={columns - 16} height={5}>
        <Box height={1} flexShrink={0} justifyContent="space-between"><Text bold color="yellow">CODING KITCHEN</Text><Text dimColor>v0.1.1 · {view.fixture ? 'TEST FIXTURE' : 'private P2P'}</Text></Box>
        <Box height={1} flexShrink={0}><Text>{view.kitchen} <Text dimColor>· {view.locked ? 'locked / majority votes' : 'setup / creator approval'}</Text></Text></Box>
        <Box height={1} flexShrink={0} justifyContent="space-between"><Text><Text color="green">●</Text> {view.self} · {view.harness} · {view.auto ? 'auto pickup' : 'manual pickup'}</Text><Text dimColor>{view.quota}</Text></Box>
        <Box height={1} flexShrink={0}><Text color="cyan">[m] Menu  [n] Recipe  [p] Projects  [b] Backend  [i] Invite  [s] Settings</Text></Box>
      </Box>
    </Box>
    {workflow ? <Box flexDirection="column" minHeight={layout.bodyRows}>{workflow}</Box> : <Box>
      <Box flexDirection="column" width="73%">
        {nav.screen === 'settings' ? <Settings view={view} nav={nav} /> : nav.screen === 'invite' ? <Invite view={view} nav={nav} /> : nav.screen === 'help' ? <Help /> : <>
          <RecipeTable view={view} panel="outgoing" nav={nav} capacity={layout.taskRows} /><RecipeTable view={view} panel="incoming" nav={nav} capacity={layout.taskRows} />
          <Box flexDirection="column" borderStyle="round" borderColor="gray" paddingX={1} height={detailHeight}>
            <Text bold wrap="truncate-end">{nav.detailTab === 'result' ? 'RESULT' : 'RESPONSE'} · {active ? `${active.title} · ${active.id.slice(0, 8)}` : 'TASK DETAILS'}</Text>
            <Text wrap="truncate-end" color={active ? tint(active.state) : 'gray'}>{active ? `${active.direction === 'outgoing' ? `Sent to ${active.counterparty}` : `From ${active.counterparty}`} · ${active.kind}${active.projectId ? ` · ${active.projectId}` : ''} · ${states[active.state]} · ${active.delivery ?? ''}` : 'Select a task with ↑↓. Press n to write a new one.'}</Text>
            <Text>{output.text}</Text>
            <Box flexGrow={1} />
            <Text dimColor>Lines {output.range} · v Response/Result · Ctrl+↑↓ scroll</Text>
          </Box>
        </>}
      </Box>
      <Box flexDirection="column" width="27%" borderStyle="round" borderColor={nav.panel === 'cooks' && nav.screen === 'dashboard' ? 'cyan' : 'gray'} paddingX={1} height={layout.bodyRows}>
        <Text bold color="yellow">COOKS · {view.cooks.filter(c => !c.pending).length}</Text>
        {cookPage.rows.map((cook, i) => <Box key={cook.key} flexDirection="column" marginTop={1}>
          <Text bold={nav.panel === 'cooks' && nav.rows.cooks === i + cookPage.offset} wrap="truncate-end"><Text color={cook.pending ? 'yellow' : cook.status === 'offline' ? 'gray' : 'green'}>{nav.panel === 'cooks' && nav.rows.cooks === i + cookPage.offset ? '›' : '●'}</Text> {cook.name} <Text dimColor>{cook.key.slice(0, 6)}</Text></Text>
          <Text dimColor wrap="truncate-end">{cook.status} · {cook.allowance}</Text>
        </Box>)}
        <Box flexGrow={1} />
        <Text dimColor>{cookPage.range}</Text>
        {view.proposals.slice(0, 2).map(proposal => <Text key={proposal.id} wrap="truncate-end" color="yellow">Vote {proposal.id.slice(0, 6)} · {proposal.summary} · {proposal.votes}</Text>)}
      </Box>
    </Box>}
    {view.permission && !workflow && <Box flexDirection="column" borderStyle="round" borderColor="red" paddingX={1}><Text bold color="red">LOCAL TOOL PERMISSION · y allow once · d deny</Text><Text>{view.permission}</Text></Box>}
    <Text color="cyan" wrap="truncate-end">{workflow ? '↑↓ choose · Enter select · Tab fields · Ctrl+V paste · Esc back' : actions}</Text>
    <Text dimColor wrap="truncate-end">{view.notice || ' '}</Text>
    <Text dimColor wrap="truncate-end">{nav.composing ? 'COMPOSER · Enter sends · Ctrl+V paste · Esc back' : '↑↓ select · PgUp/PgDn page · Home/End · Tab panels · n new recipe · t quick text'}   {view.repository ? `Code: ${view.repository} · ${view.projectId ?? '/project ID required'}` : view.taskMode === 'files' ? 'Files task' : view.taskMode === 'auto' ? 'Agent chooses project' : 'Text question'}{view.destinationName ? ` → ${view.destinationName}` : ''}</Text>
    <Box borderStyle="round" borderColor={nav.composing ? 'yellow' : 'gray'} paddingX={1}><Text color="yellow">chef ❯ </Text><Text wrap="truncate-end">{interactive && nav.composing ? <>{before}<Text inverse>{at}</Text>{after}</> : input || 'Press n to write a task, / for a command'}</Text></Box>
    </Box>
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
export function LiveDashboard({ session, gate, onCommand, clipboardReader = readText, onLeave = () => {} }: { session: KitchenSession; gate: PermissionGate; onCommand(command: string): Promise<CommandResult>; clipboardReader?(): Promise<string>; onLeave?(): void }): React.JSX.Element {
  const [, refresh] = useState(0), [nav, setNav] = useState(initialNavigation), [notice, setNotice] = useState(''), [repository, setRepository] = useState<string | null>(null), [selected, setSelected] = useState<string | null>(null), [titleShared, setTitleShared] = useState(false), [destinationName, setDestinationName] = useState<string | null>(null), [taskMode, setTaskMode] = useState('auto');
  const [size, setSize] = useState(() => ({ columns: process.stdout.columns || 112, rows: process.stdout.rows || 44 }));
  const { suspendTerminal } = useApp();
  const [flow, setFlow] = useState<Flow | null>(null), [flowVersion, setFlowVersion] = useState(0);
  const flowRef = useRef<Flow | null>(null), openRevision = useRef(0);
  const showFlow = (next: Flow | null): void => { openRevision.current++; flowRef.current = next; setFlow(next); setFlowVersion(n => n + 1); };
  const [projectId, setProjectId] = useState<string | undefined>();
  const [stageDetail, setStageDetail] = useState<CommandResult['stageDetail']>();
  useEffect(() => {
    const change = (): void => refresh(n => n + 1), message = (text: string): void => setNotice(terminalText(text));
    session.on('change', change); session.on('notice', message); gate.on('change', change);
    const timer = setInterval(change, 1000);
    const resize = (): void => setSize({ columns: process.stdout.columns || 112, rows: process.stdout.rows || 44 });
    process.stdout.on('resize', resize);
    return () => { clearInterval(timer); session.off('change', change); session.off('notice', message); gate.off('change', change); process.stdout.off('resize', resize); };
  }, [session, gate]);
  const view = sessionView(session, notice, repository, selected, titleShared, taskMode);
  if (stageDetail) {
    const recipe = view.recipes.find(row => row.id === stageDetail.id);
    if (recipe) { recipe.text = stageDetail.text; recipe.resultInfo = stageDetail.resultInfo; }
  }
  view.destinationName = destinationName;
  if (projectId) view.projectId = projectId;
  if (nav.screen === 'invite' && nav.revealInvite) view.inviteCode = encodeInvite(session.membership.invite);
  if (gate.current) {
    const raw = terminalText(JSON.stringify(gate.current.toolCall, null, 2));
    view.permission = raw.length > 1800 ? `${raw.slice(0, 1800)}\n[Details truncated; /deny if you cannot review this action.]` : raw;
  }
  // Ink refreshes hook subscriptions after rendering. Fast follow-up keys must read
  // the current navigation state rather than the previous listener's closure.
  const navigationRef = useRef(nav), viewRef = useRef(view), sizeRef = useRef(size);
  const editorRevision = useRef(0);
  useEffect(() => () => { editorRevision.current++; }, []);
  useLayoutEffect(() => {
    const next = reconcileNavigation(nav, view, terminalLayout(size.rows, size.columns, view.proposals.length));
    navigationRef.current = next; viewRef.current = view; sizeRef.current = size;
    if (['outgoing', 'incoming', 'cooks'].some(p => { const panel = p as keyof Navigation['rows']; return nav.rows[panel] !== next.rows[panel] || nav.anchors?.[panel] !== next.anchors?.[panel] || nav.offsets?.[panel] !== next.offsets?.[panel]; })) setNav(next);
  });
  const applyResult = (result: CommandResult): void => {
      setNotice(terminalText(result.notice ?? 'Ready.'));
      setStageDetail(result.stageDetail);
      if (result.selected) { setSelected(result.selected); setNav(current => ({ ...current, screen: 'dashboard', panel: 'outgoing', anchors: { ...current.anchors, outgoing: result.selected! }, detailScroll: 0 })); }
      if (result.taskMode) setTaskMode(result.taskMode);
      if (result.projectId) setProjectId(result.projectId);
      if ('repository' in result) setRepository(result.repository ?? null);
      if ('destinationName' in result) setDestinationName(result.destinationName ?? null);
  };
  const actions = new AppActions(session, { command: onCommand, result: applyResult, leave: onLeave, suspend: action => suspendTerminal(action) });
  const openFlow = (next: Flow | Promise<Flow>): void => { const version = ++openRevision.current; void Promise.resolve(next).then(value => { if (version === openRevision.current) showFlow(value); }).catch(error => { if (version === openRevision.current) setNotice(terminalText(error.message)); }); };
  const submit = (command: string, keepComposer = false): void => {
    setNav(current => ({ ...current, composing: keepComposer, input: '' })); setNotice('Working…');
    void onCommand(command).then(result => {
      setNotice(terminalText(result.notice ?? 'Ready.'));
      setStageDetail(result.stageDetail);
      if (result.taskMode) setTaskMode(result.taskMode);
      if (result.projectId) setProjectId(result.projectId);
      if ('repository' in result) setRepository(result.repository ?? null);
      if ('titleShared' in result) setTitleShared(result.titleShared ?? false);
      if ('destinationName' in result) setDestinationName(result.destinationName ?? null);
      if ('selected' in result) {
        setSelected(result.selected ?? null);
        const task = session.engine.tasks.get(result.selected ?? '');
        if (task) {
          const panel = task.requester === session.store.identity.key ? 'outgoing' : 'incoming';
          const siblings = sessionView(session).recipes.filter(row => row.direction === panel);
          setNav(current => ({ ...current, screen: 'dashboard', panel, detailScroll: 0, detailTab: 'response', anchors: { ...current.anchors, [panel]: task.id }, rows: { ...current.rows, [panel]: Math.max(0, siblings.findIndex(row => row.id === task.id)) } }));
        }
      }
      if (result.screen) setNav(current => ({ ...current, screen: result.screen!, revealInvite: false }));
    }).catch(error => setNotice(terminalText((error as Error).message)));
  };
  const paste = (text: string): void => {
    editorRevision.current++;
    if (gate.current || terminalLayout(sizeRef.current.rows, sizeRef.current.columns).tooSmall) return;
    openRevision.current++;
    const current = navigationRef.current;
    const base: Navigation = current.composing ? current : { ...current, screen: 'dashboard', composing: true, input: '', cursor: 0 };
    const result = editComposer(base, text, { name: 'paste' });
    navigationRef.current = result.navigation; setNav(result.navigation);
    if (result.notice) setNotice(result.notice);
  };
  usePaste(text => { if (!flowRef.current) paste(text); });
  useInput((input, key) => {
    const tooSmall = terminalLayout(sizeRef.current.rows, sizeRef.current.columns).tooSmall;
    if (tooSmall && key.ctrl && input === 'c') { submit('/quit'); return; }
    if (tooSmall && key.escape) { showFlow(null); return; }
    if (tooSmall || gate.current || flowRef.current || mousePress(input)) return;
    if (key.ctrl && input === 'c') { submit('/quit'); return; }
    openRevision.current++;
    const revision = ++editorRevision.current;
    if (key.ctrl && input === 'v') {
      void clipboardReader().then(text => { if (editorRevision.current === revision) paste(text); })
        .catch(error => { if (editorRevision.current === revision) setNotice(terminalText((error as Error).message)); });
      return;
    }
    const current = navigationRef.current;
    if (!current.composing && !key.ctrl && !key.meta) {
      if (input === 'm') { openFlow(actions.home()); return; }
      if (input === 'p') { openFlow(actions.projects()); return; }
      if (input === 'b') { openFlow(actions.backend()); return; }
      if (input === 's') { openFlow(actions.settings()); return; }
      if (input === 'i') { openFlow(actions.kitchen()); return; }
      if (input === 'n') { openFlow(actions.recipe()); return; }
      if (input === 't') { const next = { ...current, screen: 'dashboard' as const, composing: true, input: '', cursor: 0 }; navigationRef.current = next; setNav(next); return; }
      if (current.panel === 'cooks' && (input === 'a' || key.return)) {
        const cook = viewRef.current.cooks[current.rows.cooks];
        if (cook?.pending || input === 'a') openFlow(actions.members());
        else if (cook && cook.key !== viewRef.current.key) openFlow(actions.recipe(cook.key));
        return;
      }
      if (input === 'l') { openFlow(actions.kitchen()); return; }
      if (current.panel !== 'cooks' && (key.return || ['a','c','f','e','o','x'].includes(input))) {
        const task = taskRows(viewRef.current, current.panel)[current.rows[current.panel]];
        if (task) { openFlow(actions.task(task.id)); return; }
      }
    }
    const name = key.upArrow ? 'up' : key.downArrow ? 'down' : key.leftArrow ? 'left' : key.rightArrow ? 'right' : key.pageUp ? 'pageup' : key.pageDown ? 'pagedown' : key.home ? 'home' : key.end ? 'end' : key.backspace ? 'backspace' : key.delete ? 'delete' : key.tab ? 'tab' : key.escape ? 'escape' : key.return ? 'enter' : input.length > 1 ? 'paste' : input;
    const currentView = viewRef.current, dimensions = sizeRef.current, layout = terminalLayout(dimensions.rows, dimensions.columns, currentView.proposals.length);
    if (layout.tooSmall && !(key.ctrl && input === 'c')) return;
    const detailRows = layout.bodyRows - tableHeight(taskRows(currentView, 'outgoing').length, layout.taskRows) - tableHeight(taskRows(currentView, 'incoming').length, layout.taskRows) - 5;
    const maximum = current.screen === 'dashboard' && key.ctrl && ['up', 'down', 'home', 'end'].includes(name) ? recipeWindow(activeRecipe(currentView, current), currentView.harness, current.detailTab, Math.floor((dimensions.columns - 2) * .73) - 4, detailRows).maximum : 0;
    const result = current.composing ? editComposer(current, input, { name, ctrl: key.ctrl, shift: key.shift }) : navigate(current, { name, ctrl: key.ctrl, shift: key.shift }, currentView, { taskRows: layout.taskRows, cookRows: layout.cookRows, outputMaximum: maximum });
    navigationRef.current = result.navigation;
    setNav(result.navigation); if (result.selected) setSelected(result.selected);
    if (result.notice) setNotice(result.notice);
    if (result.command) submit(result.command, result.navigation.composing);
    if (result.copyInvite) void copyText(encodeInvite(session.membership.invite)).then(() => setNotice('Private invite copied.')).catch(error => setNotice(error.message));
  });
  const permission = gate.current, tooSmall = terminalLayout(size.rows, size.columns).tooSmall;
  const permissionText = permission ? terminalText(JSON.stringify(permission.toolCall, null, 2)) : '';
  const permissionFlow = permission ? menu('LOCAL TOOL PERMISSION', [
    { label: 'Deny', run: () => { if (gate.current === permission) gate.resolve(false); return null; } },
    ...(permissionText.length <= 1800 ? [{ label: 'Allow once', run: () => { if (gate.current === permission) gate.resolve(true); return null; } }] : []),
  ], permissionText.length <= 1800 ? permissionText : 'Tool details exceed the review view. Deny this request.') : null;
  return <Dashboard view={view} navigation={nav} input={nav.input} columns={size.columns} rows={size.rows} interactive workflow={flow || permissionFlow ? <Box flexDirection="column">
    <Box display={permissionFlow ? 'none' : 'flex'} flexDirection="column">{flow && <FlowPanel key={flowVersion} flow={flow} active={!permissionFlow && !tooSmall} onChange={showFlow} clipboardReader={clipboardReader} />}</Box>
    {permissionFlow && <FlowPanel key={permission?.toolCall.toolCallId} flow={permissionFlow} active={!tooSmall} onChange={() => { if (gate.current === permission) gate.resolve(false); }} />}
  </Box> : undefined} />;
}
