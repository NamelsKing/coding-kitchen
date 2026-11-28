import React, { useEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import TextInput from 'ink-text-input';
import { EventEmitter } from 'node:events';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { terminalText, remainingPercent } from './harness.js';
import type { KitchenSession } from './session.js';

export interface RecipeView { id: string; title: string; state: string; day: string; mine: boolean; text: string; note: string }
export interface DashboardView {
  kitchen: string; locked: boolean; self: string; key: string; harness: string; auto: boolean; quota: string;
  cooks: { key: string; name: string; status: string; allowance: string }[];
  recipes: RecipeView[]; available: { id: string; title: string; state: string }[];
  admissions: { key: string; name: string }[]; proposals: { id: string; summary: string; votes: number }[];
  notice: string; repository: string | null; selected: string | null; permission: string | null; demo?: boolean;
}
const short = (text: string): string => text.slice(0, 8);
const tint = (state: string): string => state === 'done' ? 'green' : ['failed', 'cancelled'].includes(state) ? 'red' : state === 'cooking' ? 'yellow' : 'cyan';
const states: Record<string, string> = { cooking: 'COOKING', done: 'SERVED', offered: 'AT THE PASS', queued: 'ON THE MENU', interrupted: 'NEEDS A COOK', failed: 'BURNT', declined: 'PASSED', cancelled: 'CANCELLED' };

export function Dashboard({ view, input = '', onInput = () => {}, onSubmit = () => {}, columns = 108, interactive = false }: {
  view: DashboardView; input?: string; onInput?(value: string): void; onSubmit?(value: string): void; columns?: number; interactive?: boolean;
}): React.JSX.Element {
  const active = view.recipes.find(recipe => recipe.id === view.selected) ?? view.recipes[0];
  const days = [...new Set(view.recipes.filter(recipe => recipe.mine).map(recipe => recipe.day))].slice(0, 2);
  return <Box flexDirection="column" width={columns} paddingX={1}>
    <Box justifyContent="space-between" marginTop={1}>
      <Text bold color="yellow">▟██▙  CODING KITCHEN</Text><Text dimColor>v0.1.0 · {view.demo ? 'MOCK DEMO' : 'private P2P'}</Text>
    </Box>
    <Text>      {view.kitchen} <Text color="cyan">{view.locked ? '[locked · majority votes]' : '[setup · creator admits]'}</Text></Text>
    <Box marginY={1} justifyContent="space-between"><Text><Text color="green">●</Text> {view.self} · {view.harness} · pickup {view.auto ? 'AUTO' : 'MANUAL'}</Text><Text dimColor>{view.quota}</Text></Box>
    <Box>
      <Box flexDirection="column" width="70%" borderStyle="round" borderColor="gray" paddingX={1} minHeight={22}>
        <Text bold color="yellow">MY RECIPES</Text>
        {days.length ? days.map(day => <Box key={day} flexDirection="column" marginTop={1}>
          <Text dimColor>{day}</Text>
          {view.recipes.filter(r => r.mine && r.day === day).slice(0, 5).map(recipe => <Text key={recipe.id} wrap="truncate-end">
            <Text color={tint(recipe.state)}>{short(recipe.id)} {states[recipe.state] ?? recipe.state}</Text>  {recipe.title}
          </Text>)}
        </Box>) : <Text dimColor>No recipes yet. Type a task below.</Text>}
        <Box marginTop={1} flexDirection="column"><Text bold color="cyan">THE PASS · available / incoming</Text>
          {view.available.length ? view.available.slice(0, 4).map(task => <Text key={task.id} wrap="truncate-end">{short(task.id)} <Text color="cyan">{task.state}</Text> {task.title}</Text>) : <Text dimColor>Nothing waiting for a cook.</Text>}
        </Box>
        <Box marginTop={1} borderTop flexDirection="column" borderStyle="single" borderColor="gray" paddingTop={1}>
          <Text bold>{active ? `${short(active.id)} · ${active.title}` : 'READY TO COOK'}</Text>
          <Text color={active ? tint(active.state) : 'gray'}>{active ? states[active.state] : 'Your prompts and source stay between you and the accepting cook.'}</Text>
          {active && <Text wrap="wrap">{terminalText(active.text || active.note || 'Waiting for local acceptance.').split('\n').slice(-6).join('\n').slice(-850)}</Text>}
        </Box>
      </Box>
      <Box flexDirection="column" width="30%" borderStyle="round" borderColor="gray" paddingX={1} minHeight={22}>
        <Text bold color="yellow">COOKS</Text>
        {view.cooks.slice(0, 8).map(cook => <Box key={cook.key} flexDirection="column" marginTop={1}>
          <Text wrap="truncate-end"><Text color={cook.status === 'offline' ? 'gray' : 'green'}>●</Text> {cook.name} <Text dimColor>{short(cook.key)}</Text></Text>
          <Text dimColor>{cook.status} · {cook.allowance}</Text>
        </Box>)}
        {view.admissions.length > 0 && <Box marginTop={1} flexDirection="column"><Text bold color="cyan">AT THE DOOR</Text>{view.admissions.slice(0, 3).map(cook => <Text key={cook.key}>{short(cook.key)} {cook.name}</Text>)}</Box>}
        {view.proposals.length > 0 && <Box marginTop={1} flexDirection="column"><Text bold color="cyan">VOTES</Text>{view.proposals.slice(0, 3).map(p => <Text key={p.id}>{short(p.id)} {p.summary} · {p.votes} votes</Text>)}</Box>}
        <Box flexDirection="column" marginTop={1}><Text color="yellow">{'   ▄▀▀▀▀▄\n  ▐ ▀  ▀ ▌\n   ▀▄▄▄▄▀\n   ▟████▙'}</Text><Text dimColor>Too many cooks? Finally.</Text></Box>
      </Box>
    </Box>
    {view.permission ? <Box flexDirection="column" borderStyle="round" borderColor="red" paddingX={1}><Text bold color="red">LOCAL TOOL PERMISSION · /allow once or /deny</Text><Text>{view.permission}</Text></Box> : null}
    <Text color="cyan">{view.notice || '/help · /accept ID · /offer ID COOK · /show ID · /handoff ID · /auto on'}</Text>
    <Text dimColor>{view.repository ? `Code recipe · ${view.repository}` : 'Question recipe · /repo PATH to send committed code; /question to switch back'}</Text>
    <Box borderStyle="round" borderColor="yellow" paddingX={1}><Text color="yellow">chef ❯ </Text>{interactive ? <TextInput value={input} onChange={onInput} onSubmit={onSubmit} placeholder="What are we cooking?" /> : <Text>{input || 'What are we cooking?'}</Text>}</Box>
  </Box>;
}

export class PermissionGate extends EventEmitter {
  current: RequestPermissionRequest | null = null;
  private decide: ((value: string | null) => void) | null = null;
  async ask(request: RequestPermissionRequest): Promise<string | null> {
    if (this.current) return null;
    this.current = request; this.emit('change');
    return new Promise(resolve => {
      const timer = setTimeout(() => this.resolve(false), 60_000);
      this.decide = value => { clearTimeout(timer); this.current = null; this.decide = null; this.emit('change'); resolve(value); };
    });
  }
  resolve(allow: boolean): void {
    const option = this.current?.options.find(item => item.kind === (allow ? 'allow_once' : 'reject_once'));
    this.decide?.(option?.optionId ?? null);
  }
}

export function sessionView(session: KitchenSession, notice = '', repository: string | null = null, selected: string | null = null, gate?: PermissionGate): DashboardView {
  const engine = session.engine, own = session.store.identity.key, allowance = remainingPercent(engine.allowance);
  return {
    kitchen: session.membership.state.name, locked: session.membership.state.locked, self: session.settings.name, key: own,
    harness: engine.harness.id, auto: engine.auto, quota: allowance == null ? 'allowance unknown' : `${allowance}% left · ${engine.discloseAllowance ? 'shared' : 'private'}`,
    cooks: session.membership.state.members.map(cook => {
      const peer = engine.cooks.get(cook.key), online = session.network.isConnected(cook.key) && peer && Date.now() - peer.received < 90_000;
      return { ...cook, status: cook.key === own ? 'you' : !online ? 'offline' : peer.presence.busy ? 'cooking' : peer.presence.auto ? 'auto · ready' : 'manual · ready',
        allowance: cook.key === own ? (allowance == null ? 'unknown' : `${allowance}% left`) : online && peer.presence.remainingPercent != null ? `${peer.presence.remainingPercent}% left` : 'not shared' };
    }),
    recipes: [...engine.tasks.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(task => ({ id: task.id, title: task.title, state: task.state,
      day: task.createdAt.slice(0, 10), mine: task.requester === own || task.worker === own, text: task.text, note: task.note })),
    available: [...engine.statuses.values()].filter(t => t.state === 'queued').map(t => ({ id: t.taskId, title: t.title ?? 'Private recipe', state: 'claimable' })).concat(
      [...engine.tasks.values()].filter(t => t.worker === own && t.state === 'offered').map(t => ({ id: t.id, title: t.title, state: 'accept / decline' }))),
    admissions: [...session.joining].map(([key, name]) => ({ key, name })),
    proposals: [...session.proposals].map(([id, p]) => ({ id, summary: p.proposal.body.action.type, votes: p.votes.length })),
    notice, repository, selected, permission: gate?.current ? terminalText(JSON.stringify(gate.current.toolCall, null, 2)).slice(0, 1800) : null,
  };
}
export function LiveDashboard({ session, gate, onCommand }: { session: KitchenSession; gate: PermissionGate; onCommand(command: string): Promise<{ notice?: string; repository?: string | null; selected?: string | null }> }): React.JSX.Element {
  const [, refresh] = useState(0), [input, setInput] = useState(''), [notice, setNotice] = useState(''), [repository, setRepository] = useState<string | null>(null), [selected, setSelected] = useState<string | null>(null);
  useEffect(() => {
    const change = (): void => refresh(n => n + 1), message = (text: string): void => setNotice(terminalText(text));
    session.on('change', change); session.on('notice', message); gate.on('change', change);
    const timer = setInterval(change, 1000);
    return () => { clearInterval(timer); session.off('change', change); session.off('notice', message); gate.off('change', change); };
  }, [session, gate]);
  const submit = (command: string): void => {
    setInput(''); setNotice('Working…');
    void onCommand(command).then(result => {
      setNotice(terminalText(result.notice ?? 'Ready.'));
      if ('repository' in result) setRepository(result.repository ?? null);
      if ('selected' in result) setSelected(result.selected ?? null);
    }).catch(error => setNotice(terminalText((error as Error).message)));
  };
  useInput((input, key) => { if (key.ctrl && input === 'c') submit('/quit'); });
  return <Dashboard view={sessionView(session, notice, repository, selected, gate)} input={input} onInput={setInput} onSubmit={submit} columns={Math.max(70, Math.min(124, process.stdout.columns || 108))} interactive />;
}
