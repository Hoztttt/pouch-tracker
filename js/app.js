import * as S from './stats.js';
import * as store from './store.js';
import { createSync, gitHub, locked, lockFor, repoName } from './sync.js';

const BRANDS = ['ZYN', 'VELO', 'on!', 'Rogue', 'ALP', 'Zone', 'Lucy', 'FRE'];
const STRENGTHS = [3, 4, 6, 8, 9, 12];
const TRIGGERS = ['Hungry', 'Angry', 'Lonely', 'Tired', 'Stressed', 'Bored', 'Habit'];
const CURRENCIES = ['USD', 'CAD', 'EUR', 'GBP', 'SEK', 'NOK', 'DKK', 'AUD'];
const URGE_MS = 5 * S.MINUTE;

const view = document.getElementById('view');
const toastBox = document.getElementById('toast');

let { state, unreadable } = store.load();
let range = 7;
let month = null; // any time inside the month on show, or null for this month
let pickedDay = null;
let daysShown = 14;
let renderedDay = S.startOfDay(Date.now());

/* ---------- Small helpers ---------- */

// Builds an element. Text always goes in as text, never as HTML.
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  const { value, style, ...rest } = props;
  for (const [key, v] of Object.entries(rest)) {
    if (v == null || v === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), v);
    else if (key === 'class') el.className = v;
    else el.setAttribute(key, v === true ? '' : v);
  }
  el.append(...kids.flat(Infinity).filter((k) => k != null && k !== false));
  if (style) for (const [k, v] of Object.entries(style)) el.style.setProperty(k, v);
  if (value != null) el.value = value;
  return el;
}

function svg(tag, attrs = {}, ...kids) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...kids);
  return el;
}

const fmt = (options) => {
  const f = new Intl.DateTimeFormat(undefined, options);
  return (ms) => f.format(ms);
};
const timeText = fmt({ hour: 'numeric', minute: '2-digit' });
const dayText = fmt({ weekday: 'long', month: 'long', day: 'numeric' });
const shortDay = fmt({ month: 'short', day: 'numeric' });
const chartDay = fmt({ weekday: 'short', month: 'short', day: 'numeric' });
const weekdayText = fmt({ weekday: 'short' });
const monthText = fmt({ month: 'long', year: 'numeric' });
const hourText = (hour) => fmt({ hour: 'numeric' })(new Date(2026, 0, 1, hour));
const oneDecimal = (n) => n.toLocaleString(undefined, { maximumFractionDigits: 1 });
const money = (n) => n.toLocaleString(undefined, { style: 'currency', currency: state.settings.currency });
const byLine = (e) => [e.brand, e.mg != null && `${oneDecimal(e.mg)} mg`].filter(Boolean).join(', ') || 'Pouch';

function relativeDay(day) {
  const ago = S.daysBetween(day, Date.now());
  return ago === 0 ? 'Today' : ago === 1 ? 'Yesterday' : dayText(day);
}

// datetime-local inputs want local time without a zone.
function toInput(ms) {
  const d = new Date(ms);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const isPhoneSafari = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isInstalled = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;

/* ---------- Changing data ---------- */

let toastTimer;
function toast(message, undo) {
  clearTimeout(toastTimer);
  toastBox.replaceChildren(
    h('span', {}, message),
    undo ? h('button', { onclick: () => { toastBox.replaceChildren(); undo(); } }, 'Undo') : '',
  );
  toastTimer = setTimeout(() => toastBox.replaceChildren(), undo ? 7000 : 4000);
}

// The screen only changes once the save on this device has worked. GitHub follows in the background.
function commit(change, redraw = true) {
  const next = store.stamp(state, change, Date.now());
  try {
    store.save(next);
  } catch {
    toast('That could not be saved. Storage for this site is full or turned off.');
    return false;
  }
  state = next;
  if (redraw) render();
  sync?.run();
  return true;
}

const withEntries = (entries) => ({ ...state, entries });
// Settings updates its own fields. Redrawing here would swallow the tap that moved you to the next one.
const setSettings = (change) => commit({ ...state, settings: store.cleanSettings({ ...state.settings, ...change }) }, false);

function removeEntry(id) {
  return commit(withEntries(state.entries.filter((e) => e.id !== id)));
}

function addEntry(fields) {
  const { brand, mg } = state.settings;
  const base = fields.type === 'pouch' ? { brand, mg, cost: S.costPerPouch(state.settings) } : {};
  const entry = store.cleanEntry({ at: Date.now(), ...base, ...fields });
  if (!commit(withEntries([...state.entries, entry]))) return;
  // Ask the browser not to clear our data when space runs low.
  navigator.storage?.persist?.().catch(() => {});
  toast(entry.type === 'pouch' ? `Logged ${byLine(entry)}` : 'Urge resisted. Nice work.', () => removeEntry(entry.id));
}

function deleteEntry(entry) {
  if (removeEntry(entry.id)) toast('Deleted', () => commit(withEntries([...state.entries, entry])));
}

/* ---------- Saving to GitHub ---------- */

let syncConfig = store.loadSync();
let syncStatus = { kind: 'saving' };
let sync = null;
let retry;

const PROBLEMS = {
  offline: "GitHub can't be reached right now. Your logs are safe on this device and will be saved when the connection is back.",
  busy: 'GitHub asked the app to slow down. It will try again in a minute.',
  conflict: 'Another device keeps saving at the same time. It will try again in a minute.',
  key: 'GitHub did not accept the access key. It may have expired or been deleted. Make a new one and connect again.',
  permission: 'This access key is not allowed to save to that repo. Make a new one, pick the repo under Only select repositories, and set Contents to Read and write.',
  missing: "GitHub can't find that repo. Check the name, and that the access key was given access to it.",
  password: 'That password does not open the logs saved in this repo.',
  full: 'This device has no room left for the logs saved on GitHub. Free up some space, then try again.',
  unreadable: 'The file pouches.locked.json in your repo is damaged, so the app left it alone. On GitHub, open its History to bring back an earlier version.',
};
const PASSING = ['offline', 'busy', 'conflict'];

function makeSync(config, onStatus) {
  return createSync({
    remote: locked(gitHub(config), config.lock),
    getState: () => state,
    setState: (merged) => {
      try { store.save(merged); } catch { throw Object.assign(new Error('Storage is full'), { kind: 'full' }); }
      state = merged;
      unreadable = false;
      // Settings may have someone typing in it, so it catches up the next time it opens.
      if (currentTab() !== 'settings') render();
    },
    onStatus,
  });
}

function onSync(status) {
  const before = syncNotice();
  syncStatus = status;
  if (status.kind === 'saved') {
    syncConfig = { ...syncConfig, savedAt: Date.now() };
    try { store.saveSync(syncConfig); } catch { /* only the "last saved" time is lost */ }
  }
  clearTimeout(retry);
  if (PASSING.includes(status.kind)) retry = setTimeout(() => sync?.run({ look: true }), S.MINUTE);
  const focused = document.activeElement?.id;
  document.getElementById('sync')?.replaceWith(syncPanel());
  if (focused) document.getElementById(focused)?.focus({ preventScroll: true });
  if (currentTab() === 'today' && syncNotice() !== before) render();
}

function startSync() {
  sync?.stop();
  clearTimeout(retry);
  sync = syncConfig && makeSync(syncConfig, onSync);
  sync?.run({ look: true });
}

function disconnect() {
  const old = syncConfig;
  syncConfig = null;
  store.saveSync(null);
  startSync();
  render();
  toast('Stopped saving to GitHub', () => { syncConfig = old; store.saveSync(old); startSync(); render(); });
}

// Shown on Today, because nobody checks Settings to see if saving still works.
function syncNotice() {
  if (!syncConfig || ['saving', 'saved'].includes(syncStatus.kind)) return null;
  if (!PASSING.includes(syncStatus.kind)) return PROBLEMS[syncStatus.kind];
  const late = syncConfig.savedAt && Date.now() - syncConfig.savedAt > 2 * S.DAY;
  return late ? `The last save to GitHub was on ${chartDay(syncConfig.savedAt)}. New logs are only on this device until it can be reached.` : null;
}

function syncPanel() {
  return syncConfig ? syncOn() : syncOff();
}

function syncOn() {
  const { kind } = syncStatus;
  const at = syncConfig.savedAt;
  const when = at ? `${relativeDay(S.startOfDay(at))} at ${timeText(at)}` : 'not yet';
  return h('div', { id: 'sync', class: 'form' },
    h('div', { class: 'notice' },
      h('strong', {}, kind === 'saving' ? 'Saving to GitHub…' : kind === 'saved' ? 'Saved to GitHub' : 'Not saved to GitHub yet'),
      kind in PROBLEMS && h('p', {}, PROBLEMS[kind]),
      h('p', { class: 'quiet' }, `${syncConfig.repo}. Last saved: ${when}.`)),
    h('div', { class: 'pair' },
      h('button', { class: 'btn', id: 'sync-now', onclick: () => sync.run({ look: true }) }, 'Save now'),
      h('button', { class: 'btn', id: 'sync-stop', onclick: disconnect }, 'Disconnect')));
}

// On github.io the address says which repo the app came from. Logs can go in the same one.
function ownRepo() {
  const owner = location.hostname.match(/^([\w-]+)\.github\.io$/)?.[1];
  const name = location.pathname.split('/')[1];
  return owner && name ? `${owner}/${name}` : '';
}

function syncOff() {
  const keyLink = 'https://github.com/settings/personal-access-tokens/new?name=Pouch+Tracker&description=Lets+Pouch+Tracker+save+your+logs&contents=write&expires_in=none';
  const problem = h('p', { class: 'problem', role: 'alert' });
  const button = h('button', { class: 'btn main', type: 'submit' }, 'Connect');
  const plain = { autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false' };
  // The first two are named like a login so the phone can offer to remember the key.
  const repo = h('input', { type: 'text', name: 'username', id: 'sync-repo', autocomplete: 'username', placeholder: 'yourname/pouch-tracker', value: ownRepo(), ...plain });
  const token = h('input', { type: 'password', name: 'password', id: 'sync-token', autocomplete: 'current-password', placeholder: 'github_pat_…' });
  // Shown as typed: a slip here would lock the logs with a password nobody knows.
  const password = h('input', { type: 'text', name: 'lock', id: 'sync-password', autocomplete: 'off', ...plain });

  const form = h('form', { id: 'sync', class: 'form', novalidate: true },
    h('p', { class: 'quiet' }, 'Save every log to a GitHub repo, so nothing is lost if you lose this device or delete the app. Logs are locked with your password before they are sent.'),
    h('ol', { class: 'steps' },
      h('li', {}, h('a', { target: '_blank', rel: 'noopener', style: { color: 'inherit' }, href: keyLink }, 'Make an access key'), '. Under Repository access, choose Only select repositories and pick the repo below. Then tap Generate token.'),
      h('li', {}, 'Paste the key here and choose a password.')),
    field('Repo', repo),
    field('Access key', token, 'Lets this device save to the repo. Never share it.'),
    field('Password', password, 'You need this to get your logs back on a new phone, and nobody can reset it. In a public repo anyone can try to guess it, so use several random words, not a name.'),
    problem,
    button);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const fail = (message, input) => { problem.textContent = message; input?.focus(); };
    const config = { repo: repoName(repo.value), token: token.value.trim(), savedAt: null };
    if (!config.repo) return fail('Write the repo as yourname/repo-name.', repo);
    if (!/^[\x21-\x7e]+$/.test(config.token)) return fail('Paste the access key from GitHub. It starts with github_pat_.', token);
    if (password.value.trim().length < 8) return fail('Use at least 8 characters for the password.', password);
    problem.textContent = '';
    button.disabled = true;
    button.textContent = 'Connecting…';
    // Only keep the keys once a full save has worked with them.
    let result;
    try {
      config.lock = await lockFor(gitHub(config), password.value.trim());
      const trial = makeSync(config, (status) => { result = status.kind; });
      await trial.run({ look: true });
      trial.stop();
    } catch (e) {
      result = e.kind ?? 'offline';
    }
    if (result === 'saved') {
      syncConfig = { ...config, savedAt: Date.now() };
      syncStatus = { kind: 'saved' };
      store.saveSync(syncConfig);
      startSync();
      render();
      toast('Connected. Your logs are saved to GitHub.');
      return;
    }
    fail(result === 'offline' ? "GitHub can't be reached. Check your connection and try again." : PROBLEMS[result]);
    button.disabled = false;
    button.textContent = 'Connect';
  });
  return form;
}

/* ---------- Sheets ---------- */

function sheet(title, build) {
  const dialog = h('dialog', { 'aria-label': title });
  const close = () => dialog.close();
  dialog.append(
    h('header', {}, h('h2', {}, title), h('button', { class: 'close', 'aria-label': 'Close', onclick: close }, '×')),
    build(close),
  );
  dialog.addEventListener('close', () => dialog.remove());
  dialog.addEventListener('click', (e) => { if (e.target === dialog) close(); });
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

function choices(name, legend, options, selected, { even, onchange } = {}) {
  return h('fieldset', { class: even ? 'choices even' : 'choices', onchange },
    h('legend', {}, legend),
    options.map(([value, label]) => h('label', {},
      h('input', { type: 'radio', name, value, checked: String(value) === String(selected) }),
      h('span', {}, label))));
}

function field(label, input, hint) {
  return h('label', { class: 'field' }, h('span', {}, label), input, hint && h('small', {}, hint));
}

// Brand chips plus a box for anything not listed.
function brandPicker(current, onchange) {
  const own = [...new Set(state.entries.map((e) => e.brand).filter((b) => b && !BRANDS.includes(b)))].slice(0, 4);
  const known = [...BRANDS, ...own];
  const isOther = current && !known.includes(current);
  const other = h('input', { type: 'text', name: 'brandOther', maxlength: 40, value: isOther ? current : '', placeholder: 'Brand name', 'aria-label': 'Brand name' });
  const otherField = h('div', { class: 'field', hidden: !isOther }, other);
  const picker = choices('brand', 'Brand', [...known.map((b) => [b, b]), ['', 'Other']], isOther ? '' : current);
  picker.addEventListener('change', () => {
    otherField.hidden = picker.querySelector(':checked').value !== '';
    if (!otherField.hidden) other.focus();
  });
  const wrap = h('div', { class: 'form' }, picker, otherField);
  if (onchange) wrap.addEventListener('change', () => {
    const chosen = readBrand(wrap);
    if (chosen) onchange(chosen);
  });
  return wrap;
}
const readBrand = (root) => root.querySelector('[name=brand]:checked')?.value || root.querySelector('[name=brandOther]').value.trim();

function strengthField(current) {
  const input = h('input', { type: 'text', inputmode: 'decimal', name: 'mg', value: current ?? '', list: 'strengths', autocomplete: 'off' });
  return field('Strength in mg', [input, h('datalist', { id: 'strengths' }, STRENGTHS.map((n) => h('option', { value: n })))]);
}

// Accepts 4.5 and 4,5. Empty means "not set"; anything else unreadable is NaN.
function readNumber(input) {
  const raw = input.value.trim().replace(',', '.');
  return raw === '' ? null : Number(raw);
}

function entrySheet(entry) {
  const isPouch = !entry || entry.type === 'pouch';
  const openedAt = Date.now();
  const seed = entry ?? { brand: state.settings.brand, mg: state.settings.mg, at: openedAt, note: '', trigger: '' };
  sheet(!entry ? 'Log a pouch' : isPouch ? 'Edit pouch' : 'Edit resisted urge', (close) => {
    const when = h('input', { type: 'datetime-local', name: 'at', required: true, value: toInput(seed.at), max: toInput(openedAt) });
    const form = h('form', { class: 'form', novalidate: true },
      isPouch && brandPicker(seed.brand),
      isPouch && strengthField(seed.mg),
      field('Time', when),
      choices('trigger', "What's behind it?", [['', 'Not sure'], ...TRIGGERS.map((t) => [t, t])], seed.trigger),
      field('Note', h('textarea', { name: 'note', rows: 2, maxlength: 300, value: seed.note })),
      h('div', { class: 'actions' },
        h('button', { class: 'btn main', type: 'submit' }, entry ? 'Save' : 'Log pouch'),
        entry && h('button', { class: 'btn danger', type: 'button', onclick: () => { close(); deleteEntry(entry); } }, 'Delete')));

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      // An untouched time keeps its seconds, so editing a note never moves the timer.
      const at = when.value === toInput(seed.at) ? seed.at : new Date(when.value).getTime();
      const fail = (input, message) => { input.setCustomValidity(message); input.reportValidity(); input.addEventListener('input', () => input.setCustomValidity(''), { once: true }); };
      if (!Number.isFinite(at)) return fail(when, 'Pick a date and time.');
      if (at > Date.now()) return fail(when, 'That time has not happened yet.');
      const fields = { at, note: form.elements.note.value, trigger: form.querySelector('[name=trigger]:checked').value };
      if (isPouch) {
        fields.brand = readBrand(form);
        fields.mg = readNumber(form.elements.mg);
        if (Number.isNaN(fields.mg) || fields.mg < 0 || fields.mg > 200) return fail(form.elements.mg, 'Enter a number from 0 to 200.');
      }
      close();
      if (entry) commit(withEntries(state.entries.map((e) => (e.id === entry.id ? store.cleanEntry({ ...e, ...fields }) : e))));
      else addEntry({ type: 'pouch', ...fields });
    });
    return form;
  });
}

function urgeSheet() {
  const start = Date.now();
  const left = h('strong', {}, '5:00');
  const cue = h('span', {}, 'Breathe in');
  const update = () => {
    const passed = Date.now() - start;
    const s = Math.max(0, Math.ceil((URGE_MS - passed) / 1000));
    left.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    cue.textContent = s === 0 ? 'Time is up' : passed % 10_000 < 4000 ? 'Breathe in' : 'Breathe out';
  };
  const timer = setInterval(update, 250);
  const dialog = sheet('Ride out the urge', (close) => {
    const triggers = choices('trigger', "What's behind it?", TRIGGERS.map((t) => [t, t]), null);
    const finish = (type) => () => {
      close();
      addEntry({ type, trigger: triggers.querySelector(':checked')?.value ?? '' });
    };
    return h('div', { class: 'form' },
      h('p', { class: 'quiet' }, 'Give it five minutes before you decide. Follow the circle while you wait.'),
      h('div', { class: 'breath' }, h('div', {}, left, cue)),
      triggers,
      h('div', { class: 'actions' },
        h('button', { class: 'btn main', onclick: finish('urge') }, 'The urge passed'),
        h('button', { class: 'btn', onclick: finish('pouch') }, 'I had a pouch')));
  });
  dialog.addEventListener('close', () => clearInterval(timer));
}

/* ---------- Today ---------- */

// Noon at the top, midnight at the bottom, so morning is on the left.
const RING = 116;
const dayAngle = (ms) => ((ms - S.startOfDay(ms)) / S.DAY - 0.5) * 2 * Math.PI;
const point = (angle, r) => [170 + r * Math.sin(angle), 170 - r * Math.cos(angle)];

function dial(now, today, last) {
  const root = svg('svg', { viewBox: '0 0 340 340', 'aria-hidden': 'true' },
    svg('circle', { class: 'tin', cx: 170, cy: 170, r: 164 }),
    svg('circle', { class: 'track', cx: 170, cy: 170, r: RING }));
  for (const [label, angle] of [[hourText(12), 0], [hourText(18), Math.PI / 2], [hourText(0), Math.PI], [hourText(6), -Math.PI / 2]]) {
    const [x, y] = point(angle, 143);
    const text = svg('text', { x, y });
    text.textContent = label;
    root.append(text);
  }
  if (last) {
    const elapsed = now - last.at;
    if (elapsed >= S.DAY) {
      root.append(svg('circle', { class: 'arc', cx: 170, cy: 170, r: RING }));
    } else {
      const end = dayAngle(now);
      const sweep = (elapsed / S.DAY) * 2 * Math.PI;
      const [x1, y1] = point(end - sweep, RING);
      const [x2, y2] = point(end, RING);
      root.append(svg('path', { class: 'arc', d: `M${x1} ${y1}A${RING} ${RING} 0 ${sweep > Math.PI ? 1 : 0} 1 ${x2} ${y2}` }));
    }
    const [cx, cy] = point(dayAngle(now), RING);
    root.append(svg('circle', { class: 'now', cx, cy, r: 8 }));
  }
  const marks = today.filter((e) => e.at <= now);
  if (last && !marks.includes(last) && now - last.at < S.DAY) marks.unshift(last);
  for (const e of marks) {
    const angle = dayAngle(e.at);
    const [x, y] = point(angle, RING);
    root.append(svg('rect', {
      class: today.includes(e) ? 'mark' : 'mark earlier',
      x: x - 6, y: y - 12, width: 12, height: 24, rx: 5,
      transform: `rotate(${(angle * 180) / Math.PI} ${x} ${y})`,
    }));
  }
  return root;
}

function limitLine(count, limit) {
  if (limit == null) return null;
  const left = limit - count;
  if (left > 0) return `${left} left before your limit of ${limit}`;
  if (left === 0) return limit === 0 ? 'Your limit today is zero' : `That's your limit of ${limit}`;
  return `${-left} over your limit of ${limit}`;
}

function entryList(entries, gaps) {
  return h('ul', { class: 'entries' }, [...entries].sort((a, b) => b.at - a.at).map((e) => {
    const extra = [e.trigger, e.note].filter(Boolean).join('. ');
    const gap = gaps.get(e.id);
    return h('li', {}, h('button', { onclick: () => entrySheet(e) },
      h('time', { datetime: new Date(e.at).toISOString() }, timeText(e.at)),
      h('span', { class: 'what' }, e.type === 'pouch' ? byLine(e) : 'Urge resisted', extra && h('small', {}, extra)),
      h('span', { class: 'gap' }, gap != null && `${S.shortGap(gap)} gap`)));
  }));
}

function todayView(now) {
  const { entries, settings } = state;
  const todays = S.onDay(entries, now);
  const pouches = S.ofType(todays, 'pouch');
  const urges = todays.length - pouches.length;
  const last = S.lastPouch(entries, now);
  const longest = S.longestGap(entries, now);
  const limit = limitLine(pouches.length, S.limitOn(settings, now));
  const next = last && S.nextMilestone(now - last.at);
  const reachedAt = next && last.at + next.ms;

  return [
    h('div', { class: 'top' }, h('h1', {}, 'Today'), h('p', { class: 'quiet' }, dayText(now))),
    unreadable && h('div', { class: 'notice' }, h('strong', {}, 'Your saved logs could not be read'), 'The original data has been set aside on this device. If you have a backup file, restore it in Settings.'),
    syncNotice() && h('div', { class: 'notice' }, h('strong', {}, 'Not saving to GitHub'), syncNotice(), ' ', h('a', { href: '#settings', style: { color: 'inherit' } }, 'Open Settings')),
    isPhoneSafari && !isInstalled && h('div', { class: 'notice' }, h('strong', {}, 'Add this to your Home Screen first'), 'Tap Share, then Add to Home Screen, and log from there. Logs made in Safari may not carry over to the Home Screen app.'),
    h('div', { class: 'dial' },
      dial(now, pouches, last),
      last
        ? h('div', { class: 'readout' },
          h('span', { class: 'label' }, 'Since your last pouch'),
          h('span', { class: 'days', id: 'days' }),
          h('span', { class: 'clock', id: 'clock', role: 'timer' }),
          h('span', { class: 'last' }, `${S.onDay([last], now).length ? '' : `${relativeDay(last.at) === 'Yesterday' ? 'Yesterday' : shortDay(last.at)}, `}${timeText(last.at)}`))
        : h('div', { class: 'readout' },
          h('span', { class: 'none' }, 'No pouches logged yet'),
          h('span', { class: 'last' }, 'Your first one starts the timer'))),
    h('p', { class: 'count' },
      h('strong', {}, pouches.length),
      h('span', {}, `${pouches.length === 1 ? 'pouch' : 'pouches'} today`, limit && h('small', {}, limit))),
    h('button', { class: 'btn main full log', id: 'log', onclick: () => addEntry({ type: 'pouch' }) },
      'Log a pouch', h('small', {}, byLine(settings))),
    h('div', { class: 'pair' },
      h('button', { class: 'btn', id: 'urge', onclick: urgeSheet }, 'I have an urge'),
      h('button', { class: 'btn', id: 'details', onclick: () => entrySheet(null) }, 'Log with details')),
    last && h('section', {}, h('dl', { class: 'rows' },
      next && h('div', { class: 'milestone' },
        h('dt', {}, 'Next milestone', h('small', {}, `${S.daysBetween(now, reachedAt) ? `${chartDay(reachedAt)}, ` : 'at '}${timeText(reachedAt)}`)),
        h('dd', {}, S.milestoneName(next.ms)),
        h('dd', { class: 'progress', role: 'img', 'aria-label': `${Math.floor(next.progress * 100)}% of the way there` },
          h('i', { style: { width: `${next.progress * 100}%` } }))),
      h('div', {},
        h('dt', {}, 'Longest gap', longest.current && entries.length > 1 && h('small', {}, 'This one, and still going')),
        h('dd', { id: 'longest' }, S.shortGap(longest.ms))),
      urges > 0 && h('div', {}, h('dt', {}, 'Urges resisted today'), h('dd', {}, urges)))),
    todays.length > 0 && h('section', {}, h('h2', {}, "Today's log"), entryList(todays, S.gapsById(entries))),
  ];
}

/* ---------- History ---------- */

function monthGrid(now) {
  const first = new Date(month ?? now);
  first.setHours(0, 0, 0, 0);
  first.setDate(1);
  const start = first.getTime();
  const length = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  const days = Array.from({ length }, (_, i) => S.addDays(start, i));
  const counts = days.map((d) => S.ofType(S.onDay(state.entries, d), 'pouch').length);
  const most = Math.max(...counts, 1);
  const move = (by) => () => { month = new Date(first.getFullYear(), first.getMonth() + by, 1).getTime(); render(); };
  const isThisMonth = S.addDays(start, length) > now;

  return h('div', {},
    h('div', { class: 'month-nav' },
      h('button', { id: 'prev-month', 'aria-label': 'Previous month', onclick: move(-1) }, '‹'),
      h('h2', {}, monthText(start)),
      h('button', { id: 'next-month', 'aria-label': 'Next month', disabled: isThisMonth, onclick: move(1) }, '›')),
    h('div', { class: 'month' },
      Array.from({ length: 7 }, (_, i) => h('span', { 'aria-hidden': 'true' }, weekdayText(new Date(2026, 1, 1 + i)))),
      days.map((d, i) => h('button', {
        id: `day-${i + 1}`,
        style: i === 0 ? { 'grid-column-start': first.getDay() + 1 } : null,
        'data-shade': counts[i] ? Math.ceil((counts[i] / most) * 5) : null,
        'aria-label': `${dayText(d)}, ${S.plural(counts[i], 'pouch')}`,
        'aria-pressed': String(pickedDay === d),
        disabled: d > now,
        onclick: () => { pickedDay = pickedDay === d ? null : d; render(); },
      }, i + 1))),
    h('div', { class: 'scale', 'aria-hidden': 'true' }, 'Fewer', [1, 2, 3, 4, 5].map((n) => h('i', { style: { background: `var(--shade-${n})` } })), 'More'));
}

function historyView(now) {
  const gaps = S.gapsById(state.entries);
  const groups = new Map();
  for (const e of [...state.entries].sort((a, b) => b.at - a.at)) {
    const day = S.startOfDay(e.at);
    if (!groups.has(day)) groups.set(day, []);
    groups.get(day).push(e);
  }
  const days = pickedDay != null ? [pickedDay] : [...groups.keys()].slice(0, daysShown);

  return [
    h('div', { class: 'top' }, h('h1', {}, 'History')),
    monthGrid(now),
    pickedDay != null && h('button', { class: 'link', id: 'all-days', onclick: () => { pickedDay = null; render(); } }, 'Show all days'),
    !groups.size && h('p', { class: 'quiet day' }, 'Pouches you log show up here, day by day.'),
    days.map((day) => {
      const items = groups.get(day) ?? [];
      return h('section', { class: 'day' },
        h('header', {}, h('h2', {}, relativeDay(day)), h('span', { class: 'quiet' }, S.plural(S.ofType(items, 'pouch').length, 'pouch'))),
        items.length ? entryList(items, gaps) : h('p', { class: 'quiet' }, 'Nothing logged this day.'));
    }),
    pickedDay == null && groups.size > daysShown && h('button', { class: 'btn full day', id: 'more-days', onclick: () => { daysShown += 30; render(); } }, 'Show earlier days'),
  ];
}

/* ---------- Stats ---------- */

// Bars you can tap, hover or arrow through; the line above shows the value.
function barChart({ title, note, data, limit }) {
  // One above the limit leaves room for its label.
  const ticks = S.axisTicks(Math.max(...data.map((d) => d.value), limit != null ? limit + 1 : 0));
  const top = ticks.at(-1);
  const value = h('p', { class: 'value', 'aria-live': 'polite' }, note);
  const show = (i) => {
    bars.forEach((b, n) => { b.setAttribute('aria-current', String(n === i)); b.tabIndex = n === i ? 0 : -1; });
    value.textContent = `${data[i].name}: ${data[i].text}`;
  };
  const bars = data.map((d, i) => h('button', {
    'aria-label': `${d.name}: ${d.text}`,
    tabindex: i === data.length - 1 ? 0 : -1,
    onclick: () => show(i),
    onfocus: () => show(i),
    onpointerenter: (e) => { if (e.pointerType === 'mouse') show(i); },
    onkeydown: (e) => {
      const to = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: data.length - 1 }[e.key];
      if (bars[to]) { e.preventDefault(); bars[to].focus(); }
    },
  }, h('i', { style: { height: `${(d.value / top) * 100}%` } })));

  return h('div', { class: 'chart' },
    h('h2', {}, title),
    value,
    h('div', { class: 'plot' },
      ticks.map((t) => h('div', { class: 'grid', style: { bottom: `${(t / top) * 100}%` } }, h('span', {}, t))),
      h('div', { class: 'bars', role: 'group', 'aria-label': title }, bars),
      limit != null && h('div', { class: 'limit', style: { bottom: `${(limit / top) * 100}%` } }, h('span', {}, `Today's limit ${limit}`))),
    h('div', { class: data.length > 7 && data.at(-1).label ? 'labels end' : 'labels', 'aria-hidden': 'true' }, data.map((d) => h('span', {}, d.label ?? ''))),
    h('details', {},
      h('summary', {}, 'Show as a table'),
      h('table', {}, h('tbody', {}, data.map((d) => h('tr', {}, h('th', { scope: 'row' }, d.name), h('td', {}, d.text)))))));
}

function statsView(now) {
  const { entries, settings } = state;
  if (!S.ofType(entries, 'pouch').length) {
    return [h('div', { class: 'top' }, h('h1', {}, 'Stats')), h('p', { class: 'quiet' }, 'Log a few pouches and your patterns show up here: how many a day, how far apart, and what time you reach for one.')];
  }
  const sum = S.summary(entries, settings, range, now);
  const pouches = (n) => S.plural(n, 'pouch');
  const perDay = range === 84
    ? {
      title: 'Pouches per week',
      data: S.weeklySeries(entries, 12, now).map((w, i) => ({ name: `${shortDay(w.from)} to ${shortDay(w.to)}`, label: i % 4 === 3 ? shortDay(w.to) : '', value: w.pouches, text: pouches(w.pouches) })),
    }
    : {
      title: 'Pouches per day',
      limit: S.limitOn(settings, now),
      data: S.dailySeries(entries, range, now).map((d, i) => ({
        name: chartDay(d.day),
        label: range === 7 ? weekdayText(d.day) : (range - 1 - i) % 7 === 0 ? shortDay(d.day) : '',
        value: d.pouches,
        text: pouches(d.pouches),
      })),
    };
  const row = (label, value, hint) => h('div', {}, h('dt', {}, label, hint && h('small', {}, hint)), h('dd', {}, value));

  return [
    h('div', { class: 'top' }, h('h1', {}, 'Stats')),
    choices('range', 'Show', [[7, '7 days'], [30, '30 days'], [84, '12 weeks']], range, { even: true, onchange: (e) => { range = Number(e.target.value); render(); view.querySelector(`[name=range][value="${range}"]`).focus(); } }),
    barChart({ ...perDay, note: `${pouches(sum.pouches)} in total. Tap a bar for its count.` }),
    h('section', {}, h('dl', { class: 'rows' },
      row('Average per day', sum.perDay == null ? '–' : oneDecimal(sum.perDay), sum.perDay == null ? 'Ready after your first full day' : `Over ${S.plural(sum.fullDays, 'day')}, not counting today`),
      row('Usual gap between pouches', sum.usualGap == null ? '–' : S.shortGap(sum.usualGap)),
      row('Urges resisted', sum.urges),
      row('Nicotine in those pouches', `${oneDecimal(sum.mg)} mg`, 'Label strength added up, not what you absorbed'),
      sum.spent != null && row('Spent', money(sum.spent)),
      sum.saved != null && row(sum.saved >= 0 ? 'Saved' : 'Spent above your old usual', money(Math.abs(sum.saved)), `Compared with ${oneDecimal(settings.baseline)} a day`)),
    (sum.spent == null || settings.baseline == null) && h('p', { class: 'quiet', style: { 'margin-top': '10px' } }, 'To see money spent and saved, add your can price and your old daily usual in ', h('a', { href: '#settings', style: { color: 'inherit' } }, 'Settings'), '.')),
    barChart({
      title: 'Time of day',
      note: 'When you reach for one, over the same period.',
      data: S.byHour(sum.entries).map((n, hour) => ({ name: `${hourText(hour)} to ${hourText((hour + 1) % 24)}`, label: hour % 6 === 0 ? hourText(hour) : '', value: n, text: pouches(n) })),
    }),
  ];
}

/* ---------- Settings ---------- */

function settingsView() {
  const s = state.settings;
  const numberField = (key, label, { hint, mode = 'numeric', save = (n) => ({ [key]: n }), after } = {}) => {
    const input = h('input', { type: 'text', inputmode: mode, id: `set-${key}`, value: s[key] ?? '', autocomplete: 'off' });
    input.addEventListener('change', () => {
      const n = readNumber(input);
      const cleaned = store.cleanSettings({ [key]: n })[key];
      if (n !== null && (cleaned === null || Math.abs(cleaned - n) > 0.5)) toast('That number does not look right, so it was not changed.');
      else setSettings(save(n));
      input.value = state.settings[key] ?? '';
      after?.();
    });
    return field(label, input, hint);
  };

  // Changing the limit or the schedule starts the countdown to the next step again.
  const limitField = numberField('dailyLimit', 'Daily limit', {
    hint: 'Leave empty to just track.',
    save: (n) => ({ dailyLimit: n, limitSetAt: Date.now() }),
    after: () => syncTaper(),
  });
  const taper = h('select', {
    id: 'set-taperDays',
    onchange: () => {
      setSettings({ taperDays: taper.value || null, dailyLimit: S.limitOn(state.settings, Date.now()), limitSetAt: Date.now() });
      limitField.querySelector('input').value = state.settings.dailyLimit;
      syncTaper();
    },
  }, [['', 'Never'], ['3', 'Every 3 days'], ['7', 'Every week'], ['14', 'Every 2 weeks'], ['30', 'Every 30 days']].map(([v, t]) => h('option', { value: v }, t)));
  const taperNote = h('small');
  const taperField = field('Lower it by one', [taper, taperNote]);
  const syncTaper = () => {
    const now = state.settings;
    const limit = S.limitOn(now, Date.now());
    taperField.hidden = now.dailyLimit == null;
    taper.value = now.taperDays ?? '';
    taperNote.textContent = now.taperDays ? `Started at ${now.dailyLimit} on ${shortDay(now.limitSetAt)}. Today's limit is ${limit}.` : '';
  };
  syncTaper();

  const file = h('input', { type: 'file', accept: 'application/json,.json', hidden: true, onchange: restore });

  return [
    h('div', { class: 'top' }, h('h1', {}, 'Settings')),
    h('section', {}, h('h2', {}, 'Your usual pouch'),
      h('p', { class: 'quiet', style: { 'margin-bottom': '14px' } }, 'What the Log a pouch button records.'),
      h('div', { class: 'form' }, brandPicker(s.brand, (brand) => setSettings({ brand })), numberField('mg', 'Strength in mg', { mode: 'decimal' }))),
    h('section', {}, h('h2', {}, 'Cutting down'),
      h('div', { class: 'form' },
        limitField,
        taperField)),
    h('section', {}, h('h2', {}, 'Money'),
      h('div', { class: 'form' },
        h('div', { class: 'two' },
          numberField('canPrice', 'Price of a can', { mode: 'decimal' }),
          field('Currency', h('select', { id: 'set-currency', value: s.currency, onchange: (e) => setSettings({ currency: e.target.value }) }, [...new Set([...CURRENCIES, s.currency])].map((c) => h('option', { value: c }, c))))),
        h('div', { class: 'two' },
          numberField('pouchesPerCan', 'Pouches in a can'),
          numberField('baseline', 'Old daily usual', { mode: 'decimal', hint: 'Pouches a day before you started tracking.' })))),
    h('section', {}, h('h2', {}, 'Save to GitHub'), syncPanel()),
    h('section', {}, h('h2', {}, 'Your data'),
      h('p', { class: 'quiet', style: { 'margin-bottom': '14px' } }, syncConfig
        ? 'Logs are kept on this device and in your GitHub repo. You can also save them to a file.'
        : 'Logs are kept only on this device. If it is lost, they are gone, so save a backup now and then.'),
      h('div', { class: 'actions' },
        h('button', { class: 'btn', id: 'backup', onclick: backup }, 'Save a backup'),
        h('button', { class: 'btn', id: 'restore', onclick: () => file.click() }, 'Restore a backup'), file,
        h('button', { class: 'btn danger', id: 'wipe', onclick: wipeSheet }, 'Delete everything'))),
    h('section', {}, h('h2', {}, 'Want to quit?'),
      h('p', { class: 'quiet' }, 'In the US, 1-800-QUIT-NOW connects you to free coaching from your state.'),
      h('a', { class: 'link', href: 'tel:18007848669', style: { display: 'inline-block', color: 'inherit' } }, 'Call 1-800-784-8669')),
  ];
}

async function backup() {
  const d = new Date();
  const name = `pouch-tracker-${toInput(d.getTime()).slice(0, 10)}.json`;
  const file = new File([JSON.stringify(state, null, 2)], name, { type: 'application/json' });
  // Home Screen apps on iPhone save files through the share sheet.
  if (isPhoneSafari && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); } catch (e) { if (e.name !== 'AbortError') toast('The backup could not be saved.'); }
    return;
  }
  const url = URL.createObjectURL(file);
  h('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function restore(event) {
  const [file] = event.target.files;
  if (!file) return;
  let incoming;
  try {
    incoming = store.parse(await file.text());
  } catch {
    toast('That file is not a Pouch Tracker backup.');
    return;
  }
  const { settings } = state;
  const had = new Set(state.entries.map((e) => e.id));
  const next = store.restoreBackup(state, incoming);
  const added = new Set(next.entries.map((e) => e.id).filter((id) => !had.has(id)));
  unreadable = false;
  if (commit(next)) {
    toast(`Restored ${added.size} ${added.size === 1 ? 'entry' : 'entries'}`, () => commit({ ...withEntries(state.entries.filter((e) => !added.has(e.id))), settings }));
  }
}

function wipeSheet() {
  sheet('Delete everything?', (close) => h('div', { class: 'form' },
    h('p', {}, `This removes ${state.entries.length} logged ${state.entries.length === 1 ? 'entry' : 'entries'} and all settings from this device. It cannot be undone.`),
    syncConfig && h('p', {}, `It also stops saving to GitHub. The locked copy in ${syncConfig.repo} stays there until you delete the logs branch on GitHub.`),
    h('div', { class: 'actions' },
      h('button', { class: 'btn', onclick: close }, 'Keep my data'),
      h('button', { class: 'btn danger', onclick: () => {
        close();
        syncConfig = null;
        startSync(); // stops any save under way, so it cannot put logs back
        store.clear();
        state = store.emptyState();
        unreadable = false;
        pickedDay = month = null;
        render();
        toast('Everything was deleted');
      } }, 'Delete everything'))));
}

/* ---------- Drawing and the clock ---------- */

const VIEWS = { today: todayView, history: historyView, stats: statsView, settings: settingsView };
const currentTab = () => (Object.hasOwn(VIEWS, location.hash.slice(1)) ? location.hash.slice(1) : 'today');

function render() {
  const tab = currentTab();
  const focused = view.contains(document.activeElement) ? document.activeElement.id : null;
  renderedDay = S.startOfDay(Date.now());
  view.replaceChildren(...VIEWS[tab](Date.now()).flat(Infinity).filter(Boolean));
  if (focused) document.getElementById(focused)?.focus({ preventScroll: true });
  for (const a of document.querySelectorAll('nav a')) {
    if (a.hash === `#${tab}`) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  loop();
}

// Wakes just after each whole second since the last pouch, so the clock is never a second behind.
let timer;
function loop() {
  clearTimeout(timer);
  const now = Date.now();
  const last = S.lastPouch(state.entries, now);
  timer = setTimeout(loop, last ? 1010 - ((now - last.at) % 1000) : 1000);
  tick();
}

// Redrawing between a press and its release would lose the tap.
let pressing = false;
addEventListener('pointerdown', () => { pressing = true; });
for (const type of ['pointerup', 'pointercancel']) addEventListener(type, () => setTimeout(() => { pressing = false; }));

let drawnMinute = null;
function tick() {
  const now = Date.now();
  if (S.startOfDay(now) !== renderedDay && currentTab() !== 'settings') return render();
  const clock = document.getElementById('clock');
  if (!clock) return;
  const last = S.lastPouch(state.entries, now);
  const { days, time } = S.clock(now - last.at);
  clock.textContent = time;
  document.getElementById('days').textContent = days ? S.plural(days, 'day') : '';
  // The arc, milestone and longest gap only move by the minute.
  if (pressing) return;
  const minute = Math.floor((now - last.at) / S.MINUTE);
  if (drawnMinute !== null && drawnMinute !== minute) { drawnMinute = minute; render(); }
  drawnMinute = minute;
}

addEventListener('hashchange', () => { render(); scrollTo(0, 0); view.focus({ preventScroll: true }); });
addEventListener('storage', (e) => { if (store.isOurKey(e.key)) {
  ({ state, unreadable } = store.load());
  const config = store.loadSync();
  const changed = config?.repo !== syncConfig?.repo || config?.token !== syncConfig?.token || config?.lock.key !== syncConfig?.lock.key;
  syncConfig = config;
  if (changed) startSync();
  render();
} });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (currentTab() !== 'settings') render();
  sync?.run({ look: true });
});
addEventListener('online', () => sync?.run({ look: true }));
render();
startSync();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
