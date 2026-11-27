'use strict';

const { CFG, log } = require('./config');
const { SeerrError, profiles, seerr } = require('./seerr');
const { WANTED_STATUS } = require('./sources');
const { saveState } = require('./state');
const { canPickProfile, recheck, seerrAs, signinRequired } = require('./auth');
const { generation } = require('./feed');

// Was the title already in Radarr/Sonarr (Seerr not synced yet, or files
// still there after "deleted")? Then undo must leave it alone. Fresh read,
// not the 6 h details cache. Can't tell: be careful, say yes.
async function alreadyThere(mediaType, tmdbId) {
  try {
    const mi = (await seerr('GET', `/${mediaType}/${tmdbId}`)).mediaInfo;
    // Pending/processing too: someone else's request, which deleting the media would take with it.
    // Same for any earlier request (declined, or from before a deletion): the media row holds it.
    return Boolean(mi && (mi.externalServiceId != null || mi.externalServiceSlug || !WANTED_STATUS.has(mi.status)
      || (Array.isArray(mi.requests) && mi.requests.length > 0)));
  } catch (e) {
    log(`could not check ${mediaType}:${tmdbId} before requesting:`, e.message);
    return true;
  }
}

// With the API key, requests go out in SEERR_USER_ID's name when set. With a
// person's own Seerr session they are that person: no userId (it needs Seerr's
// user management permission, and would request in someone else's name).
async function requestBody(who, { mediaType, tmdbId, profileId }) {
  const body = { mediaType, mediaId: tmdbId };
  if (mediaType === 'tv') body.seasons = 'all';
  if (who.via !== 'seerr' && CFG.userId) body.userId = CFG.userId;
  if (profileId == null) return { body };
  // Only send a profile that differs from the default.
  const p = (await profiles())[mediaType];
  const prof = p?.profiles.find((x) => x.id === Number(profileId));
  if (!prof) throw new SeerrError(400, 'unknown quality profile');
  if (prof.id === p.defaultProfileId) return { body };
  // The permission may have been taken away since sign-in: only Seerr's answer of now counts.
  if (who.via === 'seerr') {
    const now = await recheck(who);
    if (now === 'gone') throw signinRequired('Your Seerr account is gone: sign in again');
    if (now === 'moved') throw signinRequired("Teaserr's connection to Seerr changed: sign in again");
    if (now === 'down') throw new SeerrError(503, "Couldn't check your permissions with Seerr: try again");
  }
  if (!canPickProfile(who)) throw new SeerrError(403, "Picking a quality profile needs Seerr's Advanced requests permission");
  return { body: { ...body, serverId: p.serverId, profileId: prof.id }, profileName: prof.name };
}

async function add(v, who, { mediaType, tmdbId, title, profileId }) {
  const key = `${mediaType}:${tmdbId}`;
  const preexisting = await alreadyThere(mediaType, tmdbId);
  const { body, profileName } = await requestBody(who, { mediaType, tmdbId, profileId });
  const req = await seerrAs(who)('POST', '/request', { body });
  // 202 and no request: every season was already requested or available.
  if (!req?.id) throw new SeerrError(409, req?.message || 'Seerr made no request');
  v.decisions[key] = { action: 'add', at: Date.now(), title, requestId: req?.id, mediaId: req?.media?.id, ownsMedia: !preexisting };
  for (const src of v.recSources) src.addSeed({ mediaType, id: tmdbId, title });
  log(`${who.name} requested ${key} ${title || ''} (request ${req?.id}${profileName ? `, profile ${profileName}` : ''})`);
}

// Kept in the history and the logs: one line of text, short.
function cleanTitle(t) {
  if (t != null && typeof t !== 'string') throw new SeerrError(400, 'bad title');
  return (t || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300);
}

// who: the signed-in person (their session), v: their feeds and history.
async function act(v, who, a) {
  const { mediaType, tmdbId, action } = a;
  const title = cleanTitle(a.title);
  const key = `${mediaType}:${tmdbId}`;
  if (!['movie', 'tv'].includes(mediaType) || !Number.isInteger(tmdbId)) throw new SeerrError(400, 'bad media');
  if (!['add', 'skip', 'later', 'unplayable', 'seen'].includes(action)) throw new SeerrError(400, 'unknown action');
  // Watched without a decision: stays reserved for a while, so another section
  // doesn't hand the same trailer out again right away, and may come back in a
  // later session. Its hand-out record stays too: takeReady() checks it, not
  // served, for the other sections' ready pools.
  // A decision keeps the hand-out record as well: decided titles are filtered
  // out anyway, and an undo needs it to put the title back if the page then
  // releases it unseen.
  if (action === 'seen') {
    v.served.set(key, Date.now());
    const h = v.handedOut.get(key);
    if (h) h.at = Date.now();
    return { ok: true };
  }
  v.served.delete(key);
  if (action === 'add') await add(v, who, { ...a, title });
  else v.decisions[key] = { action, at: Date.now(), title };
  saveState();
  return { ok: true };
}

const UNDO_ADD_MS = 10 * 60 * 1000;

// Others may have requested the same title since (or its 4K version): their
// requests hang on the same media, so then only this request goes.
async function othersRequested(mediaType, tmdbId, requestId) {
  const mi = (await seerr('GET', `/${mediaType}/${tmdbId}`)).mediaInfo;
  return (mi?.requests || []).some((r) => r.id !== requestId);
}

// Seerr auto-approves admin requests and hands them to Radarr/Sonarr right
// away, so deleting the request alone would leave the title there.
async function undoAdd(mediaType, tmdbId, d) {
  const gone = (e) => {
    if (e.status !== 404) throw e; // already gone in Seerr: nothing left to undo
  };
  if (d.mediaId && d.ownsMedia === true && !(await othersRequested(mediaType, tmdbId, d.requestId))) {
    // 409: no Radarr/Sonarr server to remove it from. Seerr answers 204 when the title isn't in it.
    await seerr('DELETE', `/media/${d.mediaId}/file`, { query: { is4k: false } }).catch((e) => {
      if (e.status === 404 || e.status === 409) return;
      throw new SeerrError(502, `Couldn't remove it from Radarr/Sonarr (${e.message}): nothing was undone, try again`);
    });
    await seerr('DELETE', `/media/${d.mediaId}`).catch(gone);
  } else if (d.requestId) {
    // In Radarr/Sonarr before this request, someone else's too, or we couldn't
    // tell: only take the request back, never its files.
    await seerr('DELETE', `/request/${d.requestId}`).catch(gone);
  }
}

async function undo(v, { mediaType, tmdbId }) {
  const key = `${mediaType}:${tmdbId}`;
  const d = v.decisions[key];
  if (!d) return { ok: true };
  if (d.action === 'add') {
    // Undoing an add deletes things in Seerr and Radarr/Sonarr; only allow it
    // right after the click, never for something that may have downloaded since.
    if (Date.now() - d.at > UNDO_ADD_MS) throw new SeerrError(409, 'too late to undo this request, manage it in Seerr');
    await undoAdd(mediaType, tmdbId, d);
    log(`undid request ${d.requestId} for ${key}`);
    for (const src of v.recSources) src.removeSeed(mediaType, tmdbId);
  }
  delete v.decisions[key];
  // The page shows it again: keep other sections from handing it out meanwhile
  // (served for builds; a hand-out record for copies already in ready pools).
  v.served.set(key, Date.now());
  const h = v.handedOut.get(key);
  if (h) h.at = Date.now(); // kept by act(): a release puts the title back in its section
  else v.handedOut.set(key, { sec: null, item: null, gen: generation(), at: Date.now() });
  saveState();
  return { ok: true };
}

module.exports = { act, undo };
