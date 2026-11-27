'use strict';

const { CFG, configured, log, publicSeerrUrl } = require('./config');
const { MEDIA, listQuery } = require('./lists');
const { DETAILS_TTL, SeerrError, details, detailsCache, isBadTitle, pickVideos, providersFor, ratings, streamingRegion } = require('./seerr');
const { SOURCE_FACTORIES, WANTED_STATUS, makeListSource } = require('./sources');
const { isDecided } = require('./state');

const SERVED_TTL = 2 * 3600 * 1000;

const RESET_MS = 6 * 3600 * 1000;

function makeSection(def, v) {
  const factories = def.list
    ? Object.fromEntries(MEDIA.map((t) => [`list-${t}`, () => makeListSource({ id: `list-${t}`, reason: def.list.name, path: `/discover/${t === 'movie' ? 'movies' : 'tv'}`, mediaType: t, query: () => listQuery(def.list, t) })]))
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

// Top-billed actors, in billing order (Seerr's details already carry the credits).
const castOf = (d) => (d.credits?.cast || []).slice(0, 8).map((p) => ({
  name: p.name,
  character: p.character || '',
  photo: p.profilePath ? `https://image.tmdb.org/t/p/w185${p.profilePath}` : null,
  url: `https://www.themoviedb.org/person/${p.id}`,
}));

function toItem(c, d, { videos, ratings: ratingList = [], region = null }) {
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
    cast: castOf(d),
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

// Next candidates off the section's lists, reserved before the async details call.
async function pickBatch(sec, { want, exclude, gen }) {
  const batch = [];
  const seen = new Set();
  while (batch.length < want) {
    const c = await nextCandidate(sec, gen);
    if (!c) break;
    const key = `${c.mediaType}:${c.id}`;
    if (seen.has(key) || exclude.has(key) || !eligible(sec.v, c)) continue;
    seen.add(key);
    sec.v.served.set(key, Date.now());
    batch.push(c);
  }
  return batch;
}

// A playable title as the page shows it, or null without a good enough trailer.
async function buildItem(c, d, region) {
  const videos = pickVideos(d);
  if (!videos.length) return null;
  return toItem(c, d, { videos, ratings: await ratings(c.mediaType, c.id, d), region });
}

// failed: Seerr hiccups, not bad titles. outage: nothing Seerr answered for in
// this batch, so it looks down, not just slow on one title. One failure next to
// cache hits alone says nothing about Seerr being down (cache hits don't say it's up).
async function buildBatch(sec, batch, { gen, region }) {
  const failed = [];
  let answered = 0;
  const items = await Promise.all(batch.map(async (c) => {
    const hit = detailsCache.get(`${c.mediaType}:${c.id}`);
    const cached = Boolean(hit && Date.now() - hit.t < DETAILS_TTL);
    try {
      const d = await details(c.mediaType, c.id);
      if (!cached) answered += 1;
      return WANTED_STATUS.has(d.mediaInfo?.status) ? await buildItem(c, d, region) : null;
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
  }));
  const outage = failed.length > 0 && answered === 0 && (failed.length > 1 || failed.length === batch.length);
  return { items: items.filter(Boolean), failed, outage };
}

// Give failed titles back instead of losing them, but only a few times (a title
// that always fails would come back forever); a longer outage gets more tries.
function requeue(sec, failed, { gen, outage }) {
  for (const c of failed) {
    c.retries = (c.retries || 0) + 1;
    if (gen === feedGeneration && c.retries < (outage ? 10 : 3)) sec.requeue.push(c);
  }
  if (failed.length && gen === feedGeneration) sec.failedAt = Date.now(); // requeued titles wait a minute
}

// Built one too many: they're already off the source lists and reserved, so
// keep them ready instead of losing them until the section resets. Otherwise
// settings reset the feeds: served was cleared, nothing to give back. A list
// edited or deleted meanwhile: free them for the other sections.
function keepExtra(sec, items, gen) {
  if (gen !== feedGeneration) return;
  for (const it of items) {
    if (sec.dead) sec.v.served.delete(it.key);
    else sec.ready.push(it);
  }
}

async function buildFeed(sec, n, exclude) {
  const out = [];
  const gen = feedGeneration;
  const region = await streamingRegion();
  for (let rounds = 0; out.length < n && rounds < 12; rounds++) {
    const batch = await pickBatch(sec, { want: Math.max(n - out.length, 3) + 2, exclude, gen });
    if (!batch.length) break;
    const { items, failed, outage } = await buildBatch(sec, batch, { gen, region });
    requeue(sec, failed, { gen, outage });
    const room = n - out.length;
    out.push(...items.slice(0, room));
    keepExtra(sec, items.slice(room), gen);
    if (gen !== feedGeneration) break; // settings reset the feeds meanwhile
    // Seerr down: don't burn through the rest of the lists. One slow title
    // alone must not cut the feed short.
    if (outage) break;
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
  const item = await buildItem({ mediaType, id, reason: '' }, d, await streamingRegion());
  if (!item) throw new SeerrError(404, 'no trailer for this title');
  v.served.set(key, Date.now());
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

let feedGeneration = 0;
const generation = () => feedGeneration;
const nextGeneration = () => { feedGeneration += 1; };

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

module.exports = { makeSection, maybeResetSection, sectionShown, oneItem, topUp, feed, release, generation, nextGeneration };
