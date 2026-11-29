import { basename } from 'node:path';
import { terminalText, remainingPercent } from './harness.js';
import type { KitchenSession } from './session.js';

export type Screen = 'dashboard' | 'settings' | 'invite' | 'help';
export type Panel = 'outgoing' | 'incoming' | 'cooks';
export interface RecipeView {
  id: string; title: string; state: string; day: string; direction: 'outgoing' | 'incoming';
  counterparty: string; text: string; note: string; kind: string; local: boolean;
  resultInfo?: string; delivery?: string; stage?: number; closed?: boolean;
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
export function sessionView(session: KitchenSession, notice = '', repository: string | null = null, selected: string | null = null, titleShared = false, taskMode = 'question'): DashboardView {
  const engine = session.engine, own = session.store.identity.key, allowance = remainingPercent(engine.allowance), budget = engine.worktime?.snapshot();
  const name = (key?: string): string => !key ? 'unassigned' : key === own ? 'you' : session.membership.state.members.find(m => m.key === key)?.name ?? key.slice(0, 8);
  const recipes: RecipeView[] = [...engine.tasks.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(task => ({
    id: task.id, title: terminalText(task.title), state: task.closed ? 'closed' : task.stage && task.state === 'done' ? task.application?.state === 'conflict' ? 'conflict' : 'awaiting follow-up' : task.state, ...(task.stage ? { stage: task.stage, closed: task.closed ?? false } : {}), day: task.createdAt.slice(0, 10),
    direction: task.requester === own ? 'outgoing' : 'incoming', counterparty: name(task.requester === own ? task.worker : task.requester),
    text: terminalText((task.history?.map(item => `Stage ${item.stage} · ${item.state}\n${item.text}`).join('\n\n') ?? '') + (task.stage ? `\n\nStage ${task.stage}\n` : '') + task.text), note: terminalText(task.note), kind: task.kind, local: true,
    resultInfo: terminalText((task.recipeWorktree ? `Worktree: ${task.recipeWorktree.directory}\nHEAD: ${task.recipeWorktree.head}\nApplication: ${task.application?.state ?? 'waiting'} ${task.application?.error ?? ''}\n\n` : '') + (task.resultInfo ?? (task.kind === 'question' ? 'Agent response only; no file artifact.' : 'No result artifact received yet.'))),
    delivery: task.delivery ? task.delivery.discarded ? 'Superseded; retained locally' : task.delivery.acknowledged ? 'Received by requester' : 'Saved; awaiting requester receipt'
      : task.state === 'done' ? 'Received' : task.peerOffline ? task.requester === own ? 'Cook unavailable' : 'Requester offline; work continues' : 'In progress',
  }));
  for (const status of engine.statuses.values()) if (status.requester !== own && status.state === 'queued' && (!status.worker || status.worker === own) && !engine.tasks.has(status.taskId)) recipes.push({
    id: status.taskId, title: terminalText(status.title ?? 'Private recipe'), state: 'available', day: status.createdAt.slice(0, 10), direction: 'incoming',
    counterparty: name(status.requester), text: '', note: 'Claim this task to receive a private offer.', kind: 'task', local: false,
  });
  return {
    kitchen: session.membership.state.name, locked: session.membership.state.locked, self: session.settings.name, key: own,
    harness: engine.harness.id, auto: engine.auto, discloseAllowance: engine.discloseAllowance,
    dailyHours: engine.worktime?.limitHours ?? null, hours: budget ? `${(budget.usedMs / 3_600_000).toFixed(1)} h used · ${budget.limitHours === null ? 'unlimited' : `${budget.limitHours} h/day`}` : 'Unlimited',
    autoReassign: engine.autoReassign ?? false, executionReady: engine.harness.executionReady !== false, taskMode,
    projectPolicySummary: engine.projectPolicy?.rules.length ? `${engine.projectPolicy.rules.length} requester rules` : 'Deny all · no grants',
    quota: allowance == null ? 'allowance unknown' : `${allowance}% left · ${engine.discloseAllowance ? 'shared' : 'private'}`,
    cooks: session.membership.state.members.map(cook => {
      const peer = engine.cooks.get(cook.key), online = session.network.isConnected(cook.key) && peer && Date.now() - peer.received < 90_000;
      const quotaText = cook.key === own ? allowance == null ? 'unknown' : `${allowance}%` : online && peer.presence.remainingPercent != null ? `${peer.presence.remainingPercent}%` : '';
      const minutes = cook.key === own ? budget ? budget.remainingMs === null ? null : budget.remainingMs / 60_000 : undefined : online ? peer.presence.dailyMinutesRemaining : undefined;
      const hoursText = minutes === undefined ? '' : minutes === null ? 'hours unlimited' : `${(minutes / 60).toFixed(1)} h today`;
      return { ...cook, status: cook.key === own ? 'you' : !online ? 'offline' : peer.presence.accepting === false ? 'unavailable' : peer.presence.busy ? 'working' : peer.presence.auto ? 'auto · ready' : 'manual · ready',
        allowance: [quotaText, hoursText].filter(Boolean).join(' · ') || 'private' };
    }).concat([...session.joining].filter(([key]) => !session.membership.has(key)).map(([key, name]) => ({ key, name, status: 'awaiting admission', allowance: 'not connected', pending: true }))),
    recipes, proposals: [...session.proposals].map(([id, p]) => ({ id, summary: p.proposal.body.action.type, votes: p.votes.length })),
    notice: notice || (engine.harness.executionReady === false ? engine.harness.executionNote ?? 'Execution disabled: verify the runtime, sign in separately and configure cook project policy.' : ''), repository: repository ? basename(repository) : null, selected, permission: null,
    // Default view snapshots are safe to capture. Fetch the private invite only for an explicit local reveal/copy.
    inviteCode: '', titleShared,
  };
}
