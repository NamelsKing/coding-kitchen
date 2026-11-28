import { taskRows, type DashboardView, type Panel, type Screen } from './view.js';
export interface Navigation {
  screen: Screen; panel: Panel; rows: Record<Panel, number>; setting: number;
  composing: boolean; input: string; revealInvite: boolean;
}
export const initialNavigation = (): Navigation => ({ screen: 'dashboard', panel: 'outgoing', rows: { outgoing: 0, incoming: 0, cooks: 0 }, setting: 0, composing: false, input: '', revealInvite: false });
export interface Key { name?: string; ctrl?: boolean; shift?: boolean }
export interface NavigationResult { navigation: Navigation; command?: string; selected?: string; copyInvite?: boolean }
export function navigate(previous: Navigation, key: Key, view: DashboardView): NavigationResult {
  const nav = structuredClone(previous), result: NavigationResult = { navigation: nav }, name = key.name ?? '';
  if (key.ctrl && name === 'c') { result.command = '/quit'; return result; }
  if (nav.composing) { if (name === 'escape') { nav.composing = false; nav.input = ''; } return result; }
  if (name === 'escape') { nav.screen = 'dashboard'; nav.revealInvite = false; return result; }
  if (name === '?' || name === 'F1') { nav.screen = 'help'; return result; }
  if (name === 's') { nav.screen = 'settings'; nav.revealInvite = false; return result; }
  if (name === 'i') { nav.screen = 'invite'; nav.revealInvite = false; return result; }
  if (name === '/') { nav.composing = true; nav.input = '/'; return result; }
  if (nav.screen === 'invite') {
    if (name === 'v') nav.revealInvite = !nav.revealInvite;
    if (name === 'c') result.copyInvite = true;
    return result;
  }
  if (nav.screen === 'settings') {
    if (name === 'up' || name === 'down') nav.setting = (nav.setting + (name === 'down' ? 1 : 5)) % 6;
    if (['enter', 'left', 'right', ' '].includes(name)) {
      if (nav.setting === 0) {
        const ids = ['codex', 'claude', 'cursor', 'pi']; result.command = `/harness ${ids[(ids.indexOf(view.harness) + (name === 'left' ? 3 : 1)) % ids.length]}`;
      } else if (nav.setting === 1) result.command = `/auto ${view.auto ? 'off' : 'on'}`;
      else if (nav.setting === 2) result.command = `/limits ${view.discloseAllowance ? 'off' : 'on'}`;
      else if (nav.setting === 3) result.command = `/share-title ${view.titleShared ? 'off' : 'on'}`;
      else if (nav.setting === 4) { nav.screen = 'dashboard'; nav.composing = true; nav.input = '/repo '; }
      else result.command = '/refresh';
    }
    return result;
  }
  if (nav.screen === 'help') return result;
  if (name === 'n') { nav.composing = true; nav.input = ''; return result; }
  const panels: Panel[] = ['outgoing', 'incoming', 'cooks'];
  if (['tab', 'left', 'right'].includes(name)) nav.panel = panels[(panels.indexOf(nav.panel) + (name === 'left' || key.shift ? 2 : 1)) % 3]!;
  const rows = nav.panel === 'cooks' ? view.cooks : taskRows(view, nav.panel);
  if (name === 'up' || name === 'down') nav.rows[nav.panel] = rows.length ? (nav.rows[nav.panel] + (name === 'down' ? 1 : rows.length - 1)) % rows.length : 0;
  nav.rows[nav.panel] = Math.min(nav.rows[nav.panel], Math.max(0, rows.length - 1));
  if (nav.panel === 'cooks') {
    const cook = view.cooks[nav.rows.cooks];
    if (name === 'a' && cook?.pending) result.command = `/admit ${cook.key}`;
    if (name === 'enter' && cook && !cook.pending && cook.key !== view.key) { result.command = `/to ${cook.key}`; nav.composing = true; nav.input = ''; }
    if (name === 'l' && !view.locked) { nav.composing = true; nav.input = '/lock'; }
  } else {
    const task = taskRows(view, nav.panel)[nav.rows[nav.panel]];
    if (task) {
      result.selected = task.id;
      if (name === 'a' && nav.panel === 'incoming' && task.state === 'offered') result.command = `/accept ${task.id}`;
      if (name === 'd' && nav.panel === 'incoming' && task.state === 'offered') result.command = `/decline ${task.id}`;
      if (name === 'c' && nav.panel === 'incoming' && task.state === 'available') result.command = `/claim ${task.id}`;
      if (name === 'h' && nav.panel === 'outgoing' && ['cooking', 'interrupted', 'failed', 'declined'].includes(task.state)) result.command = `/handoff ${task.id}`;
      if (name === 'o' && nav.panel === 'outgoing' && ['queued', 'interrupted', 'failed', 'declined'].includes(task.state)) { nav.composing = true; nav.input = `/offer ${task.id} `; }
    }
  }
  return result;
}
