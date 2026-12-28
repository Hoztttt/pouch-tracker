import test from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../js/stats.js';
import { DEFAULTS } from '../js/store.js';

const at = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
let n = 0;
const pouch = (time, extra = {}) => ({ id: `p${n++}`, type: 'pouch', at: time, mg: 6, cost: null, ...extra });
const urge = (time) => ({ id: `u${n++}`, type: 'urge', at: time });
const settings = (extra) => ({ ...DEFAULTS, ...extra });

test('the timer runs from the latest pouch, whatever order entries were added in', () => {
  const now = at(2026, 12, 28, 12);
  const entries = [pouch(at(2026, 12, 28, 10)), pouch(at(2026, 12, 28, 8)), urge(at(2026, 12, 28, 11))];
  assert.equal(S.lastPouch(entries, now).at, at(2026, 12, 28, 10));
  assert.equal(S.lastPouch([], now), null);
});

test('today only counts from local midnight', () => {
  const entries = [pouch(at(2026, 12, 27, 23, 59)), pouch(at(2026, 12, 28, 0, 0)), pouch(at(2026, 12, 28, 9))];
  assert.equal(S.onDay(entries, at(2026, 12, 28, 15)).length, 2);
});

test('longest gap includes the one still running', () => {
  const entries = [pouch(at(2026, 12, 28, 6)), pouch(at(2026, 12, 28, 9))];
  assert.deepEqual(S.longestGap(entries, at(2026, 12, 28, 10)), { ms: 3 * S.HOUR, current: false });
  assert.deepEqual(S.longestGap(entries, at(2026, 12, 28, 14)), { ms: 5 * S.HOUR, current: true });
  assert.equal(S.longestGap([], 0), null);
});

test('usual gap is the median, so a night of sleep does not skew it', () => {
  const entries = [8, 9, 10, 11].map((h) => pouch(at(2026, 12, 27, h))).concat(pouch(at(2026, 12, 28, 9)));
  assert.equal(S.usualGap(entries), S.HOUR);
  assert.equal(S.usualGap(entries.slice(0, 1)), null);
});

test('daily series ends today and has one slot per day', () => {
  const now = at(2026, 12, 28, 12);
  const series = S.dailySeries([pouch(at(2026, 12, 28, 1)), pouch(at(2026, 12, 26, 1)), urge(at(2026, 12, 26, 2))], 3, now);
  assert.deepEqual(series.map((d) => d.pouches), [1, 0, 1]);
  assert.deepEqual(series.map((d) => d.urges), [1, 0, 0]);
  assert.equal(series.at(-1).day, S.startOfDay(now));
});

test('days stay whole across clock changes', () => {
  for (const [y, m, d] of [[2026, 3, 8], [2026, 11, 1], [2026, 3, 29], [2026, 10, 25]]) {
    const next = S.addDays(at(y, m, d), 1);
    assert.equal(new Date(next).getHours(), 0);
    assert.equal(S.daysBetween(at(y, m, d), next), 1);
  }
});

test('weekly series adds up to the same total as the days', () => {
  const now = at(2026, 12, 28, 12);
  const entries = Array.from({ length: 40 }, (_, i) => pouch(S.addDays(now, -i)));
  const weeks = S.weeklySeries(entries, 12, now);
  assert.equal(weeks.length, 12);
  assert.equal(weeks.reduce((sum, w) => sum + w.pouches, 0), 40);
});

test('average and savings skip today, which is not over yet', () => {
  const now = at(2026, 12, 28, 12);
  const entries = [
    ...[8, 10, 12, 14].map((h) => pouch(at(2026, 12, 26, h))),
    ...[8, 10].map((h) => pouch(at(2026, 12, 27, h))),
    pouch(at(2026, 12, 28, 8)),
  ];
  const s = S.summary(entries, settings({ canPrice: 7.5, pouchesPerCan: 15, baseline: 5 }), 7, now);
  assert.equal(s.fullDays, 2);
  assert.equal(s.perDay, 3);
  assert.equal(s.spent, 3.5); // 7 pouches at 50 cents
  assert.equal(s.saved, 2); // 10 usual, 6 used, 50 cents each
  assert.equal(s.mg, 42);
});

test('savings go negative when use is above the old baseline', () => {
  const entries = [8, 9, 10].map((h) => pouch(at(2026, 12, 27, h)));
  const s = S.summary(entries, settings({ canPrice: 15, pouchesPerCan: 15, baseline: 1 }), 7, at(2026, 12, 28, 12));
  assert.equal(s.saved, -2);
});

test('first day has no average, and no price means no money figures', () => {
  const now = at(2026, 12, 28, 12);
  const s = S.summary([pouch(at(2026, 12, 28, 8))], settings(), 7, now);
  assert.equal(s.perDay, null);
  assert.equal(s.spent, null);
  assert.equal(s.saved, null);
  assert.equal(S.summary([], settings(), 7, now).pouches, 0);
});

test('an entry keeps the price it was logged at', () => {
  const entries = [pouch(1, { cost: 0.25 }), pouch(2)];
  assert.equal(S.spent(entries, settings({ canPrice: 15, pouchesPerCan: 15 })), 1.25);
});

test('limit steps down on schedule and stops at zero', () => {
  const s = settings({ dailyLimit: 3, taperDays: 7, limitSetAt: at(2026, 12, 1, 18) });
  assert.equal(S.limitOn(s, at(2026, 12, 7, 23)), 3);
  assert.equal(S.limitOn(s, at(2026, 12, 8, 0)), 2);
  assert.equal(S.limitOn(s, at(2027, 6, 1)), 0);
  assert.equal(S.limitOn(settings({ dailyLimit: 5 }), at(2027, 6, 1)), 5);
  assert.equal(S.limitOn(settings(), 0), null);
});

test('milestones move on once reached', () => {
  assert.deepEqual(S.nextMilestone(0), { ms: S.HOUR, progress: 0 });
  assert.equal(S.nextMilestone(S.HOUR).ms, 2 * S.HOUR);
  assert.equal(S.nextMilestone(3 * S.HOUR).progress, 0.5);
  assert.equal(S.nextMilestone(400 * S.DAY), null);
  assert.equal(S.milestoneName(S.HOUR), '1 hour');
  assert.equal(S.milestoneName(3 * S.DAY), '3 days');
});

test('time formatting', () => {
  assert.deepEqual(S.clock(2 * S.HOUR + 4 * S.MINUTE + 9999), { days: 0, time: '2:04:09' });
  assert.deepEqual(S.clock(3 * S.DAY + S.HOUR), { days: 3, time: '1:00:00' });
  assert.deepEqual(S.clock(-50), { days: 0, time: '0:00:00' });
  assert.equal(S.shortGap(45 * S.MINUTE), '45m');
  assert.equal(S.shortGap(125 * S.MINUTE), '2h 5m');
  assert.equal(S.shortGap(76 * S.HOUR), '3d 4h');
  assert.equal(S.plural(1, 'pouch'), '1 pouch');
  assert.equal(S.plural(2, 'pouch'), '2 pouches');
});

test('axis ticks are whole numbers that cover the data', () => {
  assert.deepEqual(S.axisTicks(0), [0, 1]);
  assert.deepEqual(S.axisTicks(4), [0, 1, 2, 3, 4]);
  assert.deepEqual(S.axisTicks(11), [0, 5, 10, 15]);
  for (let max = 1; max < 500; max++) {
    const t = S.axisTicks(max);
    assert.ok(t.at(-1) >= max && t.length <= 5, `max ${max}`);
  }
});
