import React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToString } from 'ink';
import { Dashboard } from '../src/ui.js';
import { dashboardFixture } from './support/dashboard.js';
import { navigate, initialNavigation } from '../src/navigation.js';
import { outputWindow, reconcileNavigation, rowWindow, terminalLayout } from '../src/viewport.js';
import type { DashboardView } from '../src/view.js';

function crowded(): DashboardView {
  const view = dashboardFixture();
  view.recipes = ['outgoing', 'incoming'].flatMap(direction => Array.from({ length: 23 }, (_, i) => ({
    ...view.recipes[0]!, id: `${direction}-${i}`, direction: direction as 'outgoing' | 'incoming', title: `${direction}-task-${String(i).padStart(2, '0')}`,
    text: Array.from({ length: 80 }, (_, line) => `Output line ${line}: a deliberately long response to exercise wrapping and output scrolling.`).join('\n'),
  })));
  view.cooks = Array.from({ length: 16 }, (_, i) => ({ key: String(i).padStart(64, '0'), name: `Cook ${i}`, status: 'ready', allowance: 'private' }));
  view.selected = null; return view;
}
test('table capacity follows terminal height, and crowded/empty dashboards remain bounded', () => {
  assert.equal(terminalLayout(36).taskRows, 3); assert.equal(terminalLayout(44).taskRows, 7); assert.equal(terminalLayout(60).taskRows, 10);
  for (const height of [36, 40, 44, 60]) {
    const text = renderToString(<Dashboard view={crowded()} rows={height} columns={112} />, { columns: 112 });
    assert.ok(text.split('\n').length <= height, `${height} rows overflowed: ${text.split('\n').length}`);
    assert.ok(text.includes('of 23')); assert.ok(!text.includes('work I sent')); assert.ok(!text.includes('Let’s get cooking'));
  }
  const empty = crowded(); empty.recipes = []; empty.cooks = [];
  assert.ok(renderToString(<Dashboard view={empty} rows={36} />).includes('0 of 0'));
  assert.ok(renderToString(<Dashboard view={empty} rows={24} />).includes('Resize to at least'));
  for (const screen of ['dashboard', 'settings', 'invite', 'help'] as const) {
    const navigation = { ...initialNavigation(), screen };
    const text = renderToString(<Dashboard view={crowded()} navigation={navigation} rows={36} columns={76} />, { columns: 76 });
    assert.ok(text.split('\n').length <= 36, `${screen} overflowed the minimum viewport`);
    assert.ok(text.includes('chef ❯'));
  }
});
test('scrolling holds the viewport until its edge; pages and start/end reach every row without wrapping', () => {
  const view = crowded(), size = terminalLayout(44); let nav = initialNavigation();
  nav = navigate(nav, { name: 'down' }, view, size).navigation;
  assert.equal(nav.rows.outgoing, 1); assert.equal(nav.offsets?.outgoing, 0);
  nav = navigate(nav, { name: 'pagedown' }, view, size).navigation;
  assert.equal(nav.rows.outgoing, 8); assert.equal(nav.offsets?.outgoing, 7);
  assert.equal(rowWindow(view.recipes.filter(r => r.direction === 'outgoing'), nav.rows.outgoing, size.taskRows, nav.offsets?.outgoing).range, '8–14 of 23');
  nav = navigate(nav, { name: 'end' }, view, size).navigation; assert.equal(nav.rows.outgoing, 22);
  nav = navigate(nav, { name: 'down' }, view, size).navigation; assert.equal(nav.rows.outgoing, 22);
  nav = navigate(nav, { name: 'home' }, view, size).navigation; assert.equal(nav.rows.outgoing, 0);
  nav = navigate(nav, { name: 'up' }, view, size).navigation; assert.equal(nav.rows.outgoing, 0);
});
test('insertion, removal and resizing preserve selected identity and valid ranges', () => {
  const view = crowded(), size = terminalLayout(44); let nav = initialNavigation();
  nav = navigate(nav, { name: 'pagedown' }, view, size).navigation;
  const id = nav.anchors!.outgoing, priorOffset = nav.offsets!.outgoing!;
  view.recipes.unshift({ ...view.recipes[0]!, id: 'new-task' });
  nav = reconcileNavigation(nav, view, size); assert.equal(nav.anchors!.outgoing, id); assert.equal(nav.rows.outgoing, 8); assert.equal(nav.offsets!.outgoing, priorOffset + 1);
  nav = reconcileNavigation(nav, view, terminalLayout(36)); assert.equal(nav.anchors!.outgoing, id);
  view.recipes = view.recipes.filter(row => row.id !== id);
  nav = reconcileNavigation(nav, view, size); assert.notEqual(nav.anchors!.outgoing, id); assert.ok(nav.rows.outgoing < 23);
});
test('wrapped output can be read from beginning to end without exceeding its window', () => {
  const text = 'one two three four five six seven eight nine ten\n最後の行';
  const last = outputWindow(text, 12, 2); assert.ok(last.maximum > 0); assert.ok(last.text.includes('最後'));
  const first = outputWindow(text, 12, 2, last.maximum); assert.ok(first.text.startsWith('one')); assert.ok(first.text.split('\n').length <= 2);
  let nav = navigate(initialNavigation(), { name: 'up', ctrl: true }, crowded(), { outputMaximum: last.maximum }).navigation;
  assert.equal(nav.detailScroll, Math.min(3, last.maximum));
  nav = navigate(nav, { name: 'tab' }, crowded()).navigation; assert.equal(nav.detailScroll, 0);
  nav = navigate(nav, { name: 'end', ctrl: true }, crowded(), { outputMaximum: last.maximum }).navigation; assert.equal(nav.detailScroll, 0);
});
