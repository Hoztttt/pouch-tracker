// Pure calculations. Nothing here touches the page or storage, so it can all be tested in Node.

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

// Days are local calendar days. Date does the arithmetic so 23- and 25-hour
// days (clock changes) still count as one day.
export function startOfDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function addDays(ms, n) {
  const d = new Date(ms);
  d.setDate(d.getDate() + n);
  return d.getTime();
}

export function daysBetween(a, b) {
  return Math.round((startOfDay(b) - startOfDay(a)) / DAY);
}

export function ofType(entries, type) {
  return entries.filter((e) => e.type === type).sort((a, b) => a.at - b.at);
}

export function onDay(entries, day) {
  const from = startOfDay(day);
  const to = addDays(from, 1);
  return entries.filter((e) => e.at >= from && e.at < to);
}

export function lastPouch(entries, now) {
  return ofType(entries, 'pouch').filter((e) => e.at <= now).at(-1) ?? null;
}

// Longest stretch between pouches, counting the one still running.
export function longestGap(entries, now) {
  const times = ofType(entries, 'pouch').map((e) => e.at).filter((t) => t <= now);
  if (!times.length) return null;
  let best = { ms: now - times.at(-1), current: true };
  for (let i = 1; i < times.length; i++) {
    const ms = times[i] - times[i - 1];
    if (ms >= best.ms) best = { ms, current: false };
  }
  return best;
}

// The median, so one night's sleep does not drag the number up.
export function usualGap(entries) {
  const times = ofType(entries, 'pouch').map((e) => e.at);
  if (times.length < 2) return null;
  const gaps = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b);
  const mid = gaps.length >> 1;
  return gaps.length % 2 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2;
}

// Milliseconds from each pouch back to the one before it, by entry id.
export function gapsById(entries) {
  const list = ofType(entries, 'pouch');
  return new Map(list.slice(1).map((e, i) => [e.id, e.at - list[i].at]));
}

export function costPerPouch(settings) {
  if (settings.canPrice == null || !settings.pouchesPerCan) return null;
  return settings.canPrice / settings.pouchesPerCan;
}

// An entry keeps the price it was logged at. Entries logged before a price was
// set fall back to the current one.
function entryCost(entry, settings) {
  return entry.cost ?? costPerPouch(settings) ?? 0;
}

export function spent(entries, settings) {
  return ofType(entries, 'pouch').reduce((sum, e) => sum + entryCost(e, settings), 0);
}

export function dailySeries(entries, days, now) {
  const today = startOfDay(now);
  return Array.from({ length: days }, (_, i) => {
    const day = addDays(today, i - days + 1);
    const items = onDay(entries, day);
    return {
      day,
      pouches: items.filter((e) => e.type === 'pouch').length,
      urges: items.filter((e) => e.type === 'urge').length,
    };
  });
}

// Seven-day blocks ending today.
export function weeklySeries(entries, weeks, now) {
  const daily = dailySeries(entries, weeks * 7, now);
  return Array.from({ length: weeks }, (_, i) => {
    const block = daily.slice(i * 7, i * 7 + 7);
    return {
      from: block[0].day,
      to: block[6].day,
      pouches: block.reduce((n, d) => n + d.pouches, 0),
    };
  });
}

export function byHour(entries) {
  const hours = Array(24).fill(0);
  for (const e of ofType(entries, 'pouch')) hours[new Date(e.at).getHours()]++;
  return hours;
}

// Everything the Stats screen shows for the last `days` days.
export function summary(entries, settings, days, now) {
  const today = startOfDay(now);
  const from = addDays(today, 1 - days);
  const inRange = entries.filter((e) => e.at >= from && e.at <= now);
  const pouches = ofType(inRange, 'pouch');

  // Averages and savings only use finished days, starting when tracking began.
  const first = entries.length ? startOfDay(Math.min(...entries.map((e) => e.at))) : today;
  const fullFrom = Math.max(first, from);
  const fullDays = Math.max(0, daysBetween(fullFrom, today));
  const finished = pouches.filter((e) => e.at >= fullFrom && e.at < today);

  const unit = costPerPouch(settings);
  const saved = unit != null && settings.baseline != null && fullDays > 0
    ? settings.baseline * fullDays * unit - spent(finished, settings)
    : null;

  return {
    entries: inRange,
    pouches: pouches.length,
    urges: inRange.length - pouches.length,
    mg: pouches.reduce((n, e) => n + (e.mg ?? 0), 0),
    fullDays,
    perDay: fullDays > 0 ? finished.length / fullDays : null,
    usualGap: usualGap(inRange),
    spent: unit != null || pouches.some((e) => e.cost != null) ? spent(pouches, settings) : null,
    saved,
  };
}

// Today's limit, after any automatic step-downs.
export function limitOn(settings, now) {
  if (settings.dailyLimit == null) return null;
  if (!settings.taperDays || settings.limitSetAt == null) return settings.dailyLimit;
  const steps = Math.floor(Math.max(0, daysBetween(settings.limitSetAt, now)) / settings.taperDays);
  return Math.max(0, settings.dailyLimit - steps);
}

const MILESTONES = [1, 2, 4, 8, 12, 24, 48, 72, 168, 336, 720, 1440, 2160, 4320, 8760].map((h) => h * HOUR);

export function nextMilestone(elapsed) {
  const i = MILESTONES.findIndex((m) => m > elapsed);
  if (i === -1) return null;
  const previous = i ? MILESTONES[i - 1] : 0;
  return { ms: MILESTONES[i], progress: (elapsed - previous) / (MILESTONES[i] - previous) };
}

export function milestoneName(ms) {
  if (ms < DAY) return plural(ms / HOUR, 'hour');
  return plural(ms / DAY, 'day');
}

export function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : word.endsWith('ch') ? 'es' : 's'}`;
}

// 2:04:09, with whole days split off so the clock never gets too wide.
export function clock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const pad = (n) => String(n).padStart(2, '0');
  const hours = Math.floor(s / 3600) % 24;
  return {
    days: Math.floor(s / 86400),
    time: `${hours}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`,
  };
}

// 45m, 2h 5m, 3d 4h
export function shortGap(ms) {
  const m = Math.floor(Math.max(0, ms) / MINUTE);
  if (m < 60) return `${m}m`;
  const hrs = Math.floor(m / 60);
  if (hrs < 24) return m % 60 ? `${hrs}h ${m % 60}m` : `${hrs}h`;
  return hrs % 24 ? `${Math.floor(hrs / 24)}d ${hrs % 24}h` : `${Math.floor(hrs / 24)}d`;
}

// Round axis steps for whole-number counts: at most four steps above zero.
export function axisTicks(max) {
  const top = Math.max(1, max);
  let step = 1;
  for (let scale = 1; ; scale *= 10) {
    const hit = [1, 2, 5].map((n) => n * scale).find((n) => top / n <= 4);
    if (hit) { step = hit; break; }
  }
  const ticks = [];
  for (let t = 0; t < top + step; t += step) ticks.push(t);
  return ticks;
}
