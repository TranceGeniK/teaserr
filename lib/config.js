'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

// Settings come from three layers: defaults < /config/settings.json (edited
// from the Settings page) < environment variables. Anything set through the
// environment is locked in the UI.

const env = (k) => (process.env[k] ?? '').trim();

const PORT = Number(env('PORT') || 8484);
const CONFIG_DIR = env('CONFIG_DIR') || '/config';
const SETTINGS_FILE = path.join(CONFIG_DIR, 'settings.json');
const VERSION = require('../package.json').version;

const LANG_RE = /^[a-z]{2}(-[A-Z]{2})?$/;
const QUALITIES = [0, 360, 480, 720, 1080];
const trimUrl = (s) => String(s || '').trim().replace(/\/+$/, '');

// key: [env var, default, parse(raw) -> value or throws]
const SETTINGS = {
  seerrUrl: ['SEERR_URL', '', (v) => checkUrl(trimUrl(v), 'Seerr URL', true)],
  seerrPublicUrl: ['SEERR_PUBLIC_URL', '', (v) => checkUrl(trimUrl(v), 'Seerr public URL', false)],
  apiKey: ['SEERR_API_KEY', '', (v) => String(v || '').trim()],
  userId: ['SEERR_USER_ID', null, (v) => (v === '' || v == null || Number(v) === 0 ? null : posInt(v, 'Seerr user ID'))],
  language: ['LANGUAGE', 'en', (v) => { if (!LANG_RE.test(String(v))) throw bad('Language must look like "en" or "pt-BR"'); return String(v); }],
  mediaTypes: ['MEDIA_TYPES', ['movie', 'tv'], (v) => {
    const list = (Array.isArray(v) ? v : String(v).split(',')).map((s) => String(s).trim()).filter(Boolean);
    if (!list.length || list.some((t) => t !== 'movie' && t !== 'tv')) throw bad('Media types must be movie, tv, or both');
    return [...new Set(list)];
  }],
  laterDays: ['LATER_DAYS', 14, (v) => { const n = posInt(v, '"Later" duration'); if (n > 365) throw bad('"Later" is at most 365 days'); return n; }],
  minQuality: ['MIN_QUALITY', 720, (v) => { const n = Number(v); if (!QUALITIES.includes(n)) throw bad(`Minimum quality must be one of ${QUALITIES.join(', ')}`); return n; }],
  defaultSection: ['DEFAULT_SECTION', 'trending', (v) => String(v)], // checked against the sections below
  region: ['STREAMING_REGION', '', (v) => {
    const r = String(v || '').trim().toUpperCase();
    if (r && !/^[A-Z]{2}$/.test(r)) throw bad('Streaming region must be a 2-letter country code, like FR or US');
    return r;
  }],
};

function bad(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}
function posInt(v, name) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw bad(`${name} must be a positive whole number`);
  return n;
}
function checkUrl(v, name, required) {
  if (!v) {
    if (required) throw bad(`${name} is required`);
    return '';
  }
  let u;
  try {
    u = new URL(v);
  } catch {
    throw bad(`${name} is not a valid URL`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw bad(`${name} must start with http:// or https://`);
  return v;
}

const CFG = {};
const locked = new Set(); // keys set through the environment
let fileSettings = {};
const getFileSettings = () => fileSettings;
const setFileSettings = (next) => { fileSettings = next; };

function loadSettings() {
  try {
    fileSettings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    if (!fileSettings || typeof fileSettings !== 'object' || Array.isArray(fileSettings)) throw new Error('not a JSON object');
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('could not read settings.json:', e.message);
    fileSettings = {};
  }
  for (const [key, [envName, def, parse]] of Object.entries(SETTINGS)) {
    let value = def;
    if (key in fileSettings) {
      try {
        value = parse(fileSettings[key]);
      } catch (e) {
        console.error(`ignoring settings.json ${key}: ${e.message}`);
      }
    }
    const raw = env(envName);
    if (raw) {
      try {
        value = parse(raw);
        locked.add(key);
      } catch (e) {
        console.error(`ignoring ${envName}: ${e.message}`);
      }
    }
    CFG[key] = value;
  }
  // An API key from the environment must never be sent to a URL typed in the UI.
  if (locked.has('apiKey')) {
    if (!locked.has('seerrUrl')) {
      if (CFG.seerrUrl) console.error('ignoring the saved Seerr URL: SEERR_API_KEY is set, so SEERR_URL must be set too');
      CFG.seerrUrl = '';
    }
    locked.add('seerrUrl');
  }
}

const configured = () => Boolean(CFG.seerrUrl && CFG.apiKey);
const publicSeerrUrl = () => CFG.seerrPublicUrl || CFG.seerrUrl;

loadSettings();

const log = (...a) => console.log(new Date().toISOString(), ...a);

// One write at a time per file, in call order: two saves at once (a settings
// save and a list delete) leave the later one on disk, whole.
const writes = new Map(); // file -> its last write
function writeJsonFile(file, data) {
  const text = JSON.stringify(data, null, 2);
  const write = (writes.get(file) || Promise.resolve()).catch(() => {}).then(async () => {
    await fsp.mkdir(CONFIG_DIR, { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      await fsp.writeFile(tmp, text, { mode: 0o600 });
      await fsp.rename(tmp, file);
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => {}); // it may hold the API key
      throw e;
    }
  });
  writes.set(file, write);
  return write;
}

module.exports = { PORT, CONFIG_DIR, SETTINGS_FILE, VERSION, QUALITIES, trimUrl, SETTINGS, bad, checkUrl, CFG, locked, configured, publicSeerrUrl, log, writeJsonFile, getFileSettings, setFileSettings };
