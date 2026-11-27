'use strict';
// Routing, muted autoplay, and boot. Loaded last.
// Classic scripts, loaded in order by index.html: they share one global scope.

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

// Start, or a section card: the tour first on a first visit.
function startWatching() {
  if (localStorage.getItem('reelseerr.toured')) return begin();
  tourIdx = 0;
  renderTour();
  $('landing').classList.add('hidden');
  $('tour').classList.remove('hidden');
  $('tour-next').focus();
}
$('btn-start').onclick = startWatching;

(async () => {
  try {
    const cfg = await api('api/config');
    if (!cfg.configured) {
      location.replace('settings.html?setup=1');
      return;
    }
    if (!cfg.user) {
      goSignIn();
      return;
    }
    me = cfg.user;
    $('landing-user').textContent = cfg.user.name;
    language = cfg.language;
    laterDays = cfg.laterDays || laterDays;
    if (cfg.sections?.length) sections = cfg.sections;
    // Where this person left off on this device, unless that list is gone.
    const saved = lastSection();
    section = sections.some((s) => s.id === saved) ? saved : cfg.defaultSection;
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
