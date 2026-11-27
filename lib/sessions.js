'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { CFG, CONFIG_DIR, log, writeJsonFile } = require('./config');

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

function loadSessions() {
  try {
    const saved = Object.entries(JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8')));
    // Without perms: from before they were kept, with the old cookie name no browser sends any more.
    const kept = saved.filter(([, s]) => s && Number.isInteger(s.uid) && Number.isInteger(s.perms) && Date.now() - s.created < LIFETIME);
    for (const [k, s] of kept) if (current(s)) sessions.set(k, s);
    // The dropped ones' Seerr cookies leave the file. Another connection's stay: the settings
    // may be wrong for this one start, and the next sign-in's save drops them anyway.
    if (kept.length < saved.length) writeJsonFile(SESSIONS_FILE, Object.fromEntries(kept)).catch((e) => log('could not save sessions:', e.message));
  } catch (e) {
    if (e.code !== 'ENOENT') log('could not read sessions, everyone signs in again:', e.message);
  }
}

let saving = Promise.resolve();
const saveSessions = () => (saving = saving.catch(() => {}).then(() => writeJsonFile(SESSIONS_FILE, Object.fromEntries(sessions))));

function readCookie(req) {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{20,})`).exec(req.headers.cookie || '');
  return m ? m[1] : null;
}

function sessionOf(req) {
  const token = readCookie(req);
  const s = token && sessions.get(hash(token));
  if (!s || Date.now() - s.created > LIFETIME) return null;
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
  if (old) sessions.delete(hash(old));
  for (const [k, s] of sessions) if (Date.now() - s.created > LIFETIME) sessions.delete(k);
  const token = crypto.randomBytes(32).toString('base64url');
  sessions.set(hash(token), { ...info, conn: connectionOf(info.via), created: Date.now(), checked: Date.now() });
  await saveSessions();
  return cookieHeader(req, token, LIFETIME / 1000);
}

async function endSession(req) {
  const token = readCookie(req);
  const s = token && sessions.get(hash(token));
  if (s) {
    sessions.delete(hash(token));
    await saveSessions();
  }
  return { session: s || null, cookie: cookieHeader(req, '', 0) };
}

// keep(s): false drops it (another Seerr, a rotated key, a deleted user).
async function pruneSessions(keep) {
  let n = 0;
  for (const [k, s] of sessions) {
    if (keep(s)) continue;
    sessions.delete(k);
    n += 1;
  }
  if (n) await saveSessions();
  return n;
}

const allSessions = () => [...sessions.values()];
// After the connection changed: drop the sessions of the old one.
const pruneStale = () => pruneSessions(current);

module.exports = { loadSessions, saveSessions, sessionOf, startSession, endSession, pruneSessions, pruneStale, allSessions };
