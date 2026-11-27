'use strict';
// Sign in with a Seerr account (Plex, Jellyfin/Emby or local), the way Seerr's
// own login page does. Reelseerr only ever signs in to the Seerr it's connected to.

let chosen = null; // local or jellyfin, while the form is open
let server = 'jellyfin';

function status(text, kind) {
  $('result').textContent = text;
  $('result').className = kind || '';
}

// Back where the sign-in was asked for; only ever a page of this site.
function goNext() {
  const next = new URLSearchParams(location.search).get('next') || './';
  let url;
  try {
    url = new URL(next, location.href);
  } catch {
    url = null;
  }
  location.replace(url && url.origin === location.origin && !url.pathname.endsWith('/signin.html') ? url.href : './');
}

async function signIn(payload) {
  status('Signing in…', 'dim');
  try {
    const { user } = await api('api/auth/signin', payload);
    status(`✓ Welcome, ${user.name}`, 'ok');
    goNext();
  } catch (e) {
    $('cred-pass').value = '';
    status(`✗ ${e.message}`, 'err');
  }
}

function choose(m) {
  chosen = chosen === m ? null : m;
  for (const b of document.querySelectorAll('.method')) b.classList.toggle('active', b.dataset.method === chosen);
  $('cred').classList.toggle('hidden', !chosen);
  status('');
  if (!chosen) return;
  const local = chosen === 'local';
  $('cred-user-label').textContent = local ? 'Email' : `${server === 'emby' ? 'Emby' : 'Jellyfin'} username`;
  $('cred-user').type = local ? 'email' : 'text';
  $('cred-user').focus();
}

for (const b of document.querySelectorAll('.method')) {
  b.onclick = async () => {
    if (b.dataset.method !== 'plex') return choose(b.dataset.method);
    try {
      await signIn({ method: 'plex', authToken: await plexToken(b, (text) => status(text, 'dim')) });
    } catch (e) {
      status(`✗ ${e.message}`, 'err');
    }
  };
}

$('cred').onsubmit = (e) => {
  e.preventDefault();
  const user = $('cred-user').value.trim();
  const password = $('cred-pass').value;
  signIn(chosen === 'local' ? { method: 'local', email: user, password } : { method: 'jellyfin', username: user, password });
};

$('key-form').onsubmit = (e) => {
  e.preventDefault();
  signIn({ method: 'apikey', apiKey: $('api-key').value.trim() });
};

(async () => {
  let me;
  let auth;
  try {
    [me, auth] = await Promise.all([api('api/auth/me'), api('api/auth/methods')]);
  } catch (e) {
    status(`✗ Couldn't reach Reelseerr (${e.message}): reload the page in a moment.`, 'err');
    return;
  }
  if (!auth.configured) return location.replace('settings.html?setup=1');
  if (me.user) return goNext();
  server = auth.server || server;
  for (const el of document.querySelectorAll('.seerr-name')) el.textContent = auth.title;
  for (const m of ['plex', 'jellyfin', 'local']) document.querySelector(`.method.${m}`).classList.toggle('hidden', !auth.methods[m]);
  document.querySelector('.method.jellyfin .srv').textContent = server === 'emby' ? 'Emby' : 'Jellyfin';
  const shown = ['plex', 'jellyfin', 'local'].filter((m) => auth.methods[m]);
  if (!shown.length) status(`Couldn't reach ${auth.title} to list its sign-in options: try again in a moment, or use the API key.`, 'err');
  if (shown.length === 1 && shown[0] !== 'plex') choose(shown[0]);
})();
