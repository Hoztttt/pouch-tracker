// Keeps a locked copy of the logs as one file in a GitHub repo.
// The phone's own copy comes first: logging never waits for the network.

import { fromBase64, lockText, makeLock, toBase64, unlockText } from './lock.js';
import { mergeCopies, parse, serialize } from './store.js';

const API = 'https://api.github.com';
const FILE = 'pouches.locked.json';
const BRANCH = 'logs'; // apart from the app's own files, so a save never rebuilds the website

// kind: offline, busy, key, permission, missing, password, conflict or unreadable
export class SyncError extends Error {
  constructor(kind) {
    super(kind);
    this.kind = kind;
  }
}

// Accepts owner/name or a pasted github.com address.
export function repoName(input) {
  const name = input.trim().replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '').replace(/(\.git)?\/*$/, '');
  return /^[\w-]+\/[\w.-]+$/.test(name) ? name : null;
}

export function gitHub({ repo, token, branch = BRANCH }, fetchFn = (...args) => fetch(...args)) {
  async function call(path, options = {}) {
    let res;
    let body;
    try {
      res = await fetchFn(`${API}/repos/${repo}${path}`, {
        ...options,
        signal: AbortSignal.timeout(30_000), // a dead connection must not block later saves
        cache: 'no-store', // GitHub lets browsers reuse answers for a minute, which would hide newer logs
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
      });
      body = await res.json();
    } catch {
      throw new SyncError('offline');
    }
    if (res.ok) return body;
    if (res.status === 401) throw new SyncError('key');
    if (res.status === 429 || res.headers.get('x-ratelimit-remaining') === '0' || res.headers.get('retry-after')) throw new SyncError('busy');
    if (res.status === 403) throw new SyncError('permission');
    if (res.status === 404) throw new SyncError('missing');
    if (res.status === 409 || res.status === 422) throw new SyncError('conflict');
    throw new SyncError('offline');
  }

  async function makeBranch() {
    const { default_branch: main } = await call('');
    const { object } = await call(`/git/ref/heads/${main}`);
    await call('/git/refs', { method: 'POST', body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: object.sha }) });
  }

  return {
    // Tells a missing repo apart from a repo with nothing saved in it.
    async open() {
      await call('');
    },

    async read() {
      let file;
      try {
        file = await call(`/contents/${FILE}?ref=${branch}`);
      } catch (e) {
        if (e.kind === 'missing') return { text: null }; // nothing saved yet
        throw e;
      }
      // GitHub leaves the content out above 1 MB; it has to be asked for by its id.
      const { content } = file.content ? file : await call(`/git/blobs/${file.sha}`);
      return { text: new TextDecoder().decode(fromBase64(content)), sha: file.sha };
    },

    async write(text, sha) {
      const body = JSON.stringify({ message: 'Save', content: toBase64(new TextEncoder().encode(text)), sha, branch });
      const put = () => call(`/contents/${FILE}`, { method: 'PUT', body });
      let result;
      try {
        result = await put();
      } catch (e) {
        if (e.kind !== 'missing') throw e;
        await makeBranch(); // the very first save
        result = await put();
      }
      return result.content.sha;
    },
  };
}

// Everything that passes through here is locked on the way out and unlocked on the way in.
export function locked(remote, lock) {
  return {
    open: remote.open,
    async read() {
      const file = await remote.read();
      if (file.text === null) return file;
      let text;
      try { text = await unlockText(lock, file.text); } catch { throw new SyncError('unreadable'); }
      if (text === null) throw new SyncError('password');
      return { text, sha: file.sha };
    },
    write: async (text, sha) => remote.write(await lockText(lock, text), sha),
  };
}

// Turns the password into the key for this repo. Only the key is kept, never the password.
export async function lockFor(remote, password) {
  await remote.open();
  const { text } = await remote.read();
  try {
    return await makeLock(password, text);
  } catch {
    throw new SyncError('unreadable');
  }
}

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export function createSync({ remote, getState, setState, onStatus, wait = pause }) {
  let opened = false;
  let stopped = false;
  let saved = { text: null }; // what GitHub had when we last looked
  let running = null;
  let again = false;
  let lookAgain = false;

  async function round(look) {
    if (!opened) {
      await remote.open();
      opened = look = true;
    }
    if (look) saved = await remote.read();

    for (let attempt = 0; !stopped; attempt++) {
      // Nothing waits between reading our logs and storing the result, so a pouch
      // logged in the meantime cannot be lost.
      const ours = getState();
      let theirs = null;
      if (saved.text !== null) {
        try { theirs = parse(saved.text); } catch { throw new SyncError('unreadable'); }
      }
      const merged = theirs ? mergeCopies(ours, theirs) : ours;
      const text = serialize(merged);
      if (text !== serialize(ours)) setState(merged);
      if (theirs && text === serialize(theirs)) return;
      try {
        saved = { text, sha: await remote.write(text, saved.sha) };
        return;
      } catch (e) {
        // Another device saved first. Take its version in and try again.
        if (e.kind !== 'conflict' || attempt === 5) throw e;
        await wait(300 * 2 ** attempt);
        saved = await remote.read();
      }
    }
  }

  async function loop() {
    const tell = (status) => { if (!stopped) onStatus(status); };
    tell({ kind: 'saving' });
    try {
      do {
        const look = lookAgain;
        again = lookAgain = false;
        await round(look);
      } while (again && !stopped);
      running = null;
      tell({ kind: 'saved' });
    } catch (e) {
      opened = false; // start from scratch next time
      running = null;
      tell({ kind: e.kind ?? 'unreadable' });
    }
  }

  return {
    // look: also fetch changes made on other devices
    run({ look = false } = {}) {
      if (stopped) return Promise.resolve();
      lookAgain ||= look;
      if (running) again = true;
      else running = loop();
      return running ?? Promise.resolve();
    },
    stop() { stopped = true; },
  };
}
