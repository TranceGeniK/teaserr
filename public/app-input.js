'use strict';
// Buttons, keyboard, swipes, and fitting the description on desktop.
// Classic scripts, loaded in order by index.html: they share one global scope.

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
// Phones: the browser's bars take room the trailer could use. (iPhone Safari can't put a page in full screen: no button.)
if (document.fullscreenEnabled && matchMedia('(pointer: coarse)').matches) {
  const fs = $('fullscreen');
  fs.classList.remove('hidden');
  fs.onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen({ navigationUI: 'hide' })).catch(() => {});
  document.addEventListener('fullscreenchange', () => {
    fs.title = document.fullscreenElement ? 'Leave full screen' : 'Full screen';
    fs.setAttribute('aria-label', fs.title);
    fs.classList.toggle('on', Boolean(document.fullscreenElement));
  });
}
$('overview').onclick = (e) => {
  const ov = e.currentTarget;
  if (!ov.classList.contains('clamped') && !ov.classList.contains('open')) return;
  ov.classList.toggle('open');
  ov.classList.toggle('clamped', !ov.classList.contains('open'));
  ov.title = ov.classList.contains('open') ? 'Show less' : 'Read more';
  // Open, the column scrolls: the cast can come along. Closed, it's fitted again.
  if (ov.classList.contains('open') && DESKTOP.matches) $('cast').hidden = !$('cast').children.length;
  else queueFit();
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
// Description lines that fit in the column under everything else.
function roomForOverview(ov, line) {
  const info = $('info');
  // Room left under the last line of the details (scrollHeight never goes below the box).
  const end = $('seerr-link').getBoundingClientRect().bottom;
  const spare = info.getBoundingClientRect().top + info.clientHeight - end - 2;
  return Math.round(ov.offsetHeight / line) + Math.floor(spare / line);
}

// Cast first; it goes when the description would be left with fewer than
// CAST_MIN_LINES (or than all of it, when it's shorter).
const CAST_MIN_LINES = 5;
function fitDesktop(ov) {
  const line = parseFloat(getComputedStyle(ov).lineHeight) || 24;
  const cast = $('cast');
  cast.hidden = !cast.children.length;
  let lines = roomForOverview(ov, line);
  if (!cast.hidden && lines < Math.min(CAST_MIN_LINES, Math.ceil(ov.scrollHeight / line))) {
    cast.hidden = true;
    lines = roomForOverview(ov, line);
  }
  ov.style.webkitLineClamp = String(Math.max(2, Math.min(40, lines)));
}

function fitOverview() {
  const ov = $('overview');
  if (DESKTOP.matches && !ov.classList.contains('open') && $('info').clientHeight) fitDesktop(ov);
  else if (!DESKTOP.matches) { ov.style.webkitLineClamp = ''; $('cast').hidden = true; }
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
