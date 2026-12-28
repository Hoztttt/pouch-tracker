// Behaves like the parts of GitHub's API the app uses, including the awkward ones.
import { createHash } from 'node:crypto';

export function fakeGitHub(options = {}) {
  let content = null;
  let branch = false; // the branch the logs go on
  const sha = () => createHash('sha1').update(content).digest('hex');
  const hub = {
    exists: true, offline: false, readOnly: false, limited: false, validKey: 'good-key',
    dropNextReply: false, duringWrite: null, writes: 0,
    text: () => content,
    set: (text) => { content = text; branch = true; },
    ...options,
  };

  // Returns [status, body, headers].
  hub.handle = async (method, path, authorization, body) => {
    if (authorization !== `Bearer ${hub.validKey}`) return [401, { message: 'Bad credentials' }];
    if (hub.limited) return [403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' }];
    if (!hub.exists) return [404, { message: 'Not Found' }];
    if (/^\/repos\/[^/]+\/[^/]+$/.test(path)) return [200, { default_branch: 'main' }];
    if (path.endsWith('/git/ref/heads/main')) return [200, { object: { sha: 'abc' } }];
    if (path.includes('/git/blobs/')) return [200, { content: Buffer.from(content).toString('base64') }];
    if (method === 'GET') {
      if (content === null) return [404, { message: 'This repository is empty.' }];
      const small = Buffer.byteLength(content) <= 1_000_000;
      const base64 = Buffer.from(content).toString('base64').replace(/.{60}/g, '$&\n');
      return [200, { sha: sha(), size: content.length, encoding: small ? 'base64' : 'none', content: small ? base64 : '' }];
    }
    if (hub.readOnly) return [403, { message: 'Resource not accessible by personal access token' }];
    const incoming = JSON.parse(body);
    if (path.endsWith('/git/refs')) {
      if (branch) return [422, { message: 'Reference already exists' }];
      branch = incoming.ref === 'refs/heads/logs';
      return [201, {}];
    }
    if (!branch) return [404, { message: `Branch ${incoming.branch} not found` }];
    hub.duringWrite?.();
    if (content !== null && !incoming.sha) return [422, { message: '"sha" wasn\'t supplied.' }];
    if (content !== null && incoming.sha !== sha()) return [409, { message: 'does not match' }];
    content = Buffer.from(incoming.content, 'base64').toString('utf8');
    hub.writes++;
    return [200, { content: { sha: sha() } }];
  };

  hub.fetch = async (url, { method = 'GET', headers, body } = {}) => {
    await new Promise(setImmediate);
    if (hub.offline) throw new TypeError('Failed to fetch');
    const [status, json, extra] = await hub.handle(method, new URL(url).pathname, headers.Authorization, body);
    if (hub.dropNextReply && method === 'PUT') { hub.dropNextReply = false; throw new TypeError('Failed to fetch'); }
    return new Response(JSON.stringify(json), { status, headers: extra });
  };
  return hub;
}
