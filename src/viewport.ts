import wrapAnsi from 'wrap-ansi';
import type { DashboardView, Panel, RecipeView } from './view.js';
import { taskRows } from './view.js';
import type { Navigation } from './navigation.js';

export function terminalLayout(rows = 44, columns = 112, proposals = 0) {
  const bodyRows = Math.max(24, Math.min(120, Math.floor(rows)) - 12);
  return { bodyRows, taskRows: Math.max(3, Math.min(10, Math.floor((bodyRows - 8) / 2) - 5)),
    cookRows: Math.max(1, Math.min(10, Math.floor((bodyRows - 4 - Math.min(2, proposals)) / 3))), tooSmall: rows < 36 || columns < 76 };
}
export function rowWindow<T>(rows: T[], selected: number, capacity: number, previousOffset = 0) {
  const index = Math.max(0, Math.min(selected, rows.length - 1)), count = Math.max(1, capacity);
  let offset = Math.max(0, Math.min(previousOffset, Math.max(0, rows.length - count)));
  if (index < offset) offset = index;
  if (index >= offset + count) offset = index - count + 1;
  return { rows: rows.slice(offset, offset + count), offset, index,
    range: rows.length ? `${offset + 1}–${Math.min(rows.length, offset + count)} of ${rows.length}` : '0 of 0' };
}
export const tableHeight = (count: number, capacity: number): number => 5 + Math.max(1, Math.min(count, capacity));
const panels: Panel[] = ['outgoing', 'incoming', 'cooks'];
export function reconcileNavigation(previous: Navigation, view: DashboardView, capacities?: { taskRows: number; cookRows: number }): Navigation {
  const nav = structuredClone(previous); nav.anchors ??= {}; nav.offsets ??= {};
  for (const panel of panels) {
    const ids = panel === 'cooks' ? view.cooks.map(c => c.key) : taskRows(view, panel).map(t => t.id);
    const anchored = nav.anchors[panel] ? ids.indexOf(nav.anchors[panel]!) : -1;
    const priorIndex = nav.rows[panel];
    nav.rows[panel] = anchored >= 0 ? anchored : Math.max(0, Math.min(nav.rows[panel], ids.length - 1));
    if (anchored >= 0) nav.offsets[panel] = Math.max(0, (nav.offsets[panel] ?? 0) + anchored - priorIndex);
    if (capacities) nav.offsets[panel] = rowWindow(ids, nav.rows[panel], panel === 'cooks' ? capacities.cookRows : capacities.taskRows, nav.offsets[panel]).offset;
    const id = ids[nav.rows[panel]];
    if (id) nav.anchors[panel] = id; else delete nav.anchors[panel];
  }
  if (previous.anchors?.[previous.panel] && nav.anchors[nav.panel] !== previous.anchors[previous.panel]) nav.detailScroll = 0;
  return nav;
}
export function activeRecipe(view: DashboardView, nav: Navigation): RecipeView | undefined {
  return (nav.panel === 'cooks' ? undefined : taskRows(view, nav.panel)[nav.rows[nav.panel]]) ?? view.recipes.find(row => row.id === view.selected);
}
export function recipeOutput(task: RecipeView | undefined, harness: string, tab: 'response' | 'result' = 'response'): string {
  if (!task) return 'Select a task with ↑↓. Press n to write a new one.';
  if (tab === 'result') return task.resultInfo ?? 'No result artifact received yet. Use /export ID NEW_DIRECTORY to save a completed result.';
  if (task.state === 'failed' && task.note) return `Task failed: ${task.note}${task.text ? `\n\n${task.text}` : ''}`;
  return task.text || task.note || (task.state === 'offered' && task.direction === 'incoming' ? 'Press a to accept or d to decline. The prompt and source arrive after acceptance.' : task.state === 'cooking' ? `Task accepted. Waiting for ${harness} output…` : 'Waiting for the accepting cook.');
}
let wrapped: { text: string; columns: number; lines: string[] } | undefined;
export function outputWindow(text: string, columns: number, count: number, scroll = 0) {
  columns = Math.max(1, columns);
  if (!wrapped || wrapped.text !== text || wrapped.columns !== columns) wrapped = { text, columns, lines: wrapAnsi(text, columns, { hard: true, trim: false }).split('\n') };
  const lines = wrapped.lines;
  const capacity = Math.max(1, count), maximum = Math.max(0, lines.length - capacity);
  const offset = Math.max(0, Math.min(scroll, maximum)), start = Math.max(0, lines.length - capacity - offset);
  return { text: lines.slice(start, start + capacity).join('\n'), maximum,
    range: `${start + 1}–${Math.min(lines.length, start + capacity)} of ${lines.length}` };
}

export function recipeWindow(task: RecipeView | undefined, harness: string, tab: 'response' | 'result' | undefined, columns: number, count: number, scroll = 0) {
  if (tab !== 'result' && !(task?.state === 'failed' && task.note)) {
    const cached = task?.responseWindow?.(columns, count, scroll);
    if (cached) return cached;
  }
  return outputWindow(recipeOutput(task, harness, tab), columns, count, scroll);
}
