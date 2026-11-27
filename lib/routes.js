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
const { clearHistory, getViewer } = require('./viewers');
const { canPickProfile, isAdmin, keyHolder, permsOf, publicUser, signInPerson, signOut, signinRequired, startFor, whoIs } = require('./auth');
const { setupUnlocked, unlockSetup } = require('./setup-code');

// Whose feed a request is for: the signed-in person's.
function viewerOf(who) {
  if (!who) throw signinRequired('Sign in to continue');
  return getViewer(who.uid, who.name);
}

const notFound = (what) => Object.assign(new Error(what), { status: 404 });

function appConfig(who) {
  const v = who ? viewerOf(who) : null;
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
    user: who ? publicUser(who) : null,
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

// The first connection signs in whoever made it: with an admin's Seerr
// account, as that admin; with the API key, as the key's holder.
async function setupSignIn(ctx) {
  const { settings, login } = await signIn(await ctx.body());
  const s = await startFor(ctx.req, { uid: login.user.id, name: login.name, admin: isAdmin(login.user), perms: permsOf(login.user), via: 'seerr', seerrCookie: login.cookie });
  ctx.cookie = s.cookie;
  return settings;
}
async function settingsSave(ctx) {
  const first = !configured();
  const out = await saveSettings(await ctx.body());
  if (first && configured()) {
    // Saved either way: if this fails, the sign-in page (API key) still works.
    try {
      ctx.cookie = (await startFor(ctx.req, await keyHolder(CFG.apiKey))).cookie;
    } catch (e) {
      log('connected, but could not sign in as the API key\'s holder:', e.message);
    }
  }
  return out;
}
async function authMethods() {
  const info = configured() ? await seerrInfo(CFG.seerrUrl) : null;
  return { configured: configured(), methods: info?.methods || {}, server: info?.server || null, title: info?.title || 'Seerr' };
}
async function authSignIn(ctx) {
  const { cookie, user } = await signInPerson(ctx.req, await ctx.body());
  ctx.cookie = cookie;
  return { user };
}
async function authSignOut(ctx) {
  ctx.cookie = (await signOut(ctx.req)).cookie;
  return { ok: true };
}

async function testSettings({ body }) {
  const b = await body();
  const base = locked.has('seerrUrl') ? CFG.seerrUrl : checkUrl(trimUrl(b.seerrUrl), 'Seerr URL', true);
  return testConnection(base, keyFor(base, locked.has('apiKey') ? '' : String(b.apiKey || '').trim()));
}

// access: public, viewer (anyone signed in) or admin (Seerr admins). Until
// Teaserr is connected nobody can sign in: setup needs the code from the log.
// seerr: answers 503 until Teaserr is connected.
const ROUTES = [
  ['GET', '/healthz', 'public', () => ({ ok: true })],
  ['GET', '/api/config', 'public', ({ who }) => appConfig(who)],
  ['GET', '/api/auth/methods', 'public', authMethods],
  ['GET', '/api/auth/me', 'public', ({ who }) => ({ user: who ? publicUser(who) : null })],
  ['POST', '/api/auth/signin', 'public', authSignIn],
  ['POST', '/api/auth/signout', 'public', authSignOut],
  ['POST', '/api/setup/unlock', 'public', async (ctx) => {
    ctx.cookie = unlockSetup((await ctx.body()).code);
    return { ok: true };
  }],
  ['GET', '/api/settings', 'viewer', async () => {
    if (configured() && !CFG.region) await streamingRegion(); // so the page can show Seerr's region
    return publicSettings();
  }],
  ['POST', '/api/settings', 'admin', settingsSave],
  ['POST', '/api/settings/test', 'admin', testSettings],
  ['GET', '/api/setup/discover', 'admin', async ({ req }) => ({ found: await discover(req.headers.host) })],
  ['GET', '/api/setup/info', 'admin', async ({ q }) => ({ info: await seerrInfo(checkUrl(trimUrl(q.get('url')), 'Seerr URL', true)) })],
  ['POST', '/api/setup/signin', 'admin', setupSignIn],
  // Lists are everyone's sections: Seerr admins edit them.
  ['GET', '/api/lists', 'viewer', () => ({ lists: getLists(), max: MAX_LISTS })],
  ['POST', '/api/lists', 'admin', async ({ body }) => putList((await body()).list)],
  ['POST', '/api/lists/delete', 'admin', async ({ body }) => deleteList(String((await body()).id || ''))],
  ['POST', '/api/lists/preview', 'admin', async ({ body }) => previewList((await body()).list), { seerr: true }],
  ['GET', '/api/lists/options', 'viewer', ({ q }) => listOptions(q.get('types'), String(q.get('region') || '').toUpperCase()), { seerr: true }],
  ['GET', '/api/lists/search', 'admin', async ({ q }) => ({ results: await listSearch(q.get('kind'), q.get('q')) }), { seerr: true }],
  ['GET', '/api/profiles', 'viewer', ({ who }) => (canPickProfile(who) ? profiles() : { movie: null, tv: null }), { seerr: true }],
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
  ['POST', '/api/action', 'viewer', async ({ viewer, who, body }) => act(await viewer(), who, await body()), { seerr: true }],
  ['POST', '/api/undo', 'viewer', async ({ viewer, body }) => undo(await viewer(), await body()), { seerr: true }],
].map(([method, path, access, run, opts = {}]) => ({ method, path, access, run, ...opts }));
const ACCESS = {
  public: () => true,
  viewer: (who) => Boolean(who),
  admin: (who) => Boolean(who?.admin),
};
// [status, body] when this caller may not use this route.
function refusal(route, who, req) {
  if (!configured()) {
    return route.access === 'public' || setupUnlocked(req) ? null : [401, { error: "Enter the setup code from Teaserr's log", setupCode: true }];
  }
  if (ACCESS[route.access](who)) return null;
  return who ? [403, { error: 'Only a Seerr admin can do that' }] : [401, { error: 'Sign in to continue', signin: true }];
}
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
    const who = configured() ? whoIs(req) : null;
    const no = refusal(route, who, req);
    if (no) return send(res, ...no);
    const ctx = { req, url, who, q: url.searchParams, body: () => readJson(req), viewer: async () => viewerOf(who) };
    const data = await route.run(ctx);
    if (ctx.cookie) res.setHeader('Set-Cookie', ctx.cookie);
    return send(res, 200, data);
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) log(`${req.method} ${url.pathname} failed:`, e.message);
    send(res, status >= 400 && status < 600 ? status : 500, { error: e.message, ...(e.signin ? { signin: true } : {}) });
  }
}

module.exports = { handle, ROUTES };
