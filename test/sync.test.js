import test from 'node:test';
import assert from 'node:assert/strict';
import * as store from '../js/store.js';
import { createSync, gitHub, locked, lockFor, repoName } from '../js/sync.js';
import { lockText, makeLock, unlockText } from '../js/lock.js';
import { fakeGitHub } from './fake-github.js';

const config = { repo: 'me/data', token: 'good-key' };
const lock = await makeLock('correct horse battery');
const readHub = async (hub) => store.parse(await unlockText(lock, hub.text()));

// One device: its own logs, plus a sync talking to the shared fake GitHub.
function device(hub) {
  const d = { state: store.emptyState(), statuses: [], clock: 1000 };
  d.sync = createSync({
    remote: locked(gitHub(config, hub.fetch), lock),
    getState: () => d.state,
    setState: (s) => { d.state = s; },
    onStatus: (s) => d.statuses.push(s.kind),
    wait: async () => {},
  });
  d.log = (id, at) => {
    const entry = store.cleanEntry({ id, type: 'pouch', at, brand: 'ZYN', mg: 6 });
    d.state = store.stamp(d.state, { ...d.state, entries: [...d.state.entries, entry] }, at);
    return d.sync.run();
  };
  d.remove = (id, now) => {
    d.state = store.stamp(d.state, { ...d.state, entries: d.state.entries.filter((e) => e.id !== id) }, now);
    return d.sync.run();
  };
  d.ids = () => d.state.entries.map((e) => e.id).sort().join();
  return d;
}
const savedIds = async (hub) => (await readHub(hub)).entries.map((e) => e.id).sort().join();

test('a log is saved to an empty repo, and a new phone gets it all back', async () => {
  const hub = fakeGitHub();
  const phone = device(hub);
  await phone.log('a', 10);
  await phone.log('b', 20);
  assert.equal(phone.statuses.at(-1), 'saved');
  assert.equal(await savedIds(hub), 'a,b');

  const newPhone = device(hub);
  await newPhone.sync.run();
  assert.equal(newPhone.ids(), 'a,b');
});

test('nothing is written when nothing changed', async () => {
  const hub = fakeGitHub();
  const phone = device(hub);
  await phone.log('a', 10);
  const writes = hub.writes;
  await phone.sync.run({ look: true });
  await device(hub).sync.run();
  assert.equal(hub.writes, writes);
});

test('two devices logging at once both keep everything', async () => {
  const hub = fakeGitHub();
  const [one, two] = [device(hub), device(hub)];
  await Promise.all([one.sync.run(), two.sync.run()]);
  await Promise.all([one.log('a', 10), two.log('b', 11), one.log('c', 12), two.log('d', 13)]);
  await Promise.all([one.sync.run({ look: true }), two.sync.run({ look: true })]);
  assert.equal(await savedIds(hub), 'a,b,c,d');
  assert.equal(one.ids(), 'a,b,c,d');
  assert.equal(two.ids(), 'a,b,c,d');
});

test('a pouch logged while a save is under way is not lost', async () => {
  const hub = fakeGitHub();
  const phone = device(hub);
  await phone.log('a', 10);
  hub.duringWrite = () => { hub.duringWrite = null; phone.log('b', 20); };
  await phone.log('c', 15);
  assert.equal(await savedIds(hub), 'a,b,c');
  assert.equal(phone.ids(), 'a,b,c');
});

test('deleting on one device deletes on the other', async () => {
  const hub = fakeGitHub();
  const [one, two] = [device(hub), device(hub)];
  await one.log('a', 10);
  await two.sync.run();
  await one.remove('a', 20);
  await two.log('b', 30);
  assert.equal(two.ids(), 'b');
  assert.equal(await savedIds(hub), 'b');
});

test('logs made offline are saved once the connection is back', async () => {
  const hub = fakeGitHub();
  const phone = device(hub);
  await phone.log('a', 10);
  hub.offline = true;
  await phone.log('b', 20);
  assert.equal(phone.statuses.at(-1), 'offline');
  assert.equal(phone.ids(), 'a,b');
  assert.equal(await savedIds(hub), 'a');
  hub.offline = false;
  await phone.sync.run();
  assert.equal(await savedIds(hub), 'a,b');
});

test('a save that went through but lost its reply is not repeated or damaged', async () => {
  const hub = fakeGitHub();
  const phone = device(hub);
  await phone.log('a', 10);
  hub.dropNextReply = true;
  await phone.log('b', 20);
  assert.equal(phone.statuses.at(-1), 'offline');
  await phone.sync.run();
  assert.equal(phone.statuses.at(-1), 'saved');
  assert.equal(await savedIds(hub), 'a,b');
});

test('what lands on GitHub shows nothing about the logs', async () => {
  const hub = fakeGitHub();
  const phone = device(hub);
  phone.state = store.stamp(phone.state, { ...phone.state, entries: [store.cleanEntry({ id: 'a', type: 'pouch', at: 1798474586116, brand: 'ZYN', mg: 6, note: 'private note' })] }, 1798474586116);
  await phone.sync.run();
  for (const secret of ['ZYN', 'private', 'pouch', '1798474586116', 'correct horse', lock.key]) assert.ok(!hub.text().includes(secret), secret);
  assert.deepEqual(Object.keys(JSON.parse(hub.text())), ['version', 'salt', 'iterations', 'iv', 'data']);
});

test('the right password opens the logs on a new phone, a wrong one does not', async () => {
  const hub = fakeGitHub();
  await device(hub).log('a', 10);
  const again = await lockFor(gitHub(config, hub.fetch), 'correct horse battery');
  assert.deepEqual(again, lock);
  const wrong = await lockFor(gitHub(config, hub.fetch), 'Correct horse battery');
  await assert.rejects(locked(gitHub(config, hub.fetch), wrong).read(), { kind: 'password' });
});

test('the same logs look different every time they are locked', async () => {
  assert.notEqual(await lockText(lock, 'same'), await lockText(lock, 'same'));
  const file = JSON.parse(await lockText(lock, 'hello'));
  const changed = JSON.stringify({ ...file, data: `A${file.data.slice(1)}` === file.data ? `B${file.data.slice(1)}` : `A${file.data.slice(1)}` });
  assert.equal(await unlockText(lock, changed), null);
});

test('each problem is named, and logs stay on the phone', async () => {
  for (const [change, kind] of [
    [(h) => { h.validKey = 'other'; }, 'key'],
    [(h) => { h.readOnly = true; }, 'permission'],
    [(h) => { h.exists = false; }, 'missing'],
    [(h) => { h.limited = true; }, 'busy'],
    [(h) => { h.set('not json'); }, 'unreadable'],
  ]) {
    const hub = fakeGitHub();
    change(hub);
    const before = hub.text();
    const phone = device(hub);
    await phone.log('a', 10);
    assert.equal(phone.statuses.at(-1), kind);
    assert.equal(phone.ids(), 'a');
    assert.equal(hub.text(), before);
  }
});

test('files over 1 MB still work, emoji and all', async () => {
  const hub = fakeGitHub();
  const phone = device(hub);
  phone.state = store.stamp(phone.state, {
    ...phone.state,
    entries: Array.from({ length: 9000 }, (_, i) => store.cleanEntry({ id: `entry-${i}`, type: 'pouch', at: i + 1, brand: 'ZYN', mg: 6, note: 'after dinner 😀 naïve' })),
  }, 10_000);
  await phone.sync.run();
  assert.ok(hub.text().length > 1_000_000);
  assert.equal((await readHub(hub)).entries.length, 9000);
  const newPhone = device(hub);
  await newPhone.log('extra', 20_000);
  assert.equal(newPhone.state.entries.length, 9001);
  assert.equal(newPhone.state.entries.find((e) => e.id === 'entry-7').note, 'after dinner 😀 naïve');
  assert.equal((await readHub(hub)).entries.length, 9001);
});

test('stopping mid-save never puts wiped logs back', async () => {
  const hub = fakeGitHub();
  await device(hub).log('a', 10);
  const phone = device(hub);
  const run = phone.sync.run();
  phone.sync.stop();
  await run;
  assert.equal(phone.ids(), '');
});

test('the access key never reaches the saved file', async () => {
  const hub = fakeGitHub();
  await device(hub).log('a', 10);
  assert.ok(!hub.text().includes(config.token));
});

test('repo names can be typed or pasted', () => {
  for (const input of ['me/data', ' https://github.com/me/data ', 'github.com/me/data.git', 'https://www.github.com/me/data/']) assert.equal(repoName(input), 'me/data');
  for (const input of ['', 'data', 'me/data/extra', 'me/da ta', '../x']) assert.equal(repoName(input), null);
});
