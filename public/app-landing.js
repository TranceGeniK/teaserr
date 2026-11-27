'use strict';
// The landing page and the first-time tour.
// Classic scripts, loaded in order by index.html: they share one global scope.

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
    Object.assign(document.createElement('span'), { className: 'card-ico plus' }),
    Object.assign(document.createElement('strong'), { textContent: sections.some((s) => s.list) ? 'Your lists' : 'Build a list' }),
    Object.assign(document.createElement('span'), { className: 'card-text', textContent: 'Genres, years, services… the filters of Seerr’s Discover page' }),
  );
  const cards = sections.map((s) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = s.id === section ? 'card current' : 'card';
    b.dataset.section = s.id;
    const ico = document.createElement('span');
    ico.className = 'card-ico';
    ico.textContent = SECTION_ICON[s.id] || (s.list ? '🎞️' : '🎬');
    const t = document.createElement('strong');
    t.textContent = s.label;
    const d = document.createElement('span');
    d.className = 'card-text';
    d.textContent = SECTION_BLURB[s.id] || (s.list ? `Your list · ${(s.mediaTypes || []).map((t) => (t === 'tv' ? 'Series' : 'Movies')).join(' & ')}` : '');
    b.append(ico, t, d);
    b.onclick = () => { switchSection(s.id); startWatching(); }; // a click plays that section, like Start
    return b;
  });
  // Lists are the admins' to build; everyone watches them.
  $('section-cards').replaceChildren(...cards, ...(me?.admin ? [own] : []));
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

// Must run from a click: browsers only allow sound after a user gesture.
// From the Start button (a click: sound allowed) or from a restored route
// after a reload (no click yet: browsers only allow muted autoplay).
async function begin({ route = null } = {}) {
  started = true;
  clearInterval(heroTimer);
  const toFeed = () => {
    document.body.classList.remove('pre');
    $('landing').classList.add('hidden');
    $('tour').classList.add('hidden');
  };
  if (route) toFeed(); else swapView(toFeed, 'crt'); // a reload lands straight on the feed: nothing to animate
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
  document.title = 'Reelseerr';
  heroSig = '';
  swapView(() => {
    document.body.classList.add('pre');
    hideEmpty();
    $('landing').classList.remove('hidden');
    renderCards();
    renderHero();
  });
  api('api/config').then((c) => renderStats(c.stats)).catch(() => {});
}
