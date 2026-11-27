'use strict';

const { CFG, SETTINGS, SETTINGS_FILE, bad, getFileSettings, log, setFileSettings, writeJsonFile } = require('./config');
const { makeSection } = require('./feed');
const { GENRES, MAX_LISTS, MEDIA, TV_STATUS, commitLists, getLists, listDef, listQuery, listTypes, normalizeList, sortsFor, typeExcluded } = require('./lists');
const { seerr, streamingRegion } = require('./seerr');
const { dropSection, viewers } = require('./viewers');

async function putList(raw) {
  const l = normalizeList(raw);
  const lists = getLists();
  const i = lists.findIndex((x) => x.id === l.id);
  if (i < 0 && lists.length >= MAX_LISTS) throw bad(`At most ${MAX_LISTS} lists`);
  const next = [...lists];
  if (i < 0) next.push(l);
  else next[i] = l;
  await commitLists(next);
  const def = listDef(l);
  dropSection(def.id);
  for (const v of viewers.values()) v.sections.set(def.id, makeSection(def, v)); // same key: an edited list keeps its place
  log(`list ${i < 0 ? 'added' : 'saved'}: ${l.name}`, listTypes(l).map((t) => `${t} ${JSON.stringify(listQuery(l, t))}`).join(' '));
  return { list: l, lists: getLists() };
}

async function deleteList(id) {
  const l = getLists().find((x) => x.id === id);
  if (!l) throw Object.assign(new Error('No such list'), { status: 404 });
  await commitLists(getLists().filter((x) => x !== l));
  const secId = listDef(l).id;
  dropSection(secId);
  for (const v of viewers.values()) v.sections.delete(secId);
  // It was the start page: back to the default, or every later settings save would fail.
  if (CFG.defaultSection === secId) {
    CFG.defaultSection = SETTINGS.defaultSection[1];
    if (getFileSettings().defaultSection === secId) {
      setFileSettings({ ...getFileSettings(), defaultSection: CFG.defaultSection });
      await writeJsonFile(SETTINGS_FILE, getFileSettings());
    }
  }
  log(`list deleted: ${l.name}`);
  return { lists: getLists() };
}

// What a list would show: Seerr's count and the first page, as posters.
async function previewList(raw) {
  const l = normalizeList({ ...raw, name: 'preview' }); // an unnamed draft still previews
  const types = listTypes(l);
  const pages = await Promise.all(types.map((t) => seerr('GET', `/discover/${t === 'movie' ? 'movies' : 'tv'}`, { query: { ...listQuery(l, t), page: 1 } })));
  const per = pages.map((r, i) => (r.results || []).filter((it) => !it.adult).map((it) => ({
    title: it.title || it.name,
    year: (it.releaseDate || it.firstAirDate || '').slice(0, 4),
    poster: it.posterPath ? `https://image.tmdb.org/t/p/w185${it.posterPath}` : null,
    key: `${types[i]}:${it.id}`,
  })));
  const items = [];
  for (let i = 0; items.length < 12 && per.some((p) => i < p.length); i++) for (const p of per) if (p[i] && items.length < 12) items.push(p[i]);
  return {
    total: pages.reduce((n, r) => n + (r.totalResults || 0), 0),
    perType: Object.fromEntries(types.map((t, i) => [t, pages[i].totalResults || 0])),
    excluded: Object.fromEntries(l.mediaTypes.filter((t) => typeExcluded(l, t)).map((t) => [t, typeExcluded(l, t)])),
    items,
  };
}

// Everything the filter form offers, for the list's media types and region.
const optionsCache = new Map();
async function typeOptions(type, region) {
  const ck = `${type}:${region}:${CFG.language}`;
  const hit = optionsCache.get(ck);
  if (hit && Date.now() - hit.t < 3600 * 1000) return hit.data;
  const plural = type === 'movie' ? 'movies' : 'tv';
  const failed = new Set(); // what Seerr didn't answer: the editor keeps those picks as they are
  const soft = (p, what, empty) => p.catch((e) => { failed.add(what); log(`list options: ${e.message}`); return empty; });
  const [genres, providers, certs] = await Promise.all([
    seerr('GET', `/genres/${type}`, { query: { language: CFG.language } }),
    soft(seerr('GET', `/watchproviders/${plural}`, { query: { watchRegion: region } }), 'providers', []),
    soft(seerr('GET', `/certifications/${type}`), 'certifications', null),
  ]);
  const data = {
    genres: new Map((genres || []).map((g) => [g.id, g.name])),
    providers: providers || [],
    certifications: ((certs?.certifications || certs || {})[region] || []).slice().sort((a, b) => a.order - b.order),
    failed: [...failed],
  };
  if (!failed.size) optionsCache.set(ck, { t: Date.now(), data }); // a hiccup isn't kept for an hour
  return data;
}

let sharedOptions = null;
// The editor's genres, services and ratings, read again from Seerr.
function clearOptions() {
  optionsCache.clear();
  sharedOptions = null;
}
// Languages and regions: the same for every list.
async function loadSharedOptions() {
  if (sharedOptions && Date.now() - sharedOptions.t < 3600 * 1000) return sharedOptions.data;
  const [languages, regions] = await Promise.all([
    seerr('GET', '/languages').catch(() => []),
    seerr('GET', '/watchproviders/regions').catch(() => []),
  ]);
  const byName = (a, b) => a.name.localeCompare(b.name);
  const data = {
    languages: (languages || [])
      .map((x) => ({ code: x.iso_639_1, name: x.english_name || x.name || x.iso_639_1 }))
      .filter((x) => /^[a-z]{2}$/.test(x.code))
      .sort(byName),
    regions: (regions || []).map((r) => ({ code: r.iso_3166_1, name: r.english_name })).sort(byName),
  };
  if (data.languages.length && data.regions.length) sharedOptions = { t: Date.now(), data };
  return data;
}

// Genre chips: one per TMDB genre of a single type (series' merged genres
// once), every chip when both; named the way Seerr names them.
function genreChips(types, byType) {
  const tvOnly = types.length === 1 && types[0] === 'tv';
  const seenTv = new Set();
  const genres = [];
  for (const g of GENRES) {
    const has = types.filter((t) => g[t] && byType[t].genres.has(g[t]));
    if (!has.length || (tvOnly && seenTv.has(g.tv))) continue;
    if (tvOnly) seenTv.add(g.tv);
    const nameType = has.includes('movie') ? 'movie' : has[0];
    // Series-only: the other keys of a merged genre ("adventure" for "Action & Adventure") count as this chip.
    const aliases = tvOnly ? GENRES.filter((x) => x.tv === g.tv && x.key !== g.key).map((x) => x.key) : [];
    genres.push({ key: g.key, name: byType[nameType].genres.get(g[nameType]), only: types.length > 1 && has.length === 1 ? has[0] : null, aliases });
  }
  return genres;
}

// Services: one tile each, in the region's usual order.
function providerTiles(types, byType) {
  const prov = new Map();
  for (const p of types.flatMap((t) => byType[t].providers)) {
    const order = p.displayPriority ?? 999;
    const had = prov.get(p.id);
    if (had && had.order <= order) continue;
    prov.set(p.id, { id: p.id, name: p.name, logo: p.logoPath ? `https://image.tmdb.org/t/p/w92${p.logoPath}` : null, order });
  }
  return [...prov.values()].sort((a, b) => a.order - b.order);
}

// Ratings: every code of the region; the ones only one type uses say which.
function ratingCodes(types, byType) {
  const certs = new Map();
  for (const t of types) {
    for (const c of byType[t].certifications) {
      const had = certs.get(c.certification);
      if (had) had.types.push(t);
      else certs.set(c.certification, { id: c.certification, meaning: c.meaning || '', types: [t], order: c.order });
    }
  }
  return [...certs.values()].sort((a, b) => a.order - b.order).map((c) => ({ ...c, only: types.length > 1 && c.types.length === 1 ? c.types[0] : null }));
}

async function listOptions(typesIn, regionIn) {
  const types = MEDIA.filter((t) => String(typesIn || '').split(',').includes(t));
  if (!types.length) throw bad('Types must be movie, tv or both');
  const region = /^[A-Z]{2}$/.test(regionIn) ? regionIn : (await streamingRegion()) || 'US';
  const [per, shared] = await Promise.all([Promise.all(types.map((t) => typeOptions(t, region))), loadSharedOptions()]);
  const byType = Object.fromEntries(types.map((t, i) => [t, per[i]]));
  const missing = [...new Set(per.flatMap((p) => p.failed))];
  if (!shared.languages.length) missing.push('languages');
  if (!shared.regions.length) missing.push('regions');
  return {
    types,
    region,
    regions: shared.regions,
    languages: shared.languages,
    sorts: sortsFor(types),
    genres: genreChips(types, byType),
    providers: providerTiles(types, byType),
    certifications: ratingCodes(types, byType),
    status: types.includes('tv') ? TV_STATUS : [],
    incomplete: missing,
  };
}

async function listSearch(kind, q) {
  const query = String(q || '').trim().slice(0, 80);
  if (!query) return [];
  if (kind !== 'keyword' && kind !== 'company') throw bad('Search keywords or companies');
  const r = await seerr('GET', `/search/${kind}`, { query: { query, page: 1 } });
  return (r.results || []).slice(0, 12).map((x) => ({ id: x.id, name: x.name, ...(x.origin_country ? { country: x.origin_country } : {}) }));
}

module.exports = { putList, deleteList, previewList, listOptions, listSearch, clearOptions };
