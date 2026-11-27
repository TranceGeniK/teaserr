'use strict';

const { CFG, log } = require('./config');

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

// Another Seerr, key or region: nothing cached from before still holds.
function clearSeerrCaches() {
  detailsCache.clear();
  ratingsCache.clear();
  seerrRegion = { t: 0, value: null };
  profilesCache = { t: 0, data: null };
}
const seerrRegionValue = () => seerrRegion.value;

module.exports = { SeerrError, isBadTitle, seerr, detailsCache, DETAILS_TTL, details, pickVideos, ratings, streamingRegion, providersFor, profiles, clearSeerrCaches, seerrRegionValue };
