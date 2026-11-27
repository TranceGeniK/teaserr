'use strict';
// Your lists: sections built with the filters of Seerr's Discover page.

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};

async function api(path, body) {
  const res = await fetch(path, body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : undefined);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status, setup: data.setup });
  return data;
}

function status(node, text, kind) {
  node.textContent = text;
  node.className = kind || '';
}

const SORT_LABEL = {
  'popularity.desc': 'Most popular',
  'primary_release_date.desc': 'Newest first',
  'primary_release_date.asc': 'Oldest first',
  'first_air_date.desc': 'Newest first',
  'first_air_date.asc': 'Oldest first',
  'vote_average.desc': 'Best rated',
  'vote_count.desc': 'Most voted',
  'revenue.desc': 'Highest box office',
  'original_title.asc': 'Title A–Z',
  'original_name.asc': 'Title A–Z',
};
const STATUS_LABEL = ['Returning', 'Planned', 'In production', 'Ended', 'Cancelled', 'Pilot'];

let lists = [];
let max = 12;
let draft = null; // the list being edited
let saved = ''; // draft as last loaded/saved, to spot unsaved changes
const optionsCache = new Map();

async function options(type, region) {
  const k = `${type}:${region || ''}`;
  if (!optionsCache.has(k)) {
    const p = api(`api/lists/options?type=${type}${region ? `&region=${region}` : ''}`);
    optionsCache.set(k, p);
    p.catch(() => optionsCache.delete(k));
  }
  return optionsCache.get(k);
}

// ------------------------------------------------------------ all lists

function summary(l, opts) {
  const bits = [l.mediaType === 'movie' ? 'Movies' : 'Series'];
  const genre = new Map((opts?.genres || []).map((g) => [g.id, g.name]));
  if (l.genres.length) bits.push(l.genres.map((id) => genre.get(id) || id).join(l.genreMode === 'all' ? ' + ' : ' / '));
  const y = (d) => d.slice(0, 4);
  if (l.from && l.to) bits.push(y(l.from) === y(l.to) ? y(l.from) : `${y(l.from)}–${y(l.to)}`);
  else if (l.from) bits.push(`since ${y(l.from)}`);
  else if (l.to) bits.push(`until ${y(l.to)}`);
  if (l.scoreMin != null) bits.push(`score ${l.scoreMin}+`);
  if (l.keywords.length) bits.push(l.keywords.map((k) => k.name).join(', '));
  if (l.studio) bits.push(l.studio.name);
  if (l.originalLanguage) bits.push(`in ${opts?.languages.find((x) => x.code === l.originalLanguage)?.name || l.originalLanguage}`);
  if (l.providers.length) {
    const prov = new Map((opts?.providers || []).map((p) => [p.id, p.name]));
    bits.push(`on ${l.providers.slice(0, 3).map((id) => prov.get(id) || '?').join(', ')}${l.providers.length > 3 ? '…' : ''}`);
  }
  if (l.sortBy !== 'popularity.desc') bits.push(SORT_LABEL[l.sortBy] || l.sortBy);
  return bits.join(' · ');
}

async function renderRows() {
  const box = $('list-rows');
  if (!lists.length) {
    box.replaceChildren(el('p', { className: 'empty-lists dim', textContent: 'No lists yet. Start one: pick a genre, a decade, a streaming service, and Reelseerr plays its trailers.' }));
  } else {
    // Services are per region: each list's names come from the region it was built for.
    const byType = {};
    const keyOf = (l) => `${l.mediaType}:${l.region || ''}`;
    await Promise.all([...new Set(lists.map(keyOf))].map(async (k) => {
      const [t, region] = k.split(':');
      try { byType[k] = await options(t, region); } catch { /* names fall back to ids */ }
    }));
    box.replaceChildren(...lists.map((l) => {
      const watch = el('a', { className: 'pill', href: `./#/watch/list-${l.id}`, textContent: '▶ Watch' });
      const edit = el('button', { type: 'button', className: 'pill', textContent: 'Edit', onclick: () => openEditor(l) });
      return el('div', { className: 'list-row' },
        el('div', { className: 'list-main' },
          el('strong', { textContent: l.name }),
          el('span', { className: 'dim small', textContent: summary(l, byType[keyOf(l)]) })),
        el('div', { className: 'row tight' }, watch, edit));
    }));
  }
  $('new').disabled = lists.length >= max;
  $('new').title = lists.length >= max ? `At most ${max} lists` : '';
}

// ------------------------------------------------------------ editor

const blank = () => ({
  name: '', mediaType: 'movie', sortBy: 'popularity.desc', genres: [], genreMode: 'any', keywords: [], excludeKeywords: [],
  studio: null, from: '', to: '', runtimeMin: null, runtimeMax: null, scoreMin: null, scoreMax: null, votesMin: null,
  providers: [], certifications: [], originalLanguage: '', status: [], region: '',
});

const NUMS = ['runtimeMin', 'runtimeMax', 'scoreMin', 'scoreMax', 'votesMin'];

async function openEditor(list) {
  draft = structuredClone(list || blank());
  $('lists-home').classList.add('hidden');
  $('editor').classList.remove('hidden');
  $('ed-title').textContent = list ? `Edit “${list.name}”` : 'New list';
  $('delete').classList.toggle('hidden', !list?.id);
  status($('save-result'), '');
  history.replaceState(null, '', list?.id ? `?edit=${list.id}` : '?new=1');
  $('name').value = draft.name;
  for (const k of NUMS) $(k).value = draft[k] ?? '';
  $('from').value = draft.from;
  $('to').value = draft.to;
  document.querySelector(`input[name="mediaType"][value="${draft.mediaType}"]`).checked = true;
  document.querySelector(`input[name="genreMode"][value="${draft.genreMode}"]`).checked = true;
  $('prov-filter').value = '';
  await renderType();
  // After renderType(): it fills in the region and drops what no longer applies.
  if (draft) saved = JSON.stringify(draft);
  window.scrollTo(0, 0);
  if (!list) $('name').focus();
}

function closeEditor() {
  draft = null;
  history.replaceState(null, '', location.pathname);
  $('editor').classList.add('hidden');
  $('lists-home').classList.remove('hidden');
  renderRows();
}

function toggle(label, on, onChange, title) {
  const b = el('button', { type: 'button', className: 'toggle', textContent: label, title: title || '' });
  b.setAttribute('aria-pressed', String(on));
  b.onclick = () => {
    const now = b.getAttribute('aria-pressed') !== 'true';
    b.setAttribute('aria-pressed', String(now));
    onChange(now);
    changed();
  };
  return b;
}

function setIn(arr, v, on) {
  const i = arr.indexOf(v);
  if (on && i < 0) arr.push(v);
  if (!on && i >= 0) arr.splice(i, 1);
}

// Everything that depends on the media type and region.
async function renderType() {
  const movie = draft.mediaType === 'movie';
  $('dates-title').textContent = movie ? 'Release date' : 'First aired';
  $('studio-field').classList.toggle('hidden', !movie);
  $('kw-title').textContent = movie ? 'Keywords & studio' : 'Keywords';
  $('status-group').classList.toggle('hidden', movie);
  const { mediaType, region } = draft;
  let o;
  try {
    o = await options(mediaType, region);
  } catch (e) {
    if (draft?.mediaType === mediaType && draft.region === region) status($('save-result'), `Couldn't load Seerr's filters: ${e.message}`, 'err');
    return;
  }
  // Switched type or region meanwhile: the later call renders its own options.
  if (!draft || draft.mediaType !== mediaType || draft.region !== region) return;
  if (!draft.region) draft.region = o.region;

  $('sortBy').replaceChildren(...o.sorts.map((s) => el('option', { value: s, textContent: SORT_LABEL[s] || s })));
  $('sortBy').value = o.sorts.includes(draft.sortBy) ? draft.sortBy : 'popularity.desc';
  draft.sortBy = $('sortBy').value;

  draft.genres = draft.genres.filter((id) => o.genres.some((g) => g.id === id));
  $('genres').replaceChildren(...o.genres.map((g) => toggle(g.name, draft.genres.includes(g.id), (on) => setIn(draft.genres, g.id, on))));

  $('cert-region').textContent = `(${o.region})`;
  draft.certifications = draft.certifications.filter((c) => o.certifications.some((x) => x.id === c));
  $('certifications').replaceChildren(...(o.certifications.length
    ? o.certifications.map((c) => toggle(c.id, draft.certifications.includes(c.id), (on) => setIn(draft.certifications, c.id, on), c.meaning))
    : [el('small', { textContent: 'No ratings for this region.' })]));

  const langSel = $('originalLanguage');
  langSel.replaceChildren(el('option', { value: '', textContent: 'Any' }), ...o.languages.map((l) => el('option', { value: l.code, textContent: l.name })));
  langSel.value = draft.originalLanguage;

  $('region').replaceChildren(...o.regions.map((r) => el('option', { value: r.code, textContent: r.name })));
  $('region').value = o.region;

  draft.providers = draft.providers.filter((id) => o.providers.some((p) => p.id === id));
  renderProviders(o);

  $('status').replaceChildren(...o.status.map((s) => toggle(STATUS_LABEL[s], draft.status.includes(s), (on) => setIn(draft.status, s, on))));

  for (const picker of document.querySelectorAll('.picker')) renderChips(picker);
  changed();
}

function renderProviders(o, all = false) {
  const q = $('prov-filter').value.trim().toLowerCase();
  // Picked services first, then the region's usual order.
  const list = o.providers
    .filter((p) => !q || p.name.toLowerCase().includes(q) || draft.providers.includes(p.id))
    .sort((a, b) => Number(draft.providers.includes(b.id)) - Number(draft.providers.includes(a.id)));
  const shown = q || all ? list : list.slice(0, Math.max(24, draft.providers.length));
  const grid = $('providers');
  grid.replaceChildren(...shown.map((p) => {
    const b = toggle('', draft.providers.includes(p.id), (on) => setIn(draft.providers, p.id, on), p.name);
    b.className = 'prov';
    b.setAttribute('aria-label', p.name);
    if (p.logo) b.append(el('img', { src: p.logo, alt: '', loading: 'lazy' }));
    else b.textContent = p.name;
    return b;
  }));
  if (list.length > shown.length) {
    grid.append(el('button', {
      type: 'button', className: 'pill more', textContent: `+${list.length - shown.length} more`,
      onclick: () => renderProviders(o, true),
    }));
  }
  if (!shown.length) grid.append(el('small', { textContent: 'No service by that name here.' }));
}

// ------------------------------------------------------------ keyword / studio search

function renderChips(picker) {
  const target = picker.dataset.target;
  const values = picker.dataset.single !== undefined ? (draft[target] ? [draft[target]] : []) : draft[target];
  picker.querySelector('.chips').replaceChildren(...values.map((v) => {
    const b = el('button', { type: 'button', className: 'chip-x', title: `Remove ${v.name}` }, v.name, el('span', { textContent: '✕', ariaHidden: 'true' }));
    b.onclick = () => {
      if (picker.dataset.single !== undefined) draft[target] = null;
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

// ------------------------------------------------------------ preview

let pvTimer = null;
let pvSeq = 0;

function changed() {
  if (!draft) return;
  clearTimeout(pvTimer);
  pvTimer = setTimeout(preview, 400);
}

async function preview() {
  const mine = ++pvSeq;
  const count = $('pv-count');
  count.className = 'dim';
  try {
    const r = await api('api/lists/preview', { list: draft });
    if (mine !== pvSeq) return;
    count.textContent = r.total >= 10000 ? '10,000+ titles match' : r.total === 1 ? '1 title matches' : `${r.total.toLocaleString()} titles match`;
    if (!r.total) count.textContent = 'Nothing matches: loosen a filter.';
    count.classList.toggle('warn', r.total > 0 && r.total < 20);
    if (r.total > 0 && r.total < 20) count.textContent += '. Fewer once titles without a trailer are left out.';
    $('pv-grid').replaceChildren(...r.items.map((it) => {
      const card = el('div', { className: 'pv', title: `${it.title}${it.year ? ` (${it.year})` : ''}` });
      card.append(it.poster ? el('img', { src: it.poster, alt: it.title, loading: 'lazy' }) : el('span', { textContent: it.title }));
      return card;
    }));
  } catch (e) {
    if (mine !== pvSeq) return;
    count.textContent = e.message;
    count.className = 'err';
  }
}

// ------------------------------------------------------------ wiring

for (const k of NUMS) {
  $(k).oninput = () => {
    const v = $(k).value.trim();
    draft[k] = v === '' ? null : Number(v);
    changed();
  };
}
for (const k of ['from', 'to']) $(k).onchange = () => { draft[k] = $(k).value; changed(); };
$('name').oninput = () => { draft.name = $('name').value; };
$('sortBy').onchange = () => { draft.sortBy = $('sortBy').value; changed(); };
$('originalLanguage').onchange = () => { draft.originalLanguage = $('originalLanguage').value; changed(); };
for (const r of document.querySelectorAll('input[name="genreMode"]')) r.onchange = () => { draft.genreMode = r.value; changed(); };
for (const r of document.querySelectorAll('input[name="mediaType"]')) {
  r.onchange = () => {
    // Ids differ between movies and series: keep only what still applies.
    draft.mediaType = r.value;
    draft.studio = null;
    draft.status = [];
    renderType();
  };
}
$('region').onchange = () => {
  draft.region = $('region').value;
  draft.providers = []; // services and ratings are per country
  draft.certifications = [];
  renderType();
};
$('prov-filter').oninput = async () => renderProviders(await options(draft.mediaType, draft.region));

const iso = (d) => d.toISOString().slice(0, 10);
$('date-quick').onclick = (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const now = new Date();
  if (b.dataset.years) {
    const from = new Date(now);
    from.setFullYear(now.getFullYear() - Number(b.dataset.years));
    Object.assign(draft, { from: iso(from), to: '' });
  } else if (b.dataset.future) {
    Object.assign(draft, { from: iso(now), to: '' });
  } else {
    Object.assign(draft, { from: '', to: '' });
  }
  $('from').value = draft.from;
  $('to').value = draft.to;
  changed();
};

for (const picker of document.querySelectorAll('.picker')) setupPicker(picker);

$('new').onclick = () => openEditor(null);
$('cancel').onclick = () => {
  if (JSON.stringify(draft) !== saved && !confirm('Leave without saving this list?')) return;
  closeEditor();
};
$('delete').onclick = async () => {
  if (!confirm(`Delete “${draft.name}”? Its tab goes away; what you added or skipped stays.`)) return;
  try {
    ({ lists } = await api('api/lists/delete', { id: draft.id }));
    closeEditor();
    status($('home-result'), 'List deleted.', 'ok');
  } catch (e) {
    status($('save-result'), e.message, 'err');
  }
};
$('editor').onsubmit = async (e) => {
  e.preventDefault();
  draft.name = $('name').value;
  $('save').disabled = true;
  try {
    const r = await api('api/lists', { list: draft });
    lists = r.lists;
    const name = r.list.name;
    closeEditor();
    const box = $('home-result');
    box.className = 'ok';
    box.replaceChildren(`Saved “${name}”. `, el('a', { href: `./#/watch/list-${r.list.id}`, textContent: 'Watch it now →' }));
  } catch (err) {
    status($('save-result'), err.message, 'err');
    if (/name/i.test(err.message)) $('name').focus();
  } finally {
    $('save').disabled = false;
  }
};
window.addEventListener('beforeunload', (e) => {
  if (draft && JSON.stringify(draft) !== saved) e.preventDefault();
});

(async () => {
  try {
    ({ lists, max } = await api('api/lists'));
  } catch (e) {
    status($('home-result'), `Couldn't load your lists: ${e.message}`, 'err');
  }
  const q = new URLSearchParams(location.search);
  const editing = q.get('edit') && lists.find((l) => l.id === q.get('edit'));
  if (editing) openEditor(editing);
  else if (q.has('new') && lists.length < max) openEditor(null);
  else renderRows();
})();
