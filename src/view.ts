import { basename } from 'node:path';
import { terminalText, remainingPercent } from './harness.js';
import type { KitchenSession } from './session.js';

export type Screen = 'dashboard' | 'settings' | 'invite' | 'help';
export type Panel = 'outgoing' | 'incoming' | 'cooks';
export interface RecipeView {
  id: string; title: string; state: string; day: string; direction: 'outgoing' | 'incoming';
  counterparty: string; text: string; note: string; kind: string; local: boolean;
}
export interface CookView { key: string; name: string; status: string; allowance: string; pending?: boolean }
export interface DashboardView {
  kitchen: string; locked: boolean; self: string; key: string; harness: string; auto: boolean; discloseAllowance: boolean; quota: string;
  cooks: CookView[]; recipes: RecipeView[]; proposals: { id: string; summary: string; votes: number }[];
  notice: string; repository: string | null; selected: string | null; permission: string | null;
  inviteCode: string; titleShared: boolean; fixture?: boolean; destinationName?: string | null;
}
export const taskRows = (view: DashboardView, panel: Panel): RecipeView[] => view.recipes.filter(r => r.direction === panel);
export function sessionView(session: KitchenSession, notice = '', repository: string | null = null, selected: string | null = null, titleShared = false): DashboardView {
  const engine = session.engine, own = session.store.identity.key, allowance = remainingPercent(engine.allowance);
  const name = (key?: string): string => !key ? 'unassigned' : key === own ? 'you' : session.membership.state.members.find(m => m.key === key)?.name ?? key.slice(0, 8);
  const recipes: RecipeView[] = [...engine.tasks.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(task => ({
    id: task.id, title: terminalText(task.title), state: task.state, day: task.createdAt.slice(0, 10),
    direction: task.requester === own ? 'outgoing' : 'incoming', counterparty: name(task.requester === own ? task.worker : task.requester),
    text: terminalText(task.text), note: terminalText(task.note), kind: task.kind, local: true,
  }));
  for (const status of engine.statuses.values()) if (status.requester !== own && status.state === 'queued' && !engine.tasks.has(status.taskId)) recipes.push({
    id: status.taskId, title: terminalText(status.title ?? 'Private recipe'), state: 'available', day: status.createdAt.slice(0, 10), direction: 'incoming',
    counterparty: name(status.requester), text: '', note: 'Claim this task to receive a private offer.', kind: 'task', local: false,
  });
  return {
    kitchen: session.membership.state.name, locked: session.membership.state.locked, self: session.settings.name, key: own,
    harness: engine.harness.id, auto: engine.auto, discloseAllowance: engine.discloseAllowance,
    quota: allowance == null ? 'allowance unknown' : `${allowance}% left · ${engine.discloseAllowance ? 'shared' : 'private'}`,
    cooks: session.membership.state.members.map(cook => {
      const peer = engine.cooks.get(cook.key), online = session.network.isConnected(cook.key) && peer && Date.now() - peer.received < 90_000;
      return { ...cook, status: cook.key === own ? 'you' : !online ? 'offline' : peer.presence.busy ? 'working' : peer.presence.auto ? 'auto · ready' : 'manual · ready',
        allowance: cook.key === own ? (allowance == null ? 'unknown' : `${allowance}% left`) : online && peer.presence.remainingPercent != null ? `${peer.presence.remainingPercent}% left` : 'private' };
    }).concat([...session.joining].filter(([key]) => !session.membership.has(key)).map(([key, name]) => ({ key, name, status: 'awaiting admission', allowance: 'not connected', pending: true }))),
    recipes, proposals: [...session.proposals].map(([id, p]) => ({ id, summary: p.proposal.body.action.type, votes: p.votes.length })),
    notice, repository: repository ? basename(repository) : null, selected, permission: null,
    // Default view snapshots are safe to capture. Fetch the private invite only for an explicit local reveal/copy.
    inviteCode: '', titleShared,
  };
}
