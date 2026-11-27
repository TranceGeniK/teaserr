'use strict';
// Add, skip, later and undo, the quality profile, the toast.
// Classic scripts, loaded in order by index.html: they share one global scope.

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
  current = null; // decided: a second press before the swap below does nothing
  // The details leave in the choice's direction (style.css). Only with the next
  // title already queued: the swap freezes the page until it's drawn.
  if (queue.length) {
    // The trailer ending, a section switch or Back may move on before the swap runs: then it doesn't.
    const nav = navSeq;
    swapView(() => { if (navSeq === nav) next(); }, action);
  } else next();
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
