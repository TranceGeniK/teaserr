'use strict';

const fs = require('node:fs');
const { CFG, SETTINGS, bad, checkUrl, locked, log, trimUrl } = require('./config');
const { seerr } = require('./seerr');
const { saveSettings, testConnection } = require('./settings');

// Find Seerr on the network, then sign in the way Seerr's own login page does
// (Plex, Jellyfin/Emby or a local account). An admin's session can read the
// API key from Seerr's settings: Teaserr stores the key, keeps the session
// as that admin's sign-in, and never keeps the password or the Plex token.
// Pasting an API key still works too.

const MEDIA_SERVER = { 1: 'plex', 2: 'jellyfin', 3: 'emby' };

// Seerr's public info (no login needed): is it Seerr, and which logins are on?
async function seerrInfo(base) {
  const get = (p) => fetch(`${base}/api/v1${p}`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(2500) })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  const [pub, status] = await Promise.all([get('/settings/public'), get('/status')]);
  if (!pub || typeof pub !== 'object' || typeof pub.localLogin !== 'boolean') return null;
  // Overseerr predates the media server choice: it's always Plex.
  const server = pub.mediaServerType == null ? 'plex' : MEDIA_SERVER[pub.mediaServerType] || null;
  const serverLogin = pub.mediaServerLogin !== false;
  return {
    url: base,
    title: pub.applicationTitle || 'Seerr',
    version: status?.version || null,
    server,
    methods: {
      plex: server === 'plex' && serverLogin,
      jellyfin: (server === 'jellyfin' || server === 'emby') && serverLogin,
      local: pub.localLogin,
    },
  };
}

// The container's default gateway is usually the Docker host.
function gatewayIp() {
  try {
    for (const line of fs.readFileSync('/proc/net/route', 'utf8').trim().split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f[1] === '00000000' && f[2] !== '00000000') return [3, 2, 1, 0].map((i) => parseInt(f[2].substr(i * 2, 2), 16)).join('.');
    }
  } catch { /* not Linux */ }
  return null;
}

async function discover(hostHeader) {
  let host = null;
  try {
    host = new URL(`http://${hostHeader}`).hostname;
  } catch { /* no usable Host header */ }
  const gw = gatewayIp();
  const candidates = [...new Set([
    CFG.seerrUrl,
    host && `http://${host}:5055`, // same machine as Teaserr, as the browser sees it
    'http://seerr:5055', 'http://jellyseerr:5055', 'http://overseerr:5055', // container names on a shared Docker network
    gw && `http://${gw}:5055`,
    'http://localhost:5055',
  ].filter(Boolean))];
  const found = await Promise.all(candidates.map(seerrInfo));
  return found.filter(Boolean);
}

async function seerrSession(base, method, p, { body, cookie } = {}) {
  const res = await fetch(`${base}/api/v1${p}`, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch { /* not JSON */ }
  return { res, data };
}

// Seerr's own login endpoints, by sign-in method: [path, body, what's missing].
const LOGINS = {
  plex: (b) => ['/auth/plex', { authToken: String(b.authToken || '') }, !b.authToken && 'The Plex sign-in did not finish'],
  local: (b) => {
    const body = { email: String(b.email || '').trim(), password: String(b.password || '') };
    return ['/auth/local', body, (!body.email || !body.password) && 'Enter your email and password'];
  },
  jellyfin: (b) => {
    const body = { username: String(b.username || '').trim(), password: String(b.password || '') };
    return ['/auth/jellyfin', body, !body.username && 'Enter your username'];
  },
};

const userName = (u) => u.displayName || u.username || u.plexUsername || u.jellyfinUsername || u.email || 'this account';

// Sign in to Seerr the way its login page does: its session cookie and user.
async function seerrLogin(base, b) {
  const login = LOGINS[b.method];
  if (!login) throw bad('Unknown sign-in method');
  const [p, body, missing] = login(b);
  if (missing) throw bad(missing);
  let r;
  try {
    r = await seerrSession(base, 'POST', p, { body });
  } catch (e) {
    throw bad(`Can't reach Seerr at ${base} (${e.cause?.code || e.message})`);
  }
  if (!r.res.ok) {
    throw bad([401, 403].includes(r.res.status) ? 'Seerr rejected this sign-in' : r.data?.message || `Seerr sign-in failed (${r.res.status})`);
  }
  const cookie = r.res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  if (!cookie) throw bad('Seerr signed you in but opened no session');
  // The login reply isn't the whole user (a local login's has no permissions
  // and names the account by its email): ask who this session is.
  const me = await seerrSession(base, 'GET', '/auth/me', { cookie }).catch((e) => ({ res: { ok: false, status: e.cause?.code || e.message } }));
  if (!me.res.ok || !me.data?.id) {
    seerrSession(base, 'POST', '/auth/logout', { cookie }).catch(() => {});
    throw bad(`Seerr signed you in but couldn't say who you are (${me.res.status})`);
  }
  return { cookie, user: me.data, name: userName(me.data) };
}

// An admin's session reads the API key from Seerr's settings.
async function connect(base, { cookie, user, name }) {
  const main = await seerrSession(base, 'GET', '/settings/main', { cookie });
  if (!main.res.ok || !main.data?.apiKey) {
    throw bad(`Signed in as ${name}, but only a Seerr admin can connect Teaserr. Sign in with an admin account, or use an API key.`);
  }
  const next = { seerrUrl: base, apiKey: main.data.apiKey };
  // Request in the signed-in admin's name when it isn't the API key's owner.
  const owner = await testConnection(base, next.apiKey);
  if (!locked.has('userId') && user.id) next.userId = user.id === owner.userId ? null : user.id;
  // Found through a container name: the browser can't open that, use Seerr's own address for links.
  const host = new URL(base).hostname;
  if (!host.includes('.') && host !== 'localhost' && main.data.applicationUrl && !CFG.seerrPublicUrl && !locked.has('seerrPublicUrl')) {
    try {
      next.seerrPublicUrl = SETTINGS.seerrPublicUrl[2](main.data.applicationUrl);
    } catch { /* Seerr's Application URL isn't usable: links keep the internal address */ }
  }
  return saveSettings(next);
}

// Connects Teaserr; the admin's Seerr session becomes their Teaserr sign-in.
async function signIn(b) {
  if (locked.has('apiKey')) throw bad('The Seerr API key is set by an environment variable');
  const base = locked.has('seerrUrl') ? CFG.seerrUrl : checkUrl(trimUrl(b.seerrUrl), 'Seerr URL', true);
  const login = await seerrLogin(base, b);
  try {
    const out = await connect(base, login);
    log(`connected to Seerr at ${base} by signing in (${b.method}) as ${login.name}`);
    return { settings: { ...out, signedInAs: login.name }, login };
  } catch (e) {
    seerrSession(base, 'POST', '/auth/logout', { cookie: login.cookie }).catch(() => {});
    throw e;
  }
}

async function seerrUsers() {
  try {
    const r = await seerr('GET', '/user', { query: { take: 200, sort: 'displayname' } });
    return (r.results || []).map((u) => ({ id: u.id, name: u.displayName || u.username || u.email || `user ${u.id}` }));
  } catch {
    return []; // needs an API key allowed to list users
  }
}

module.exports = { userName, seerrLogin, seerrInfo, discover, signIn, seerrUsers };
