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
let sections = [{ id: 'foryou', label: 'For you' }];
let section = 'trending';
let laterDays = 14;
let generation = 0; // bumped on section switch, so stale fetches are ignored
let emptyTimer = null;
let profileInfo = { movie: null, tv: null }; // from api/profiles
let heldKey = null; // title playing when the section changed: kept out of the next fetch
let feedError = null; // why the last feed request failed (Seerr down, network); null once one works

// ------------------------------------------------------------ API

async function api(path, body) {
  const res = await fetch(path, body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : undefined);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
  return data;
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

// ------------------------------------------------------------ feed flow

// A short RGB-split flicker (CSS .glitch); restarts if already running.
function glitch(el) {
  if (!el) return;
  el.classList.remove('glitch');
  void el.offsetWidth; // restart the animation
  el.classList.add('glitch');
}

// Waiting for the feed: placeholder bars in the details column (never over the
// player) and no live-looking buttons.
function setLoading(on) {
  document.body.classList.toggle('loading', on);
  for (const id of ['btn-skip', 'btn-later', 'btn-add', 'profile']) $(id).disabled = on;
}

function render(item) {
  setLoading(false);
  $('title').textContent = item.title;
  glitch($('title').parentElement);
  $('year').textContent = item.year ? `(${item.year})` : '';
  $('btn-add').disabled = Boolean(item.status); // already requested or available
  $('reason').textContent = item.status ? (item.status === 5 ? 'Already available' : 'Already requested') : item.reason || '';
  renderRatings(item);
  renderProviders(item);
  const meta = [];
  if (item.rating && !item.ratings?.some((r) => r.id === 'tmdb')) meta.push(`★ ${item.rating}`);
  meta.push(item.mediaType === 'tv' ? (item.seasons ? `Series · ${item.seasons} season${item.seasons > 1 ? 's' : ''}` : 'Series') : 'Movie');
  if (item.runtime) meta.push(`${item.runtime} min`);
  if (item.genres.length) meta.push(item.genres.slice(0, 3).join(', '));
  if (!item.released) meta.push('Not released yet');
  $('meta').textContent = meta.join(' · ');
  $('tagline').textContent = item.tagline;
  const ov = $('overview');
  ov.textContent = item.overview;
  ov.classList.remove('open');
  // Long descriptions are clamped on desktop: click to read the rest.
  requestAnimationFrame(fitOverview);
  const poster = $('poster');
  if (item.poster) { poster.src = item.poster; poster.hidden = false; } else { poster.removeAttribute('src'); poster.hidden = true; }
  $('seerr-link').href = item.seerrLink;
  renderProfiles(item.mediaType);
  $('backdrop').style.backgroundImage = item.backdrop ? `url("${item.backdrop}")` : 'none';
  $('info').scrollTop = 0;
  document.title = `${item.title} · Reelseerr`;
}

const RATING_ICON = { tmdb: 'TMDB', imdb: 'IMDb', rt: '🍅', rta: '🍿' };

function renderRatings(item) {
  $('ratings').replaceChildren(...(item.ratings || []).map((r) => {
    const a = document.createElement('a');
    a.className = `rating ${r.id}${r.state ? ` ${r.state}` : ''}`;
    a.href = r.url;
    a.target = '_blank';
    a.rel = 'noopener';
    const votes = r.votes ? ` · ${r.votes >= 1000 ? `${Math.round(r.votes / 1000)}k` : r.votes} votes` : '';
    a.title = `${r.label}${r.state ? ` (${r.state})` : ''}${votes}`;
    const i = document.createElement('b');
    i.textContent = r.id === 'rt' && r.state === 'rotten' ? '🟢' : r.id === 'rta' && r.state === 'spilled' ? '🥤' : RATING_ICON[r.id];
    const v = document.createElement('span');
    v.textContent = r.value;
    a.append(i, v);
    return a;
  }));
}

function renderProviders(item) {
  const el = $('providers');
  const p = item.providers;
  if (!p || (!p.stream.length && !p.rentBuy)) {
    el.classList.add('hidden');
    el.replaceChildren();
    return;
  }
  el.href = p.link;
  el.title = `Where to watch in ${p.region} (JustWatch via TMDB)`;
  const label = document.createElement('span');
  label.className = 'prov-label';
  label.textContent = p.stream.length ? `Stream · ${p.region}` : `${p.region}`;
  const logos = p.stream.map((s) => {
    const i = document.createElement('img');
    i.src = s.logo;
    i.alt = s.name;
    i.title = s.kind === 'subscription' ? s.name : `${s.name} (${s.kind === 'ads' ? 'with ads' : 'free'})`;
    i.loading = 'lazy';
    return i;
  });
  const extra = [];
  if (p.more) extra.push(`+${p.more}`);
  if (p.rentBuy) extra.push(p.stream.length ? `+${p.rentBuy} rent/buy` : `Rent or buy on ${p.rentBuy} service${p.rentBuy > 1 ? 's' : ''}`);
  const more = document.createElement('span');
  more.className = 'prov-more';
  more.textContent = extra.join(' · ');
  el.replaceChildren(label, ...logos, ...(extra.length ? [more] : []));
  el.classList.remove('hidden');
}

async function show(item) {
  navSeq += 1; // a next() still waiting for the feed must not replace this title
  clearTimeout(emptyTimer);
  hideEmpty();
  current = { item, vi: 0 };
  render(item);
  setRoute(routeFor(item), false);
  await playerReady;
  // Back on the landing page, or another title took over, while the player loaded.
  if (!started || current?.item !== item) return;
  playVideo();
  if (queue.length < LOW_WATER) fillQueue();
}

let navSeq = 0; // bumped by every next()/show(), so a stale next() can tell it lost

async function next() {
  const seq = ++navSeq;
  clearTimeout(stallTimer);
  current = null;
  if (!queue.length) {
    if (started) {
      setLoading(true);
      player?.pauseVideo?.(); // the title just decided on shouldn't play on while we wait
    }
    await fillQueue();
  }
  // A section switch, an undo or the landing page took over while we waited.
  if (seq !== navSeq || !started) return;
  if (!queue.length) return showEmpty();
  hideEmpty();
  show(queue.shift());
}

// Nothing to play: either the section is used up, or the feed can't be loaded.
// Two different screens, so a Seerr outage doesn't read as "you've seen it all".
function showEmpty() {
  player?.stopVideo?.();
  setLoading(false);
  const failed = Boolean(feedError);
  const label = sections.find((s) => s.id === section)?.label || 'this section';
  const el = $('empty');
  const wasHidden = el.classList.contains('hidden') || el.dataset.kind !== (failed ? 'error' : 'empty');
  el.dataset.kind = failed ? 'error' : 'empty';
  $('empty-title').textContent = failed ? "Can't load trailers" : 'Nothing left for now';
  $('empty-msg').textContent = failed
    ? "Reelseerr couldn't get trailers from Seerr. It tries again on its own every minute."
    : `You've seen everything in ${label} for now. ${sections.length > 1 ? 'Try another section, or come back later.' : 'Come back later.'}`;
  $('empty-detail').textContent = failed ? feedError : '';
  $('empty-detail').classList.toggle('hidden', !failed);
  $('empty-tabs').classList.toggle('hidden', failed);
  const retry = $('empty-retry');
  retry.classList.toggle('hidden', !failed);
  retry.textContent = '↻ Try again';
  if (!failed && document.activeElement === retry) retry.blur(); // hidden now: Space must not press it
  el.classList.remove('hidden');
  if (failed && wasHidden) retry.focus();
  document.title = 'Reelseerr';
  setRoute(routeFor(null), false); // a reload here must not replay the title just decided on
  // Check again in a while: Seerr comes back, and new titles show up as lists refresh.
  clearTimeout(emptyTimer);
  emptyTimer = setTimeout(retryFeed, failed ? 60 * 1000 : 10 * 60 * 1000);
}

// Focus must not stay on a hidden Try again: Space would then press it (and
// skip the trailer that just started) instead of pausing.
function hideEmpty() {
  const el = $('empty');
  if (el.contains(document.activeElement)) document.activeElement.blur();
  el.classList.add('hidden');
}

// Keeps the screen up while it checks: next() swaps it for a trailer, or refreshes it.
function retryFeed() {
  clearTimeout(emptyTimer);
  exhausted = false;
  $('empty-retry').textContent = 'Trying…'; // not disabled: it would drop keyboard focus
  next();
}

// ------------------------------------------------------------ sections

function renderTabs() {
  // Same buttons in the tab bar and in the "nothing left" screen that covers it.
  for (const nav of [$('tabs'), $('empty-tabs')]) {
    const keep = nav.id === 'tabs' ? [$('home-link')] : []; // the logo stays first
    // "Nothing left" only offers the other sections.
    const list = nav.id === 'tabs' ? sections : sections.filter((s) => s.id !== section);
    nav.replaceChildren(...keep, ...list.map((s) => {
      const b = document.createElement('button');
      b.textContent = s.label;
      b.role = 'tab';
      b.title = `${s.label} (${sections.indexOf(s) + 1})`;
      b.setAttribute('aria-selected', String(s.id === section));
      b.onclick = () => switchSection(s.id);
      return b;
    }));
  }
  // Last tab: build a list of your own.
  $('tabs').append(Object.assign(document.createElement('a'), {
    href: 'lists.html', className: 'tab-add', textContent: '＋', title: 'Your lists: build a section with Seerr’s filters',
  }));
  $('tabs').lastChild.setAttribute('aria-label', 'Your lists');
  // Shortcut hint: as many number keys as sections (at most 9).
  const last = document.querySelector('#keys .k-last');
  if (last) last.textContent = String(Math.min(9, sections.length));
  // Compact layout (phone in landscape): the same sections as a dropdown.
  const sel = $('section-select');
  sel.replaceChildren(...sections.map((s) => {
    const o = document.createElement('option');
    o.value = s.id;
    o.textContent = s.label;
    return o;
  }));
  sel.value = section;
  // Narrow screens scroll the tab row: keep the active tab visible.
  $('tabs').querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

// Queues of the sections not shown right now: switching back is instant.
const parked = {};

function switchSection(id) {
  if (id === section || !sections.some((s) => s.id === id)) return;
  parked[section] = queue;
  // Switched again before the last fetch came back: nothing is playing, keep
  // holding the earlier title (its fetch hands it back). Otherwise give it back now.
  const playing = current?.item.key || null;
  if (playing && heldKey && heldKey !== playing) api('api/release', { keys: [heldKey] }).catch(() => {});
  heldKey = playing || heldKey;
  section = id;
  generation += 1;
  queue = parked[id] || [];
  delete parked[id];
  fetching = null;
  exhausted = false;
  feedError = null; // the new section gets its own try
  renderLandingNote();
  clearTimeout(emptyTimer);
  renderTabs();
  renderCards();
  if (started) {
    // Picked from the "nothing left"/"can't load" screen: show the loading state,
    // not that screen's old message (about the section just left) while this one loads.
    hideEmpty();
    next();
  } else {
    renderHero();
    if (queue.length < LOW_WATER) fillQueue();
  }
}

// On the landing page, load every section in the background so picking a
// card swaps the hero right away.
async function prefetchSections() {
  for (const s of sections) {
    if (started) return;
    // Lists load when picked: a narrow one would otherwise hold titles back for nothing.
    if (s.id === section || s.list || parked[s.id]?.length) continue;
    try {
      const { items } = await api(`api/feed?section=${s.id}&n=5`);
      if (s.id === section) {
        const have = new Set(queue.map((i) => i.key));
        queue.push(...items.filter((i) => !have.has(i.key)));
        renderLandingNote();
        renderHero();
      } else {
        parked[s.id] = (parked[s.id] || []).concat(items);
      }
      if (items[0]?.backdrop) new Image().src = items[0].backdrop; // ready for the hero
    } catch { /* the section loads normally when picked */ }
  }
}

function flash(btn) {
  btn.classList.add('flash');
  setTimeout(() => btn.classList.remove('flash'), 250);
}

// ------------------------------------------------------------ quality profile

// Reset to the server's default for every trailer; a change only applies to it.
function renderProfiles(mediaType) {
  const p = profileInfo[mediaType];
  const row = $('profile-row');
  if (!p || p.profiles.length < 2) {
    row.classList.add('hidden');
    return;
  }
  const sel = $('profile');
  sel.replaceChildren(...p.profiles.map((x) => {
    const o = document.createElement('option');
    o.value = String(x.id);
    o.textContent = x.id === p.defaultProfileId ? `${x.name} (default)` : x.name;
    return o;
  }));
  sel.value = String(p.defaultProfileId);
  row.classList.remove('hidden');
  row.classList.remove('changed');
}

$('profile').onchange = (e) => {
  const p = profileInfo[current?.item.mediaType];
  $('profile-row').classList.toggle('changed', Boolean(p) && Number(e.target.value) !== p.defaultProfileId);
  e.target.blur(); // give the arrow keys back to the shortcuts
};

function chosenProfile(mediaType) {
  const p = profileInfo[mediaType];
  if (!p || $('profile-row').classList.contains('hidden')) return null;
  const id = Number($('profile').value);
  return id === p.defaultProfileId ? null : p.profiles.find((x) => x.id === id) || null;
}

const LABEL = { add: 'Requested', skip: 'Skipped', later: 'Saved for later' };
let decideSeq = 0; // bumped by every decide(): only the latest reply may set lastAction
let toastedSeq = 0; // newest decide() whose result is on screen

// The last choice stays undoable from the Undo button once its message is gone.
function setLastAction(a) {
  lastAction = a;
  $('undo').disabled = !a;
  $('undo').title = a ? `Undo "${LABEL[a.action]}" for ${a.item.title} (←)` : 'Nothing to undo';
}

function decide(action) {
  if (!current) return;
  if (action === 'add' && $('btn-add').disabled) return; // already requested or available (swipes too)
  const item = current.item;
  const prof = action === 'add' ? chosenProfile(item.mediaType) : null;
  flash($(`btn-${action}`));
  // Until this one is saved, an undo must not reach back to the previous choice;
  // and a slow reply (an add) must not take Undo over from a later choice.
  const seq = ++decideSeq;
  setLastAction(null);
  $('toast-undo').classList.add('hidden');
  next();
  api('api/action', { mediaType: item.mediaType, tmdbId: item.tmdbId, action, title: item.title, profileId: prof?.id })
    .then(() => {
      const latest = seq === decideSeq;
      if (latest) setLastAction({ item, action });
      // A slow reply (an add) arriving after a later choice was confirmed covers
      // that toast and its Undo: then Undo must not act on a title no longer shown.
      if (seq < toastedSeq) setLastAction(null);
      toastedSeq = Math.max(toastedSeq, seq);
      toast(`${item.title}${prof ? ` (${prof.name})` : ''}`, { undo: latest, kind: action, label: LABEL[action] });
    })
    .catch((e) => {
      // Errors always show; Undo then no longer points at the title in the toast.
      if (seq < toastedSeq) setLastAction(null);
      toastedSeq = Math.max(toastedSeq, seq);
      toast(`Couldn't ${action === 'add' ? 'request' : action} ${item.title}: ${e.message}`, { error: true });
    });
}

async function undo() {
  if (!lastAction) return;
  const last = lastAction;
  const { item } = last;
  const seq = decideSeq;
  setLastAction(null);
  try {
    await api('api/undo', { mediaType: item.mediaType, tmdbId: item.tmdbId });
    toast(item.title, { kind: 'undo', label: 'Back to' });
    if (!started) {
      // Undone from the toast on the landing page: first in line, not playing behind it.
      queue.unshift(item);
      renderLandingNote(); // Start works again: no "can't load" alert
      renderHero();
      return;
    }
    if (current) queue.unshift(current.item);
    show(item);
  } catch (e) {
    // Network or Seerr hiccup: keep it undoable (Undo button, ←) unless a newer
    // choice took over meanwhile. A refusal (too late) stays final.
    // Same transient statuses the server retries on (isBadTitle in server.js).
    const transient = !e.status || e.status >= 500 || [401, 403, 408, 429].includes(e.status);
    if (transient && seq === decideSeq && !lastAction) setLastAction(last);
    toast(`Couldn't undo: ${e.message}`, { error: true });
  }
}

// ------------------------------------------------------------ toast

let toastTimer = null;
let toastMs = 4000;
// kind picks the neon color: add, skip, later, undo, or error.
function toast(msg, { undo: canUndo = false, error = false, kind = null, label = null } = {}) {
  const el = $('toast');
  const text = $('toast-msg');
  text.replaceChildren();
  if (label) {
    const b = document.createElement('b');
    b.className = 'toast-label';
    b.textContent = label;
    text.append(b, ' ');
  }
  text.append(msg);
  // New message: focus left on the old Undo (it stays even once hidden) would
  // otherwise hold this one open with nothing to re-arm it.
  if (el.contains(document.activeElement)) document.activeElement.blur();
  $('toast-undo').classList.toggle('hidden', !canUndo);
  el.dataset.kind = error ? 'error' : kind || 'info';
  el.classList.remove('hidden');
  glitch(el);
  toastMs = error ? 6000 : 4000;
  armToast();
}

const hideToast = () => $('toast').classList.add('hidden');
// It waits while pointed at or focused, so Undo can be reached without racing it.
let toastHovered = false;
function armToast() {
  clearTimeout(toastTimer);
  if (toastHovered || $('toast').contains(document.activeElement)) return; // pointerleave/focusout re-arm it
  toastTimer = setTimeout(hideToast, toastMs);
}
$('toast').addEventListener('pointerenter', () => { toastHovered = true; clearTimeout(toastTimer); });
$('toast').addEventListener('pointerleave', () => { toastHovered = false; armToast(); });
$('toast').addEventListener('focusin', () => clearTimeout(toastTimer));
// relatedTarget: where focus goes; still inside the toast means keep waiting.
$('toast').addEventListener('focusout', (e) => { if (!$('toast').contains(e.relatedTarget)) setTimeout(armToast, 0); });

// ------------------------------------------------------------ input

$('btn-skip').onclick = () => decide('skip');
$('btn-later').onclick = () => decide('later');
$('btn-add').onclick = () => decide('add');
$('toast-undo').onclick = $('undo').onclick = undo;
$('empty-retry').onclick = retryFeed;
// On that screen Space presses the focused button (Try again, a section): there's nothing to pause.
for (const ev of ['keydown', 'keyup']) {
  $('empty').addEventListener(ev, (e) => {
    if (e.key === ' ' && !$('empty').classList.contains('hidden')) e.stopPropagation();
  });
}
// Busy flag rather than disabled: disabling the focused button would drop keyboard focus.
let landingRetrying = false;
$('landing-retry').onclick = async () => {
  if (landingRetrying) return;
  const btn = $('landing-retry');
  landingRetrying = true;
  btn.setAttribute('aria-disabled', 'true');
  btn.textContent = 'Trying…';
  exhausted = false;
  await fillQueue();
  landingRetrying = false;
  btn.removeAttribute('aria-disabled');
  btn.textContent = '↻ Try again';
  // Worked: the note is gone, so hand focus to Start instead of a hidden button.
  if (document.activeElement === btn && $('landing-note').classList.contains('hidden')) $('btn-start').focus();
  if (!feedError && !started) prefetchSections();
};
$('mute').onclick = () => setMuted(!muted);
$('overview').onclick = (e) => {
  const ov = e.currentTarget;
  if (!ov.classList.contains('clamped') && !ov.classList.contains('open')) return;
  ov.classList.toggle('open');
  ov.classList.toggle('clamped', !ov.classList.contains('open'));
  ov.title = ov.classList.contains('open') ? 'Show less' : 'Read more';
};
$('overview').onkeydown = (e) => {
  if (e.key === 'Enter') e.currentTarget.click();
};
$('section-select').onchange = (e) => {
  switchSection(e.target.value);
  e.target.blur();
};

// Desktop: the description gets as many lines as the column has room for.
const DESKTOP = matchMedia('(min-width: 901px) and (min-aspect-ratio: 1/1) and (min-height: 501px)');
function fitOverview() {
  const ov = $('overview');
  const info = $('info');
  if (DESKTOP.matches && !ov.classList.contains('open') && info.clientHeight) {
    const line = parseFloat(getComputedStyle(ov).lineHeight) || 24;
    // Room left under the last line of the details (scrollHeight never goes below the box).
    const box = info.getBoundingClientRect();
    const end = $('seerr-link').getBoundingClientRect().bottom;
    const spare = box.top + info.clientHeight - end - 2;
    const lines = Math.round(ov.offsetHeight / line) + Math.floor(spare / line);
    ov.style.webkitLineClamp = String(Math.max(2, Math.min(40, lines)));
  } else if (!DESKTOP.matches) ov.style.webkitLineClamp = '';
  const clamped = !ov.classList.contains('open') && ov.scrollHeight > ov.clientHeight + 2;
  ov.classList.toggle('clamped', clamped);
  // Reachable with Tab only when there's more to read (Enter opens it).
  if (clamped || ov.classList.contains('open')) ov.tabIndex = 0; else ov.removeAttribute('tabindex');
  ov.title = ov.classList.contains('open') ? 'Show less' : clamped ? 'Read more' : '';
}
let fitQueued = false;
const queueFit = () => {
  if (fitQueued) return;
  fitQueued = true;
  requestAnimationFrame(() => { fitQueued = false; fitOverview(); });
};
// Refit when the column or the details above the description change size
// (poster, logos and web fonts arrive after the text).
const fitObserver = new ResizeObserver(queueFit);
for (const id of ['info', 'head', 'tagline']) fitObserver.observe($(id));
document.fonts?.ready.then(queueFit);

// Full-height video in landscape leaves a narrow column: switch it to a
// compact layout below ~210px.
new ResizeObserver(([entry]) => {
  document.body.classList.toggle('compact', entry.contentRect.width < 210);
  document.body.style.setProperty('--col-w', `${Math.round(entry.contentRect.width)}px`);
  document.body.classList.toggle('tiny', entry.contentRect.width < 120);
}).observe($('panel'));

document.addEventListener('keydown', (e) => {
  if (!started || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.closest?.('select, input, textarea')) {
    if (e.key === 'Escape') e.target.blur();
    return;
  }
  const k = e.key.toLowerCase();
  const map = {
    arrowright: () => decide('skip'), j: () => decide('skip'),
    arrowup: () => decide('add'), a: () => decide('add'),
    arrowdown: () => decide('later'), l: () => decide('later'),
    arrowleft: undo, z: undo, backspace: undo,
    ' ': togglePause, k: togglePause,
    m: () => setMuted(!muted),
    p: () => {
      // Nothing playing (loading, "nothing left"): the row is the last title's, under the overlay.
      if (!current || $('profile-row').classList.contains('hidden')) return;
      $('profile').focus();
      try { $('profile').showPicker(); } catch { /* focus is enough */ }
    },
  };
  if (/^[1-9]$/.test(k) && sections[k - 1]) map[k] = () => switchSection(sections[k - 1].id);
  if (map[k]) {
    e.preventDefault();
    map[k]();
  }
});
// A button keeps focus after a click, and Space "clicks" it on keyup in some
// browsers: pausing with Space must not also skip/add the title again.
document.addEventListener('keyup', (e) => {
  if (started && e.key === ' ' && e.target.closest?.('button')) e.preventDefault();
});

// Clicking the YouTube player moves keyboard focus into its iframe, which
// would swallow the shortcuts: hand focus back to the page.
window.addEventListener('blur', () => {
  setTimeout(() => {
    // A click into the player counts as a gesture; switching windows doesn't.
    if (document.activeElement?.tagName === 'IFRAME') liftAutoplayMute();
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

// Closing or reloading the page: give back what was queued but never decided.
window.addEventListener('pagehide', () => {
  const keys = [...queue, current?.item, ...Object.values(parked).flat()].filter(Boolean).map((i) => i.key).concat(heldKey || []);
  if (keys.length) navigator.sendBeacon('api/release', new Blob([JSON.stringify({ keys })], { type: 'application/json' }));
});

// ------------------------------------------------------------ landing

const SECTION_BLURB = {
  trending: "What everyone's watching this week",
  upcoming: 'Movies and series coming soon',
  recommended: "Based on what you've requested",
  popular: 'Crowd favourites right now',
  foryou: 'A bit of everything',
};
const SECTION_ICON = { trending: '🔥', upcoming: '📅', recommended: '✨', popular: '⭐', foryou: '🎲' };

function renderCards() {
  const own = Object.assign(document.createElement('a'), { className: 'card card-add', href: 'lists.html' });
  own.append(
    Object.assign(document.createElement('span'), { className: 'card-ico', textContent: '＋' }),
    Object.assign(document.createElement('strong'), { textContent: sections.some((s) => s.list) ? 'Your lists' : 'Build a list' }),
    Object.assign(document.createElement('span'), { className: 'card-text', textContent: 'Genres, years, services… the filters of Seerr’s Discover page' }),
  );
  $('section-cards').replaceChildren(...sections.map((s) => {
    const b = document.createElement('button');
    b.className = 'card';
    b.role = 'radio';
    b.dataset.section = s.id;
    b.setAttribute('aria-checked', String(s.id === section));
    const ico = document.createElement('span');
    ico.className = 'card-ico';
    ico.textContent = SECTION_ICON[s.id] || (s.list ? '🎞️' : '🎬');
    const t = document.createElement('strong');
    t.textContent = s.label;
    const d = document.createElement('span');
    d.className = 'card-text';
    d.textContent = SECTION_BLURB[s.id] || (s.list ? `Your list · ${(s.mediaTypes || []).map((t) => (t === 'tv' ? 'Series' : 'Movies')).join(' & ')}` : '');
    b.append(ico, t, d);
    b.onclick = () => switchSection(s.id);
    return b;
  }), own);
}

// Hero: crossfade the backdrops of the next trailers in the chosen section.
let heroTimer = null;
let heroIdx = 0;
let heroSig = '';

let heroGlitchOk = false;

function renderHero() {
  if (started) return;
  renderUpNext();
  const items = queue.filter((i) => i.backdrop).slice(0, 6);
  const sig = section + '|' + items.map((i) => i.key).join(',');
  if (sig === heroSig) return; // same images: don't restart the slideshow
  heroSig = sig;
  clearInterval(heroTimer);
  const box = $('hero-imgs');
  box.replaceChildren(...items.map((it) => {
    const d = document.createElement('div');
    d.className = 'hero-img';
    d.style.backgroundImage = `url("${it.backdrop}")`;
    return d;
  }));
  const label = sections.find((s) => s.id === section)?.label || '';
  const show = (i) => {
    heroIdx = i;
    box.querySelectorAll('.hero-img').forEach((el, j) => {
      el.classList.toggle('on', j === i);
      el.classList.remove('glitch');
    });
    if (heroGlitchOk) glitch(box.children[i]); // not on the very first image
    heroGlitchOk = true;
    const it = items[i];
    const cap = $('hero-caption');
    cap.replaceChildren();
    if (!it) return;
    const b = document.createElement('b');
    b.textContent = it.title;
    cap.append(`${label} · `, b, it.year ? ` (${it.year})` : '');
  };
  // Let the first image load before fading it in.
  requestAnimationFrame(() => show(0));
  if (items.length > 1) heroTimer = setInterval(() => show((heroIdx + 1) % items.length), 6500);
}

// "Up next" posters; clicking one starts the feed with that title.
function renderUpNext() {
  const items = queue.filter((i) => i.poster).slice(0, 12);
  $('upnext-title').classList.toggle('hidden', !items.length);
  $('upnext').replaceChildren(...items.map((it) => {
    const b = document.createElement('button');
    b.className = 'poster';
    b.title = `Start with ${it.title}`;
    const art = document.createElement('div');
    art.className = 'art';
    art.style.backgroundImage = `url("${it.poster}")`;
    const t = document.createElement('span');
    t.className = 'p-title';
    t.textContent = it.title;
    const y = document.createElement('span');
    y.className = 'p-year';
    y.textContent = [it.year, it.mediaType === 'tv' ? 'Series' : 'Movie'].filter(Boolean).join(' · ');
    b.append(art, t, y);
    b.onclick = () => {
      queue = [it, ...queue.filter((q) => q !== it)];
      $('btn-start').click();
    };
    return b;
  }));
}

// Landing page: say so, and keep saying so, when the feed can't be loaded.
function renderLandingNote() {
  $('landing-note').classList.toggle('hidden', !feedError || queue.length > 0); // with trailers ready, Start still works
  $('landing-note-msg').textContent = feedError || '';
}

function renderStats(st) {
  if (!st) return;
  const parts = [];
  if (st.add) parts.push(`${st.add} requested`);
  if (st.skip) parts.push(`${st.skip} skipped`);
  if (st.later) parts.push(`${st.later} saved for later`);
  $('landing-stats').textContent = parts.length ? `So far: ${parts.join(' · ')}` : '';
}

// ------------------------------------------------------------ tour

const touch = matchMedia('(pointer: coarse)').matches;
if (!touch) $('unmute').textContent = '🔇 Click for sound';

function tourSteps() {
  return [
    {
      icon: '🎬',
      title: 'Trailers play on their own',
      text: 'Each trailer starts as soon as you decide on the previous one, or when it ends.',
    },
    {
      icon: '＋ ✕ ◷',
      title: 'Add, Skip or Later',
      text: `<b>Add</b> requests the title in Seerr. <b>Skip</b> hides it for good. <b>Later</b> brings it back in ${laterDays} days.`,
      hint: touch ? 'Swipe the details right to add, left to skip, or use the buttons.' : 'Keyboard: ↑ add · → skip · ↓ later · space pause.',
    },
    {
      icon: '↶',
      title: 'Changed your mind?',
      text: 'Hit <b>Undo</b> in the message that pops up after each choice, or the <b>↶ Undo</b> button afterwards. An add can be undone for 10 minutes.',
      hint: touch ? 'Switch sections with the tabs at the top.' : `← undoes · 1–${Math.min(9, sections.length)} switch sections · M mutes.`,
    },
  ];
}

let tourIdx = 0;

function renderTour() {
  const steps = tourSteps();
  const st = steps[tourIdx];
  const el = $('tour-step');
  el.innerHTML = '';
  const icon = document.createElement('div');
  icon.className = 'tour-icon';
  icon.textContent = st.icon;
  const h = document.createElement('h2');
  h.textContent = st.title;
  h.className = 'glitch';
  const p = document.createElement('p');
  p.innerHTML = st.text; // static strings above, no user data
  el.append(icon, h, p);
  if (st.hint) {
    const k = document.createElement('p');
    k.className = 'tour-hint';
    k.textContent = st.hint;
    el.append(k);
  }
  $('tour-dots').replaceChildren(...steps.map((_, i) => {
    const d = document.createElement('i');
    if (i === tourIdx) d.className = 'on';
    return d;
  }));
  $('tour-next').textContent = tourIdx === steps.length - 1 ? '▶ Start watching' : 'Next';
}

function finishTour() {
  localStorage.setItem('reelseerr.toured', '1');
  begin();
}

$('tour-next').onclick = () => {
  if (tourIdx < tourSteps().length - 1) {
    tourIdx += 1;
    renderTour();
  } else {
    finishTour();
  }
};
$('tour-skip').onclick = finishTour;

// ------------------------------------------------------------ start

// Must run from a click: browsers only allow sound after a user gesture.
// From the Start button (a click: sound allowed) or from a restored route
// after a reload (no click yet: browsers only allow muted autoplay).
async function begin({ route = null } = {}) {
  started = true;
  clearInterval(heroTimer);
  document.body.classList.remove('pre');
  $('landing').classList.add('hidden');
  $('tour').classList.add('hidden');
  hideEmpty();
  setMuted(muted);
  const activated = navigator.userActivation ? navigator.userActivation.hasBeenActive : !route;
  if (!activated) {
    autoplayMuted = true;
    $('unmute').classList.remove('hidden');
  }
  if (!route) setRoute(routeFor(null), true);
  renderTabs();
  if (route?.key || !queue.length) setLoading(true);
  if (route?.key) {
    try {
      const it = await api(`api/item?key=${encodeURIComponent(route.key)}`);
      queue = [it, ...queue.filter((q) => q.key !== it.key)];
    } catch { /* gone or no trailer anymore: just continue the section */ }
  }
  next(); // fills the queue first when it's empty (awaiting it here too would fetch twice after a failure)
}

function goLanding() {
  started = false;
  navSeq += 1; // drop a next() still waiting for the feed
  clearTimeout(stallTimer);
  clearTimeout(emptyTimer); // or it would start a trailer behind the landing page
  setLoading(false);
  player?.stopVideo?.();
  if (current) {
    queue.unshift(current.item); // still undecided: keep it first in line
    current = null;
  }
  renderLandingNote(); // with that title ready, Start works: no "can't load" alert
  document.body.classList.add('pre');
  hideEmpty();
  $('landing').classList.remove('hidden');
  document.title = 'Reelseerr';
  heroSig = '';
  renderCards();
  renderHero();
  api('api/config').then((c) => renderStats(c.stats)).catch(() => {});
}

// ------------------------------------------------------------ router
//
//   #/                                landing page
//   #/watch/<section>                 trailers of a section
//   #/watch/<section>/<movie|tv>-<id> same, starting with that title
//
// Hash routes keep working behind a reverse proxy on a sub-path.

function parseRoute() {
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  if (parts[0] !== 'watch') return { view: 'landing' };
  const m = /^(movie|tv)-(\d+)$/.exec(parts[2] || '');
  return { view: 'watch', section: parts[1] || null, key: m ? `${m[1]}:${m[2]}` : null };
}

function routeFor(item) {
  return `#/watch/${section}${item ? `/${item.mediaType}-${item.tmdbId}` : ''}`;
}

function setRoute(hash, push) {
  if (location.hash === hash) return;
  history[push ? 'pushState' : 'replaceState'](null, '', hash);
}

window.addEventListener('popstate', () => {
  const r = parseRoute();
  if (r.view === 'landing') {
    if (started) goLanding();
    return;
  }
  if (r.section && sections.some((s) => s.id === r.section) && r.section !== section) {
    if (started) return switchSection(r.section);
    switchSection(r.section);
  }
  if (!started) begin({ route: r });
});

$('home').onclick = $('home-link').onclick = $('empty-home').onclick = (e) => {
  e.preventDefault();
  setRoute('#/', true);
  goLanding();
};

// ------------------------------------------------------------ muted autoplay

let autoplayMuted = false;

function liftAutoplayMute() {
  if (!autoplayMuted) return;
  autoplayMuted = false;
  $('unmute').classList.add('hidden');
  if (!muted) player?.unMute?.();
}
document.addEventListener('pointerdown', liftAutoplayMute, true);
document.addEventListener('keydown', liftAutoplayMute, true);
$('unmute').onclick = liftAutoplayMute;

$('btn-start').onclick = () => {
  if (localStorage.getItem('reelseerr.toured')) return begin();
  tourIdx = 0;
  renderTour();
  $('landing').classList.add('hidden');
  $('tour').classList.remove('hidden');
  $('tour-next').focus();
};

// ------------------------------------------------------------ boot

(async () => {
  try {
    const cfg = await api('api/config');
    if (!cfg.configured) {
      location.replace('settings.html?setup=1');
      return;
    }
    language = cfg.language;
    laterDays = cfg.laterDays || laterDays;
    if (cfg.sections?.length) sections = cfg.sections;
    section = cfg.defaultSection;
    renderStats(cfg.stats);
  } catch { /* keep defaults */ }
  if (!sections.some((s) => s.id === section)) section = sections[0].id;
  renderTabs();
  renderCards();
  setMuted(muted);
  loadYouTube();
  // Reloaded on a player route: go straight back to it.
  const route = parseRoute();
  if (route.view === 'watch') {
    if (sections.some((s) => s.id === route.section)) section = route.section;
    renderTabs();
    renderCards();
    begin({ route });
  }
  api('api/profiles').then((p) => {
    profileInfo = p;
    if (current) renderProfiles(current.item.mediaType);
  }).catch(() => {});
  // Warm up the first trailers; they also feed the landing hero.
  await fillQueue();
  // Seerr failing: the landing note's Try again (or Start) asks again, no extra requests now.
  if (!started && !feedError) await fillQueue(); // a second batch for the "Up next" row
  if (!feedError) prefetchSections();
})();
