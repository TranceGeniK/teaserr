'use strict';
// Reelseerr: a trailer feed for Seerr. Zero dependencies, Node >= 20.

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

// ---------------------------------------------------------------- config
//
// Settings come from three layers: defaults < /config/settings.json (edited
// from the Settings page) < environment variables. Anything set through the
// environment is locked in the UI.

const env = (k) => (process.env[k] ?? '').trim();

const PORT = Number(env('PORT') || 8484);
const CONFIG_DIR = env('CONFIG_DIR') || '/config';
const SETTINGS_FILE = path.join(CONFIG_DIR, 'settings.json');
const VERSION = require('./package.json').version;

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

// ---------------------------------------------------------------- Seerr client

class SeerrError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// A 4xx says this title can't be had; anything else (5xx, timeout, network,
// rate limiting, a rejected or rotated API key) is Seerr having a moment and
// worth retrying.
const isBadTitle = (e) => e.status >= 400 && e.status < 500 && ![401, 403, 408, 429].includes(e.status);

async function seerr(method, p, { query, body, base = CFG.seerrUrl, key = CFG.apiKey } = {}) {
  if (!base || !key) throw new SeerrError(503, 'Reelseerr is not connected to Seerr yet');
  const url = new URL(base + '/api/v1' + p);
  for (const [k, v] of Object.entries(query || {})) if (v != null) url.searchParams.set(k, String(v));
  const res = await fetch(url, {
    method,
    headers: {
      'X-Api-Key': key,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) throw new SeerrError(res.status, (data && data.message) || `Seerr ${method} ${p} -> ${res.status}`);
  return data;
}

// Details are cached: the feed asks for the same titles again across sources.
const detailsCache = new Map(); // "movie:123" -> { t, data }
const DETAILS_TTL = 6 * 3600 * 1000;

async function details(mediaType, id) {
  const k = `${mediaType}:${id}`;
  const hit = detailsCache.get(k);
  if (hit && Date.now() - hit.t < DETAILS_TTL) return hit.data;
  const data = await seerr('GET', `/${mediaType}/${id}`, { query: { language: CFG.language } });
  detailsCache.set(k, { t: Date.now(), data });
  if (detailsCache.size > 3000) detailsCache.delete(detailsCache.keys().next().value);
  return data;
}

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

const SERVED_TTL = 2 * 3600 * 1000;

// ---------------------------------------------------------------- feed sources

// mediaInfo.status: 1 unknown, 2 pending, 3 processing, 4 partial, 5 available, 6 deleted
const WANTED_STATUS = new Set([undefined, null, 1, 6]);
const MAX_PAGES = 25;

// query(): what to send besides the page. Seerr reads `language` on
// /discover/movies and /discover/tv as the ORIGINAL language filter, so those
// lists must not get the display language.
function makeListSource(id, reason, p, fixedType, query = () => ({ language: CFG.language })) {
  return {
    id,
    mediaType: fixedType || null,
    page: 0,
    totalPages: Infinity,
    buf: [],
    async refill() {
      if (this.page >= Math.min(this.totalPages, MAX_PAGES)) return false;
      this.page += 1;
      const buf = this.buf;
      const r = await seerr('GET', p, { query: { ...query(), page: this.page } });
      if (this.buf !== buf) return true; // reset meanwhile (settings changed): drop the old page
      this.totalPages = r.totalPages || this.page;
      for (const it of r.results || []) {
        const mediaType = it.mediaType || fixedType;
        if (mediaType !== 'movie' && mediaType !== 'tv') continue;
        this.buf.push({ mediaType, id: it.id, mediaInfo: it.mediaInfo, adult: it.adult, reason });
      }
      return true;
    },
  };
}

// "Because you requested X": seeded by the user's Seerr requests plus the
// titles added from the feed, most recent first. One per section of each
// person (v.recSources), so their new adds seed them all.
function makeRecSource(v) {
  const src = {
    id: 'recs',
    buf: [],
    seeds: null, // [{ mediaType, id, title? }]
    usedSeeds: new Set(),
    seedFails: new Map(), // seed key -> failed attempts
    async loadSeeds() {
      const list = [];
      this.seeds = list; // titles added meanwhile land here, ahead of the history
      try {
        const requestedBy = v.id;
        const r = await seerr('GET', '/request', {
          query: { take: 40, sort: 'added', sortDirection: 'desc', filter: 'all', requestedBy },
        });
        for (const req of r.results || []) {
          const m = req.media;
          if (m && (m.mediaType === 'movie' || m.mediaType === 'tv')) list.push({ mediaType: m.mediaType, id: m.tmdbId });
        }
      } catch (e) {
        // Seerr hiccup: not "no requests". Throw so the source is retried
        // shortly instead of being written off until the next reset.
        if (this.seeds === list) this.seeds = null;
        throw new Error(`could not load request history: ${e.message}`);
      }
    },
    addSeed(seed) {
      // Not loaded yet: loadSeeds() will pick the new request up from Seerr.
      // Creating the list here would make refill() skip the request history.
      if (this.seeds) this.seeds.unshift(seed);
    },
    // An undone add: no more "Because you requested X". In place: loadSeeds()
    // may still be filling this very list, and refill() reads a new buf as a reset.
    removeSeed(mediaType, id) {
      const k = `${mediaType}:${id}`;
      const seeds = this.seeds || [];
      for (let i = seeds.length - 1; i >= 0; i--) if (`${seeds[i].mediaType}:${seeds[i].id}` === k) seeds.splice(i, 1);
      for (let i = this.buf.length - 1; i >= 0; i--) if (this.buf[i].seed === k) this.buf.splice(i, 1);
    },
    reset() {
      this.buf = [];
      this.seeds = null;
      this.usedSeeds.clear();
      this.seedFails.clear();
    },
    // Pull three seeds at a time and interleave them, so one title doesn't
    // fill the next twenty slots on its own.
    async refill() {
      if (!this.seeds) await this.loadSeeds();
      if (!this.seeds) return true; // reset() meanwhile: load again on the next call
      const seeds = this.seeds.filter((s) => !this.usedSeeds.has(`${s.mediaType}:${s.id}`)).slice(0, 3);
      if (!seeds.length) return false;
      const buf = this.buf;
      const results = await Promise.all(seeds.map((s) => this.fromSeed(s)));
      if (this.buf !== buf) return true; // reset meanwhile (settings changed): drop the old seeds' results
      // Seerr hiccup on a seed: keep it for a retry instead of using it up, but
      // only a few times (Seerr answers 500 for titles TMDB no longer has).
      // Every seed failing looks like Seerr being down: allow a longer outage.
      const outage = results.every((l) => l === null);
      let retrying = false;
      seeds.forEach((s, i) => {
        if (results[i] !== null) return;
        const k = `${s.mediaType}:${s.id}`;
        const fails = (this.seedFails.get(k) || 0) + 1;
        this.seedFails.set(k, fails);
        if (fails < (outage ? 10 : 3)) {
          this.usedSeeds.delete(k);
          retrying = true;
        }
      });
      if (retrying && outage) throw new Error('could not load recommendations');
      const lists = results.map((l) => l || []);
      for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (l[i]) this.buf.push(l[i]);
      return true;
    },
    async fromSeed(seed) {
      this.usedSeeds.add(`${seed.mediaType}:${seed.id}`);
      let title = seed.title;
      if (!title) {
        try {
          const d = await details(seed.mediaType, seed.id);
          title = d.title || d.name;
        } catch {
          /* the seed's own title is only used for the label */
        }
      }
      const reason = title ? `Because you requested ${title}` : 'Recommended for you';
      try {
        const r = await seerr('GET', `/${seed.mediaType}/${seed.id}/recommendations`, {
          query: { page: 1, language: CFG.language },
        });
        return (r.results || []).map((it) => ({
          mediaType: it.mediaType || seed.mediaType, id: it.id, mediaInfo: it.mediaInfo, adult: it.adult, reason,
          seed: `${seed.mediaType}:${seed.id}`,
        }));
      } catch (e) {
        log(`recommendations for ${seed.mediaType}:${seed.id} failed:`, e.message);
        return isBadTitle(e) ? [] : null; // null: worth retrying
      }
    },
  };
  v.recSources.add(src);
  return src;
}

const SOURCE_FACTORIES = {
  recs: (v) => makeRecSource(v),
  trending: () => makeListSource('trending', 'Trending', '/discover/trending'),
  movies: () => makeListSource('movies', 'Popular movie', '/discover/movies', 'movie', () => ({})),
  tv: () => makeListSource('tv', 'Popular series', '/discover/tv', 'tv', () => ({})),
  upMovies: () => makeListSource('upMovies', 'Coming soon', '/discover/movies/upcoming', 'movie'),
  upTv: () => makeListSource('upTv', 'Coming soon', '/discover/tv/upcoming', 'tv'),
};

// Each section is its own feed with its own cursors into the source lists.
// The pattern sets how sources interleave; "For you" leans on recommendations.
// ---------------------------------------------------------------- custom lists
//
// The user's own sections, built with the filters of Seerr's discover page.
// A list can hold movies, series or both: each media type gets its own Seerr
// query (date fields, genres, studio and status differ), interleaved in the feed.

const LISTS_FILE = path.join(CONFIG_DIR, 'lists.json');
const MAX_LISTS = 12;
const MEDIA = ['movie', 'tv'];

// One genre chip, with TMDB's movie and series ids. Series merge some movie
// genres ("Action & Adventure", "Sci-Fi & Fantasy", "War & Politics") and have
// none for Horror, Thriller or Romance.
const GENRES = [
  ['action', 28, 10759], ['adventure', 12, 10759], ['animation', 16, 16], ['comedy', 35, 35], ['crime', 80, 80],
  ['documentary', 99, 99], ['drama', 18, 18], ['family', 10751, 10751], ['fantasy', 14, 10765], ['history', 36, null],
  ['horror', 27, null], ['kids', null, 10762], ['music', 10402, null], ['mystery', 9648, 9648], ['news', null, 10763],
  ['reality', null, 10764], ['romance', 10749, null], ['scifi', 878, 10765], ['soap', null, 10766], ['talk', null, 10767],
  ['thriller', 53, null], ['tvmovie', 10770, null], ['war', 10752, 10768], ['western', 37, 37],
].map(([key, movie, tv]) => ({ key, movie, tv }));
const GENRE = new Map(GENRES.map((g) => [g.key, g]));

// Sort orders both media types have, by their own field names; box office is movies only.
const LIST_SORTS = {
  popular: { movie: 'popularity.desc', tv: 'popularity.desc' },
  newest: { movie: 'primary_release_date.desc', tv: 'first_air_date.desc' },
  oldest: { movie: 'primary_release_date.asc', tv: 'first_air_date.asc' },
  score: { movie: 'vote_average.desc', tv: 'vote_average.desc' },
  votes: { movie: 'vote_count.desc', tv: 'vote_count.desc' },
  title: { movie: 'original_title.asc', tv: 'original_name.asc' },
  revenue: { movie: 'revenue.desc' },
};
const sortsFor = (types) => Object.keys(LIST_SORTS).filter((k) => types.every((t) => LIST_SORTS[k][t]));
const TV_STATUS = [0, 1, 2, 3, 4, 5]; // returning, planned, in production, ended, cancelled, pilot

function normalizeList(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('Bad list');
  // Older lists.json: one mediaType, TMDB sort names, genre ids, one original language.
  const typesIn = Array.isArray(raw.mediaTypes) ? raw.mediaTypes : raw.mediaType ? [raw.mediaType] : [];
  const mediaTypes = MEDIA.filter((t) => typesIn.includes(t));
  if (!mediaTypes.length) throw bad('Pick movies, series or both');
  const name = String(raw.name || '').trim().replace(/\s+/g, ' ').slice(0, 40);
  if (!name) throw bad('Give the list a name');
  const arr = (v) => (Array.isArray(v) ? v : []);
  const ids = (v, max) => [...new Set(arr(v).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, max);
  const named = (v, max) => {
    const seen = new Set();
    return arr(v)
      .filter((x) => x && Number.isInteger(Number(x.id)) && Number(x.id) > 0 && !seen.has(Number(x.id)) && seen.add(Number(x.id)))
      .slice(0, max)
      .map((x) => ({ id: Number(x.id), name: String(x.name || x.id).slice(0, 60) }));
  };
  const num = (v, lo, hi, what) => {
    if (v === '' || v == null) return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < lo || n > hi) throw bad(`${what} must be between ${lo} and ${hi}`);
    return n;
  };
  const date = (v, what) => {
    if (!v) return '';
    const d = String(v);
    // Round trip: Date.parse() takes 2024-02-31 and rolls it over.
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d)) || new Date(d).toISOString().slice(0, 10) !== d) throw bad(`${what} must be a date like 2024-01-31`);
    return d;
  };
  const range = (lo, hi, what) => {
    if (lo != null && hi != null && lo > hi) throw bad(`${what}: the minimum is above the maximum`);
  };
  const legacySort = Object.keys(LIST_SORTS).find((k) => Object.values(LIST_SORTS[k]).includes(raw.sortBy));
  const sort = LIST_SORTS[raw.sort] ? raw.sort : legacySort || 'popular';
  const genres = [...new Set(arr(raw.genres).map((g) => {
    if (typeof g === 'string') return GENRE.has(g) ? g : null;
    return GENRES.find((x) => x[typesIn[0]] === Number(g))?.key || null; // legacy: an id of the list's one type
  }).filter(Boolean))].slice(0, 24);
  const langsIn = arr(raw.originalLanguages).concat(raw.originalLanguage ? [raw.originalLanguage] : []);
  const region = String(raw.region || '').toUpperCase();
  const l = {
    id: typeof raw.id === 'string' && /^[a-z0-9]{4,16}$/.test(raw.id) ? raw.id : crypto.randomBytes(4).toString('hex'),
    name,
    mediaTypes,
    sort: sortsFor(mediaTypes).includes(sort) ? sort : 'popular',
    genres,
    genreMode: raw.genreMode === 'all' ? 'all' : 'any',
    keywords: named(raw.keywords, 20),
    excludeKeywords: named(raw.excludeKeywords, 20),
    studio: mediaTypes.includes('movie') ? named(raw.studio ? [raw.studio] : [], 1)[0] || null : null,
    from: date(raw.from, 'Released from'),
    to: date(raw.to, 'Released until'),
    runtimeMin: num(raw.runtimeMin, 0, 600, 'Runtime'),
    runtimeMax: num(raw.runtimeMax, 0, 600, 'Runtime'),
    scoreMin: num(raw.scoreMin, 0, 10, 'TMDB score'),
    scoreMax: num(raw.scoreMax, 0, 10, 'TMDB score'),
    votesMin: num(raw.votesMin, 0, 1e6, 'Vote count'),
    providers: ids(raw.providers, 50),
    certifications: [...new Set(arr(raw.certifications).map(String).filter((c) => /^[\w+\-. ]{1,12}$/.test(c)))].slice(0, 20),
    originalLanguages: [...new Set(langsIn.filter((c) => typeof c === 'string' && /^[a-z]{2}$/.test(c)))].slice(0, 20),
    status: mediaTypes.includes('tv') ? [...new Set(arr(raw.status).map(Number).filter((n) => TV_STATUS.includes(n)))] : [],
    // Streaming services and content ratings are per country: the one they were picked for.
    region: /^[A-Z]{2}$/.test(region) ? region : '',
  };
  if (l.from && l.to && l.from > l.to) throw bad('Released from is after Released until');
  range(l.runtimeMin, l.runtimeMax, 'Runtime');
  range(l.scoreMin, l.scoreMax, 'TMDB score');
  if ((l.providers.length || l.certifications.length) && !l.region) throw bad('Streaming services and ratings need a region');
  if (!listTypes(l).length) throw bad('No title can match: the picked genres or studio rule out every media type');
  return l;
}

// Why a media type of the list can't match anything, or null when it can.
function typeExcluded(l, type) {
  if (type === 'tv' && l.studio) return 'studio';
  const picked = l.genres.map((k) => GENRE.get(k));
  if (!picked.length) return null;
  if (l.genreMode === 'all' ? picked.some((g) => !g[type]) : !picked.some((g) => g[type])) return 'genres';
  return null;
}
const listTypes = (l) => l.mediaTypes.filter((t) => !typeExcluded(l, t));

// The Seerr discover query for one media type of a list, built only from the
// checked fields above.
function listQuery(l, type) {
  const movie = type === 'movie';
  const q = { sortBy: LIST_SORTS[l.sort][type] || 'popularity.desc' };
  const genreIds = [...new Set(l.genres.map((k) => GENRE.get(k)[type]).filter(Boolean))];
  if (genreIds.length) q.genre = genreIds.join(l.genreMode === 'all' ? ',' : '|');
  if (l.keywords.length) q.keywords = l.keywords.map((k) => k.id).join('|');
  if (l.excludeKeywords.length) q.excludeKeywords = l.excludeKeywords.map((k) => k.id).join(',');
  if (movie && l.studio) q.studio = l.studio.id;
  if (l.from) q[movie ? 'primaryReleaseDateGte' : 'firstAirDateGte'] = l.from;
  if (l.to) q[movie ? 'primaryReleaseDateLte' : 'firstAirDateLte'] = l.to;
  if (l.runtimeMin != null) q.withRuntimeGte = l.runtimeMin;
  if (l.runtimeMax != null) q.withRuntimeLte = l.runtimeMax;
  if (l.scoreMin != null) q.voteAverageGte = l.scoreMin;
  if (l.scoreMax != null) q.voteAverageLte = l.scoreMax;
  if (l.votesMin != null) q.voteCountGte = l.votesMin;
  if (l.providers.length) Object.assign(q, { watchProviders: l.providers.join('|'), watchRegion: l.region });
  // A rating only one media type has (France: "10" is series only) just matches nothing on the other.
  if (l.certifications.length) {
    Object.assign(q, { certification: l.certifications.join('|'), certificationCountry: l.region, certificationMode: 'exact' });
  }
  if (l.originalLanguages.length) q.language = l.originalLanguages.join('|'); // Seerr: original language here
  if (!movie && l.status.length) q.status = l.status.join('|');
  return q;
}

function loadLists() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(LISTS_FILE, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('could not read lists.json:', e.message);
    return [];
  }
  const out = [];
  for (const r of Array.isArray(raw) ? raw : []) {
    try {
      const l = normalizeList(r);
      if (!out.some((x) => x.id === l.id)) out.push(l);
    } catch (e) {
      console.error(`ignoring list "${r?.name}" in lists.json: ${e.message}`);
    }
  }
  return out.slice(0, MAX_LISTS);
}

const BUILTIN_SECTIONS = [
  { id: 'foryou', label: 'For you', pattern: ['recs', 'trending', 'recs', 'movies', 'upMovies', 'recs', 'tv', 'trending', 'recs', 'upTv'] },
  { id: 'recommended', label: 'Recommended', pattern: ['recs'] },
  { id: 'trending', label: 'Trending', pattern: ['trending'] },
  { id: 'upcoming', label: 'Coming soon', pattern: ['upMovies', 'upTv'] },
  { id: 'popular', label: 'Popular', pattern: ['movies', 'tv'] },
];

// The user's own lists (see "custom lists" below) come after the built-in sections.
const listDef = (l) => ({ id: `list-${l.id}`, label: l.name, pattern: listTypes(l).map((t) => `list-${t}`), list: l });
const sectionDefs = () => [...BUILTIN_SECTIONS, ...lists.map(listDef)];

const RESET_MS = 6 * 3600 * 1000;

function makeSection(def, v) {
  const factories = def.list
    ? Object.fromEntries(MEDIA.map((t) => [`list-${t}`, () => makeListSource(`list-${t}`, def.list.name, `/discover/${t === 'movie' ? 'movies' : 'tv'}`, t, () => listQuery(def.list, t))]))
    : SOURCE_FACTORIES;
  return {
    ...def,
    v, // whose feed this is
    sources: Object.fromEntries([...new Set(def.pattern)].map((id) => [id, factories[id](v)])),
    pos: 0,
    ready: [],
    exhausted: new Set(),
    requeue: [], // candidates whose details failed on a Seerr hiccup
    failedAt: 0,
    lastReset: Date.now(),
  };
}

let lists = loadLists();

// Checked here, not in SETTINGS: loadSettings() runs before the sections exist.
// An unknown saved value would otherwise make every later save fail.
if (!sectionDefs().some((d) => d.id === CFG.defaultSection)) {
  console.error(`ignoring default section "${CFG.defaultSection}": no such section`);
  CFG.defaultSection = SETTINGS.defaultSection[1];
}

// ---------------------------------------------------------------- viewers
//
// Each person has their own history, feeds and reservations: a title one of
// them skipped still shows for the others.
const viewers = new Map(); // Seerr user id -> viewer

function getViewer(id, name) {
  const uid = String(id);
  let v = viewers.get(uid);
  if (v) {
    if (name && name !== v.name) v.name = state.users[uid].name = name;
    return v;
  }
  if (!state.users[uid]) state.users[uid] = { name: name || `user ${uid}`, decisions: {} };
  else if (name) state.users[uid].name = name;
  v = {
    id: Number(uid),
    get name() { return state.users[uid].name; },
    set name(n) { state.users[uid].name = n; },
    get decisions() { return state.users[uid].decisions; },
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
  if (keyOwnerId == null) keyOwnerId = (await seerr('GET', '/auth/me')).id;
  return keyOwnerId;
}
function adoptLegacy(v) {
  if (!state.legacy) return;
  const owner = CFG.userId ?? keyOwnerId;
  if (owner == null || Number(owner) !== v.id) return;
  for (const [k, d] of Object.entries(state.legacy.decisions)) if (!(k in v.decisions)) v.decisions[k] = d;
  log(`${Object.keys(state.legacy.decisions).length} decisions from the shared history are now ${v.name}'s`);
  state.legacy = null;
  saveState();
}

// Discover lists change over the day: start over from page 1 every few hours,
// and right away once every source of the section has run dry.
function maybeResetSection(sec, force = false) {
  if (!force && Date.now() - sec.lastReset < RESET_MS) return;
  sec.lastReset = Date.now();
  sec.exhausted.clear();
  sec.requeue = [];
  sec.failedAt = 0;
  for (const src of Object.values(sec.sources)) {
    src.retryAt = 0;
    if (src.reset) src.reset();
    else Object.assign(src, { buf: [], page: 0, totalPages: Infinity });
  }
}

// A source of one media type is off when Settings leave that type out.
const SOURCE_TYPE = { movies: 'movie', upMovies: 'movie', tv: 'tv', upTv: 'tv', 'list-movie': 'movie', 'list-tv': 'tv' };
function sourceAllowed(sec, id) {
  const t = SOURCE_TYPE[id];
  return !t || CFG.mediaTypes.includes(t);
}
const sectionShown = (def) => def.pattern.some((id) => sourceAllowed(def, id));

// gen: the feed generation the build started in. Once settings reset the
// feeds, a build still running must not take titles off the fresh lists.
async function nextCandidate(sec, gen = feedGeneration) {
  if (gen !== feedGeneration) return null;
  maybeResetSection(sec);
  // Titles a Seerr hiccup kept from being built: try them again first, a minute later.
  if (sec.requeue.length && Date.now() - sec.failedAt > 60 * 1000) return sec.requeue.shift();
  if (sec.pattern.every((id) => sec.exhausted.has(id) || !sourceAllowed(sec, id))) {
    // Ran dry: start over (decided and recently served titles stay filtered),
    // but at most every 10 minutes so an empty section doesn't hammer Seerr.
    if (Date.now() - sec.lastReset < 10 * 60 * 1000) return null;
    maybeResetSection(sec, true);
  }
  for (let tries = 0; tries < sec.pattern.length * 2; tries++) {
    const id = sec.pattern[sec.pos++ % sec.pattern.length];
    if (sec.exhausted.has(id) || !sourceAllowed(sec, id)) continue;
    const src = sec.sources[id];
    if (src.retryAt > Date.now()) continue; // failed a moment ago: don't wait on it again
    let failed = false;
    while (!src.buf.length) {
      let more = false;
      try {
        more = await src.refill();
      } catch (e) {
        log(`source ${id} failed:`, e.message);
        if (gen !== feedGeneration) return null; // reset meanwhile: the fresh source owes nothing to the old one
        // Seerr hiccup: skip this source for now, but don't write it off.
        if ('page' in src) src.page = Math.max(0, src.page - 1);
        src.retryAt = Date.now() + 60 * 1000;
        failed = true;
        break;
      }
      if (gen !== feedGeneration) return null;
      if (!more) break;
    }
    if (!src.buf.length) {
      if (!failed) sec.exhausted.add(id);
      continue;
    }
    return src.buf.shift();
  }
  return null;
}

// ---------------------------------------------------------------- trailer picking

const VIDEO_RANK = { Trailer: 0, Teaser: 1 };

// Trailers below MIN_QUALITY (TMDB's reported height) are ignored; a title
// with nothing left is dropped. Among the rest: trailers before teasers, HD
// first, and otherwise Seerr's order (localized videos first).
function pickVideos(d) {
  const vids = (d.relatedVideos || []).filter(
    (v) => v.site === 'YouTube' && v.key && v.type in VIDEO_RANK && (v.size || 0) >= CFG.minQuality,
  );
  const hd = (v) => ((v.size || 0) >= 720 ? 0 : 1);
  vids.sort((a, b) => VIDEO_RANK[a.type] - VIDEO_RANK[b.type] || hd(a) - hd(b));
  return [...new Set(vids.map((v) => v.key))];
}

// ---------------------------------------------------------------- ratings

// IMDb + Rotten Tomatoes through Seerr (movies get both, series only RT),
// plus TMDB's own score from the details. Cached like the details.
const ratingsCache = new Map();
const RATINGS_WAIT = 4000; // never hold the feed longer than this for ratings

function fetchRatings(mediaType, id) {
  const k = `${mediaType}:${id}`;
  const hit = ratingsCache.get(k);
  if (hit && Date.now() - hit.t < DETAILS_TTL) return Promise.resolve(hit.data);
  const p = (mediaType === 'movie'
    ? seerr('GET', `/movie/${id}/ratingscombined`)
    : seerr('GET', `/tv/${id}/ratings`).then((rt) => ({ rt })))
    // 404: no ratings yet (unreleased titles), cache it. Other errors: try
    // again soon (the TTL check below treats `retry` entries as 10 min old max).
    .catch((e) => ({ ...(e.status === 404 ? {} : { retry: true }) }))
    .then((data) => {
      data = data || {};
      ratingsCache.set(k, { t: data.retry ? Date.now() - DETAILS_TTL + 10 * 60 * 1000 : Date.now(), data });
      if (ratingsCache.size > 3000) ratingsCache.delete(ratingsCache.keys().next().value);
      return data;
    });
  return p;
}

async function ratings(mediaType, id, d) {
  const timeout = new Promise((r) => setTimeout(() => r(null), RATINGS_WAIT));
  const raw = (await Promise.race([fetchRatings(mediaType, id), timeout])) || {};
  const out = [];
  if (d.voteAverage && d.voteCount >= 10) {
    out.push({ id: 'tmdb', label: 'TMDB', value: `${Math.round(d.voteAverage * 10)}%`, url: `https://www.themoviedb.org/${mediaType}/${id}` });
  }
  const imdb = raw.imdb;
  if (imdb?.criticsScore) {
    out.push({ id: 'imdb', label: 'IMDb', value: imdb.criticsScore.toFixed(1), votes: imdb.criticsScoreCount || null, url: imdb.url });
  }
  const rt = raw.rt;
  if (rt?.criticsScore != null && rt.criticsRating) {
    out.push({ id: 'rt', label: 'Tomatometer', value: `${rt.criticsScore}%`, state: rt.criticsRating === 'Rotten' ? 'rotten' : rt.criticsRating === 'Certified Fresh' ? 'certified' : 'fresh', url: rt.url });
  }
  if (rt?.audienceScore != null && rt.audienceRating) {
    out.push({ id: 'rta', label: 'Popcornmeter', value: `${rt.audienceScore}%`, state: rt.audienceRating === 'Spilled' ? 'spilled' : 'upright', url: rt.url });
  }
  return out;
}

// ---------------------------------------------------------------- streaming services

// Region for "where to stream": our setting, else Seerr's streaming region.
let seerrRegion = { t: 0, value: null };

async function streamingRegion() {
  if (CFG.region) return CFG.region;
  if (Date.now() - seerrRegion.t < 10 * 60 * 1000 && seerrRegion.value) return seerrRegion.value;
  try {
    const m = await seerr('GET', '/settings/main');
    seerrRegion = { t: Date.now(), value: m.streamingRegion || m.discoverRegion || 'US' };
  } catch {
    seerrRegion = { t: Date.now(), value: 'US' }; // key not allowed to read settings
  }
  return seerrRegion.value;
}

// Subscription, free and ad-supported services (TMDB data from JustWatch).
function providersFor(d, region) {
  const w = (d.watchProviders || []).find((x) => x.iso_3166_1 === region);
  if (!w) return null;
  const seen = new Set();
  const stream = [];
  for (const [kind, list] of [['subscription', w.flatrate], ['free', w.free], ['ads', w.ads]]) {
    for (const p of [...(list || [])].sort((a, b) => (a.displayPriority ?? 99) - (b.displayPriority ?? 99))) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      // Same service under another plan or channel ("Netflix Standard with Ads", "Apple TV Amazon Channel").
      if (stream.some((x) => p.name.startsWith(`${x.name} `))) continue;
      stream.push({ id: p.id, name: p.name, kind, logo: p.logoPath ? `https://image.tmdb.org/t/p/w92${p.logoPath}` : null });
    }
  }
  const others = new Set([...(w.rent || []), ...(w.buy || [])].map((p) => p.id).filter((id) => !seen.has(id))).size;
  if (!stream.length && !others) return null;
  return { region, link: w.link, stream: stream.slice(0, 6), more: Math.max(0, stream.length - 6), rentBuy: others };
}

function toItem(c, d, videos, ratingList = [], region = null) {
  const isMovie = c.mediaType === 'movie';
  const date = isMovie ? d.releaseDate : d.firstAirDate;
  return {
    key: `${c.mediaType}:${c.id}`,
    mediaType: c.mediaType,
    tmdbId: c.id,
    title: isMovie ? d.title : d.name,
    originalTitle: isMovie ? d.originalTitle : d.originalName,
    year: date ? date.slice(0, 4) : null,
    released: date ? new Date(date) <= new Date() : false,
    overview: d.overview || '',
    tagline: d.tagline || '',
    genres: (d.genres || []).map((g) => g.name),
    rating: d.voteAverage ? Math.round(d.voteAverage * 10) / 10 : null,
    ratings: ratingList,
    providers: region ? providersFor(d, region) : null,
    runtime: isMovie ? d.runtime : (d.episodeRunTime || [])[0] || null,
    seasons: isMovie ? null : d.numberOfSeasons,
    poster: d.posterPath ? `https://image.tmdb.org/t/p/w342${d.posterPath}` : null,
    backdrop: d.backdropPath ? `https://image.tmdb.org/t/p/w1280${d.backdropPath}` : null,
    videos,
    reason: c.reason,
    seerrLink: `${publicSeerrUrl()}/${c.mediaType}/${c.id}`,
  };
}

function eligible(v, c) {
  const key = `${c.mediaType}:${c.id}`;
  if (!CFG.mediaTypes.includes(c.mediaType) || c.adult) return false;
  if (!WANTED_STATUS.has(c.mediaInfo?.status)) return false;
  if (isDecided(v, key)) return false;
  const s = v.served.get(key);
  if (s && Date.now() - s < SERVED_TTL) return false;
  return true;
}

async function buildFeed(sec, n, exclude) {
  const out = [];
  const gen = feedGeneration;
  const region = await streamingRegion();
  for (let rounds = 0; out.length < n && rounds < 12; rounds++) {
    const batch = [];
    const seen = new Set();
    while (batch.length < Math.max(n - out.length, 3) + 2) {
      const c = await nextCandidate(sec, gen);
      if (!c) break;
      const key = `${c.mediaType}:${c.id}`;
      if (seen.has(key) || exclude.has(key) || !eligible(sec.v, c)) continue;
      seen.add(key);
      sec.v.served.set(key, Date.now()); // reserve before the async details call
      batch.push(c);
    }
    if (!batch.length) break;
    const failed = []; // Seerr hiccups, not bad titles
    let answered = 0; // titles Seerr itself answered for (cache hits don't say it's up)
    const items = await Promise.all(
      batch.map(async (c) => {
        const hit = detailsCache.get(`${c.mediaType}:${c.id}`);
        const cached = Boolean(hit && Date.now() - hit.t < DETAILS_TTL);
        try {
          const d = await details(c.mediaType, c.id);
          if (!cached) answered += 1;
          if (!WANTED_STATUS.has(d.mediaInfo?.status)) return null;
          const videos = pickVideos(d);
          if (!videos.length) return null;
          return toItem(c, d, videos, await ratings(c.mediaType, c.id, d), region);
        } catch (e) {
          log(`details ${c.mediaType}:${c.id} failed:`, e.message);
          if (isBadTitle(e)) answered += 1;
          else {
            failed.push(c);
            // After a settings reset served was cleared: this key may be a fresh build's reservation now.
            if (gen === feedGeneration) sec.v.served.delete(`${c.mediaType}:${c.id}`);
          }
          return null;
        }
      }),
    );
    // Nothing Seerr answered for in this batch: it looks down, not just slow on one title.
    // One failure next to cache hits alone says nothing about Seerr being down.
    const outage = failed.length > 0 && answered === 0 && (failed.length > 1 || failed.length === batch.length);
    for (const c of failed) {
      // Give it back instead of losing it, but only a few times (a title that
      // always fails would come back forever); a longer outage gets more tries.
      c.retries = (c.retries || 0) + 1;
      if (gen === feedGeneration && c.retries < (outage ? 10 : 3)) sec.requeue.push(c);
    }
    for (const it of items) {
      if (!it) continue;
      if (out.length < n) out.push(it);
      // Built one too many: they're already off the source lists and reserved,
      // so keep them ready instead of losing them until the section resets.
      // Otherwise settings reset the feeds: served was cleared, nothing to give back.
      // A list edited or deleted meanwhile: free them for the other sections.
      else if (gen === feedGeneration) {
        if (sec.dead) sec.v.served.delete(it.key);
        else sec.ready.push(it);
      }
    }
    if (gen !== feedGeneration) break; // settings reset the feeds meanwhile
    if (failed.length) {
      sec.failedAt = Date.now(); // requeued titles wait a minute
      // Seerr down: don't burn through the rest of the lists. One slow title
      // alone must not cut the feed short.
      if (outage) break;
    }
  }
  return out;
}

// Serialize feed builds so concurrent calls never hand out the same title.
// One title by key ("movie:123"), for restoring the page after a reload or
// opening a shared link.
async function oneItem(v, key) {
  const m = /^(movie|tv):(\d+)$/.exec(String(key || ''));
  if (!m) throw new SeerrError(400, 'bad key');
  const mediaType = m[1];
  const id = Number(m[2]);
  const d = await details(mediaType, id);
  const videos = pickVideos(d);
  if (!videos.length) throw new SeerrError(404, 'no trailer for this title');
  v.served.set(key, Date.now());
  const item = toItem({ mediaType, id, reason: '' }, d, videos, await ratings(mediaType, id, d), await streamingRegion());
  const status = d.mediaInfo?.status;
  item.status = WANTED_STATUS.has(status) ? null : status; // already requested/available
  return item;
}

// Each section keeps a few ready-to-play titles so switching sections is
// instant; they're built in the background and topped up after each request.
// Builds are serialized per section (sections build in parallel; the
// synchronous eligible()+served.set() step keeps them from picking the same
// title).
const READY_TARGET = 10;

function chain(sec, fn) {
  const p = (sec.chain || Promise.resolve()).then(fn);
  sec.chain = p.catch(() => {});
  return p;
}

function topUp(sec) {
  if (!configured() || sec.topping || sec.dead) return;
  sec.topping = true;
  let gen = feedGeneration;
  chain(sec, async () => {
    gen = feedGeneration; // queued behind another build: settings may have changed before this one starts
    const need = READY_TARGET - sec.ready.length;
    if (need <= 0) return;
    const items = await buildFeed(sec, need, new Set());
    // Settings changed meanwhile: drop them (served was cleared with the reset,
    // deleting now could free a fresh build's reservation of the same title).
    if (gen !== feedGeneration) return;
    if (sec.dead) for (const it of items) sec.v.served.delete(it.key); // list edited or deleted meanwhile
    else sec.ready.push(...items);
  }).catch((e) => log(`warming ${sec.id} failed:`, e.message))
    .finally(() => {
      sec.topping = false;
      // A reset's warmAll() skipped this section while it was busy: warm it now.
      if (gen !== feedGeneration) topUp(sec);
    });
}

// Lists are only warmed once opened: a narrow list would otherwise reserve
// titles other sections then can't show, and every list costs Seerr calls at boot.
function warmAll(only = null) {
  for (const v of only ? [only] : viewers.values()) for (const sec of v.sections.values()) if (!sec.list) topUp(sec);
}

let feedGeneration = 0;

// Ready titles, minus anything decided since they were built, or handed out
// by another section once their reservation ran out.
function takeReady(sec, n, exclude) {
  const out = [];
  const keep = [];
  const { v } = sec;
  for (const it of sec.ready) {
    const h = v.handedOut.get(it.key);
    if (isDecided(v, it.key) || (h && Date.now() - h.at < SERVED_TTL)) continue;
    if (out.length < n && !exclude.has(it.key)) {
      v.served.set(it.key, Date.now());
      out.push(it);
    } else {
      keep.push(it);
    }
  }
  sec.ready = keep;
  return out;
}

async function feed(sec, n, exclude) {
  const out = takeReady(sec, n, exclude);
  // Only wait for a build when nothing is ready; the page asks again soon.
  // A warm-up build ahead in the chain may have filled the pool meanwhile.
  if (!out.length) {
    out.push(...(await chain(sec, async () => {
      const ready = takeReady(sec, n, exclude);
      if (ready.length) return ready;
      const gen = feedGeneration;
      const built = await buildFeed(sec, n, exclude);
      // Built across a settings reset: those titles follow the old settings (and
      // aren't reserved any more), and a build cut short would look like a section
      // that ran dry. Build again on the fresh lists.
      return gen === feedGeneration ? built : buildFeed(sec, n, exclude);
    })));
  }
  const { handedOut } = sec.v;
  for (const it of out) {
    handedOut.delete(it.key);
    handedOut.set(it.key, { sec, item: it, gen: feedGeneration, at: Date.now() });
  }
  while (handedOut.size > 1000) handedOut.delete(handedOut.keys().next().value);
  topUp(sec);
  return out;
}

// A page gave titles back without showing them: next in line again in this person's feeds.
function release(v, keys) {
  // Backwards, so unshift() keeps the page's order.
  for (const k of (Array.isArray(keys) ? keys.map(String) : []).reverse()) {
    v.served.delete(k);
    const h = v.handedOut.get(k);
    v.handedOut.delete(k);
    if (!h || !h.item || h.gen !== feedGeneration || isDecided(v, k) || h.sec.dead || h.sec.ready.some((x) => x.key === k)) continue;
    // Back in this section's ready pool: still reserved, so another section
    // doesn't build and hand out the same title meanwhile.
    v.served.set(k, Date.now());
    h.sec.ready.unshift(h.item);
  }
}

// ---------------------------------------------------------------- actions

// ---------------------------------------------------------------- quality profiles

// The default (non-4K) Radarr/Sonarr server of each media type, with its
// quality profiles, so a request can use another profile than the default.
let profilesCache = { t: 0, data: null };
const PROFILES_TTL = 10 * 60 * 1000;

async function profiles() {
  if (profilesCache.data && Date.now() - profilesCache.t < PROFILES_TTL) return profilesCache.data;
  const data = { movie: null, tv: null };
  await Promise.all(Object.entries({ movie: 'radarr', tv: 'sonarr' }).map(async ([type, svc]) => {
    try {
      const servers = await seerr('GET', `/service/${svc}`);
      const server = servers.find((x) => x.isDefault && !x.is4k) || servers.find((x) => !x.is4k);
      if (!server) return;
      const info = await seerr('GET', `/service/${svc}/${server.id}`);
      data[type] = {
        serverId: server.id,
        defaultProfileId: server.activeProfileId,
        profiles: (info.profiles || []).map((p) => ({ id: p.id, name: p.name })),
      };
    } catch (e) {
      log(`could not load ${svc} profiles (profile picker disabled for ${type}):`, e.message);
    }
  }));
  profilesCache = { t: Date.now(), data };
  return data;
}

async function act(v, { mediaType, tmdbId, action, title, profileId }) {
  const { served, handedOut } = v;
  const key = `${mediaType}:${tmdbId}`;
  if (!['movie', 'tv'].includes(mediaType) || !Number.isInteger(tmdbId)) throw new SeerrError(400, 'bad media');
  if (!['add', 'skip', 'later', 'unplayable', 'seen'].includes(action)) throw new SeerrError(400, 'unknown action');
  // Watched without a decision: stays reserved for a while, so another section
  // doesn't hand the same trailer out again right away.
  // Its hand-out record stays too: takeReady() checks it, not served, for the
  // other sections' ready pools.
  // A decision keeps the hand-out record as well: decided titles are filtered
  // out anyway, and an undo needs it to put the title back if the page then
  // releases it unseen.
  if (action === 'seen') {
    served.set(key, Date.now());
    const h = handedOut.get(key);
    if (h) h.at = Date.now();
  } else {
    served.delete(key);
  }

  if (action === 'add') {
    // Was the title already in Radarr/Sonarr (Seerr not synced yet, or files
    // still there after "deleted")? Then undo must leave it alone. Fresh read,
    // not the 6 h details cache.
    let preexisting = true; // can't tell: be careful
    try {
      const mi = (await seerr('GET', `/${mediaType}/${tmdbId}`)).mediaInfo;
      // Pending/processing too: someone else's request, which deleting the media would take with it.
      // Same for any earlier request (declined, or from before a deletion): the media row holds it.
      preexisting = Boolean(mi && (mi.externalServiceId != null || mi.externalServiceSlug || !WANTED_STATUS.has(mi.status)
        || (Array.isArray(mi.requests) && mi.requests.length > 0)));
    } catch (e) {
      log(`could not check ${key} before requesting:`, e.message);
    }
    const body = { mediaType, mediaId: tmdbId };
    if (mediaType === 'tv') body.seasons = 'all';
    if (CFG.userId) body.userId = CFG.userId;
    let profileName = null;
    if (profileId != null) {
      // Only send a profile that differs from the default: that needs Seerr's
      // "advanced request" permission, the default doesn't.
      const p = (await profiles())[mediaType];
      const prof = p?.profiles.find((x) => x.id === Number(profileId));
      if (!prof) throw new SeerrError(400, 'unknown quality profile');
      if (prof.id !== p.defaultProfileId) {
        body.serverId = p.serverId;
        body.profileId = prof.id;
        profileName = prof.name;
      }
    }
    const req = await seerr('POST', '/request', { body });
    v.decisions[key] = { action, at: Date.now(), title, requestId: req?.id, mediaId: req?.media?.id, ownsMedia: !preexisting };
    for (const src of v.recSources) src.addSeed({ mediaType, id: tmdbId, title });
    log(`requested ${key} ${title || ''} (request ${req?.id}${profileName ? `, profile ${profileName}` : ''})`);
  } else if (action === 'seen') {
    // Watched to the end without a decision: may come back in a later session.
    return { ok: true };
  } else {
    v.decisions[key] = { action, at: Date.now(), title };
  }
  saveState();
  return { ok: true };
}

const UNDO_ADD_MS = 10 * 60 * 1000;

async function undo(v, { mediaType, tmdbId }) {
  const key = `${mediaType}:${tmdbId}`;
  const d = v.decisions[key];
  if (!d) return { ok: true };
  if (d.action === 'add') {
    // Undoing an add deletes things in Seerr and Radarr/Sonarr; only allow it
    // right after the click, never for something that may have downloaded since.
    if (Date.now() - d.at > UNDO_ADD_MS) throw new SeerrError(409, 'too late to undo this request, manage it in Seerr');
    // Seerr auto-approves admin requests and hands them to Radarr/Sonarr right
    // away, so deleting the request alone would leave the title there.
    if (d.mediaId && d.ownsMedia === true) {
      try {
        await seerr('DELETE', `/media/${d.mediaId}/file`, { query: { is4k: false } });
      } catch (e) {
        log(`could not remove ${key} from Radarr/Sonarr (needs an admin API key):`, e.message);
      }
      try {
        await seerr('DELETE', `/media/${d.mediaId}`);
      } catch (e) {
        if (e.status !== 404) throw e; // already gone in Seerr: nothing left to undo
      }
    } else if (d.requestId) {
      // The title was in Radarr/Sonarr before this request (or we couldn't
      // tell): only take the request back, never its files.
      try {
        await seerr('DELETE', `/request/${d.requestId}`);
      } catch (e) {
        if (e.status !== 404) throw e; // already gone in Seerr: nothing left to undo
      }
    }
    log(`undid request ${d.requestId} for ${key}`);
    for (const src of v.recSources) src.removeSeed(mediaType, tmdbId);
  }
  delete v.decisions[key];
  // The page shows it again: keep other sections from handing it out meanwhile
  // (served for builds; a hand-out record for copies already in ready pools).
  v.served.set(key, Date.now());
  const h = v.handedOut.get(key);
  if (h) h.at = Date.now(); // kept by act(): a release puts the title back in its section
  else v.handedOut.set(key, { sec: null, item: null, gen: feedGeneration, at: Date.now() });
  saveState();
  return { ok: true };
}

// ---------------------------------------------------------------- settings API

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
    seerrRegion: seerrRegion.value,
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
  feedGeneration += 1;
  seerrRegion = { t: 0, value: null };
  profilesCache = { t: 0, data: null };
  keyOwnerId = null; // another Seerr or key: maybe another owner
  for (const v of viewers.values()) {
    for (const sec of v.sections.values()) {
      maybeResetSection(sec, true);
      sec.ready = [];
    }
    v.served.clear();
    v.handedOut.clear();
  }
  detailsCache.clear();
  ratingsCache.clear();
  optionsCache.clear(); // the lists editor's genres, services and ratings
  sharedOptions = null;
  warmAll();
}

async function saveSettings(body) {
  const next = {};
  for (const [key, [, , parse]] of Object.entries(SETTINGS)) {
    if (!(key in body) || locked.has(key)) continue;
    if (key === 'apiKey' && !body.apiKey) continue; // left blank = keep the saved key
    next[key] = parse(body[key]);
  }
  if ('defaultSection' in next && !sectionDefs().some((d) => d.id === next.defaultSection)) throw bad('Unknown section');

  const urlChanged = 'seerrUrl' in next && next.seerrUrl !== CFG.seerrUrl;
  if (urlChanged && !next.apiKey) throw bad('Enter the API key again when changing the Seerr URL');
  const connChanged = urlChanged || ('apiKey' in next && next.apiKey !== CFG.apiKey);
  if (connChanged || !configured()) {
    const base = next.seerrUrl ?? CFG.seerrUrl;
    const key = next.apiKey ?? CFG.apiKey;
    if (!base || !key) throw bad('Seerr URL and API key are required');
    await testConnection(base, key);
  }

  fileSettings = { ...fileSettings, ...next };
  await fsp.mkdir(CONFIG_DIR, { recursive: true });
  const tmp = SETTINGS_FILE + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(fileSettings, null, 2), { mode: 0o600 });
  await fsp.rename(tmp, SETTINGS_FILE);

  const feedChanged = FEED_KEYS.some((k) => k in next && JSON.stringify(next[k]) !== JSON.stringify(CFG[k]));
  Object.assign(CFG, next);
  if (feedChanged) resetFeeds();
  log('settings saved:', Object.keys(next).map((k) => (k === 'apiKey' ? 'apiKey=***' : `${k}=${JSON.stringify(next[k])}`)).join(' '));
  return publicSettings();
}

// ---------------------------------------------------------------- custom lists API

async function writeJsonFile(file, data) {
  await fsp.mkdir(CONFIG_DIR, { recursive: true });
  const tmp = `${file}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  await fsp.rename(tmp, file);
}

let listsSaving = Promise.resolve();
const saveLists = () => (listsSaving = listsSaving.catch(() => {}).then(() => writeJsonFile(LISTS_FILE, lists)));

// Not saved: keep the lists as they were, so they match lists.json and the sections.
async function commitLists(next) {
  const prev = lists;
  lists = next;
  try {
    await saveLists();
  } catch (e) {
    if (lists === next) lists = prev;
    throw e;
  }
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

async function putList(raw) {
  const l = normalizeList(raw);
  const i = lists.findIndex((x) => x.id === l.id);
  if (i < 0 && lists.length >= MAX_LISTS) throw bad(`At most ${MAX_LISTS} lists`);
  const next = [...lists];
  if (i < 0) next.push(l);
  else next[i] = l;
  await commitLists(next);
  const def = listDef(l);
  dropSection(def.id);
  for (const v of viewers.values()) v.sections.set(def.id, makeSection(def, v)); // same key: an edited list keeps its place
  log(`list ${i < 0 ? 'added' : 'saved'}: ${l.name}`, listTypes(l).map((t) => `${t} ${JSON.stringify(listQuery(l, t))}`).join(' '));
  return { list: l, lists };
}

async function deleteList(id) {
  const l = lists.find((x) => x.id === id);
  if (!l) throw Object.assign(new Error('No such list'), { status: 404 });
  await commitLists(lists.filter((x) => x !== l));
  const secId = listDef(l).id;
  dropSection(secId);
  for (const v of viewers.values()) v.sections.delete(secId);
  // It was the start page: back to the default, or every later settings save would fail.
  if (CFG.defaultSection === secId) {
    CFG.defaultSection = SETTINGS.defaultSection[1];
    if (fileSettings.defaultSection === secId) {
      fileSettings = { ...fileSettings, defaultSection: CFG.defaultSection };
      await writeJsonFile(SETTINGS_FILE, fileSettings);
    }
  }
  log(`list deleted: ${l.name}`);
  return { lists };
}

// What a list would show: Seerr's count and the first page, as posters.
async function previewList(raw) {
  const l = normalizeList({ ...raw, name: 'preview' }); // an unnamed draft still previews
  const types = listTypes(l);
  const pages = await Promise.all(types.map((t) => seerr('GET', `/discover/${t === 'movie' ? 'movies' : 'tv'}`, { query: { ...listQuery(l, t), page: 1 } })));
  const per = pages.map((r, i) => (r.results || []).filter((it) => !it.adult).map((it) => ({
    title: it.title || it.name,
    year: (it.releaseDate || it.firstAirDate || '').slice(0, 4),
    poster: it.posterPath ? `https://image.tmdb.org/t/p/w185${it.posterPath}` : null,
    key: `${types[i]}:${it.id}`,
  })));
  const items = [];
  for (let i = 0; items.length < 12 && per.some((p) => i < p.length); i++) for (const p of per) if (p[i] && items.length < 12) items.push(p[i]);
  return {
    total: pages.reduce((n, r) => n + (r.totalResults || 0), 0),
    perType: Object.fromEntries(types.map((t, i) => [t, pages[i].totalResults || 0])),
    excluded: Object.fromEntries(l.mediaTypes.filter((t) => typeExcluded(l, t)).map((t) => [t, typeExcluded(l, t)])),
    items,
  };
}

// Everything the filter form offers, for the list's media types and region.
const optionsCache = new Map();
async function typeOptions(type, region) {
  const ck = `${type}:${region}:${CFG.language}`;
  const hit = optionsCache.get(ck);
  if (hit && Date.now() - hit.t < 3600 * 1000) return hit.data;
  const plural = type === 'movie' ? 'movies' : 'tv';
  const failed = new Set(); // what Seerr didn't answer: the editor keeps those picks as they are
  const soft = (p, what, empty) => p.catch((e) => { failed.add(what); log(`list options: ${e.message}`); return empty; });
  const [genres, providers, certs] = await Promise.all([
    seerr('GET', `/genres/${type}`, { query: { language: CFG.language } }),
    soft(seerr('GET', `/watchproviders/${plural}`, { query: { watchRegion: region } }), 'providers', []),
    soft(seerr('GET', `/certifications/${type}`), 'certifications', null),
  ]);
  const data = {
    genres: new Map((genres || []).map((g) => [g.id, g.name])),
    providers: providers || [],
    certifications: ((certs?.certifications || certs || {})[region] || []).slice().sort((a, b) => a.order - b.order),
    failed: [...failed],
  };
  if (!failed.size) optionsCache.set(ck, { t: Date.now(), data }); // a hiccup isn't kept for an hour
  return data;
}

let sharedOptions = null;
async function listOptions(typesIn, regionIn) {
  const types = MEDIA.filter((t) => String(typesIn || '').split(',').includes(t));
  if (!types.length) throw bad('Types must be movie, tv or both');
  const region = /^[A-Z]{2}$/.test(regionIn) ? regionIn : (await streamingRegion()) || 'US';
  const [per, shared] = await Promise.all([
    Promise.all(types.map((t) => typeOptions(t, region))),
    sharedOptions && Date.now() - sharedOptions.t < 3600 * 1000 ? sharedOptions.data : Promise.all([
      seerr('GET', '/languages').catch(() => []),
      seerr('GET', '/watchproviders/regions').catch(() => []),
    ]).then(([languages, regions]) => {
      const data = {
        languages: (languages || [])
          .map((x) => ({ code: x.iso_639_1, name: x.english_name || x.name || x.iso_639_1 }))
          .filter((x) => /^[a-z]{2}$/.test(x.code))
          .sort((a, b) => a.name.localeCompare(b.name)),
        regions: (regions || []).map((r) => ({ code: r.iso_3166_1, name: r.english_name })).sort((a, b) => a.name.localeCompare(b.name)),
      };
      if (data.languages.length && data.regions.length) sharedOptions = { t: Date.now(), data };
      return data;
    }),
  ]);
  const byType = Object.fromEntries(types.map((t, i) => [t, per[i]]));
  // Genre chips: one per TMDB genre of a single type (series' merged genres
  // once), every chip when both; named the way Seerr names them.
  const seenTv = new Set();
  const genres = [];
  for (const g of GENRES) {
    const has = types.filter((t) => g[t] && byType[t].genres.has(g[t]));
    if (!has.length) continue;
    if (types.length === 1 && types[0] === 'tv') {
      if (seenTv.has(g.tv)) continue;
      seenTv.add(g.tv);
    }
    const nameType = has.includes('movie') ? 'movie' : has[0];
    // Series-only: the other keys of a merged genre ("adventure" for "Action & Adventure") count as this chip.
    const aliases = types.length === 1 && types[0] === 'tv' ? GENRES.filter((x) => x.tv === g.tv && x.key !== g.key).map((x) => x.key) : [];
    genres.push({ key: g.key, name: byType[nameType].genres.get(g[nameType]), only: types.length > 1 && has.length === 1 ? has[0] : null, aliases });
  }
  // Services: one tile each, in the region's usual order.
  const prov = new Map();
  for (const t of types) {
    for (const p of byType[t].providers) {
      const had = prov.get(p.id);
      if (!had || (p.displayPriority ?? 999) < had.order) {
        prov.set(p.id, { id: p.id, name: p.name, logo: p.logoPath ? `https://image.tmdb.org/t/p/w92${p.logoPath}` : null, order: p.displayPriority ?? 999 });
      }
    }
  }
  // Ratings: every code of the region; the ones only one type uses say which.
  const certs = new Map();
  for (const t of types) {
    for (const c of byType[t].certifications) {
      const had = certs.get(c.certification);
      if (had) had.types.push(t);
      else certs.set(c.certification, { id: c.certification, meaning: c.meaning || '', types: [t], order: c.order });
    }
  }
  return {
    types,
    region,
    regions: shared.regions,
    languages: shared.languages,
    sorts: sortsFor(types),
    genres,
    providers: [...prov.values()].sort((a, b) => a.order - b.order),
    certifications: [...certs.values()].sort((a, b) => a.order - b.order).map((c) => ({ ...c, only: types.length > 1 && c.types.length === 1 ? c.types[0] : null })),
    status: types.includes('tv') ? TV_STATUS : [],
    incomplete: [...new Set(per.flatMap((p) => p.failed))].concat(shared.languages.length ? [] : ['languages'], shared.regions.length ? [] : ['regions']),
  };
}

async function listSearch(kind, q) {
  const query = String(q || '').trim().slice(0, 80);
  if (!query) return [];
  if (kind !== 'keyword' && kind !== 'company') throw bad('Search keywords or companies');
  const r = await seerr('GET', `/search/${kind}`, { query: { query, page: 1 } });
  return (r.results || []).slice(0, 12).map((x) => ({ id: x.id, name: x.name, ...(x.origin_country ? { country: x.origin_country } : {}) }));
}

// ---------------------------------------------------------------- easy setup
//
// Find Seerr on the network, then sign in the way Seerr's own login page does
// (Plex, Jellyfin/Emby or a local account). An admin's session can read the
// API key from Seerr's settings: Reelseerr stores the key, logs out, and never
// keeps the password or the Plex token. Pasting an API key still works too.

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
    host && `http://${host}:5055`, // same machine as Reelseerr, as the browser sees it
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

async function signIn(b) {
  if (locked.has('apiKey')) throw bad('The Seerr API key is set by an environment variable');
  const base = locked.has('seerrUrl') ? CFG.seerrUrl : checkUrl(trimUrl(b.seerrUrl), 'Seerr URL', true);
  let p;
  let body;
  if (b.method === 'plex') {
    if (!b.authToken) throw bad('The Plex sign-in did not finish');
    p = '/auth/plex';
    body = { authToken: String(b.authToken) };
  } else if (b.method === 'local') {
    p = '/auth/local';
    body = { email: String(b.email || '').trim(), password: String(b.password || '') };
    if (!body.email || !body.password) throw bad('Enter your email and password');
  } else if (b.method === 'jellyfin') {
    p = '/auth/jellyfin';
    body = { username: String(b.username || '').trim(), password: String(b.password || '') };
    if (!body.username) throw bad('Enter your username');
  } else {
    throw bad('Unknown sign-in method');
  }

  let login;
  try {
    login = await seerrSession(base, 'POST', p, { body });
  } catch (e) {
    throw bad(`Can't reach Seerr at ${base} (${e.cause?.code || e.message})`);
  }
  if (!login.res.ok) {
    throw bad([401, 403].includes(login.res.status) ? 'Seerr rejected this sign-in' : login.data?.message || `Seerr sign-in failed (${login.res.status})`);
  }
  const cookie = login.res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  if (!cookie) throw bad('Seerr signed you in but opened no session');

  try {
    const user = login.data || {};
    const name = user.displayName || user.username || user.plexUsername || user.jellyfinUsername || user.email || 'this account';
    const main = await seerrSession(base, 'GET', '/settings/main', { cookie });
    if (!main.res.ok || !main.data?.apiKey) {
      throw bad(`Signed in as ${name}, but only a Seerr admin can connect Reelseerr. Sign in with an admin account, or use an API key.`);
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
    const out = await saveSettings(next);
    log(`connected to Seerr at ${base} by signing in (${b.method}) as ${name}`);
    return { ...out, signedInAs: name };
  } finally {
    seerrSession(base, 'POST', '/auth/logout', { cookie }).catch(() => {});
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

function stats(v) {
  const counts = { add: 0, skip: 0, later: 0, unplayable: 0 };
  for (const key of Object.keys(v.decisions)) {
    if (!isDecided(v, key)) continue; // also drops expired entries
    const a = v.decisions[key].action;
    if (a in counts) counts[a] += 1;
  }
  return counts;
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

// ---------------------------------------------------------------- HTTP

// Whose feed a request is for. For now everyone is the API key's owner.
async function viewerFor(req) {
  const id = await keyOwner();
  return getViewer(id);
}

const PUBLIC = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

function send(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}

async function readJson(req) {
  if (!(req.headers['content-type'] || '').startsWith('application/json')) throw new SeerrError(415, 'expected application/json');
  // Decode once at the end: a character split across chunks must not be mangled.
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1e5) throw new SeerrError(413, 'body too large');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  let data;
  try {
    data = JSON.parse(raw || '{}');
  } catch {
    throw new SeerrError(400, 'invalid JSON');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new SeerrError(400, 'expected a JSON object');
  return data;
}

async function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.slice(1);
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 404, { error: 'not found' });
  try {
    const [data, st] = await Promise.all([fsp.readFile(file), fsp.stat(file)]);
    // Revalidate every time, so an upgrade (or a new icon) shows up on reload.
    const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
    if (res.req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', ETag: etag, 'Cache-Control': 'no-cache' });
    res.end(data);
  } catch {
    send(res, 404, { error: 'not found' });
  }
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://x');
  } catch {
    return send(res, 400, { error: 'bad request' }); // e.g. "GET //": must not crash the server
  }
  try {
    if (url.pathname === '/healthz') return send(res, 200, { ok: true });
    if (url.pathname === '/api/config' && req.method === 'GET') {
      const v = configured() ? await viewerFor(req).catch(() => null) : null;
      return send(res, 200, {
        configured: configured(),
        language: CFG.language,
        defaultSection: CFG.defaultSection,
        laterDays: CFG.laterDays,
        seerrUrl: publicSeerrUrl(),
        sections: sectionDefs().filter(sectionShown).map(({ id, label, list }) => ({ id, label, list: Boolean(list), mediaTypes: list ? listTypes(list).filter((t) => CFG.mediaTypes.includes(t)) : undefined })),
        stats: v ? stats(v) : null,
        version: VERSION,
      });
    }
    if (url.pathname === '/api/settings' && req.method === 'GET') {
      if (configured() && !CFG.region) await streamingRegion(); // so the page can show Seerr's region
      return send(res, 200, publicSettings());
    }
    if (url.pathname === '/api/settings' && req.method === 'POST') return send(res, 200, await saveSettings(await readJson(req)));
    if (url.pathname === '/api/settings/test' && req.method === 'POST') {
      const b = await readJson(req);
      const base = locked.has('seerrUrl') ? CFG.seerrUrl : checkUrl(trimUrl(b.seerrUrl), 'Seerr URL', true);
      return send(res, 200, await testConnection(base, keyFor(base, locked.has('apiKey') ? '' : String(b.apiKey || '').trim())));
    }
    if (url.pathname === '/api/setup/discover' && req.method === 'GET') return send(res, 200, { found: await discover(req.headers.host) });
    if (url.pathname === '/api/setup/info' && req.method === 'GET') {
      const base = checkUrl(trimUrl(url.searchParams.get('url')), 'Seerr URL', true);
      return send(res, 200, { info: await seerrInfo(base) });
    }
    if (url.pathname === '/api/setup/signin' && req.method === 'POST') return send(res, 200, await signIn(await readJson(req)));
    if (url.pathname === '/api/lists' && req.method === 'GET') return send(res, 200, { lists, max: MAX_LISTS });
    if (url.pathname === '/api/lists' && req.method === 'POST') return send(res, 200, await putList((await readJson(req)).list));
    if (url.pathname === '/api/lists/delete' && req.method === 'POST') return send(res, 200, await deleteList(String((await readJson(req)).id || '')));
    if (url.pathname.startsWith('/api/lists/') && !configured()) return send(res, 503, { error: 'not connected to Seerr yet', setup: true });
    if (url.pathname === '/api/lists/preview' && req.method === 'POST') return send(res, 200, await previewList((await readJson(req)).list));
    if (url.pathname === '/api/lists/options' && req.method === 'GET') {
      return send(res, 200, await listOptions(url.searchParams.get('types'), String(url.searchParams.get('region') || '').toUpperCase()));
    }
    if (url.pathname === '/api/lists/search' && req.method === 'GET') {
      return send(res, 200, { results: await listSearch(url.searchParams.get('kind'), url.searchParams.get('q')) });
    }
    if (url.pathname === '/api/profiles' && req.method === 'GET') return send(res, 200, await profiles());
    if (url.pathname === '/api/seerr/users' && req.method === 'GET') return send(res, 200, { users: await seerrUsers() });
    if (url.pathname === '/api/stats' && req.method === 'GET') return send(res, 200, stats(await viewerFor(req)));
    if (url.pathname === '/api/history/clear' && req.method === 'POST') return send(res, 200, clearHistory(await viewerFor(req), (await readJson(req)).actions));
    if (url.pathname.startsWith('/api/') && ['/api/feed', '/api/action', '/api/undo'].includes(url.pathname) && !configured()) {
      return send(res, 503, { error: 'not connected to Seerr yet', setup: true });
    }
    if (url.pathname === '/api/feed' && req.method === 'GET') {
      const n = Math.min(Math.max(Number(url.searchParams.get('n')) || 4, 1), 10);
      const exclude = new Set((url.searchParams.get('exclude') || '').split(',').filter(Boolean));
      const sec = (await viewerFor(req)).sections.get(url.searchParams.get('section') || 'foryou');
      if (!sec) return send(res, 404, { error: 'unknown section' });
      const items = await feed(sec, n, exclude);
      // Empty because Seerr is failing right now, not because the section ran dry.
      const failing = !items.length && (Date.now() - sec.failedAt < 60 * 1000 || Object.values(sec.sources).some((s) => s.retryAt > Date.now()));
      return send(res, 200, { items, failing });
    }
    if (url.pathname === '/api/item' && req.method === 'GET') {
      if (!configured()) return send(res, 503, { error: 'not connected to Seerr yet', setup: true });
      return send(res, 200, await oneItem(await viewerFor(req), url.searchParams.get('key')));
    }
    if (url.pathname === '/api/release' && req.method === 'POST') {
      // Titles a page had queued but never showed (e.g. after switching section).
      const { keys } = await readJson(req);
      release(await viewerFor(req), keys);
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/api/action' && req.method === 'POST') return send(res, 200, await act(await viewerFor(req), await readJson(req)));
    if (url.pathname === '/api/undo' && req.method === 'POST') return send(res, 200, await undo(await viewerFor(req), await readJson(req)));
    if (req.method === 'GET' && !url.pathname.startsWith('/api/')) return serveStatic(res, url.pathname);
    send(res, 404, { error: 'not found' });
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) log(`${req.method} ${url.pathname} failed:`, e.message);
    send(res, status >= 400 && status < 600 ? status : 500, { error: e.message });
  }
});

loadState();
server.listen(PORT, () => {
  if (configured()) viewerFor(null).catch(() => {}); // warm up the owner's feeds
  log(`Reelseerr ${VERSION} listening on :${PORT}` + (configured() ? `, Seerr at ${CFG.seerrUrl}, language ${CFG.language}` : ', not connected to Seerr yet: open the page to set it up'));
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    clearTimeout(saveTimer);
    try {
      writeStateSync();
    } catch {
      /* best effort */
    }
    process.exit(0);
  });
}
