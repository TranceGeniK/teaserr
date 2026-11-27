'use strict';

const { CFG, VERSION, checkUrl, configured, locked, log, publicSeerrUrl, trimUrl } = require('./config');
const { feed, oneItem, release, sectionShown } = require('./feed');
const { readJson, send, serveStatic } = require('./http');
const { MAX_LISTS, getLists, listTypes, sectionDefs } = require('./lists');
const { deleteList, listOptions, listSearch, previewList, putList } = require('./lists-api');
const { act, undo } = require('./actions');
const { profiles, streamingRegion } = require('./seerr');
const { keyFor, publicSettings, saveSettings, testConnection } = require('./settings');
const { discover, seerrInfo, seerrUsers, signIn } = require('./setup');
const { stats } = require('./state');
const { clearHistory, getViewer, keyOwner } = require('./viewers');

// Whose feed a request is for. For now everyone is the API key's owner.
async function viewerFor() {
  return getViewer(await keyOwner());
}

const notFound = (what) => Object.assign(new Error(what), { status: 404 });

function appConfig(v) {
  return {
    configured: configured(),
    language: CFG.language,
    defaultSection: CFG.defaultSection,
    laterDays: CFG.laterDays,
    seerrUrl: publicSeerrUrl(),
    sections: sectionDefs().filter(sectionShown).map(({ id, label, list }) => ({
      id, label, list: Boolean(list), mediaTypes: list ? listTypes(list).filter((t) => CFG.mediaTypes.includes(t)) : undefined,
    })),
    stats: v ? stats(v) : null,
    version: VERSION,
  };
}

async function feedPage({ q, viewer }) {
  const n = Math.min(Math.max(Number(q.get('n')) || 4, 1), 10);
  const exclude = new Set((q.get('exclude') || '').split(',').filter(Boolean));
  const sec = (await viewer()).sections.get(q.get('section') || 'foryou');
  if (!sec) throw notFound('unknown section');
  const items = await feed(sec, n, exclude);
  // Empty because Seerr is failing right now, not because the section ran dry.
  const failing = !items.length && (Date.now() - sec.failedAt < 60 * 1000 || Object.values(sec.sources).some((s) => s.retryAt > Date.now()));
  return { items, failing };
}

async function testSettings({ body }) {
  const b = await body();
  const base = locked.has('seerrUrl') ? CFG.seerrUrl : checkUrl(trimUrl(b.seerrUrl), 'Seerr URL', true);
  return testConnection(base, keyFor(base, locked.has('apiKey') ? '' : String(b.apiKey || '').trim()));
}

// access: who may call it once people sign in (public, viewer: anyone signed
// in, admin: Seerr admins). seerr: answers 503 until Reelseerr is connected.
const ROUTES = [
  ['GET', '/healthz', 'public', () => ({ ok: true })],
  ['GET', '/api/config', 'public', async () => appConfig(configured() ? await viewerFor().catch(() => null) : null)],
  ['GET', '/api/settings', 'viewer', async () => {
    if (configured() && !CFG.region) await streamingRegion(); // so the page can show Seerr's region
    return publicSettings();
  }],
  ['POST', '/api/settings', 'admin', async ({ body }) => saveSettings(await body())],
  ['POST', '/api/settings/test', 'admin', testSettings],
  ['GET', '/api/setup/discover', 'admin', async ({ req }) => ({ found: await discover(req.headers.host) })],
  ['GET', '/api/setup/info', 'admin', async ({ q }) => ({ info: await seerrInfo(checkUrl(trimUrl(q.get('url')), 'Seerr URL', true)) })],
  ['POST', '/api/setup/signin', 'admin', async ({ body }) => signIn(await body())],
  ['GET', '/api/lists', 'viewer', () => ({ lists: getLists(), max: MAX_LISTS })],
  ['POST', '/api/lists', 'viewer', async ({ body }) => putList((await body()).list)],
  ['POST', '/api/lists/delete', 'viewer', async ({ body }) => deleteList(String((await body()).id || ''))],
  ['POST', '/api/lists/preview', 'viewer', async ({ body }) => previewList((await body()).list), { seerr: true }],
  ['GET', '/api/lists/options', 'viewer', ({ q }) => listOptions(q.get('types'), String(q.get('region') || '').toUpperCase()), { seerr: true }],
  ['GET', '/api/lists/search', 'viewer', async ({ q }) => ({ results: await listSearch(q.get('kind'), q.get('q')) }), { seerr: true }],
  ['GET', '/api/profiles', 'viewer', () => profiles()],
  ['GET', '/api/seerr/users', 'admin', async () => ({ users: await seerrUsers() })],
  ['GET', '/api/stats', 'viewer', async ({ viewer }) => stats(await viewer())],
  ['POST', '/api/history/clear', 'viewer', async ({ viewer, body }) => clearHistory(await viewer(), (await body()).actions)],
  ['GET', '/api/feed', 'viewer', feedPage, { seerr: true }],
  ['GET', '/api/item', 'viewer', async ({ viewer, q }) => oneItem(await viewer(), q.get('key')), { seerr: true }],
  // Titles a page had queued but never showed (e.g. after switching section).
  ['POST', '/api/release', 'viewer', async ({ viewer, body }) => {
    release(await viewer(), (await body()).keys);
    return { ok: true };
  }],
  ['POST', '/api/action', 'viewer', async ({ viewer, body }) => act(await viewer(), await body()), { seerr: true }],
  ['POST', '/api/undo', 'viewer', async ({ viewer, body }) => undo(await viewer(), await body()), { seerr: true }],
].map(([method, path, access, run, opts = {}]) => ({ method, path, access, run, ...opts }));
const ROUTE = new Map(ROUTES.map((r) => [`${r.method} ${r.path}`, r]));

async function handle(req, res) {
  let url;
  try {
    url = new URL(req.url, 'http://x');
  } catch {
    return send(res, 400, { error: 'bad request' }); // e.g. "GET //": must not crash the server
  }
  try {
    const route = ROUTE.get(`${req.method} ${url.pathname}`);
    if (!route) {
      if (req.method === 'GET' && !url.pathname.startsWith('/api/')) return serveStatic(res, url.pathname);
      return send(res, 404, { error: 'not found' });
    }
    if (route.seerr && !configured()) return send(res, 503, { error: 'not connected to Seerr yet', setup: true });
    return send(res, 200, await route.run({ req, url, q: url.searchParams, body: () => readJson(req), viewer: viewerFor }));
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) log(`${req.method} ${url.pathname} failed:`, e.message);
    send(res, status >= 400 && status < 600 ? status : 500, { error: e.message });
  }
}

module.exports = { handle, viewerFor, ROUTES };
