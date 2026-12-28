// Loading, checking, merging and saving on this device. js/sync.js handles the GitHub copy.

const KEY = 'pouch-tracker';
const BROKEN_KEY = 'pouch-tracker-unreadable';
const SYNC_KEY = 'pouch-tracker-sync'; // repo and keys, kept apart so they never end up in a backup

export const DEFAULTS = {
  brand: 'ZYN',
  mg: 6,
  canPrice: null,
  pouchesPerCan: 15,
  currency: 'USD',
  baseline: null, // pouches a day before tracking, used for "saved"
  dailyLimit: null,
  taperDays: null, // lower the limit by one every N days
  limitSetAt: null,
};

export function newId() {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function emptyState() {
  return { version: 1, entries: [], deleted: {}, settings: { ...DEFAULTS }, settingsEdited: 0 };
}

function number(value, min, max) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export function cleanEntry(raw) {
  if (!raw || (raw.type !== 'pouch' && raw.type !== 'urge')) return null;
  const at = number(raw.at, 1, 8.64e15);
  if (at === null) return null;
  const entry = {
    id: text(raw.id, 64) || newId(),
    type: raw.type,
    at,
    note: text(raw.note, 300),
    trigger: text(raw.trigger, 40),
    edited: number(raw.edited, 0, 8.64e15) ?? at,
  };
  if (raw.type === 'pouch') {
    entry.brand = text(raw.brand, 40);
    entry.mg = number(raw.mg, 0, 200);
    entry.cost = number(raw.cost, 0, 100_000);
  }
  return entry;
}

export function cleanSettings(raw = {}) {
  const s = { ...DEFAULTS, ...raw };
  const whole = (v, min, max) => {
    const n = number(v, min, max);
    return n === null ? null : Math.round(n);
  };
  return {
    brand: text(s.brand, 40),
    mg: number(s.mg, 0, 200),
    canPrice: number(s.canPrice, 0, 100_000),
    pouchesPerCan: whole(s.pouchesPerCan, 1, 1000) ?? DEFAULTS.pouchesPerCan,
    currency: /^[A-Z]{3}$/.test(s.currency) ? s.currency : DEFAULTS.currency,
    baseline: number(s.baseline, 0, 1000),
    dailyLimit: whole(s.dailyLimit, 0, 1000),
    taperDays: whole(s.taperDays, 1, 365),
    limitSetAt: number(s.limitSetAt, 1, 8.64e15),
  };
}

export function parse(json) {
  const raw = JSON.parse(json);
  if (!raw || !Array.isArray(raw.entries)) throw new Error('Not a Pouch Tracker backup');
  return {
    version: 1,
    entries: raw.entries.map(cleanEntry).filter(Boolean),
    deleted: Object.fromEntries(Object.entries(raw.deleted ?? {}).filter(([, at]) => number(at, 1, 8.64e15) !== null)),
    settings: cleanSettings(raw.settings ?? {}),
    settingsEdited: number(raw.settingsEdited, 0, 8.64e15) ?? 0,
  };
}

// The same logs always give the same text, one entry per line, so copies can be
// compared and the GitHub history stays readable. Empty fields are left out.
export function serialize(state) {
  const entries = [...state.entries]
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))
    .map((e) => JSON.stringify(e, (_, v) => (v === '' || v === null ? undefined : v)));
  const deleted = Object.fromEntries(Object.entries(state.deleted).sort(([a], [b]) => (a < b ? -1 : 1)));
  return `{"version":1,
"settings":${JSON.stringify(state.settings)},
"settingsEdited":${state.settingsEdited},
"deleted":${JSON.stringify(deleted)},
"entries":[
${entries.join(',\n')}
]}
`;
}

// Marks what changed between two states and when. A deleted entry leaves a dated
// note behind, so another copy that still has the entry cannot bring it back.
export function stamp(prev, next, now) {
  const before = new Map(prev.entries.map((e) => [e.id, e]));
  const deleted = { ...prev.deleted };
  const entries = next.entries.map((e) => {
    const old = before.get(e.id);
    if (old === e) return e;
    // Always later than the last change, even if the clock was moved back.
    const edited = Math.max(now, (old?.edited ?? 0) + 1, (deleted[e.id] ?? 0) + 1);
    delete deleted[e.id];
    return { ...e, edited };
  });
  const kept = new Set(entries.map((e) => e.id));
  for (const e of prev.entries) if (!kept.has(e.id)) deleted[e.id] = Math.max(now, e.edited + 1);
  const settingsEdited = next.settings === prev.settings ? prev.settingsEdited : Math.max(now, prev.settingsEdited + 1);
  return { version: 1, entries, deleted, settings: next.settings, settingsEdited };
}

// Joins two copies of the same logs. For each entry the latest change wins.
export function mergeCopies(a, b) {
  const deleted = { ...a.deleted };
  for (const [id, at] of Object.entries(b.deleted)) deleted[id] = Math.max(at, deleted[id] ?? 0);
  const newest = new Map();
  for (const e of [...a.entries, ...b.entries]) {
    if (!(newest.get(e.id)?.edited >= e.edited)) newest.set(e.id, e);
  }
  const entries = [...newest.values()].filter((e) => !(deleted[e.id] >= e.edited));
  for (const e of entries) delete deleted[e.id];
  const settingsFrom = b.settingsEdited > a.settingsEdited ? b : a;
  return { version: 1, entries, deleted, settings: settingsFrom.settings, settingsEdited: settingsFrom.settingsEdited };
}

export function load(storage = localStorage) {
  const json = storage.getItem(KEY);
  if (json === null) return { state: emptyState(), unreadable: false };
  try {
    return { state: parse(json), unreadable: false };
  } catch {
    // Keep the original so the next save does not destroy it.
    storage.setItem(BROKEN_KEY, json);
    return { state: emptyState(), unreadable: true };
  }
}

export function save(state, storage = localStorage) {
  storage.setItem(KEY, JSON.stringify(state));
}

export function clear(storage = localStorage) {
  storage.removeItem(KEY);
  storage.removeItem(BROKEN_KEY);
  storage.removeItem(SYNC_KEY);
}

export function loadSync(storage = localStorage) {
  try {
    const { repo, token, lock, savedAt } = JSON.parse(storage.getItem(SYNC_KEY));
    return repo && token && lock?.key ? { repo, token, lock, savedAt: savedAt ?? null } : null;
  } catch {
    return null;
  }
}

export function saveSync(config, storage = localStorage) {
  if (config) storage.setItem(SYNC_KEY, JSON.stringify(config));
  else storage.removeItem(SYNC_KEY);
}

// Adds a backup file to what is here. Restoring twice, or on top of newer logs,
// never duplicates or drops an entry.
export function restoreBackup(current, backup) {
  const byId = new Map(backup.entries.map((e) => [e.id, e]));
  for (const e of current.entries) byId.set(e.id, e);
  return { ...current, entries: [...byId.values()], settings: backup.settings };
}

export const isOurKey = (key) => key === KEY || key === SYNC_KEY || key === null;
