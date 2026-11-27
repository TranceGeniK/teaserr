'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { CFG, CONFIG_DIR, configured, log, writeJsonFile } = require('./config');

// Teaserr sign-ins, one per browser. The file holds each person's Seerr
// session cookie, so it is written 0600 and keyed by a hash of our own token:
// reading it doesn't give anyone a Teaserr session.
// via: 'seerr' (signed in with a Seerr account, requests use their Seerr
// session) or 'apikey' (the API key's owner, requests use the key).
const SESSIONS_FILE = path.join(CONFIG_DIR, 'sessions.json');
const COOKIE = 'teaserr';
const LIFETIME = 365 * 86400e3;
const sessions = new Map(); // sha256(token) -> { uid, name, admin, perms, via, seerrCookie, created, checked }

const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');

// Which connection a session belongs to: the Seerr (its people are other
// people on another one), and for API-key sign-ins the key and who it stands
// for (SEERR_USER_ID). However these change (Settings, or environment
// variables and a restart), the sessions of the old connection stop working.
const connectionOf = (via) => hash(`${CFG.seerrUrl}|${via === 'apikey' ? `${CFG.apiKey}|${CFG.userId ?? ''}` : ''}`);
const current = (s) => s.conn === connectionOf(s.via);

// Read at a start that isn't configured (settings.json unreadable, an API key but no URL):
// they stay on disk and come back with the settings save that connects, or at a start
// with the environment fixed. A configured start drops another connection's.
const parked = new Map();

function loadSessions() {
  try {
    const saved = Object.entries(JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8')));
    // Without perms: from before they were kept, with the old cookie name no browser sends any more.
    // Another connection's, with this one working: changed on purpose (environment variables), gone.
    const valid = (s) => s && Number.isInteger(s.uid) && Number.isInteger(s.perms) && Date.now() - s.created < LIFETIME;
    for (const [k, s] of saved) {
      if (!valid(s)) continue;
      if (current(s)) sessions.set(k, s);
      else if (!configured()) parked.set(k, s);
    }
    const dropped = saved.length - sessions.size - parked.size;
    if (dropped) {
      log(`${dropped} saved sign-in(s) dropped: expired, from an older version, or of another Seerr connection`);
      saveSessions(); // their Seerr cookies leave the file
    }
  } catch (e) {
    if (e.code !== 'ENOENT') log('could not read sessions, everyone signs in again:', e.message);
  }
}

// What's in memory is what counts: a failed write is logged, and the next save tries again.
let saving = Promise.resolve();
const saveSessions = () => (saving = saving.then(() => writeJsonFile(SESSIONS_FILE, Object.fromEntries([...parked, ...sessions])))
  .catch((e) => log('could not save sessions:', e.message)));

function readCookie(req) {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{20,})`).exec(req.headers.cookie || '');
  return m ? m[1] : null;
}

function sessionOf(req) {
  const token = readCookie(req);
  const s = token && sessions.get(hash(token));
  if (!s || Date.now() - s.created > LIFETIME || !current(s)) return null; // another connection's: never used with this one
  return s;
}

// Behind a TLS proxy the cookie is marked Secure; plain http on the LAN works too.
function cookieHeader(req, token, maxAge) {
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted ? '; Secure' : '';
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

async function startSession(req, info) {
  // This browser's previous sign-in, and expired ones, go: they'd stay in the file for a year.
  const old = readCookie(req);
  if (old) for (const m of [sessions, parked]) m.delete(hash(old));
  for (const m of [sessions, parked]) for (const [k, s] of m) if (Date.now() - s.created > LIFETIME) m.delete(k);
  const token = crypto.randomBytes(32).toString('base64url');
  // conn from info: taken before the sign-in waited on Seerr, so one overlapping a connection change starts out stale.
  sessions.set(hash(token), { ...info, conn: info.conn ?? connectionOf(info.via), created: Date.now(), checked: Date.now() });
  await saveSessions();
  return cookieHeader(req, token, LIFETIME / 1000);
}

async function endSession(req) {
  const token = readCookie(req);
  const s = token && sessions.get(hash(token));
  if (token && [sessions, parked].map((m) => m.delete(hash(token))).some(Boolean)) await saveSessions();
  return { session: s || null, cookie: cookieHeader(req, '', 0) };
}

// keep(s): false drops it (another Seerr, a rotated key, a deleted user).
// The parked ones too: a person deleted in Seerr doesn't come back with them.
async function pruneSessions(keep) {
  let n = 0;
  let parkedGone = 0;
  for (const [m, count] of [[sessions, () => { n += 1; }], [parked, () => { parkedGone += 1; }]]) {
    for (const [k, s] of m) {
      if (keep(s)) continue;
      m.delete(k);
      count();
    }
  }
  if (n || parkedGone) await saveSessions();
  return n;
}

const allSessions = () => [...sessions.values()];
// After a settings save: the parked sessions that match it come back, the others go,
// and so do the sessions of the old connection.
async function pruneStale() {
  const back = [...parked].filter(([, s]) => current(s));
  const gone = parked.size - back.length;
  parked.clear();
  for (const [k, s] of back) sessions.set(k, s);
  const n = await pruneSessions(current);
  if (gone && !n) await saveSessions();
  return n;
}

module.exports = { connectionOf, current, loadSessions, saveSessions, sessionOf, startSession, endSession, pruneSessions, pruneStale, allSessions };
