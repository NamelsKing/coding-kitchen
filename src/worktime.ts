import { z } from 'zod';
import type { KitchenStore } from './store.js';
const Ledger = z.object({ version: z.literal(1), timeZone: z.string().max(100), days: z.record(z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.number().finite().nonnegative()) }).strict();
export interface WorktimeSnapshot { day: string; timeZone: string; limitHours: number | null; usedMs: number; remainingMs: number | null; available: boolean }
/** One cook executes at most one recipe at a time. Stopped-process downtime is never charged. */
export class Worktime {
  private days: Record<string, number> = {}; private activeAt: number | null = null; private serial = Promise.resolve();
  readonly timeZone: string;
  constructor(private store: KitchenStore, public limitHours: number | null = null, private now: () => number = Date.now, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
    this.timeZone = timeZone; new Intl.DateTimeFormat('en', { timeZone }).format(); this.setLimit(limitHours);
  }
  private day(time: number): string {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: this.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(time);
    const get = (type: string): string => parts.find(part => part.type === type)!.value;
    return `${get('year')}-${get('month')}-${get('day')}`;
  }
  private charge(days: Record<string, number>, start: number, end: number): void {
    let cursor = start;
    while (cursor < end) {
      const day = this.day(cursor); let next = Math.min(end, cursor + 3_600_000);
      if (this.day(next) !== day) {
        let lo = cursor + 1, hi = next;
        while (lo < hi) { const mid = Math.floor((lo + hi) / 2); if (this.day(mid) === day) lo = mid + 1; else hi = mid; }
        next = lo;
      }
      days[day] = (days[day] ?? 0) + next - cursor; cursor = next;
    }
  }
  async load(): Promise<void> {
    const raw = await this.store.read('worktime.json');
    if (raw) {
      const saved = Ledger.parse(raw);
      if (saved.timeZone !== this.timeZone) throw new Error('Runtime ledger timezone differs; retain the saved cook timezone');
      this.days = saved.days;
    }
  }
  setLimit(hours: number | null): void {
    if (hours !== null && (!Number.isFinite(hours) || hours < 0 || hours > 24)) throw new Error('Daily hours must be unlimited or between 0 and 24');
    this.limitHours = hours;
  }
  snapshot(): WorktimeSnapshot {
    const now = this.now(), day = this.day(now), days = { ...this.days };
    if (this.activeAt !== null && now >= this.activeAt) this.charge(days, this.activeAt, now);
    const usedMs = days[day] ?? 0, remainingMs = this.limitHours === null ? null : Math.max(0, this.limitHours * 3_600_000 - usedMs);
    return { day, timeZone: this.timeZone, limitHours: this.limitHours, usedMs, remainingMs, available: remainingMs === null || remainingMs > 0 };
  }
  async begin(): Promise<void> {
    if (this.activeAt !== null) throw new Error('Cook already has an active runtime charge');
    if (!this.snapshot().available) throw new Error('Daily cook-hour budget is exhausted');
    this.activeAt = this.now(); await this.checkpoint();
  }
  checkpoint(finish = false): Promise<void> {
    const next = this.serial.then(async () => {
      const now = this.now();
      if (this.activeAt !== null) { if (now >= this.activeAt) this.charge(this.days, this.activeAt, now); this.activeAt = finish ? null : now; }
      const keep = Object.keys(this.days).sort().slice(-32); this.days = Object.fromEntries(keep.map(day => [day, this.days[day]!]));
      await this.store.save('worktime.json', { version: 1, timeZone: this.timeZone, days: this.days });
    });
    this.serial = next.catch(() => {}); return next;
  }
}
