import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { KitchenStore } from '../src/store.js';
import { Worktime } from '../src/worktime.js';
test('daily runtime persists, blocks new starts but never ends current work, and excludes stopped downtime', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kitchen-hours-')), store = new KitchenStore(root); await store.open();
  let now = Date.parse('2026-11-28T08:00:00Z');
  try {
    const time = new Worktime(store, 1, () => now, 'Europe/Warsaw'); await time.load();
    await time.begin(); now += 90 * 60_000;
    assert.equal(time.snapshot().available, false); assert.equal(time.snapshot().usedMs, 90 * 60_000);
    await time.checkpoint(true); await assert.rejects(time.begin(), /exhausted/);
    now += 6 * 3_600_000; const restarted = new Worktime(store, 1, () => now, 'Europe/Warsaw'); await restarted.load();
    assert.equal(restarted.snapshot().usedMs, 90 * 60_000);
    restarted.setLimit(null); await restarted.begin(); now += 1000; await restarted.checkpoint(true);
    assert.equal(restarted.snapshot().remainingMs, null); assert.equal(restarted.snapshot().usedMs, 90 * 60_000 + 1000);
    now = Date.parse('2026-11-29T00:00:00Z'); restarted.setLimit(1); assert.equal(restarted.snapshot().usedMs, 0); assert.equal(restarted.snapshot().available, true);
    assert.throws(() => restarted.setLimit(-1)); assert.throws(() => restarted.setLimit(Infinity));
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});
test('calendar-day splitting uses real elapsed time across midnight and daylight-saving fall-back', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kitchen-dst-')), store = new KitchenStore(root); await store.open();
  let now = Date.parse('2026-10-24T21:30:00Z');
  try {
    const time = new Worktime(store, null, () => now, 'Europe/Warsaw'); await time.load(); await time.begin();
    now = Date.parse('2026-10-25T02:30:00Z'); await time.checkpoint(true);
    const ledger = await store.read('worktime.json') as any;
    assert.equal(ledger.days['2026-10-24'], 30 * 60_000);
    assert.equal(ledger.days['2026-10-25'], 4.5 * 3_600_000);
    assert.equal(time.snapshot().usedMs, 4.5 * 3_600_000);
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});
