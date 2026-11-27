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
  popular: 'Most popular', newest: 'Newest first', oldest: 'Oldest first', score: 'Best rated',
  votes: 'Most voted', title: 'Title A–Z', revenue: 'Highest box office',
};
const TYPE_LABEL = { movie: 'Movies', tv: 'Series' };
const ONLY_LABEL = { movie: 'movies', tv: 'series' };
// Vote counts worth stopping at: a linear slider would spend its whole length on the useless top end.
const VOTE_STEPS = [0, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];
const STATUS_LABEL = ['Returning', 'Planned', 'In production', 'Ended', 'Cancelled', 'Pilot'];

let lists = [];
let max = 12;
let draft = null; // the list being edited
let saved = ''; // draft as last loaded/saved, to spot unsaved changes
const optionsCache = new Map();

// types: 'movie', 'tv' or 'movie,tv'.
async function options(types, region) {
  const k = `${types}:${region || ''}`;
  if (!optionsCache.has(k)) {
    const p = api(`api/lists/options?types=${types}${region ? `&region=${region}` : ''}`);
    optionsCache.set(k, p);
    // A failed or incomplete answer (Seerr hiccup) is asked again next time.
    p.then((o) => { if (o.incomplete?.length) optionsCache.delete(k); }, () => optionsCache.delete(k));
  }
  return optionsCache.get(k);
}

// ------------------------------------------------------------ all lists

const typesKey = (l) => l.mediaTypes.join(',');
const langName = (code, opts) => opts?.languages.find((x) => x.code === code)?.name || code;

function yearsText(l) {
  const y = (d) => d.slice(0, 4);
  if (!l.to) return `since ${y(l.from)}`;
  if (!l.from) return `until ${y(l.to)}`;
  return y(l.from) === y(l.to) ? y(l.from) : `${y(l.from)}–${y(l.to)}`;
}
function providersText(l, opts) {
  const prov = new Map((opts?.providers || []).map((p) => [p.id, p.name]));
  return `on ${l.providers.slice(0, 3).map((id) => prov.get(id) || '?').join(', ')}${l.providers.length > 3 ? '…' : ''}`;
}
function summary(l, opts) {
  const bits = [l.mediaTypes.map((t) => TYPE_LABEL[t]).join(' & ')];
  const genre = new Map((opts?.genres || []).flatMap((g) => [g.key, ...(g.aliases || [])].map((k) => [k, g.name])));
  if (l.genres.length) bits.push([...new Set(l.genres.map((k) => genre.get(k) || k))].join(l.genreMode === 'all' ? ' + ' : ' / '));
  if (l.from || l.to) bits.push(yearsText(l));
  if (l.runtimeMin != null || l.runtimeMax != null) bits.push(rangeText(RANGES.runtime, l.runtimeMin, l.runtimeMax));
  if (l.scoreMin != null || l.scoreMax != null) bits.push(`score ${rangeText(RANGES.score, l.scoreMin, l.scoreMax)}`);
  if (l.keywords.length) bits.push(l.keywords.map((k) => k.name).join(', '));
  if (l.studio) bits.push(l.studio.name);
  if (l.originalLanguages.length) bits.push(`in ${l.originalLanguages.map((c) => langName(c, opts)).join(' / ')}`);
  if (l.providers.length) bits.push(providersText(l, opts));
  if (l.sort !== 'popular') bits.push(SORT_LABEL[l.sort] || l.sort);
  return bits.join(' · ');
}

async function renderRows() {
  const box = $('list-rows');
  if (!lists.length) {
    box.replaceChildren(el('p', { className: 'empty-lists dim', textContent: 'No lists yet. Start one: pick a genre, a decade, a streaming service, and Reelseerr plays its trailers.' }));
  } else {
    // Services are per region: each list's names come from the region it was built for.
    const byType = {};
    const keyOf = (l) => `${typesKey(l)}:${l.region || ''}`;
    await Promise.all([...new Set(lists.map(keyOf))].map(async (k) => {
      const [t, region] = k.split(':');
      try { byType[k] = await options(t, region); } catch { /* names fall back to keys */ }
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
  name: '', mediaTypes: ['movie', 'tv'], sort: 'popular', genres: [], genreMode: 'any', keywords: [], excludeKeywords: [],
  studio: null, from: '', to: '', runtimeMin: null, runtimeMax: null, scoreMin: null, scoreMax: null, votesMin: null,
  providers: [], certifications: [], originalLanguages: [], status: [], region: '',
});

async function openEditor(list) {
  draft = structuredClone(list || blank());
  $('lists-home').classList.add('hidden');
  $('editor').classList.remove('hidden');
  $('ed-title').textContent = list ? `Edit “${list.name}”` : 'New list';
  $('delete').classList.toggle('hidden', !list?.id);
  status($('save-result'), '');
  history.replaceState(null, '', list?.id ? `?edit=${list.id}` : '?new=1');
  $('name').value = draft.name;
  for (const box of document.querySelectorAll('.range2')) box.load();
  $('votes').load();
  $('from').value = draft.from;
  $('to').value = draft.to;
  for (const c of document.querySelectorAll('input[name="mediaTypes"]')) c.checked = draft.mediaTypes.includes(c.value);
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

function toggle(label, on, onChange, { title = '', only = null } = {}) {
  const b = el('button', { type: 'button', className: 'toggle', textContent: label, title });
  // In a movies-and-series list: a genre or rating only one of them has.
  if (only) b.append(el('small', { className: 'only', textContent: ONLY_LABEL[only] }));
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

// Fields and headings that depend on movies, series or both.
function showTypeFields(types) {
  const movie = types.includes('movie');
  const both = types.length > 1;
  $('dates-title').textContent = !both && !movie ? 'First aired' : both ? 'Release / first aired' : 'Release date';
  $('studio-field').classList.toggle('hidden', !movie);
  $('studio-only').classList.toggle('hidden', !both);
  $('kw-title').textContent = movie ? 'Keywords & studio' : 'Keywords';
  $('status-group').classList.toggle('hidden', !types.includes('tv'));
  $('status-only').classList.toggle('hidden', !both);
}

// Series-only lists show a merged genre once: its other keys ("adventure", "scifi") still count as that chip.
function renderGenres(o) {
  const keysOf = (g) => [g.key, ...(g.aliases || [])];
  draft.genres = draft.genres.filter((k) => o.genres.some((g) => keysOf(g).includes(k)));
  $('genres').replaceChildren(...o.genres.map((g) => toggle(g.name, keysOf(g).some((k) => draft.genres.includes(k)), (on) => {
    if (on) setIn(draft.genres, g.key, true);
    else for (const k of keysOf(g)) setIn(draft.genres, k, false);
  }, { only: g.only })));
}

// What Seerr failed to send this time: keep those picks rather than drop them.
function renderRatings(o, incomplete) {
  $('cert-region').textContent = `(${o.region})`;
  if (!incomplete.has('certifications')) draft.certifications = draft.certifications.filter((c) => o.certifications.some((x) => x.id === c));
  $('certifications').replaceChildren(...(o.certifications.length
    ? o.certifications.map((c) => toggle(c.id, draft.certifications.includes(c.id), (on) => setIn(draft.certifications, c.id, on), { title: c.meaning, only: c.only }))
    : [el('small', { textContent: incomplete.has('certifications') ? 'Couldn’t load the ratings from Seerr.' : 'No ratings for this region.' })]));
}

// Everything that depends on the media types and region.
async function renderType() {
  const types = draft.mediaTypes;
  const movie = types.includes('movie');
  showTypeFields(types);
  const key = types.join(',');
  const { region } = draft;
  let o;
  try {
    o = await options(key, region);
  } catch (e) {
    if (draft?.mediaTypes.join(',') === key && draft.region === region) status($('save-result'), `Couldn't load Seerr's filters: ${e.message}`, 'err');
    return;
  }
  // Switched types or region meanwhile: the later call renders its own options.
  if (!draft || draft.mediaTypes.join(',') !== key || draft.region !== region) return;
  if (!draft.region) draft.region = o.region;
  current = o;

  $('sortBy').replaceChildren(...o.sorts.map((s) => el('option', { value: s, textContent: SORT_LABEL[s] || s })));
  if (!o.sorts.includes(draft.sort)) draft.sort = 'popular';
  $('sortBy').value = draft.sort;

  renderGenres(o);
  const incomplete = new Set(o.incomplete || []);
  renderRatings(o, incomplete);

  $('region').replaceChildren(...o.regions.map((r) => el('option', { value: r.code, textContent: r.name })));
  $('region').value = o.region;

  if (!incomplete.has('providers')) draft.providers = draft.providers.filter((id) => o.providers.some((p) => p.id === id));
  renderProviders(o);

  if (!types.includes('tv')) draft.status = [];
  if (!movie) draft.studio = null;
  $('status').replaceChildren(...o.status.map((s) => toggle(STATUS_LABEL[s], draft.status.includes(s), (on) => setIn(draft.status, s, on))));

  for (const picker of document.querySelectorAll('.picker')) renderChips(picker);
  changed();
}

let current = null; // the options the form shows

function renderProviders(o, all = false) {
  const q = $('prov-filter').value.trim().toLowerCase();
  // Picked services first, then the region's usual order.
  const list = o.providers
    .filter((p) => !q || p.name.toLowerCase().includes(q) || draft.providers.includes(p.id))
    .sort((a, b) => Number(draft.providers.includes(b.id)) - Number(draft.providers.includes(a.id)));
  const shown = q || all ? list : list.slice(0, Math.max(24, draft.providers.length));
  const grid = $('providers');
  grid.replaceChildren(...shown.map((p) => {
    const b = toggle('', draft.providers.includes(p.id), (on) => setIn(draft.providers, p.id, on), { title: p.name });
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
    if (r.total && r.perType && Object.keys(r.perType).length > 1) {
      count.textContent += ` (${Object.entries(r.perType).map(([t, n]) => `${n >= 10000 ? '10,000+' : n.toLocaleString()} ${ONLY_LABEL[t]}`).join(', ')})`;
    }
    if (r.total > 0 && r.total < 20) count.textContent += '. Fewer once titles without a trailer are left out.';
    const why = {
      genres: (t) => `${TYPE_LABEL[t]} are left out: ${draft.genreMode === 'all' ? 'a picked genre doesn’t exist for them' : 'none of the picked genres exist for them'}.`,
      studio: () => 'Series are left out: the studio filter is movies only.',
    };
    const notes = Object.entries(r.excluded || {}).map(([t, reason]) => why[reason]?.(t)).filter(Boolean);
    $('pv-note').textContent = notes.join(' ');
    $('pv-note').classList.toggle('hidden', !notes.length);
    $('pv-grid').replaceChildren(...r.items.map((it) => {
      const card = el('div', { className: 'pv', title: `${it.title}${it.year ? ` (${it.year})` : ''}` });
      card.append(it.poster ? el('img', { src: it.poster, alt: it.title, loading: 'lazy' }) : el('span', { textContent: it.title }));
      return card;
    }));
  } catch (e) {
    if (mine !== pvSeq) return;
    count.textContent = e.message;
    count.className = 'err';
    $('pv-note').classList.add('hidden');
    $('pv-grid').replaceChildren();
  }
}

// ------------------------------------------------------------ wiring

for (const box of document.querySelectorAll('.range2')) setupRange(box);
setupVotes();
for (const k of ['from', 'to']) $(k).onchange = () => { draft[k] = $(k).value; changed(); };
$('name').oninput = () => { draft.name = $('name').value; };
$('sortBy').onchange = () => { draft.sort = $('sortBy').value; changed(); };
for (const r of document.querySelectorAll('input[name="genreMode"]')) r.onchange = () => { draft.genreMode = r.value; changed(); };
for (const c of document.querySelectorAll('input[name="mediaTypes"]')) {
  c.onchange = () => {
    const picked = [...document.querySelectorAll('input[name="mediaTypes"]:checked')].map((x) => x.value);
    if (!picked.length) {
      c.checked = true; // at least one
      return;
    }
    draft.mediaTypes = picked;
    renderType(); // keeps what still applies: genres and ratings the new types have
  };
}
$('region').onchange = () => {
  draft.region = $('region').value;
  draft.providers = []; // services and ratings are per country
  draft.certifications = [];
  renderType();
};
$('prov-filter').oninput = () => { if (current) renderProviders(current); }; // the services the form already shows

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
