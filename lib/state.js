'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { CFG, CONFIG_DIR, log } = require('./config');

// ---------------------------------------------------------------- state (decisions)

const STATE_FILE = path.join(CONFIG_DIR, 'state.json');
// users: { "<Seerr user id>": { name, decisions: { "movie:123": { action: "add"|"skip"|"later"|"unplayable", at: ms, title, requestId? } } } }
// legacy: the one shared history from before per-person history, handed to
// the API key's owner (or SEERR_USER_ID) the first time they show up.
let state = { users: {}, legacy: null };

function loadState() {
  try {
    const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    const ok = (v) => v && typeof v === 'object' && !Array.isArray(v);
    if (!ok(data) || !ok(data.decisions ?? {}) || !ok(data.users ?? {})) throw new Error('unexpected content');
    // Drop broken entries (e.g. hand edits) instead of failing on every lookup.
    // A missing time counts as long ago: "later" expires and an add can't be undone.
    const clean = (decisions) => {
      const out = {};
      for (const [k, d] of Object.entries(ok(decisions) ? decisions : {})) {
        if (ok(d) && typeof d.action === 'string') out[k] = Number.isFinite(d.at) ? d : { ...d, at: 0 };
      }
      return out;
    };
    state = { users: {}, legacy: null };
    for (const [id, u] of Object.entries(data.users || {})) {
      if (/^\d+$/.test(id) && ok(u)) state.users[id] = { name: String(u.name || `user ${id}`), decisions: clean(u.decisions) };
    }
    // Before per-person history: one shared "decisions" (or a legacy bucket not handed over yet).
    const legacy = data.decisions || data.legacy?.decisions;
    if (legacy && Object.keys(legacy).length) state.legacy = { decisions: clean(legacy) };
  } catch (e) {
    if (e.code === 'ENOENT') return;
    // The next save replaces the file: keep a copy of what couldn't be read.
    const keep = `${STATE_FILE}.bad-${Date.now()}`;
    try {
      fs.copyFileSync(STATE_FILE, keep);
      log(`could not read state (${e.message}), starting fresh; the old file is kept as ${keep}`);
    } catch {
      log('could not read state, starting fresh:', e.message);
    }
  }
}

function writeStateSync() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const tmp = STATE_FILE + '.exit.tmp'; // not saveState()'s file, which may still be in flight
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, STATE_FILE);
}

let saveTimer = null;
let saving = Promise.resolve(); // one write at a time: two writers on the same .tmp would mix their bytes
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saving = saving.then(async () => {
      try {
        await fsp.mkdir(CONFIG_DIR, { recursive: true });
        const tmp = STATE_FILE + '.tmp';
        await fsp.writeFile(tmp, JSON.stringify(state));
        await fsp.rename(tmp, STATE_FILE);
      } catch (e) {
        log('could not save state:', e.message);
      }
    });
  }, 500);
}

// A person's history, created on first sight. Their Seerr name is kept for the logs.
function userRecord(uid, name) {
  let u = state.users[uid];
  if (!u) {
    u = state.users[uid] = { name: name || `user ${uid}`, decisions: {} };
    saveState();
  } else if (name && u.name !== name) {
    u.name = name;
    saveState();
  }
  return u;
}

function takeLegacy() {
  const decisions = state.legacy?.decisions || null;
  state.legacy = null;
  return decisions;
}

// On exit: the pending debounced save, now.
function flushState() {
  clearTimeout(saveTimer);
  writeStateSync();
}

const EXPIRY = {
  later: () => CFG.laterDays * 86400e3,
  unplayable: () => 30 * 86400e3,
};

function isDecided(v, key) {
  const d = v.decisions[key];
  if (!d) return false;
  const ttl = EXPIRY[d.action]?.();
  if (ttl && Date.now() - d.at > ttl) {
    delete v.decisions[key];
    return false;
  }
  return true;
}

function stats(v) {
  const counts = { add: 0, skip: 0, later: 0, unplayable: 0 };
  for (const key of Object.keys(v.decisions)) {
    if (!isDecided(v, key)) continue; // also drops expired entries
    const a = v.decisions[key].action;
    if (a in counts) counts[a] += 1;
  }
  return counts;
}

module.exports = { loadState, saveState, isDecided, stats, userRecord, takeLegacy, flushState };
