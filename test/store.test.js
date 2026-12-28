import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import * as store from '../js/store.js';

function fakeStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: (k) => data.delete(k),
  };
}

test('what is saved comes back the same', () => {
  const storage = fakeStorage();
  const state = store.emptyState();
  state.entries.push(store.cleanEntry({ type: 'pouch', at: 1000, brand: 'ZYN', mg: 6, note: 'after lunch' }));
  state.settings.dailyLimit = 8;
  store.save(state, storage);
  assert.deepEqual(store.load(storage), { state, unreadable: false });
});

test('unreadable data is set aside, not overwritten', () => {
  const storage = fakeStorage({ 'pouch-tracker': '{broken' });
  const { state, unreadable } = store.load(storage);
  assert.equal(unreadable, true);
  assert.equal(state.entries.length, 0);
  store.save(state, storage);
  assert.equal(storage.data.get('pouch-tracker-unreadable'), '{broken');
});

test('bad entries and settings in a backup are dropped or fixed', () => {
  const state = store.parse(JSON.stringify({
    entries: [null, { type: 'other', at: 5 }, { type: 'pouch', at: 'soon' }, { type: 'pouch', at: 5, mg: -3, note: 7 }],
    settings: { pouchesPerCan: 0, currency: '<b>', dailyLimit: 'many', canPrice: '4.99' },
  }));
  assert.equal(state.entries.length, 1);
  assert.equal(state.entries[0].mg, null);
  assert.equal(state.entries[0].note, '');
  assert.ok(state.entries[0].id);
  assert.equal(state.settings.pouchesPerCan, 15);
  assert.equal(state.settings.currency, 'USD');
  assert.equal(state.settings.dailyLimit, null);
  assert.equal(state.settings.canPrice, 4.99);
});

test('a file that is not a backup is refused', () => {
  assert.throws(() => store.parse('{"hello":1}'));
  assert.throws(() => store.parse('nope'));
});

test('restoring a backup keeps newer logs and never duplicates', () => {
  const entry = (id, at) => store.cleanEntry({ id, type: 'pouch', at });
  const backup = { ...store.emptyState(), entries: [entry('a', 1), entry('b', 2)] };
  const current = { ...store.emptyState(), entries: [entry('b', 2), entry('c', 3)] };
  const once = store.restoreBackup(current, backup);
  assert.deepEqual(once.entries.map((e) => e.id).sort(), ['a', 'b', 'c']);
  assert.equal(store.restoreBackup(once, backup).entries.length, 3);
});

const pouch = (id, at, extra = {}) => store.cleanEntry({ id, type: 'pouch', at, brand: 'ZYN', mg: 6, ...extra });
const add = (s, e, now) => store.stamp(s, { ...s, entries: [...s.entries, e] }, now);
const remove = (s, id, now) => store.stamp(s, { ...s, entries: s.entries.filter((e) => e.id !== id) }, now);
const edit = (s, id, fields, now) => store.stamp(s, { ...s, entries: s.entries.map((e) => (e.id === id ? { ...e, ...fields } : e)) }, now);
const ids = (s) => s.entries.map((e) => e.id).sort();

test('merging keeps logs made on both sides', () => {
  const base = add(store.emptyState(), pouch('a', 10), 10);
  const merged = store.mergeCopies(add(base, pouch('b', 20), 20), add(base, pouch('c', 30), 30));
  assert.deepEqual(ids(merged), ['a', 'b', 'c']);
});

test('a deleted entry stays deleted, and undo brings it back everywhere', () => {
  const old = add(store.emptyState(), pouch('a', 10), 10);
  const gone = remove(old, 'a', 20);
  assert.deepEqual(ids(store.mergeCopies(gone, old)), []);
  assert.deepEqual(ids(store.mergeCopies(old, gone)), []);
  const undone = add(gone, old.entries[0], 21);
  assert.deepEqual(ids(store.mergeCopies(gone, undone)), ['a']);
  assert.deepEqual(store.mergeCopies(gone, undone).deleted, {});
});

test('the latest edit wins, whichever side it is on', () => {
  const base = add(store.emptyState(), pouch('a', 10), 10);
  const first = edit(base, 'a', { mg: 3 }, 20);
  const second = edit(base, 'a', { mg: 9 }, 30);
  assert.equal(store.mergeCopies(first, second).entries[0].mg, 9);
  assert.equal(store.mergeCopies(second, first).entries[0].mg, 9);
  assert.deepEqual(ids(store.mergeCopies(remove(base, 'a', 25), second)), ['a']);
});

test('edits still count as newer when the phone clock was moved back', () => {
  const base = add(store.emptyState(), pouch('a', 1000), 1000);
  const later = edit(base, 'a', { mg: 3 }, 5);
  assert.equal(store.mergeCopies(base, later).entries[0].mg, 3);
  assert.deepEqual(ids(store.mergeCopies(base, remove(base, 'a', 5))), []);
});

test('a new phone takes settings from the saved copy instead of resetting them', () => {
  const s = store.emptyState();
  const saved = store.stamp(s, { ...s, settings: { ...s.settings, dailyLimit: 8 } }, 50);
  assert.equal(store.mergeCopies(store.emptyState(), saved).settings.dailyLimit, 8);
  assert.equal(store.mergeCopies(saved, store.emptyState()).settings.dailyLimit, 8);
});

test('the same logs always give the same text, and it reads back the same', () => {
  const a = add(add(store.emptyState(), pouch('a', 10, { note: 'naïve 😀 "quoted"\nline' }), 10), pouch('b', 20), 20);
  const b = { ...a, entries: [...a.entries].reverse() };
  assert.equal(store.serialize(a), store.serialize(b));
  assert.deepEqual(store.parse(store.serialize(a)), a);
  assert.equal(store.serialize(store.parse(store.serialize(store.emptyState()))), store.serialize(store.emptyState()));
});

test('restoring a backup brings back an entry deleted since', () => {
  const backup = add(store.emptyState(), pouch('a', 10), 10);
  const current = remove(backup, 'a', 20);
  const restored = store.stamp(current, store.restoreBackup(current, backup), 30);
  assert.deepEqual(ids(store.mergeCopies(restored, current)), ['a']);
});

test('the access key is stored apart from the logs and removed by a wipe', () => {
  const storage = fakeStorage();
  const config = { repo: 'a/b', token: 'secret', lock: { key: 'k', salt: 's', iterations: 1 }, savedAt: 5 };
  store.saveSync(config, storage);
  store.save(store.emptyState(), storage);
  assert.deepEqual(store.loadSync(storage), config);
  assert.ok(!storage.data.get('pouch-tracker').includes('secret'));
  store.clear(storage);
  assert.equal(store.loadSync(storage), null);
});

test('every file the app needs is saved for offline use', () => {
  const root = new URL('../', import.meta.url);
  const worker = readFileSync(new URL('sw.js', root), 'utf8');
  const files = ['styles.css', 'manifest.webmanifest', ...readdirSync(new URL('js/', root)).map((f) => `js/${f}`), ...readdirSync(new URL('icons/', root)).map((f) => `icons/${f}`)];
  for (const file of files) assert.ok(worker.includes(`'./${file}'`), `${file} is missing from sw.js`);
});
