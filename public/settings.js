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
  // Keep the saved user selected even before (or without) the user list, or a
  // save would send "the API key's owner" and drop it.
  const uid = $('userId');
  if (v.userId && ![...uid.options].some((o) => o.value === String(v.userId))) uid.append(option(String(v.userId), `User #${v.userId}`));
  uid.value = v.userId ? String(v.userId) : '';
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

// ---- connecting to Seerr

let seerrInfo = null; // what answers at the URL field's address
let chosen = null; // open method: local, jellyfin or apikey
let infoToken = 0;

function showMethods(info) {
  seerrInfo = info;
  for (const m of ['plex', 'jellyfin', 'local']) document.querySelector(`.method.${m}`).classList.toggle('hidden', !info?.methods[m]);
  document.querySelector('.method.jellyfin .srv').textContent = info?.server === 'emby' ? 'Emby' : 'Jellyfin';
  if (chosen && chosen !== 'apikey' && !info?.methods[chosen]) choose(null);
}

const cleanUrl = () => $('seerrUrl').value.trim().replace(/\/+$/, '');

async function checkSeerr() {
  const url = cleanUrl();
  const f = $('found');
  const token = ++infoToken;
  if (!url) {
    status(f, '');
    return showMethods(null);
  }
  status(f, 'Checking…', 'dim');
  try {
    const { info } = await api(`api/setup/info?url=${encodeURIComponent(url)}`);
    if (token !== infoToken) return;
    if (info) status(f, `✓ ${info.title}${info.version ? ` ${info.version}` : ''} answers at this address`, 'ok');
    else status(f, "✗ No Seerr answering at this address", 'err');
    showMethods(info);
  } catch (e) {
    if (token !== infoToken) return;
    status(f, `✗ ${e.message}`, 'err');
    showMethods(null);
  }
}

async function find(auto) {
  const f = $('found');
  const token = ++infoToken;
  const typed = cleanUrl();
  status(f, 'Looking for Seerr…', 'dim');
  $('find').disabled = true;
  try {
    const { found } = await api('api/setup/discover');
    // The address was typed or checked meanwhile: that wins.
    if (token !== infoToken || (auto && cleanUrl() !== typed)) return;
    if (!found.length) {
      status(f, auto ? '' : "Couldn't find Seerr automatically: enter its address.", auto ? '' : 'err');
      return showMethods(null);
    }
    const [pick, ...others] = found;
    $('seerrUrl').value = pick.url;
    status(f, `✓ Found ${pick.title}${pick.version ? ` ${pick.version}` : ''} at ${pick.url}${others.length ? ` (also at ${others.map((o) => o.url).join(', ')})` : ''}`, 'ok');
    showMethods(pick);
    if (current?.configured && pick.url !== current.values.seerrUrl) openConnect();
  } catch (e) {
    if (token === infoToken) status(f, `✗ ${e.message}`, 'err');
  } finally {
    $('find').disabled = false;
  }
}

function choose(m) {
  chosen = m;
  for (const x of document.querySelectorAll('.method')) x.classList.toggle('active', x.dataset.method === chosen);
  const cred = chosen === 'local' || chosen === 'jellyfin';
  $('cred').classList.toggle('hidden', !cred);
  $('apikey-box').classList.toggle('hidden', chosen !== 'apikey');
  status($('test-result'), '');
  if (cred) {
    $('cred-user-label').textContent = chosen === 'local' ? 'Email' : `${seerrInfo?.server === 'emby' ? 'Emby' : 'Jellyfin'} username`;
    $('cred-user').type = chosen === 'local' ? 'email' : 'text';
    $('cred-user').focus();
  }
  if (chosen === 'apikey') $('apiKey').focus();
}

function openConnect() {
  $('connect').classList.remove('hidden');
  $('connected').classList.add('hidden');
}

function showConnected(text) {
  $('connected-msg').textContent = text;
  $('connected').classList.remove('hidden');
  $('connect').classList.add('hidden');
  choose(null);
}

async function signIn(payload) {
  const r = $('test-result');
  status(r, 'Signing in…', 'dim');
  try {
    const s = await api('api/setup/signin', { seerrUrl: cleanUrl(), ...payload });
    $('cred-pass').value = '';
    fill(s);
    showConnected(`✓ Connected to Seerr at ${s.values.seerrUrl}, signed in as ${s.signedInAs}.`);
    $('change').classList.toggle('hidden', setup);
    loadUsers();
    if (setup) {
      $('save').textContent = 'Start watching ▶';
      $('save').focus();
    } else {
      status($('save-result'), '✓ Connected and saved', 'ok');
    }
  } catch (e) {
    status(r, `✗ ${e.message}`, 'err');
  }
}

function plexClientId() {
  let id = localStorage.getItem('reelseerr.plexClientId');
  if (!id) {
    // crypto.randomUUID() needs HTTPS; this works on plain http:// too.
    id = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
    localStorage.setItem('reelseerr.plexClientId', id);
  }
  return id;
}

// Plex's PIN sign-in, the same one Seerr uses: open Plex in a window, wait
// for the PIN to get a token, hand the token to Seerr through our server.
async function plexSignIn(btn) {
  const r = $('test-result');
  const popup = window.open('', 'plex-auth', 'width=600,height=720'); // now, while the click still counts
  if (!popup) return status(r, '✗ The browser blocked the Plex window: allow pop-ups for this page.', 'err');
  try {
    popup.document.title = 'Plex sign-in';
    popup.document.body.style.cssText = 'margin:0;height:100vh;display:grid;place-items:center;background:#1f1f1f;color:#ccc;font:16px sans-serif';
    popup.document.body.textContent = 'Opening Plex…';
  } catch { /* cosmetic */ }
  btn.disabled = true;
  status(r, 'Waiting for Plex…', 'dim');
  const headers = { Accept: 'application/json', 'X-Plex-Product': 'Reelseerr', 'X-Plex-Client-Identifier': plexClientId() };
  try {
    const res = await fetch('https://plex.tv/api/v2/pins?strong=true', { method: 'POST', headers });
    if (!res.ok) throw new Error(`plex.tv answered ${res.status}`);
    const pin = await res.json();
    const q = new URLSearchParams({ clientID: headers['X-Plex-Client-Identifier'], code: pin.code, 'context[device][product]': 'Reelseerr' });
    popup.location.href = `https://app.plex.tv/auth/#!?${q}`;
    const started = Date.now();
    let token = null;
    while (!token) {
      await new Promise((ok) => setTimeout(ok, 1000));
      try {
        token = (await (await fetch(`https://plex.tv/api/v2/pins/${pin.id}`, { headers })).json()).authToken || null;
      } catch { /* try again */ }
      if (!token && popup.closed) throw new Error('Plex sign-in cancelled');
      if (!token && Date.now() - started > 5 * 60 * 1000) throw new Error('Plex sign-in timed out');
    }
    popup.close();
    await signIn({ method: 'plex', authToken: token });
  } catch (e) {
    if (!popup.closed) popup.close();
    status(r, `✗ ${e.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
}

for (const b of document.querySelectorAll('.method')) {
  b.onclick = () => {
    const m = b.dataset.method;
    if (m === 'plex') return plexSignIn(b);
    choose(chosen === m ? null : m);
  };
}
$('cred-go').onclick = () => {
  const user = $('cred-user').value.trim();
  const password = $('cred-pass').value;
  if (chosen === 'local') signIn({ method: 'local', email: user, password });
  else signIn({ method: 'jellyfin', username: user, password });
};
for (const id of ['cred-user', 'cred-pass']) {
  $(id).addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault(); // not the whole settings form
    $('cred-go').click();
  });
}
$('find').onclick = () => find(false);
$('seerrUrl').addEventListener('change', () => {
  checkSeerr();
  if (current?.configured && cleanUrl() !== current.values.seerrUrl) openConnect();
});
$('change').onclick = () => {
  openConnect();
  checkSeerr();
};

$('form').onsubmit = async (e) => {
  e.preventDefault();
  const r = $('save-result');
  const body = collect();
  if (!current?.configured && !body.apiKey && !current?.locked.includes('apiKey')) {
    return status(r, 'Connect to Seerr first: sign in, or use an API key.', 'err');
  }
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
  if (s.locked.includes('apiKey')) {
    // Connection fully set by environment variables.
    $('find').classList.add('hidden');
    showConnected(s.configured ? `✓ Connected to Seerr at ${s.values.seerrUrl}.` : '');
    $('change').classList.add('hidden');
    if (!s.configured) {
      // The key's server must come from the environment too, or the key could be sent anywhere.
      $('connected-msg').textContent = '✗ SEERR_API_KEY is set but SEERR_URL isn\'t (or isn\'t a valid URL): set SEERR_URL in the container\'s settings and restart it.';
      $('connected').className = 'err';
    }
  } else if (s.configured && !setup) {
    showConnected(`✓ Connected to Seerr at ${s.values.seerrUrl}.`);
  } else if (!s.values.seerrUrl) {
    find(true);
  } else {
    checkSeerr();
  }
  if (s.locked.includes('seerrUrl')) $('find').classList.add('hidden');
})();
