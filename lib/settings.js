'use strict';

const { CFG, QUALITIES, SETTINGS, SETTINGS_FILE, VERSION, bad, configured, getFileSettings, locked, log, setFileSettings, writeJsonFile } = require('./config');
const { maybeResetSection, nextGeneration } = require('./feed');
const { clearOptions } = require('./lists-api');
const { SeerrError, clearSeerrCaches, seerr, seerrRegionValue } = require('./seerr');
const { forgetKeyOwner, viewers, warmAll } = require('./viewers');
const { useSeerr } = require('./state');
const { sectionDefs } = require('./lists');
const { pruneStale } = require('./sessions');

const SECTION_LIST = () => sectionDefs().map(({ id, label }) => ({ id, label }));

function publicSettings() {
  const values = {};
  for (const k of Object.keys(SETTINGS)) if (k !== 'apiKey') values[k] = CFG[k];
  return {
    values,
    apiKeySet: Boolean(CFG.apiKey), // the key itself never leaves the server
    locked: [...locked],
    configured: configured(),
    sections: SECTION_LIST(),
    qualities: QUALITIES,
    seerrRegion: seerrRegionValue(),
    version: VERSION,
  };
}

async function testConnection(base, key) {
  let status;
  try {
    status = await seerr('GET', '/status', { base, key });
  } catch (e) {
    const why = e instanceof SeerrError ? e.message : e.cause?.code || e.message;
    throw bad(`Can't reach Seerr at ${base} (${why})`);
  }
  let me;
  try {
    me = await seerr('GET', '/auth/me', { base, key });
  } catch (e) {
    throw bad(e.status === 401 || e.status === 403 ? 'Seerr rejected this API key' : `Seerr error: ${e.message}`);
  }
  return {
    version: status?.version || null,
    user: me.displayName || me.username || me.email || `user ${me.id}`,
    userId: me.id,
    admin: (Number(me.permissions) & 2) === 2,
  };
}

// The stored key is only ever used against the stored URL.
function keyFor(base, typedKey) {
  if (typedKey) return typedKey;
  if (base === CFG.seerrUrl && CFG.apiKey) return CFG.apiKey;
  throw bad('Enter the API key');
}

// seerrPublicUrl too: built titles carry their "Open in Seerr" link.
const FEED_KEYS = ['seerrUrl', 'seerrPublicUrl', 'apiKey', 'userId', 'language', 'mediaTypes', 'minQuality', 'region'];

function resetFeeds() {
  nextGeneration();
  clearSeerrCaches();
  clearOptions();
  forgetKeyOwner(); // another Seerr or key: maybe another owner
  for (const v of viewers.values()) {
    for (const sec of v.sections.values()) {
      maybeResetSection(sec, true);
      sec.ready = [];
    }
    v.served.clear();
    v.handedOut.clear();
  }
  warmAll();
}

// A new Seerr URL or key must work before it's saved.
async function checkConnection(next) {
  const urlChanged = 'seerrUrl' in next && next.seerrUrl !== CFG.seerrUrl;
  if (urlChanged && !next.apiKey) throw bad('Enter the API key again when changing the Seerr URL');
  const connChanged = urlChanged || ('apiKey' in next && next.apiKey !== CFG.apiKey);
  if (!connChanged && configured()) return;
  const base = next.seerrUrl ?? CFG.seerrUrl;
  const key = next.apiKey ?? CFG.apiKey;
  if (!base || !key) throw bad('Seerr URL and API key are required');
  await testConnection(base, key);
}

// One save at a time: each tests its URL and key against what the one before left.
let saving = Promise.resolve();
function saveSettings(body) {
  const run = saving.then(() => saveNow(body));
  saving = run.catch(() => {});
  return run;
}

async function saveNow(body) {
  const next = {};
  for (const [key, [, , parse]] of Object.entries(SETTINGS)) {
    if (!(key in body) || locked.has(key)) continue;
    if (key === 'apiKey' && !body.apiKey) continue; // left blank = keep the saved key
    next[key] = parse(body[key]);
  }
  if ('defaultSection' in next && !sectionDefs().some((d) => d.id === next.defaultSection)) throw bad('Unknown section');

  await checkConnection(next);

  // Applied only once written: a failed write leaves none of it, in memory or in what a list
  // delete writes meanwhile. A delete that wrote meanwhile did so without this save: write both.
  const before = getFileSettings();
  await writeJsonFile(SETTINGS_FILE, { ...before, ...next });
  const changedMeanwhile = getFileSettings() !== before;
  setFileSettings({ ...getFileSettings(), ...next });
  if (changedMeanwhile) await writeJsonFile(SETTINGS_FILE, getFileSettings()).catch((e) => log('could not save settings:', e.message));
  // A list deleted during the awaits: the start page goes back to the default, as deleteList does.
  if ('defaultSection' in next && !sectionDefs().some((d) => d.id === next.defaultSection)) {
    next.defaultSection = SETTINGS.defaultSection[1];
    setFileSettings({ ...getFileSettings(), defaultSection: next.defaultSection });
    writeJsonFile(SETTINGS_FILE, getFileSettings()).catch((e) => log('could not save settings:', e.message));
  }

  // From here to the resets below, nothing waits: no new request sees the new connection with the old
  // sessions (one already under way finds its session no longer current: seerrAs).
  const feedChanged = FEED_KEYS.some((k) => k in next && JSON.stringify(next[k]) !== JSON.stringify(CFG[k]));
  const urlChanged = 'seerrUrl' in next && next.seerrUrl !== CFG.seerrUrl;
  Object.assign(CFG, next);
  if (urlChanged) {
    viewers.clear(); // everyone signs in again below; their history may be another Seerr's
    useSeerr(CFG.seerrUrl);
  }
  if (feedChanged) resetFeeds();
  const n = await pruneStale();
  if (n) log(`signed out ${n} session(s): Seerr URL or API key changed`);
  log('settings saved:', Object.keys(next).map((k) => (k === 'apiKey' ? 'apiKey=***' : `${k}=${JSON.stringify(next[k])}`)).join(' '));
  return publicSettings();
}

module.exports = { publicSettings, testConnection, keyFor, saveSettings };
