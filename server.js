'use strict';
// Reelseerr: a trailer feed for Seerr. Zero dependencies, Node >= 20.

const http = require('node:http');
const { act, undo } = require('./lib/actions');
const { CFG, PORT, SETTINGS, VERSION, checkUrl, configured, locked, log, publicSeerrUrl, trimUrl } = require('./lib/config');
const { feed, oneItem, release, sectionShown } = require('./lib/feed');
const { readJson, send, serveStatic } = require('./lib/http');
const { MAX_LISTS, getLists, listTypes, sectionDefs } = require('./lib/lists');
const { deleteList, listOptions, listSearch, previewList, putList } = require('./lib/lists-api');
const { profiles, streamingRegion } = require('./lib/seerr');
const { keyFor, publicSettings, saveSettings, testConnection } = require('./lib/settings');
const { discover, seerrInfo, seerrUsers, signIn } = require('./lib/setup');
const { flushState, loadState, stats } = require('./lib/state');
const { clearHistory, getViewer, keyOwner } = require('./lib/viewers');

// Checked here, not in SETTINGS: loadSettings() runs before the sections exist.
// An unknown saved value would otherwise make every later save fail.
if (!sectionDefs().some((d) => d.id === CFG.defaultSection)) {
  console.error(`ignoring default section "${CFG.defaultSection}": no such section`);
  CFG.defaultSection = SETTINGS.defaultSection[1];
}

// ---------------------------------------------------------------- HTTP

// Whose feed a request is for. For now everyone is the API key's owner.
async function viewerFor(req) {
  const id = await keyOwner();
  return getViewer(id);
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://x');
  } catch {
    return send(res, 400, { error: 'bad request' }); // e.g. "GET //": must not crash the server
  }
  try {
    if (url.pathname === '/healthz') return send(res, 200, { ok: true });
    if (url.pathname === '/api/config' && req.method === 'GET') {
      const v = configured() ? await viewerFor(req).catch(() => null) : null;
      return send(res, 200, {
        configured: configured(),
        language: CFG.language,
        defaultSection: CFG.defaultSection,
        laterDays: CFG.laterDays,
        seerrUrl: publicSeerrUrl(),
        sections: sectionDefs().filter(sectionShown).map(({ id, label, list }) => ({ id, label, list: Boolean(list), mediaTypes: list ? listTypes(list).filter((t) => CFG.mediaTypes.includes(t)) : undefined })),
        stats: v ? stats(v) : null,
        version: VERSION,
      });
    }
    if (url.pathname === '/api/settings' && req.method === 'GET') {
      if (configured() && !CFG.region) await streamingRegion(); // so the page can show Seerr's region
      return send(res, 200, publicSettings());
    }
    if (url.pathname === '/api/settings' && req.method === 'POST') return send(res, 200, await saveSettings(await readJson(req)));
    if (url.pathname === '/api/settings/test' && req.method === 'POST') {
      const b = await readJson(req);
      const base = locked.has('seerrUrl') ? CFG.seerrUrl : checkUrl(trimUrl(b.seerrUrl), 'Seerr URL', true);
      return send(res, 200, await testConnection(base, keyFor(base, locked.has('apiKey') ? '' : String(b.apiKey || '').trim())));
    }
    if (url.pathname === '/api/setup/discover' && req.method === 'GET') return send(res, 200, { found: await discover(req.headers.host) });
    if (url.pathname === '/api/setup/info' && req.method === 'GET') {
      const base = checkUrl(trimUrl(url.searchParams.get('url')), 'Seerr URL', true);
      return send(res, 200, { info: await seerrInfo(base) });
    }
    if (url.pathname === '/api/setup/signin' && req.method === 'POST') return send(res, 200, await signIn(await readJson(req)));
    if (url.pathname === '/api/lists' && req.method === 'GET') return send(res, 200, { lists: getLists(), max: MAX_LISTS });
    if (url.pathname === '/api/lists' && req.method === 'POST') return send(res, 200, await putList((await readJson(req)).list));
    if (url.pathname === '/api/lists/delete' && req.method === 'POST') return send(res, 200, await deleteList(String((await readJson(req)).id || '')));
    if (url.pathname.startsWith('/api/lists/') && !configured()) return send(res, 503, { error: 'not connected to Seerr yet', setup: true });
    if (url.pathname === '/api/lists/preview' && req.method === 'POST') return send(res, 200, await previewList((await readJson(req)).list));
    if (url.pathname === '/api/lists/options' && req.method === 'GET') {
      return send(res, 200, await listOptions(url.searchParams.get('types'), String(url.searchParams.get('region') || '').toUpperCase()));
    }
    if (url.pathname === '/api/lists/search' && req.method === 'GET') {
      return send(res, 200, { results: await listSearch(url.searchParams.get('kind'), url.searchParams.get('q')) });
    }
    if (url.pathname === '/api/profiles' && req.method === 'GET') return send(res, 200, await profiles());
    if (url.pathname === '/api/seerr/users' && req.method === 'GET') return send(res, 200, { users: await seerrUsers() });
    if (url.pathname === '/api/stats' && req.method === 'GET') return send(res, 200, stats(await viewerFor(req)));
    if (url.pathname === '/api/history/clear' && req.method === 'POST') return send(res, 200, clearHistory(await viewerFor(req), (await readJson(req)).actions));
    if (url.pathname.startsWith('/api/') && ['/api/feed', '/api/action', '/api/undo'].includes(url.pathname) && !configured()) {
      return send(res, 503, { error: 'not connected to Seerr yet', setup: true });
    }
    if (url.pathname === '/api/feed' && req.method === 'GET') {
      const n = Math.min(Math.max(Number(url.searchParams.get('n')) || 4, 1), 10);
      const exclude = new Set((url.searchParams.get('exclude') || '').split(',').filter(Boolean));
      const sec = (await viewerFor(req)).sections.get(url.searchParams.get('section') || 'foryou');
      if (!sec) return send(res, 404, { error: 'unknown section' });
      const items = await feed(sec, n, exclude);
      // Empty because Seerr is failing right now, not because the section ran dry.
      const failing = !items.length && (Date.now() - sec.failedAt < 60 * 1000 || Object.values(sec.sources).some((s) => s.retryAt > Date.now()));
      return send(res, 200, { items, failing });
    }
    if (url.pathname === '/api/item' && req.method === 'GET') {
      if (!configured()) return send(res, 503, { error: 'not connected to Seerr yet', setup: true });
      return send(res, 200, await oneItem(await viewerFor(req), url.searchParams.get('key')));
    }
    if (url.pathname === '/api/release' && req.method === 'POST') {
      // Titles a page had queued but never showed (e.g. after switching section).
      const { keys } = await readJson(req);
      release(await viewerFor(req), keys);
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/api/action' && req.method === 'POST') return send(res, 200, await act(await viewerFor(req), await readJson(req)));
    if (url.pathname === '/api/undo' && req.method === 'POST') return send(res, 200, await undo(await viewerFor(req), await readJson(req)));
    if (req.method === 'GET' && !url.pathname.startsWith('/api/')) return serveStatic(res, url.pathname);
    send(res, 404, { error: 'not found' });
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) log(`${req.method} ${url.pathname} failed:`, e.message);
    send(res, status >= 400 && status < 600 ? status : 500, { error: e.message });
  }
});

loadState();
server.listen(PORT, () => {
  if (configured()) viewerFor(null).catch(() => {}); // warm up the owner's feeds
  log(`Reelseerr ${VERSION} listening on :${PORT}` + (configured() ? `, Seerr at ${CFG.seerrUrl}, language ${CFG.language}` : ', not connected to Seerr yet: open the page to set it up'));
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    try {
      flushState();
    } catch {
      /* best effort */
    }
    process.exit(0);
  });
}
