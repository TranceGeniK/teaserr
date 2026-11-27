'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { CONFIG_DIR, bad, writeJsonFile } = require('./config');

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

const arr = (v) => (Array.isArray(v) ? v : []);
const ids = (v, max) => [...new Set(arr(v).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, max);
const unique = (v, max) => [...new Set(v)].slice(0, max);
function named(v, max) {
  const seen = new Set();
  return arr(v)
    .filter((x) => x && Number.isInteger(Number(x.id)) && Number(x.id) > 0 && !seen.has(Number(x.id)) && seen.add(Number(x.id)))
    .slice(0, max)
    .map((x) => ({ id: Number(x.id), name: String(x.name || x.id).slice(0, 60) }));
}
function num(v, [lo, hi], what) {
  if (v === '' || v == null) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < lo || n > hi) throw bad(`${what} must be between ${lo} and ${hi}`);
  return n;
}
function date(v, what) {
  if (!v) return '';
  const d = String(v);
  // Round trip: Date.parse() takes 2024-02-31 and rolls it over.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d)) || new Date(d).toISOString().slice(0, 10) !== d) throw bad(`${what} must be a date like 2024-01-31`);
  return d;
}

// Older lists.json: one mediaType, TMDB sort names, genre ids, one original language.
function listContent(raw, mediaTypes, typesIn) {
  const legacySort = Object.keys(LIST_SORTS).find((k) => Object.values(LIST_SORTS[k]).includes(raw.sortBy));
  const sort = LIST_SORTS[raw.sort] ? raw.sort : legacySort || 'popular';
  const genres = arr(raw.genres).map((g) => {
    if (typeof g === 'string') return GENRE.has(g) ? g : null;
    return GENRES.find((x) => x[typesIn[0]] === Number(g))?.key || null; // legacy: an id of the list's one type
  });
  return {
    sort: sortsFor(mediaTypes).includes(sort) ? sort : 'popular',
    genres: unique(genres.filter(Boolean), 24),
    genreMode: raw.genreMode === 'all' ? 'all' : 'any',
    keywords: named(raw.keywords, 20),
    excludeKeywords: named(raw.excludeKeywords, 20),
    studio: mediaTypes.includes('movie') ? named(raw.studio ? [raw.studio] : [], 1)[0] || null : null,
  };
}

function listRanges(raw) {
  return {
    from: date(raw.from, 'Released from'),
    to: date(raw.to, 'Released until'),
    runtimeMin: num(raw.runtimeMin, [0, 600], 'Runtime'),
    runtimeMax: num(raw.runtimeMax, [0, 600], 'Runtime'),
    scoreMin: num(raw.scoreMin, [0, 10], 'TMDB score'),
    scoreMax: num(raw.scoreMax, [0, 10], 'TMDB score'),
    votesMin: num(raw.votesMin, [0, 1e6], 'Vote count'),
  };
}

function listPicks(raw, mediaTypes) {
  const langs = arr(raw.originalLanguages).concat(raw.originalLanguage ? [raw.originalLanguage] : []);
  const region = String(raw.region || '').toUpperCase();
  return {
    providers: ids(raw.providers, 50),
    certifications: unique(arr(raw.certifications).map(String).filter((c) => /^[\w+\-. ]{1,12}$/.test(c)), 20),
    originalLanguages: unique(langs.filter((c) => typeof c === 'string' && /^[a-z]{2}$/.test(c)), 20),
    status: mediaTypes.includes('tv') ? unique(arr(raw.status).map(Number).filter((n) => TV_STATUS.includes(n)), 6) : [],
    // Streaming services and content ratings are per country: the one they were picked for.
    region: /^[A-Z]{2}$/.test(region) ? region : '',
  };
}

function checkList(l) {
  if (l.from && l.to && l.from > l.to) throw bad('Released from is after Released until');
  for (const [lo, hi, what] of [[l.runtimeMin, l.runtimeMax, 'Runtime'], [l.scoreMin, l.scoreMax, 'TMDB score']]) {
    if (lo != null && hi != null && lo > hi) throw bad(`${what}: the minimum is above the maximum`);
  }
  if ((l.providers.length || l.certifications.length) && !l.region) throw bad('Streaming services and ratings need a region');
  if (!listTypes(l).length) throw bad('No title can match: the picked genres or studio rule out every media type');
}

function normalizeList(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('Bad list');
  const typesIn = Array.isArray(raw.mediaTypes) ? raw.mediaTypes : raw.mediaType ? [raw.mediaType] : [];
  const mediaTypes = MEDIA.filter((t) => typesIn.includes(t));
  if (!mediaTypes.length) throw bad('Pick movies, series or both');
  const name = String(raw.name || '').trim().replace(/\s+/g, ' ').slice(0, 40);
  if (!name) throw bad('Give the list a name');
  const l = {
    id: typeof raw.id === 'string' && /^[a-z0-9]{4,16}$/.test(raw.id) ? raw.id : crypto.randomBytes(4).toString('hex'),
    name,
    mediaTypes,
    ...listContent(raw, mediaTypes, typesIn),
    ...listRanges(raw),
    ...listPicks(raw, mediaTypes),
  };
  checkList(l);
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
const joined = (list, sep) => (list.length ? list.join(sep) : null);

function listQuery(l, type) {
  const movie = type === 'movie';
  const genreIds = [...new Set(l.genres.map((k) => GENRE.get(k)[type]).filter(Boolean))];
  const q = {
    sortBy: LIST_SORTS[l.sort][type] || 'popularity.desc',
    genre: joined(genreIds, l.genreMode === 'all' ? ',' : '|'),
    keywords: joined(l.keywords.map((k) => k.id), '|'),
    excludeKeywords: joined(l.excludeKeywords.map((k) => k.id), ','),
    studio: movie ? l.studio?.id : null,
    [movie ? 'primaryReleaseDateGte' : 'firstAirDateGte']: l.from || null,
    [movie ? 'primaryReleaseDateLte' : 'firstAirDateLte']: l.to || null,
    withRuntimeGte: l.runtimeMin,
    withRuntimeLte: l.runtimeMax,
    voteAverageGte: l.scoreMin,
    voteAverageLte: l.scoreMax,
    voteCountGte: l.votesMin,
    ...(l.providers.length ? { watchProviders: l.providers.join('|'), watchRegion: l.region } : {}),
    // A rating only one media type has (France: "10" is series only) just matches nothing on the other.
    ...(l.certifications.length ? { certification: l.certifications.join('|'), certificationCountry: l.region, certificationMode: 'exact' } : {}),
    language: joined(l.originalLanguages, '|'), // Seerr: original language here
    status: movie ? null : joined(l.status, '|'),
  };
  return Object.fromEntries(Object.entries(q).filter(([, v]) => v != null));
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

let lists = loadLists();
const getLists = () => lists;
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

module.exports = { MAX_LISTS, MEDIA, GENRES, sortsFor, TV_STATUS, normalizeList, typeExcluded, listTypes, listQuery, listDef, sectionDefs, commitLists, getLists };
