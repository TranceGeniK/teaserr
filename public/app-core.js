'use strict';
// Shared state, the API helper, the trailer queue and the YouTube player.
// Classic scripts, loaded in order by index.html: they share one global scope.

const LOW_WATER = 3; // fetch more when the queue gets this short
const STALL_MS = 9000; // a video that hasn't started by then is treated as broken

let player = null;
let playerReady = null; // Promise resolved when the YouTube player is ready
let started = false;
let queue = [];
let current = null; // { item, vi } — vi = index into item.videos
let fetching = null;
let exhausted = false;
let lastAction = null; // { item, action } for undo
let stallTimer = null;
let muted = localStorage.getItem('reelseerr.muted') === '1';
let language = 'en';
let sections = [{ id: 'foryou', label: 'For you' }];
let section = 'trending';
let laterDays = 14;
let generation = 0; // bumped on section switch, so stale fetches are ignored
let emptyTimer = null;
let profileInfo = { movie: null, tv: null }; // from api/profiles
let me = null; // the signed-in person: { id, name, admin }
let heldKey = null; // title playing when the section changed: kept out of the next fetch
let feedError = null; // why the last feed request failed (Seerr down, network); null once one works

// The next title's pictures, fetched while this one plays, so Skip/Add/Later
// show it whole at once. Each image is held until it's loaded.
const warming = new Set();
let warmedKey = null;
function warmNext() {
  const it = queue[0];
  if (!it || it.key === warmedKey) return;
  warmedKey = it.key;
  const cast = DESKTOP.matches ? (it.cast || []).map((p) => p.photo) : []; // the row is desktop only
  const urls = [it.poster, it.backdrop, ambSrc(it), ...(it.providers?.stream || []).map((s) => s.logo), ...cast];
  for (const url of urls.filter(Boolean)) {
    const img = new Image();
    warming.add(img);
    img.src = url;
    // Decoded too: the decision swap pictures the next details at once.
    img.decode().catch(() => {}).finally(() => warming.delete(img));
  }
}

function fillQueue() {
  if (fetching || exhausted) return fetching;
  const gen = generation;
  const exclude = [...queue, current?.item].filter(Boolean).map((i) => i.key).concat(heldKey || []).join(',');
  const held = heldKey;
  fetching = api(`api/feed?section=${section}&n=5&exclude=${encodeURIComponent(exclude)}`)
    .then(({ items, failing }) => {
      if (held && held === heldKey) {
        // Now that the new section has moved past it, let it come back later.
        heldKey = null;
        api('api/release', { keys: [held] }).catch(() => {});
      }
      if (gen !== generation) {
        // Section changed while loading: hand these back untouched.
        api('api/release', { keys: items.map((i) => i.key) }).catch(() => {});
        return;
      }
      const have = new Set([...queue, current?.item].filter(Boolean).map((i) => i.key));
      const fresh = items.filter((i) => !have.has(i.key));
      // Empty because Seerr is failing right now, not because the section ran dry.
      feedError = failing ? "Seerr isn't answering right now." : null;
      if (!items.length && !failing) exhausted = true;
      queue.push(...fresh);
      renderLandingNote(); // after the push: it hides once trailers are ready
      if (!started) renderHero();
      for (const it of fresh.slice(0, 2)) if (it.backdrop) new Image().src = it.backdrop; // warm the cache
      warmNext();
    })
    .catch((e) => {
      if (gen !== generation) return;
      feedError = e.message;
      // With nothing to play, the "can't load" screen (or the landing page's note) says it and stays.
      if (started && (current || queue.length)) toast(`Couldn't load more trailers: ${e.message}`, { error: true });
      renderLandingNote();
    })
    .finally(() => { if (gen === generation) fetching = null; });
  return fetching;
}

function loadYouTube() {
  playerReady = new Promise((resolve) => {
    window.onYouTubeIframeAPIReady = () => {
      player = new YT.Player('player', {
        width: '100%',
        height: '100%',
        playerVars: {
          autoplay: 1,
          controls: 1,
          disablekb: 1,
          fs: 1,
          rel: 0,
          playsinline: 1,
          iv_load_policy: 3,
          hl: language,
          cc_lang_pref: language,
          origin: location.origin,
        },
        events: {
          onReady: () => resolve(),
          onStateChange: onPlayerState,
          onError: onPlayerError,
        },
      });
    };
  });
  const s = document.createElement('script');
  s.src = 'https://www.youtube.com/iframe_api';
  document.head.appendChild(s);
}

function onPlayerState(e) {
  const S = YT.PlayerState;
  if (e.data === S.PLAYING) {
    clearTimeout(stallTimer);
  } else if (e.data === S.ENDED) {
    // Watched to the end without choosing: move on, it may come back another day.
    const item = current?.item;
    if (item) api('api/action', { mediaType: item.mediaType, tmdbId: item.tmdbId, action: 'seen' }).catch(() => {});
    next();
  }
}

function onPlayerError() {
  // 2/5/100/101/150: bad id, HTML5 issue, removed, or embedding disabled.
  current && (current.broken = (current.broken || 0) + 1);
  tryNextVideo();
}

function tryNextVideo() {
  clearTimeout(stallTimer);
  if (!current) return;
  current.vi += 1;
  if (current.vi < current.item.videos.length) {
    playVideo();
    return;
  }
  // Only hide the title when YouTube said every video is unplayable. A stall
  // (slow network, autoplay blocked) just moves on without remembering anything.
  const item = current.item;
  if (current.broken === item.videos.length) {
    api('api/action', { mediaType: item.mediaType, tmdbId: item.tmdbId, action: 'unplayable', title: item.title }).catch(() => {});
  }
  next();
}

function playVideo() {
  const id = current.item.videos[current.vi];
  player.loadVideoById({ videoId: id });
  if (muted || autoplayMuted) player.mute(); else player.unMute();
  clearTimeout(stallTimer);
  stallTimer = setTimeout(() => {
    const st = player.getPlayerState?.();
    if (st !== YT.PlayerState.PLAYING && st !== YT.PlayerState.PAUSED) tryNextVideo();
  }, STALL_MS);
}

function togglePause() {
  if (!player || !current) return;
  const st = player.getPlayerState();
  if (st === YT.PlayerState.PLAYING || st === YT.PlayerState.BUFFERING) player.pauseVideo();
  else player.playVideo();
}

function setMuted(m) {
  muted = m;
  localStorage.setItem('reelseerr.muted', m ? '1' : '0');
  $('mute').textContent = m ? '🔇' : '🔊';
  if (player?.mute) m ? player.mute() : player.unMute();
}
