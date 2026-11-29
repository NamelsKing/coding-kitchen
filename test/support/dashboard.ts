import type { DashboardView } from '../../src/view.js';
/** Explicitly mocked, reproducible dashboard data. Never calls a provider or the public DHT. */
export function dashboardFixture(served = false): DashboardView {
  return { kitchen: 'Small Team Kitchen', locked: true, self: 'Alex', key: 'a'.repeat(64), harness: 'codex', auto: false,
    quota: '8% left · private', discloseAllowance: false, fixture: true, inviteCode: 'CK1.TEST_FIXTURE_ONLY', titleShared: false,
    notice: served ? 'Changes verified. Review locally → /apply a1b2c3d4 yes' : 'Sam accepted. Only you and Sam receive the prompt, source and answer.',
    cooks: [{ key: 'a'.repeat(64), name: 'Alex (you)', status: 'you', allowance: '8% left' },
      { key: 'b'.repeat(64), name: 'Sam', status: served ? 'manual · ready' : 'cooking', allowance: '82% left' },
      { key: 'c'.repeat(64), name: 'Jo', status: 'auto · ready', allowance: 'not shared' }],
    recipes: [{ id: 'a1b2c3d4-1111-4111-8111-111111111111', title: 'Fix the recipe parser', state: served ? 'done' : 'cooking', day: 'TODAY', direction: 'outgoing', counterparty: 'Sam', kind: 'code', local: true,
      text: served ? 'Fixed empty-input handling.\nAdded two regression tests. Both pass.\n\nReturned: 2 files + patch + progress note.\nYour checkout is untouched.' : 'Reading the committed source snapshot…\nFound the parser edge case.\nAdding a regression test before changing it.', note: '' },
      { id: 'd4c3b2a1-1111-4111-8111-111111111111', title: 'Explain the retry backoff', state: 'offered', day: 'TODAY', direction: 'incoming', counterparty: 'Jo', kind: 'question', local: true, text: '', note: '' }],
    proposals: [], repository: 'recipe-parser', selected: 'a1b2c3d4-1111-4111-8111-111111111111', permission: null };
}
