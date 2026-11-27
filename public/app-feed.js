'use strict';
// The player view: rendering a title, moving through the feed, sections.
// Classic scripts, loaded in order by index.html: they share one global scope.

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

const STATUS_LABEL = { 4: 'Partly available', 5: 'Already available', 6: 'Blocklisted in Seerr' };

function render(item) {
  setLoading(false);
  $('title').textContent = item.title;
  glitch($('title').parentElement);
  $('year').textContent = item.year ? `(${item.year})` : '';
  $('btn-add').disabled = Boolean(item.status); // already requested or available
  $('reason').textContent = item.status ? STATUS_LABEL[item.status] || 'Already requested' : item.reason || '';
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
  renderCast(item);
  $('seerr-link').href = item.seerrLink;
  renderProfiles(item.mediaType);
  $('backdrop').style.backgroundImage = item.backdrop ? `url("${item.backdrop}")` : 'none';
  ambilight(item);
  $('info').scrollTop = 0;
  document.title = `${item.title} · Teaserr`;
}

// Photo, name and role; fitOverview() decides whether there's room for the row.
function renderCast(item) {
  $('cast').replaceChildren(...(item.cast || []).map((p) => {
    const li = document.createElement('li');
    const a = Object.assign(document.createElement('a'), { href: p.url, target: '_blank', rel: 'noopener', title: p.character ? `${p.name} as ${p.character}` : p.name });
    const face = document.createElement(p.photo ? 'img' : 'span');
    face.className = 'face';
    if (p.photo) Object.assign(face, { src: p.photo, alt: '', loading: 'lazy' });
    else face.textContent = p.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('');
    const name = Object.assign(document.createElement('b'), { textContent: p.name });
    const role = Object.assign(document.createElement('span'), { textContent: p.character });
    a.append(face, name, role);
    li.append(a);
    return li;
  }));
}

// The title's colors glowing around the player: a small backdrop, heavily blurred,
// crossfading between two layers. (The video itself is YouTube's: it can't be read.)
function ambilight(item) {
  const src = ambSrc(item);
  const [a, b] = $('amb').children;
  const [on, off] = a.classList.contains('on') ? [a, b] : [b, a];
  if (on.classList.contains('on') && on.dataset.src === (src || '')) return;
  off.dataset.src = src || '';
  off.style.backgroundImage = src ? `url("${src}")` : 'none';
  off.classList.toggle('on', Boolean(src));
  on.classList.remove('on');
}
const ambSrc = (item) => (item.backdrop || item.poster || '').replace(/\/t\/p\/w\d+\//, '/t/p/w300/') || null;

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
  warmNext();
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
    ? "Teaserr couldn't get trailers from Seerr. It tries again on its own every minute."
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
  document.title = 'Teaserr';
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
  // Last tab, for admins: build a list.
  if (me?.admin) {
    $('tabs').append(Object.assign(document.createElement('a'), {
      href: 'lists.html', className: 'tab-add', textContent: '＋', title: 'Lists: build a section with Seerr’s filters',
    }));
    $('tabs').lastChild.setAttribute('aria-label', 'Lists');
  }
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

// The section each person last picked, per device: the next visit starts there.
const sectionKey = () => `teaserr.section.${me?.id ?? ''}`;
const lastSection = () => localStorage.getItem(sectionKey());

function switchSection(id) {
  if (id === section || !sections.some((s) => s.id === id)) return;
  localStorage.setItem(sectionKey(), id);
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
