'use strict';

const crypto = require('node:crypto');
const { CFG, bad, configured, log } = require('./config');
const { seerr } = require('./seerr');
const { seerrLogin, userName } = require('./setup');
const { getViewer, keyOwner } = require('./viewers');
const { connectionOf, current, endSession, pruneSessions, saveSessions, sessionOf, startSession } = require('./sessions');

const isAdmin = (u) => (Number(u.permissions) & 2) === 2;
// Seerr's own page offers the profile choice for Advanced requests (8192), Manage
// requests (16) or Admin (2), but its API doesn't check it on a new request.
const canPickProfile = (who) => who.admin || (who.perms & (2 | 16 | 8192)) !== 0;
const permsOf = (u) => Number(u.permissions) || 0;
const publicUser = (s) => ({ id: s.uid, name: s.name, admin: s.admin });
const signinRequired = (message) => Object.assign(new Error(message), { status: 401, signin: true });

// Removed or demoted in Seerr: noticed within the hour. Seerr down: the session stays as it is.
// 'ok' (read again), 'down' (Seerr didn't answer), 'gone' (no longer in Seerr: signed out) or
// 'moved' (the connection changed meanwhile: left alone, its uid may mean someone else now).
const RECHECK_MS = 3600e3;
async function recheck(s) {
  s.checked = Date.now();
  if (!current(s)) return 'moved';
  let u;
  try {
    u = await seerr('GET', `/user/${s.uid}`);
  } catch (e) {
    if (!current(s)) return 'moved';
    if (e.status !== 404) return 'down';
    await pruneSessions((x) => x.uid !== s.uid);
    log(`signed out user ${s.uid}: no longer in Seerr`);
    return 'gone';
  }
  if (!current(s)) return 'moved';
  if (u?.id !== s.uid) return 'down'; // not a user: Seerr, or a proxy, answered something else
  s.name = userName(u);
  s.admin = s.via === 'apikey' || isAdmin(u);
  s.perms = permsOf(u);
  await saveSessions();
  return 'ok';
}

function whoIs(req) {
  const s = sessionOf(req);
  if (s && Date.now() - s.checked > RECHECK_MS) recheck(s).catch((e) => log('could not re-check a session:', e.message));
  return s;
}

async function seerrAccount(b) {
  const { cookie, user, name } = await seerrLogin(CFG.seerrUrl, b);
  return { uid: user.id, name, admin: isAdmin(user), perms: permsOf(user), via: 'seerr', seerrCookie: cookie };
}

// Whoever holds the API key: the key's owner, or SEERR_USER_ID when set, since
// requests made with the key go out in that name.
async function keyHolder(apiKey) {
  const typed = Buffer.from(String(apiKey || ''));
  const key = Buffer.from(CFG.apiKey);
  if (typed.length !== key.length || !crypto.timingSafeEqual(typed, key)) throw bad("That isn't the API key Teaserr uses");
  const owner = await keyOwner();
  const uid = CFG.userId ?? owner;
  const u = await seerr('GET', `/user/${uid}`);
  if (!Number.isInteger(u?.id)) throw Object.assign(new Error(`Seerr didn't say who user ${uid} is`), { status: 502 });
  return { uid, name: userName(u), admin: true, perms: 2, via: 'apikey', seerrCookie: null };
}

// info: from a sign-in. Returns the Set-Cookie header and who that is.
async function startFor(req, info) {
  await keyOwner().catch(() => {}); // so the shared history from before can go to its owner
  getViewer(info.uid, info.name);
  log(`${info.name} signed in (${info.via})`);
  return { cookie: await startSession(req, info), user: publicUser(info) };
}

async function signInPerson(req, b) {
  if (!configured()) throw bad('Teaserr is not connected to Seerr yet');
  const via = b.method === 'apikey' ? 'apikey' : 'seerr';
  const conn = connectionOf(via); // what this sign-in is checked against
  return startFor(req, { ...(via === 'apikey' ? await keyHolder(b.apiKey) : await seerrAccount(b)), conn });
}

async function signOut(req) {
  const { session, cookie } = await endSession(req);
  if (session?.seerrCookie && current(session)) seerr('POST', '/auth/logout', { cookie: session.seerrCookie }).catch(() => {});
  return { cookie };
}

// Seerr calls made as this person: their Seerr session, so Seerr applies their
// permissions, quotas and approval. A 403 is either that, or a session Seerr
// let expire: ask Seerr who it is to tell them apart.
// The connection changed while the request waited (a new Seerr, key or SEERR_USER_ID): its session
// is the old one's, so neither its cookie nor the new key goes out for it.
function seerrAs(who) {
  const stillCurrent = () => {
    if (!current(who)) throw signinRequired('Teaserr was moved to another Seerr: sign in again');
  };
  if (who.via !== 'seerr') {
    return async (...a) => {
      stillCurrent();
      return seerr(...a);
    };
  }
  return async (method, p, opts = {}) => {
    stillCurrent();
    try {
      return await seerr(method, p, { ...opts, cookie: who.seerrCookie });
    } catch (e) {
      if (e.status !== 403 && e.status !== 401) throw e;
      stillCurrent();
      const alive = await seerr('GET', '/auth/me', { cookie: who.seerrCookie }).then(() => true, (x) => x.status !== 403 && x.status !== 401);
      if (alive) throw e;
      await pruneSessions((x) => x !== who);
      throw signinRequired('Your Seerr sign-in has expired: sign in again');
    }
  };
}

module.exports = { isAdmin, permsOf, canPickProfile, recheck, whoIs, signInPerson, signOut, startFor, keyHolder, seerrAs, publicUser, signinRequired };
