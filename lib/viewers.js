'use strict';

const { CFG, configured, log } = require('./config');
const { makeSection, maybeResetSection, topUp } = require('./feed');
const { sectionDefs } = require('./lists');
const { seerr } = require('./seerr');
const { saveState, stats, takeLegacy, userRecord } = require('./state');

// Each person has their own history, feeds and reservations: a title one of
// them skipped still shows for the others.
const viewers = new Map(); // Seerr user id -> viewer

function getViewer(id, name) {
  const uid = String(id);
  const rec = userRecord(uid, name);
  let v = viewers.get(uid);
  if (v) return v;
  v = {
    id: Number(uid),
    get name() { return rec.name; },
    decisions: rec.decisions,
    // Titles handed to this person's pages recently but not decided on yet.
    // Keeps two tabs (or a quick reload) from getting the same trailer twice in a row.
    served: new Map(), // key -> ms
    // Where handed-out titles came from, so a page that releases them unseen
    // (reload, section switch) can put them back.
    handedOut: new Map(), // key -> { sec, item, gen, at }
    recSources: new Set(),
  };
  v.sections = new Map(sectionDefs().map((def) => [def.id, makeSection(def, v)]));
  viewers.set(uid, v);
  adoptLegacy(v);
  if (configured()) warmAll(v);
  return v;
}

// The shared history from before per-person history goes to the API key's
// owner (or SEERR_USER_ID): that's whose name the requests were made in.
let keyOwnerId = null;
async function keyOwner() {
  if (keyOwnerId == null) {
    keyOwnerId = (await seerr('GET', '/auth/me')).id;
    // Signed in while Seerr couldn't say who the owner was (e.g. down at boot)
    const v = viewers.get(String(CFG.userId ?? keyOwnerId));
    if (v) adoptLegacy(v);
  }
  return keyOwnerId;
}
const forgetKeyOwner = () => { keyOwnerId = null; };
function adoptLegacy(v) {
  const owner = CFG.userId ?? keyOwnerId;
  if (owner == null || Number(owner) !== v.id) return;
  const legacy = takeLegacy();
  if (!legacy) return;
  for (const [k, d] of Object.entries(legacy)) if (!(k in v.decisions)) v.decisions[k] = d;
  log(`${Object.keys(legacy).length} decisions from the shared history are now ${v.name}'s`);
  saveState();
}

// Lists are only warmed once opened: a narrow list would otherwise reserve
// titles other sections then can't show, and every list costs Seerr calls at boot.
function warmAll(only = null) {
  for (const v of only ? [only] : viewers.values()) for (const sec of v.sections.values()) if (!sec.list) topUp(sec);
}

// A list's section starts over on its new filters. Only that section: the
// rest of the feed (and the title on screen, and its undo) stays as it was.
function dropSection(id) {
  for (const v of viewers.values()) {
    const old = v.sections.get(id);
    if (!old) continue;
    old.dead = true; // builds still running throw their titles away
    for (const it of old.ready) v.served.delete(it.key); // never shown: free for the other sections
    old.ready = [];
  }
}

// One person's history: the others' feeds (and the title they're watching) stay as they are.
function clearHistory(v, actions) {
  const wanted = new Set((Array.isArray(actions) ? actions : []).filter((a) => ['skip', 'later', 'unplayable'].includes(a)));
  let n = 0;
  for (const [key, d] of Object.entries(v.decisions)) {
    if (wanted.has(d.action)) {
      delete v.decisions[key];
      n += 1;
    }
  }
  saveState();
  // Cleared titles can show up again: start this person's lists over from page 1.
  if (n) for (const sec of v.sections.values()) maybeResetSection(sec, true);
  return { cleared: n, stats: stats(v) };
}

module.exports = { viewers, getViewer, keyOwner, warmAll, dropSection, clearHistory, forgetKeyOwner };
