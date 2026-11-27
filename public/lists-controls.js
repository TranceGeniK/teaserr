'use strict';
// The lists editor's own controls: range sliders and the keyword/studio/language pickers.
// Loaded before lists.js, which wires them up; they share its globals (draft, changed, api).

// ------------------------------------------------------------ sliders

const RANGES = {
  runtime: { min: 0, max: 240, text: (a, b) => (a != null && b != null ? `${a}–${b} min` : a != null ? `${a} min or more` : `up to ${b} min`) },
  score: { min: 0, max: 10, text: (a, b) => (a != null && b != null ? (a === b ? `${a}` : `${a}–${b}`) : a != null ? `${a}+` : `up to ${b}`) },
};
const rangeText = (r, a, b) => (a == null && b == null ? 'Any' : r.text(a, b));

// Two handles on one track. An end handle at its end means "no limit" (null).
function setupRange(box) {
  const key = box.dataset.key;
  const r = RANGES[key];
  const [lo, hi] = box.querySelectorAll('input');
  for (const i of [lo, hi]) Object.assign(i, { min: box.dataset.min, max: box.dataset.max, step: box.dataset.step });
  const out = $(`${key}-out`);
  const paint = () => {
    const pct = (v) => ((v - r.min) / (r.max - r.min)) * 100;
    box.style.setProperty('--a', `${pct(Number(lo.value))}%`);
    box.style.setProperty('--b', `${pct(Number(hi.value))}%`);
    out.textContent = rangeText(r, draft[`${key}Min`], draft[`${key}Max`]);
    box.classList.toggle('set', draft[`${key}Min`] != null || draft[`${key}Max`] != null);
  };
  const val = (i) => {
    const v = Number(i.value);
    return i === lo ? (v <= r.min ? null : v) : v >= r.max ? null : v;
  };
  const field = (i) => `${key}${i === lo ? 'Min' : 'Max'}`;
  const read = (moved) => {
    const other = moved === lo ? hi : lo;
    // Handles don't cross: the one being dragged stops at the other.
    const met = Number(lo.value) > Number(hi.value);
    if (met) moved.value = other.value;
    // Only the moved handle's value changes: the other keeps a saved value the track can't show (a 300 min runtime).
    draft[field(moved)] = val(moved);
    if (met) draft[field(other)] = val(other);
    paint();
    changed();
  };
  lo.oninput = () => read(lo);
  hi.oninput = () => read(hi);
  // The upper handle sits on top: when both are at the top end, let the lower one be grabbed.
  lo.onpointerdown = () => lo.classList.add('front');
  hi.onpointerdown = () => lo.classList.remove('front');
  box.load = () => {
    lo.value = Math.min(draft[`${key}Min`] ?? r.min, r.max);
    hi.value = Math.min(draft[`${key}Max`] ?? r.max, r.max);
    lo.classList.toggle('front', Number(lo.value) >= r.max);
    paint();
  };
}

function setupVotes() {
  const input = $('votes');
  const paint = () => {
    $('votes-out').textContent = draft.votesMin ? `${draft.votesMin.toLocaleString()} or more` : 'Any';
    input.parentElement.style.setProperty('--b', `${(Number(input.value) / (VOTE_STEPS.length - 1)) * 100}%`);
    input.parentElement.classList.toggle('set', Boolean(draft.votesMin));
  };
  input.oninput = () => {
    draft.votesMin = VOTE_STEPS[Number(input.value)] || null;
    paint();
    changed();
  };
  input.load = () => {
    let i = 0;
    while (i + 1 < VOTE_STEPS.length && VOTE_STEPS[i + 1] <= (draft.votesMin || 0)) i += 1;
    input.value = i;
    paint();
  };
}


// ------------------------------------------------------------ keyword / studio search

function renderChips(picker) {
  const target = picker.dataset.target;
  const lang = picker.dataset.kind === 'language';
  const values = lang
    ? draft.originalLanguages.map((c) => ({ id: c, name: langName(c, current) }))
    : picker.dataset.single !== undefined ? (draft[target] ? [draft[target]] : []) : draft[target];
  picker.querySelector('.chips').replaceChildren(...values.map((v) => {
    const b = el('button', { type: 'button', className: 'chip-x', title: `Remove ${v.name}` }, v.name, el('span', { textContent: '✕', ariaHidden: 'true' }));
    b.onclick = () => {
      if (picker.dataset.single !== undefined) draft[target] = null;
      else if (lang) draft.originalLanguages = draft.originalLanguages.filter((c) => c !== v.id);
      else draft[target] = draft[target].filter((x) => x.id !== v.id);
      renderChips(picker);
      changed();
      picker.querySelector('input').focus();
    };
    return b;
  }));
  picker.querySelector('input').classList.toggle('hidden', picker.dataset.single !== undefined && values.length > 0);
}

function setupPicker(picker) {
  const input = picker.querySelector('input');
  const box = picker.querySelector('.suggest');
  let timer = null;
  let seq = 0;
  let results = [];
  let active = -1;
  const close = () => { box.classList.add('hidden'); active = -1; input.removeAttribute('aria-activedescendant'); };
  const pick = (r) => {
    const target = picker.dataset.target;
    if (picker.dataset.single !== undefined) draft[target] = { id: r.id, name: r.name };
    else if (picker.dataset.kind === 'language') setIn(draft.originalLanguages, r.id, true);
    else if (!draft[target].some((x) => x.id === r.id)) draft[target].push({ id: r.id, name: r.name });
    input.value = '';
    close();
    renderChips(picker);
    changed();
    if (!input.classList.contains('hidden')) input.focus();
  };
  const show = () => {
    box.replaceChildren(...results.map((r, i) => {
      const li = el('li', { role: 'option', id: `${picker.dataset.target}-opt-${i}`, textContent: r.country ? `${r.name} (${r.country})` : r.name });
      li.classList.toggle('on', i === active);
      li.onmousedown = (e) => { e.preventDefault(); pick(r); };
      return li;
    }));
    if (!results.length) box.append(el('li', { className: 'none', textContent: 'Nothing found' }));
    box.classList.remove('hidden');
    if (active >= 0) input.setAttribute('aria-activedescendant', `${picker.dataset.target}-opt-${active}`);
  };
  input.oninput = () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (!q) return close();
    if (picker.dataset.kind === 'language') {
      // Seerr's language list is already here: match names (start first) and codes locally.
      const lq = q.toLowerCase();
      const free = (current?.languages || []).filter((l) => !draft.originalLanguages.includes(l.code));
      const starts = free.filter((l) => l.name.toLowerCase().startsWith(lq) || l.code === lq);
      const inside = free.filter((l) => !starts.includes(l) && l.name.toLowerCase().includes(lq));
      results = starts.concat(inside).slice(0, 12).map((l) => ({ id: l.code, name: l.name }));
      active = results.length ? 0 : -1;
      return show();
    }
    timer = setTimeout(async () => {
      const mine = ++seq;
      try {
        const { results: r } = await api(`api/lists/search?kind=${picker.dataset.kind}&q=${encodeURIComponent(q)}`);
        if (mine !== seq) return;
        results = r;
        active = r.length ? 0 : -1;
        show();
      } catch { /* keep typing */ }
    }, 250);
  };
  input.onkeydown = (e) => {
    if (e.key === 'Escape') return close();
    if (box.classList.contains('hidden') || !results.length) {
      if (e.key === 'Enter') e.preventDefault(); // don't submit the form from a search box
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
      show();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (results[active]) pick(results[active]);
    }
  };
  input.onblur = () => setTimeout(close, 100);
}
