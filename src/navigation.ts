import { taskRows, type DashboardView, type Panel, type Screen } from './view.js';
import { reconcileNavigation, rowWindow } from './viewport.js';
import { stripVTControlCharacters } from 'node:util';
export interface Navigation {
  screen: Screen; panel: Panel; rows: Record<Panel, number>; setting: number;
  composing: boolean; input: string; revealInvite: boolean;
  cursor: number;
  anchors?: Partial<Record<Panel, string>>; detailScroll?: number;
  offsets?: Partial<Record<Panel, number>>;
  detailTab?: 'response' | 'result';
}
export const initialNavigation = (): Navigation => ({ screen: 'dashboard', panel: 'outgoing', rows: { outgoing: 0, incoming: 0, cooks: 0 }, setting: 0, composing: false, input: '', cursor: 0, revealInvite: false });
export interface Key { name?: string; ctrl?: boolean; shift?: boolean }
export interface NavigationResult { navigation: Navigation; command?: string; selected?: string; copyInvite?: boolean; notice?: string }
export function navigate(previous: Navigation, key: Key, view: DashboardView, options: { taskRows?: number; cookRows?: number; outputMaximum?: number } = {}): NavigationResult {
  const nav = reconcileNavigation(previous, view, { taskRows: options.taskRows ?? 5, cookRows: options.cookRows ?? 6 }), result: NavigationResult = { navigation: nav }, name = key.name ?? '';
  if (key.ctrl && name === 'c') { result.command = '/quit'; return result; }
  if (nav.composing) { if (name === 'escape') { nav.composing = false; nav.input = ''; } return result; }
  if (name === 'escape') { nav.screen = 'dashboard'; nav.revealInvite = false; return result; }
  if (name === '?' || name === 'F1') { nav.screen = 'help'; return result; }
  if (name === 's') { nav.screen = 'settings'; nav.revealInvite = false; return result; }
  if (name === 'i') { nav.screen = 'invite'; nav.revealInvite = false; return result; }
  if (name === '/') { nav.composing = true; nav.input = '/'; nav.cursor = 1; return result; }
  if (nav.screen === 'invite') {
    if (name === 'v') nav.revealInvite = !nav.revealInvite;
    if (name === 'c') result.copyInvite = true;
    return result;
  }
  if (nav.screen === 'settings') {
    if (name === 'up' || name === 'down') nav.setting = (nav.setting + (name === 'down' ? 1 : 8)) % 9;
    if (['enter', 'left', 'right', ' '].includes(name)) {
      if (nav.setting === 0) {
        const ids = ['codex', 'claude', 'cursor', 'pi']; result.command = `/harness ${ids[(ids.indexOf(view.harness) + (name === 'left' ? 3 : 1)) % ids.length]}`;
      } else if (nav.setting === 1) result.command = `/auto ${view.auto ? 'off' : 'on'}`;
      else if (nav.setting === 2) result.command = `/limits ${view.discloseAllowance ? 'off' : 'on'}`;
      else if (nav.setting === 3) result.command = `/share-title ${view.titleShared ? 'off' : 'on'}`;
      else if (nav.setting === 4) { nav.screen = 'dashboard'; nav.composing = true; nav.input = '/repo '; nav.cursor = 6; }
      else if (nav.setting === 5) result.command = '/refresh';
      else if (nav.setting === 6) { nav.screen = 'dashboard'; nav.composing = true; nav.input = '/hours '; nav.cursor = 7; }
      else if (nav.setting === 7) result.command = `/recovery ${view.autoReassign ? 'manual' : 'auto'}`;
      else result.command = '/projects';
    }
    return result;
  }
  if (nav.screen === 'help') return result;
  if (name === 'v') { nav.detailTab = nav.detailTab === 'result' ? 'response' : 'result'; nav.detailScroll = 0; return result; }
  if (key.ctrl && ['up', 'down', 'home', 'end'].includes(name)) {
    const maximum = options.outputMaximum ?? Number.MAX_SAFE_INTEGER;
    nav.detailScroll = name === 'home' ? maximum : name === 'end' ? 0 : Math.max(0, Math.min(maximum, (nav.detailScroll ?? 0) + (name === 'up' ? 3 : -3)));
    return result;
  }
  if (name === 'n') { nav.composing = true; nav.input = ''; nav.cursor = 0; return result; }
  const panels: Panel[] = ['outgoing', 'incoming', 'cooks'];
  if (['tab', 'left', 'right'].includes(name)) nav.panel = panels[(panels.indexOf(nav.panel) + (name === 'left' || key.shift ? 2 : 1)) % 3]!;
  if (nav.panel !== previous.panel) { nav.detailScroll = 0; nav.detailTab = 'response'; }
  const rows = nav.panel === 'cooks' ? view.cooks : taskRows(view, nav.panel);
  const priorId = nav.anchors?.[nav.panel], page = nav.panel === 'cooks' ? options.cookRows ?? 6 : options.taskRows ?? 5;
  if (['up', 'down', 'pageup', 'pagedown'].includes(name)) nav.rows[nav.panel] += (name === 'up' || name === 'pageup' ? -1 : 1) * (name.startsWith('page') ? page : 1);
  if (name === 'home') nav.rows[nav.panel] = 0;
  if (name === 'end') nav.rows[nav.panel] = rows.length - 1;
  nav.rows[nav.panel] = Math.max(0, nav.rows[nav.panel]);
  nav.rows[nav.panel] = Math.min(nav.rows[nav.panel], Math.max(0, rows.length - 1));
  let offset = nav.offsets?.[nav.panel] ?? 0;
  if (name === 'pagedown') offset += page;
  if (name === 'pageup') offset -= page;
  if (name === 'home') offset = 0;
  if (name === 'end') offset = Math.max(0, rows.length - page);
  nav.offsets![nav.panel] = rowWindow<unknown>(rows, nav.rows[nav.panel], page, offset).offset;
  if (nav.panel === 'cooks') {
    const cook = view.cooks[nav.rows.cooks];
    if (cook) nav.anchors!.cooks = cook.key;
    if (name === 'a' && cook?.pending) result.command = `/admit ${cook.key}`;
    if (name === 'enter' && cook && !cook.pending && cook.key !== view.key) { result.command = `/to ${cook.key}`; nav.composing = true; nav.input = ''; nav.cursor = 0; }
    if (name === 'l' && !view.locked) { nav.composing = true; nav.input = '/lock'; nav.cursor = 5; }
  } else {
    const task = taskRows(view, nav.panel)[nav.rows[nav.panel]];
    if (task) {
      nav.anchors![nav.panel] = task.id;
      if (priorId !== task.id) { nav.detailScroll = 0; nav.detailTab = 'response'; }
      result.selected = task.id;
      if (name === 'e' && nav.panel === 'outgoing' && ['done', 'awaiting follow-up', 'closed', 'conflict'].includes(task.state)) { nav.composing = true; nav.input = `/export ${task.id} `; nav.cursor = nav.input.length; }
      if (name === 'f' && nav.panel === 'outgoing' && task.stage && task.state === 'awaiting follow-up') { nav.composing = true; nav.input = `/followup ${task.id} `; nav.cursor = nav.input.length; }
      if (name === 'x' && nav.panel === 'outgoing' && task.stage && ['awaiting follow-up', 'conflict', 'failed', 'cancelled', 'interrupted', 'declined'].includes(task.state)) result.command = `/close ${task.id}`;
      if (name === 'a' && nav.panel === 'incoming' && task.state === 'offered') result.command = `/accept ${task.id}`;
      if (name === 'd' && nav.panel === 'incoming' && task.state === 'offered') result.command = `/decline ${task.id}`;
      if (name === 'c' && nav.panel === 'incoming' && task.state === 'available') result.command = `/claim ${task.id}`;
      if (name === 'h' && nav.panel === 'outgoing' && ['cooking', 'interrupted', 'failed', 'declined'].includes(task.state)) result.command = `/handoff ${task.id}`;
      if (name === 'o' && nav.panel === 'outgoing' && ['queued', 'interrupted', 'failed', 'declined'].includes(task.state)) { nav.composing = true; nav.input = `/offer ${task.id} `; nav.cursor = nav.input.length; }
    }
  }
  return result;
}

/** One controller owns typing and navigation; no focus-dependent input subscriptions. */
export function editComposer(previous: Navigation, text: string, key: Key): NavigationResult {
  const nav = structuredClone(previous), result: NavigationResult = { navigation: nav }, chars = Array.from(nav.input);
  nav.cursor = Math.min(nav.cursor, chars.length);
  const name = key.name;
  if (key.ctrl && name === 'c') { result.command = '/quit'; return result; }
  if (name === 'escape') { nav.composing = false; nav.input = ''; nav.cursor = 0; return result; }
  if (name === 'enter') { result.command = nav.input; nav.composing = false; nav.input = ''; nav.cursor = 0; return result; }
  if (name === 'left') nav.cursor = Math.max(0, nav.cursor - 1);
  else if (name === 'right') nav.cursor = Math.min(chars.length, nav.cursor + 1);
  else if (name === 'home' || key.ctrl && name === 'a') nav.cursor = 0;
  else if (name === 'end' || key.ctrl && name === 'e') nav.cursor = chars.length;
  else if (name === 'backspace' && nav.cursor) { chars.splice(--nav.cursor, 1); }
  else if (name === 'delete') chars.splice(nav.cursor, 1);
  else if (key.ctrl && name === 'u') { chars.splice(0, nav.cursor); nav.cursor = 0; }
  else if (key.ctrl && name === 'k') chars.splice(nav.cursor);
  else if (!key.ctrl && !['tab', 'up', 'down'].includes(name ?? '') && text) {
    const clean = stripVTControlCharacters(text).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ''), incoming = Array.from(clean);
    const next = chars.slice(0, nav.cursor).join('') + clean + chars.slice(nav.cursor).join('');
    if (Buffer.byteLength(JSON.stringify(next)) > 128 * 1024) { result.notice = 'Input exceeds the 128 KiB task limit.'; return result; }
    nav.input = next; nav.cursor += incoming.length; return result;
  }
  nav.input = chars.join(''); return result;
}
