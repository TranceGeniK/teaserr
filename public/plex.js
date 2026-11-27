'use strict';
// Plex's PIN sign-in, the same one Seerr uses: open Plex in a window and wait
// for the PIN to get a token. The token goes to Seerr through Reelseerr's server.

function plexClientId() {
  let id = localStorage.getItem('reelseerr.plexClientId');
  if (!id) {
    // crypto.randomUUID() needs HTTPS; this works on plain http:// too.
    id = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
    localStorage.setItem('reelseerr.plexClientId', id);
  }
  return id;
}

function openPlexWindow() {
  const popup = window.open('', 'plex-auth', 'width=600,height=720');
  if (!popup) throw new Error('The browser blocked the Plex window: allow pop-ups for this page.');
  try {
    popup.document.title = 'Plex sign-in';
    popup.document.body.style.cssText = 'margin:0;height:100vh;display:grid;place-items:center;background:#1f1f1f;color:#ccc;font:16px sans-serif';
    popup.document.body.textContent = 'Opening Plex…';
  } catch { /* cosmetic */ }
  return popup;
}

async function waitForPin(pin, headers, popup) {
  const started = Date.now();
  for (;;) {
    await new Promise((ok) => setTimeout(ok, 1000));
    try {
      const token = (await (await fetch(`https://plex.tv/api/v2/pins/${pin.id}`, { headers })).json()).authToken;
      if (token) return token;
    } catch { /* try again */ }
    if (popup.closed) throw new Error('Plex sign-in cancelled');
    if (Date.now() - started > 5 * 60 * 1000) throw new Error('Plex sign-in timed out');
  }
}

// Call straight from the click: the window must open while the click still counts.
async function plexToken(btn, report) {
  const popup = openPlexWindow();
  btn.disabled = true;
  report('Waiting for Plex…');
  const headers = { Accept: 'application/json', 'X-Plex-Product': 'Reelseerr', 'X-Plex-Client-Identifier': plexClientId() };
  try {
    const res = await fetch('https://plex.tv/api/v2/pins?strong=true', { method: 'POST', headers });
    if (!res.ok) throw new Error(`plex.tv answered ${res.status}`);
    const pin = await res.json();
    const q = new URLSearchParams({ clientID: headers['X-Plex-Client-Identifier'], code: pin.code, 'context[device][product]': 'Reelseerr' });
    popup.location.href = `https://app.plex.tv/auth/#!?${q}`;
    const token = await waitForPin(pin, headers, popup);
    popup.close();
    return token;
  } catch (e) {
    if (!popup.closed) popup.close();
    throw e;
  } finally {
    btn.disabled = false;
  }
}
