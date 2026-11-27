'use strict';

const $ = (id) => document.getElementById(id);
const setup = new URLSearchParams(location.search).has('setup');

const LANGUAGES = [
  ['en', 'English'], ['fr', 'Français'], ['de', 'Deutsch'], ['es', 'Español'], ['it', 'Italiano'],
  ['pt', 'Português'], ['pt-BR', 'Português (Brasil)'], ['nl', 'Nederlands'], ['sv', 'Svenska'],
  ['da', 'Dansk'], ['nb', 'Norsk'], ['fi', 'Suomi'], ['pl', 'Polski'], ['cs', 'Čeština'],
  ['hu', 'Magyar'], ['ro', 'Română'], ['el', 'Ελληνικά'], ['tr', 'Türkçe'], ['ru', 'Русский'],
  ['uk', 'Українська'], ['he', 'עברית'], ['ar', 'العربية'], ['ja', '日本語'], ['ko', '한국어'], ['zh-CN', '中文'],
];

const REGIONS = [
  ['US', 'United States'], ['CA', 'Canada'], ['GB', 'United Kingdom'], ['IE', 'Ireland'], ['FR', 'France'],
  ['BE', 'Belgium'], ['CH', 'Switzerland'], ['LU', 'Luxembourg'], ['DE', 'Germany'], ['AT', 'Austria'],
  ['NL', 'Netherlands'], ['ES', 'Spain'], ['PT', 'Portugal'], ['IT', 'Italy'], ['SE', 'Sweden'], ['NO', 'Norway'],
  ['DK', 'Denmark'], ['FI', 'Finland'], ['PL', 'Poland'], ['CZ', 'Czechia'], ['GR', 'Greece'], ['TR', 'Turkey'],
  ['BR', 'Brazil'], ['MX', 'Mexico'], ['AR', 'Argentina'], ['AU', 'Australia'], ['NZ', 'New Zealand'],
  ['JP', 'Japan'], ['KR', 'South Korea'], ['IN', 'India'], ['ZA', 'South Africa'],
];

const ENV_NAMES = {
  seerrUrl: 'SEERR_URL', apiKey: 'SEERR_API_KEY', seerrPublicUrl: 'SEERR_PUBLIC_URL', userId: 'SEERR_USER_ID',
  language: 'LANGUAGE', region: 'STREAMING_REGION', mediaTypes: 'MEDIA_TYPES', laterDays: 'LATER_DAYS', minQuality: 'MIN_QUALITY', defaultSection: 'DEFAULT_SECTION',
};

let current = null; // last settings from the server

async function api(path, body) {
  const res = await fetch(path, body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : undefined);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function status(el, text, kind) {
  el.textContent = text;
  el.className = kind || '';
}

function option(value, label) {
  const o = document.createElement('option');
  o.value = value;
  o.textContent = label;
  return o;
}

function lock(id, key) {
  const el = $(id);
  const field = el.closest('.field');
  for (const input of field.querySelectorAll('input, select')) input.disabled = true;
  const note = document.createElement('small');
  note.className = 'locked';
  note.textContent = `🔒 Set by the ${ENV_NAMES[key]} environment variable.`;
  field.append(note);
}

function fill(s) {
  current = s;
  const v = s.values;
  $('seerrUrl').value = v.seerrUrl;
  $('seerrPublicUrl').value = v.seerrPublicUrl;
  $('apiKey').value = '';
  $('apiKey').placeholder = s.apiKeySet ? 'Saved. Leave blank to keep it.' : 'Paste your Seerr API key';

  $('defaultSection').replaceChildren(...s.sections.map((x) => option(x.id, x.label)));
  $('defaultSection').value = v.defaultSection;

  const langs = LANGUAGES.some(([c]) => c === v.language) ? LANGUAGES : [[v.language, v.language], ...LANGUAGES];
  $('language').replaceChildren(...langs.map(([c, n]) => option(c, n)));
  $('language').value = v.language;

  const regions = REGIONS.some(([c]) => c === v.region) || !v.region ? REGIONS : [[v.region, v.region], ...REGIONS];
  $('region').replaceChildren(
    option('', `Same as Seerr${s.seerrRegion ? ` (${s.seerrRegion})` : ''}`),
    ...regions.map(([c, n]) => option(c, `${n} (${c})`)),
  );
  $('region').value = v.region || '';

  for (const cb of $('mediaTypes').querySelectorAll('input')) cb.checked = v.mediaTypes.includes(cb.value);
  $('minQuality').value = String(v.minQuality);
  $('laterDays').value = v.laterDays;
  $('version').textContent = s.version;

  for (const [key, id] of Object.entries({
    seerrUrl: 'seerrUrl', apiKey: 'apiKey', seerrPublicUrl: 'seerrPublicUrl', defaultSection: 'defaultSection',
    language: 'language', region: 'region', minQuality: 'minQuality', laterDays: 'laterDays', userId: 'userId',
  })) if (s.locked.includes(key) && !$(id).disabled) lock(id, key);
  if (s.locked.includes('mediaTypes') && !$('mediaTypes').disabled) {
    $('mediaTypes').disabled = true;
    const note = document.createElement('small');
    note.className = 'locked';
    note.textContent = '🔒 Set by the MEDIA_TYPES environment variable.';
    $('mediaTypes').append(note);
  }
  if (s.locked.includes('seerrUrl') && s.locked.includes('apiKey')) $('test').disabled = false;
}

async function loadUsers() {
  if (!current?.configured) return;
  try {
    const { users } = await api('api/seerr/users');
    const sel = $('userId');
    sel.replaceChildren(option('', "The API key's owner"), ...users.map((u) => option(String(u.id), u.name)));
    const v = current.values.userId;
    if (v && !users.some((u) => u.id === v)) sel.append(option(String(v), `User #${v}`));
    sel.value = v ? String(v) : '';
  } catch { /* keep the default option */ }
}

async function loadStats() {
  if (!current?.configured) return;
  try {
    const st = await api('api/stats');
    $('history-stats').textContent = `${st.add} requested · ${st.skip} skipped · ${st.later} saved for later · ${st.unplayable} without a playable trailer`;
  } catch { /* not important */ }
}

function collect() {
  const body = {
    seerrUrl: $('seerrUrl').value.trim(),
    seerrPublicUrl: $('seerrPublicUrl').value.trim(),
    defaultSection: $('defaultSection').value,
    language: $('language').value,
    region: $('region').value,
    mediaTypes: [...$('mediaTypes').querySelectorAll('input:checked')].map((c) => c.value),
    minQuality: Number($('minQuality').value),
    laterDays: Number($('laterDays').value),
    userId: $('userId').value ? Number($('userId').value) : null,
  };
  const key = $('apiKey').value.trim();
  if (key) body.apiKey = key;
  for (const k of current?.locked || []) delete body[k];
  return body;
}

$('test').onclick = async () => {
  const r = $('test-result');
  status(r, 'Testing…', 'dim');
  try {
    const t = await api('api/settings/test', { seerrUrl: $('seerrUrl').value.trim(), apiKey: $('apiKey').value.trim() });
    status(r, `✓ Connected to Seerr ${t.version || ''} as ${t.user}${t.admin ? ' (admin)' : ''}`, 'ok');
    if (!t.admin) status(r, `${r.textContent}. Without admin rights, undoing an add can't remove it from Radarr/Sonarr.`, 'ok');
  } catch (e) {
    status(r, `✗ ${e.message}`, 'err');
  }
};

$('form').onsubmit = async (e) => {
  e.preventDefault();
  const r = $('save-result');
  const body = collect();
  if (!body.mediaTypes?.length && !current?.locked.includes('mediaTypes')) return status(r, 'Pick movies, series, or both.', 'err');
  $('save').disabled = true;
  status(r, setup ? 'Connecting…' : 'Saving…', 'dim');
  try {
    const s = await api('api/settings', body);
    if (setup) {
      location.href = './';
      return;
    }
    fill(s);
    loadUsers();
    loadStats();
    status(r, '✓ Saved', 'ok');
    setTimeout(() => r.textContent === '✓ Saved' && status(r, ''), 3000);
  } catch (err) {
    status(r, `✗ ${err.message}`, 'err');
  } finally {
    $('save').disabled = false;
  }
};

// "Back to trailers": return to where we came from (the player route), not the landing page.
$('back').onclick = (e) => {
  if (document.referrer.startsWith(location.origin) && history.length > 1) {
    e.preventDefault();
    history.back();
  }
};

// ---- this device

$('startMuted').checked = localStorage.getItem('reelseerr.muted') === '1';
$('startMuted').onchange = (e) => localStorage.setItem('reelseerr.muted', e.target.checked ? '1' : '0');
$('replay-tour').onclick = () => {
  localStorage.removeItem('reelseerr.toured');
  $('tour-result').textContent = 'The intro will show next time you press Start.';
};

for (const b of document.querySelectorAll('[data-clear]')) {
  b.onclick = async () => {
    const what = b.dataset.clear;
    if (!confirm(`Clear all ${what === 'later' ? '"later"' : what} titles? They may show up in the feed again.`)) return;
    try {
      const r = await api('api/history/clear', { actions: [what] });
      loadStats();
      b.textContent = `✓ ${r.cleared} cleared`;
    } catch (e) {
      alert(e.message);
    }
  };
}

// ---- boot

(async () => {
  let s;
  try {
    s = await api('api/settings');
  } catch (e) {
    status($('save-result'), `✗ ${e.message}`, 'err');
    return;
  }
  if (setup || !s.configured) {
    document.body.classList.add('setup');
    $('welcome').classList.remove('hidden');
    $('settings-title').classList.add('hidden');
    $('back').classList.add('hidden');
    $('save').textContent = 'Save and start ▶';
    document.title = 'Welcome · Reelseerr';
  }
  fill(s);
  loadUsers();
  loadStats();
  if (!s.configured) $('seerrUrl').focus();
})();
