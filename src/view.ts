import { basename } from 'node:path';
import { taskResponse, type OutputWindow } from './response-view.js';
import { terminalText, remainingPercent } from './harness.js';
import type { KitchenSession } from './session.js';
import type { Task } from './tasks.js';

let details: { task: Task; value: { textKey: unknown[]; text: string; resultKey: unknown[]; result: string } } | undefined;
function detail(task: Task, part: 'text' | 'result'): string {
  const previous = details?.task === task ? details.value : undefined;
  const textKey = [task.history, task.stage, task.text];
  const resultKey = [task.recipeWorktree?.directory, task.recipeWorktree?.head, task.application?.state, task.application?.error, task.resultInfo, task.kind];
  const same = (a: unknown[] | undefined, b: unknown[]) => !!a && a.length === b.length && a.every((value, i) => value === b[i]);
  if (part === 'text' && same(previous?.textKey, textKey)) return previous!.text;
  if (part === 'result' && same(previous?.resultKey, resultKey)) return previous!.result;
  const record = previous ?? { textKey: [], text: '', resultKey: [], result: '' };
  if (part === 'text') {
    record.textKey = textKey;
    record.text = taskResponse(task).text();
  } else {
    record.resultKey = resultKey;
    record.result = terminalText((task.recipeWorktree ? `Worktree: ${task.recipeWorktree.directory}\nHEAD: ${task.recipeWorktree.head}\nApplication: ${task.application?.state ?? 'waiting'} ${task.application?.error ?? ''}\n\n` : '') + (task.resultInfo ?? (task.kind === 'question' ? 'Agent response only; no file artifact.' : 'No result artifact received yet.')));
  }
  details = { task, value: record };
  return part === 'text' ? record.text : record.result;
}

export type Screen = 'dashboard' | 'settings' | 'invite' | 'help';
export type Panel = 'outgoing' | 'incoming' | 'cooks';
export interface RecipeView {
  id: string; title: string; state: string; day: string; direction: 'outgoing' | 'incoming';
  counterparty: string; text: string; note: string; kind: string; local: boolean;
  projectId?: string;
  responseWindow?: (columns: number, count: number, scroll: number) => OutputWindow | undefined;
  resultInfo?: string | undefined; delivery?: string; stage?: number; closed?: boolean;
}
export interface CookView { key: string; name: string; status: string; allowance: string; pending?: boolean }
export interface DashboardView {
  kitchen: string; locked: boolean; self: string; key: string; harness: string; auto: boolean; discloseAllowance: boolean; quota: string;
  cooks: CookView[]; recipes: RecipeView[]; proposals: { id: string; summary: string; votes: number }[];
  notice: string; repository: string | null; selected: string | null; permission: string | null;
  inviteCode: string; titleShared: boolean; fixture?: boolean; destinationName?: string | null;
  dailyHours?: number | null; hours?: string; autoReassign?: boolean; executionReady?: boolean; taskMode?: string;
  projectId?: string; projectPolicySummary?: string;
}
export const taskRows = (view: DashboardView, panel: Panel): RecipeView[] => view.recipes.filter(r => r.direction === panel);
export function sessionView(session: KitchenSession, notice = '', repository: string | null = null, selected: string | null = null, titleShared = false, taskMode = 'auto'): DashboardView {
  const engine = session.engine, own = session.store.identity.key, allowance = remainingPercent(engine.allowance), budget = engine.worktime?.snapshot();
  const name = (key?: string): string => !key ? 'unassigned' : key === own ? 'you' : session.membership.state.members.find(m => m.key === key)?.name ?? key.slice(0, 8);
  const recipes: RecipeView[] = [...engine.tasks.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(task => {
    let textOverride: string | undefined, resultOverride: string | undefined, resultOverridden = false;
    return {
    id: task.id, title: terminalText(task.title), state: task.closed ? 'closed' : task.stage && task.state === 'done' ? task.application?.state === 'conflict' ? 'conflict' : 'awaiting follow-up' : task.state, ...(task.stage ? { stage: task.stage, closed: task.closed ?? false } : {}), day: task.createdAt.slice(0, 10),
    direction: task.requester === own ? 'outgoing' : 'incoming', ...(task.projectId ? { projectId: task.projectId } : {}),
    counterparty: name(task.requester === own ? task.worker : task.requester),
    get text() { return textOverride ?? detail(task, 'text'); }, set text(value: string) { textOverride = value; },
    responseWindow(columns, count, scroll) { return textOverride === undefined && (task.text || task.stage) ? taskResponse(task).window(columns, count, scroll) : undefined; },
    get note() { return terminalText(task.note); }, kind: task.kind, local: true,
    get resultInfo() { return resultOverridden ? resultOverride : detail(task, 'result'); }, set resultInfo(value: string | undefined) { resultOverride = value; resultOverridden = true; },
    delivery: task.delivery ? task.delivery.discarded ? 'Superseded; retained locally' : task.delivery.acknowledged ? 'Received by requester' : 'Saved; awaiting requester receipt'
      : task.state === 'done' ? 'Received' : task.peerOffline ? task.requester === own ? 'Cook unavailable' : 'Requester offline; work continues' : 'In progress',
  }; });
  for (const [discoveryId, status] of engine.statuses) if (status.requester !== own && status.state === 'queued' && (!status.worker || status.worker === own) && !engine.tasks.has(status.taskId)) recipes.push({
    id: discoveryId, title: terminalText(status.title ?? 'Private recipe'), state: 'available', day: status.createdAt.slice(0, 10), direction: 'incoming',
    counterparty: name(status.requester), text: '', note: 'Claim this task to receive a private offer.', kind: 'task', local: false,
  });
  return {
    kitchen: session.membership.state.name, locked: session.membership.state.locked, self: session.settings.name, key: own,
    harness: engine.harness.id, auto: engine.auto, discloseAllowance: engine.discloseAllowance,
    dailyHours: engine.worktime?.limitHours ?? null, hours: budget ? `${(budget.usedMs / 3_600_000).toFixed(1)} h used · ${budget.limitHours === null ? 'unlimited' : `${budget.limitHours} h/day`}` : 'Unlimited',
    autoReassign: engine.autoReassign ?? false, executionReady: engine.harness.executionReady !== false, taskMode,
    projectPolicySummary: engine.projectPolicy?.kitchen ? 'Kitchen scopes · Projects to configure' : engine.projectPolicy?.rules.length ? `${engine.projectPolicy.rules.length} requester rules` : 'Deny all · no grants',
    quota: allowance == null ? 'allowance unknown' : `${allowance}% left · ${engine.discloseAllowance ? 'shared' : 'private'}`,
    cooks: session.membership.state.members.map(cook => {
      const peer = engine.cooks.get(cook.key), online = session.network.isConnected(cook.key) && peer && Date.now() - peer.received < 90_000;
      const quotaText = cook.key === own ? allowance == null ? 'unknown' : `${allowance}%` : online && peer.presence.remainingPercent != null ? `${peer.presence.remainingPercent}%` : '';
      const minutes = cook.key === own ? budget ? budget.remainingMs === null ? null : budget.remainingMs / 60_000 : undefined : online ? peer.presence.dailyMinutesRemaining : undefined;
      const hoursText = minutes === undefined ? '' : minutes === null ? 'hours unlimited' : `${(minutes / 60).toFixed(1)} h today`;
      return { ...cook, name: terminalText(cook.name), status: cook.key === own ? 'you' : !online ? 'offline' : peer.presence.accepting === false ? 'unavailable' : peer.presence.busy ? 'working' : peer.presence.auto ? 'auto · ready' : 'manual · ready',
        allowance: [quotaText, hoursText].filter(Boolean).join(' · ') || 'private' };
    }).concat([...session.joining].filter(([key]) => !session.membership.has(key)).map(([key, name]) => ({ key, name: terminalText(name), status: 'awaiting admission', allowance: 'not connected', pending: true }))),
    recipes, proposals: [...session.proposals].map(([id, p]) => ({ id, summary: p.proposal.body.action.type, votes: p.votes.length })),
    notice: notice || (engine.harness.executionReady === false ? 'Chief ready · Send work now. To cook tasks, open [b] Backend for setup.' : ''), repository: repository ? basename(repository) : null, selected, permission: null,
    // Default view snapshots are safe to capture. Fetch the private invite only for an explicit local reveal/copy.
    inviteCode: '', titleShared,
  };
}
