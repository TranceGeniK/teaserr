'use strict';

const { CFG, log } = require('./config');
const { details, isBadTitle, seerr } = require('./seerr');

// mediaInfo.status: 1 unknown, 2 pending, 3 processing, 4 partly available,
// 5 available, 6 blocklisted, 7 deleted (Seerr's MediaStatus)
const WANTED_STATUS = new Set([undefined, null, 1, 7]);
const MAX_PAGES = 25;

// query(): what to send besides the page. Seerr reads `language` on
// /discover/movies and /discover/tv as the ORIGINAL language filter, so those
// lists must not get the display language.
function makeListSource({ id, reason, path: p, mediaType: fixedType, query = () => ({ language: CFG.language }) }) {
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
      const outage = results.every((l) => l === null);
      if (keepFailedSeeds(this, seeds, results) && outage) throw new Error('could not load recommendations');
      const lists = results.map((l) => l || []);
      for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (l[i]) this.buf.push(l[i]);
      return true;
    },
    fromSeed(seed) {
      this.usedSeeds.add(`${seed.mediaType}:${seed.id}`);
      return recommendationsFor(seed);
    },
  };
  v.recSources.add(src);
  return src;
}

// Seerr hiccup on a seed: keep it for a retry instead of using it up, but
// only a few times (Seerr answers 500 for titles TMDB no longer has).
// Every seed failing looks like Seerr being down: allow a longer outage.
// True when some seed will be tried again.
function keepFailedSeeds(src, seeds, results) {
  const outage = results.every((l) => l === null);
  let retrying = false;
  seeds.forEach((s, i) => {
    if (results[i] !== null) return;
    const k = `${s.mediaType}:${s.id}`;
    const fails = (src.seedFails.get(k) || 0) + 1;
    src.seedFails.set(k, fails);
    if (fails < (outage ? 10 : 3)) {
      src.usedSeeds.delete(k);
      retrying = true;
    }
  });
  return retrying;
}

// A seed's recommendations, or null when worth retrying.
async function recommendationsFor(seed) {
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
}

const SOURCE_FACTORIES = {
  recs: (v) => makeRecSource(v),
  trending: () => makeListSource({ id: 'trending', reason: 'Trending', path: '/discover/trending' }),
  movies: () => makeListSource({ id: 'movies', reason: 'Popular movie', path: '/discover/movies', mediaType: 'movie', query: () => ({}) }),
  tv: () => makeListSource({ id: 'tv', reason: 'Popular series', path: '/discover/tv', mediaType: 'tv', query: () => ({}) }),
  upMovies: () => makeListSource({ id: 'upMovies', reason: 'Coming soon', path: '/discover/movies/upcoming', mediaType: 'movie' }),
  upTv: () => makeListSource({ id: 'upTv', reason: 'Coming soon', path: '/discover/tv/upcoming', mediaType: 'tv' }),
};

module.exports = { WANTED_STATUS, makeListSource, SOURCE_FACTORIES };
