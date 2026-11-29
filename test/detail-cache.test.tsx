import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToString } from 'ink';
import { Dashboard } from '../src/ui.js';
import { initialNavigation } from '../src/navigation.js';
import { outputWindow } from '../src/viewport.js';
import { dashboardFixture } from './support/dashboard.js';

test('dashboard reads only the selected detail and no detail on other screens', () => {
  const view = dashboardFixture(); let selected = 0, other = 0;
  const base = view.recipes[0]!;
  view.recipes = [
    { ...base, direction: 'outgoing', get text() { selected++; return 'selected output'; } },
    { ...base, id: 'another', direction: 'outgoing', get text() { other++; return 'other output'; } },
  ];
  renderToString(<Dashboard view={view} navigation={{ ...initialNavigation(), screen: 'settings' }} />);
  renderToString(<Dashboard view={view} navigation={{ ...initialNavigation(), screen: 'invite' }} />);
  assert.equal(selected, 0); assert.equal(other, 0);
  assert.match(renderToString(<Dashboard view={view} />), /selected output/);
  assert.ok(selected > 0); assert.equal(other, 0);
});

test('wrapped output changes with text and width after previous cached results', () => {
  const first = outputWindow('abcdefghij', 5, 1); assert.equal(first.maximum, 1);
  assert.equal(outputWindow('abcdefghij', 10, 1).maximum, 0);
  assert.match(outputWindow('different', 10, 1).text, /different/);
  assert.equal(outputWindow('abcdefghij', 5, 1, 1).text, 'abcde');
});

test('session rows defer response and result sanitization until their detail is read', async () => {
  const { sessionView } = await import('../src/view.js');
  let reads = 0;
  const makeTask = (id: string) => ({ id, requester: 'self', title: id, state: 'done', createdAt: '2026-01-01T00:00:00.000Z', kind: 'question', note: '',
    get text() { reads++; return `answer ${id}\u001b[31m`; }, get resultInfo() { reads++; return `result ${id}`; } });
  const a = makeTask('a'), b = makeTask('b');
  const session = { store: { identity: { key: 'self' } }, settings: { name: 'Self' },
    membership: { state: { members: [{ key: 'self', name: 'Self' }], name: 'Test', locked: false }, has: () => true },
    network: { isConnected: () => false }, joining: new Map(), proposals: new Map(),
    engine: { tasks: new Map([['a', a], ['b', b]]), statuses: new Map(), cooks: new Map(), allowance: { source: 'unknown', windows: [] }, harness: { id: 'codex' }, projectPolicy: { rules: [] }, auto: false, discloseAllowance: false } };
  const view = sessionView(session as never); assert.equal(reads, 0);
  assert.equal(view.recipes[0]!.text, 'answer a'); const after = reads;
  assert.equal(view.recipes[0]!.text, 'answer a'); assert.ok(reads > after); // Revision is checked, but processing is cached.
  assert.equal(view.recipes[1]!.resultInfo, 'result b');
});
