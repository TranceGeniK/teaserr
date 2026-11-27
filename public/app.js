'use strict';

const $ = (id) => document.getElementById(id);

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

// ------------------------------------------------------------ API

async function api(path, body) {
  const res = await fetch(path, body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : undefined);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function fillQueue() {
  if (fetching || exhausted) return fetching;
  const exclude = [...queue, current?.item].filter(Boolean).map((i) => i.key).join(',');
  fetching = api(`api/feed?n=5&exclude=${encodeURIComponent(exclude)}`)
    .then(({ items }) => {
      const have = new Set([...queue, current?.item].filter(Boolean).map((i) => i.key));
      const fresh = items.filter((i) => !have.has(i.key));
      if (!items.length) exhausted = true;
      queue.push(...fresh);
      for (const it of fresh.slice(0, 2)) if (it.backdrop) new Image().src = it.backdrop; // warm the cache
    })
    .catch((e) => toast(`Couldn't load the feed: ${e.message}`, { error: true }))
    .finally(() => { fetching = null; });
  return fetching;
}

// ------------------------------------------------------------ YouTube player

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
  if (muted) player.mute(); else player.unMute();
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
  $('mute').textContent = $('mute-m').textContent = m ? '🔇' : '🔊';
  if (player?.mute) m ? player.mute() : player.unMute();
}

// ------------------------------------------------------------ feed flow

function render(item) {
  $('title').textContent = item.title;
  $('year').textContent = item.year ? `(${item.year})` : '';
  $('reason').textContent = item.reason || '';
  const meta = [];
  if (item.rating) meta.push(`★ ${item.rating}`);
  meta.push(item.mediaType === 'tv' ? (item.seasons ? `Series · ${item.seasons} season${item.seasons > 1 ? 's' : ''}` : 'Series') : 'Movie');
  if (item.runtime) meta.push(`${item.runtime} min`);
  if (item.genres.length) meta.push(item.genres.slice(0, 3).join(', '));
  if (!item.released) meta.push('Not released yet');
  $('meta').textContent = meta.join(' · ');
  $('tagline').textContent = item.tagline;
  $('overview').textContent = item.overview;
  $('seerr-link').href = item.seerrLink;
  $('backdrop').style.backgroundImage = item.backdrop ? `url("${item.backdrop}")` : 'none';
  $('info').scrollTop = 0;
  document.title = `${item.title} · Reelseerr`;
}

async function show(item) {
  current = { item, vi: 0 };
  render(item);
  await playerReady;
  playVideo();
  if (queue.length < LOW_WATER) fillQueue();
}

async function next() {
  clearTimeout(stallTimer);
  current = null;
  if (!queue.length) await fillQueue();
  if (!queue.length) {
    player?.stopVideo?.();
    $('empty').classList.remove('hidden');
    // Check again in a while: new titles show up as lists refresh.
    setTimeout(() => {
      exhausted = false;
      $('empty').classList.add('hidden');
      next();
    }, 10 * 60 * 1000);
    return;
  }
  show(queue.shift());
}

function flash(btn) {
  btn.classList.add('flash');
  setTimeout(() => btn.classList.remove('flash'), 250);
}

const LABEL = { add: 'Requested', skip: 'Skipped', later: 'Saved for later' };

function decide(action) {
  if (!current) return;
  const item = current.item;
  flash($(`btn-${action}`));
  next();
  api('api/action', { mediaType: item.mediaType, tmdbId: item.tmdbId, action, title: item.title })
    .then(() => {
      lastAction = { item, action };
      toast(`${LABEL[action]}: ${item.title}`, { undo: true });
    })
    .catch((e) => toast(`Couldn't ${action === 'add' ? 'request' : action} ${item.title}: ${e.message}`, { error: true }));
}

async function undo() {
  if (!lastAction) return;
  const { item } = lastAction;
  lastAction = null;
  try {
    await api('api/undo', { mediaType: item.mediaType, tmdbId: item.tmdbId });
    if (current) queue.unshift(current.item);
    toast(`Back to ${item.title}`);
    show(item);
  } catch (e) {
    toast(`Couldn't undo: ${e.message}`, { error: true });
  }
}

// ------------------------------------------------------------ toast

let toastTimer = null;
function toast(msg, { undo: canUndo = false, error = false } = {}) {
  $('toast-msg').textContent = msg;
  $('toast-undo').classList.toggle('hidden', !canUndo);
  $('toast').classList.toggle('error', error);
  $('toast').classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.add('hidden'), error ? 6000 : 4000);
}

// ------------------------------------------------------------ input

$('btn-skip').onclick = () => decide('skip');
$('btn-later').onclick = () => decide('later');
$('btn-add').onclick = () => decide('add');
$('toast-undo').onclick = undo;
$('mute').onclick = $('mute-m').onclick = () => setMuted(!muted);

document.addEventListener('keydown', (e) => {
  if (!started || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  const map = {
    arrowright: () => decide('skip'), j: () => decide('skip'),
    arrowup: () => decide('add'), a: () => decide('add'),
    arrowdown: () => decide('later'), l: () => decide('later'),
    arrowleft: undo, z: undo, backspace: undo,
    ' ': togglePause, k: togglePause,
    m: () => setMuted(!muted),
  };
  if (map[k]) {
    e.preventDefault();
    map[k]();
  }
});

// Clicking the YouTube player moves keyboard focus into its iframe, which
// would swallow the shortcuts: hand focus back to the page.
window.addEventListener('blur', () => {
  setTimeout(() => {
    if (document.activeElement?.tagName === 'IFRAME') document.activeElement.blur();
    window.focus();
  }, 0);
});

// Horizontal swipes on the details panel (never over the player):
// left = skip, right = add. Vertical movement stays free for scrolling.
(() => {
  const g = $('panel');
  let x0 = 0, y0 = 0, tracking = false;
  g.addEventListener('touchstart', (e) => {
    if (e.target.closest('button, a')) return;
    tracking = true;
    x0 = e.touches[0].clientX;
    y0 = e.touches[0].clientY;
  }, { passive: true });
  g.addEventListener('touchend', (e) => {
    if (!tracking) return;
    tracking = false;
    const t = e.changedTouches[0];
    const dx = t.clientX - x0, dy = t.clientY - y0;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) decide(dx > 0 ? 'add' : 'skip');
  }, { passive: true });
})();

$('btn-start').onclick = async () => {
  // A user gesture is required before the browser lets videos play with sound.
  started = true;
  $('start').classList.add('hidden');
  setMuted(muted);
  await (queue.length ? null : fillQueue());
  next();
};

// ------------------------------------------------------------ boot

(async () => {
  try {
    ({ language } = await api('api/config'));
  } catch { /* keep defaults */ }
  setMuted(muted);
  loadYouTube();
  fillQueue();
})();
