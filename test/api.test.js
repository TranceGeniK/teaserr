// API regression test against the fake Seerr (test/mock.js): setup from
// scratch, sign-in and who may do what, per-person history, add/undo (which
// deletes things in Radarr/Sonarr), state across a restart.
// Run: node test/api.test.js
const { spawn } = require('child_process');
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MOCK = 5099;
const PORT = 18496;
const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'teaserr-api-'));
const base = `http://127.0.0.1:${PORT}`;
const seerr = `http://127.0.0.1:${MOCK}`;
const procs = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function start(file, env) {
  const p = spawn(process.execPath, [file], { cwd: ROOT, env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.log = '';
  p.stdout.on('data', (d) => { p.log += d; });
  p.stderr.on('data', (d) => { p.log += d; });
  procs.push(p);
  return p;
}
async function up(url) {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(url)).ok) return; } catch { /* not yet */ }
    await sleep(100);
  }
  throw new Error(`${url} never came up`);
}
const startServer = async (env = {}) => {
  const p = start('server.js', { PORT: String(PORT), CONFIG_DIR: cfg, HOME: os.tmpdir(), ...env });
  await up(`${base}/healthz`);
  return p;
};
const stop = (p) => new Promise((r) => { p.on('exit', r); p.kill('SIGTERM'); });

// One browser: its own Teaserr cookie.
function client() {
  const c = { cookie: '' };
  c.api = async (p, body, method = body ? 'POST' : 'GET') => {
    const headers = { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(c.cookie ? { Cookie: c.cookie } : {}) };
    const res = await fetch(base + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) c.cookie = set.split(';')[0].endsWith('=') ? '' : set.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  c.act = (key, action) => {
    const [mediaType, id] = key.split(':');
    return c.api('/api/action', { mediaType, tmdbId: Number(id), action, title: key });
  };
  c.undo = (key) => {
    const [mediaType, id] = key.split(':');
    return c.api('/api/undo', { mediaType, tmdbId: Number(id) });
  };
  c.drain = async (section) => {
    const keys = [];
    for (let i = 0; i < 6; i++) {
      const { data } = await c.api(`/api/feed?section=${section}&n=10`);
      if (!data.items.length) break;
      keys.push(...data.items.map((x) => x.key));
    }
    return keys;
  };
  return c;
}
const calls = async () => (await fetch(`${seerr}/_calls`)).json();
const callsSince = async (n) => (await calls()).slice(n);
const said = (list) => list.map((x) => `${x.method} ${x.path}`);

async function setup(admin, alice, srv) {
  let r = await admin.api('/api/config');
  assert.equal(r.data.configured, false);
  assert.equal((await admin.api('/api/feed?section=trending')).status, 503);

  // Until it's connected, every route but the public ones needs the setup code
  // from the server's log (those that need Seerr say it isn't connected)
  process.env.CONFIG_DIR = cfg;
  const { ROUTES } = require('../lib/routes');
  for (const route of ROUTES.filter((x) => x.access !== 'public')) {
    r = await admin.api(route.path, route.method === 'POST' ? {} : undefined, route.method);
    assert.equal(r.status, route.seerr ? 503 : 401, `${route.method} ${route.path} before setup: ${r.status}`);
    if (!route.seerr) assert.equal(r.data.setupCode, true, route.path);
    assert.equal(r.data.signin, undefined);
  }
  assert.equal((await admin.api('/api/setup/signin', { seerrUrl: seerr, method: 'local', email: 'admin@mock', password: 'pw' })).status, 401);
  assert.equal((await admin.api('/api/setup/unlock', { code: 'WRONG-CODE' })).status, 403);
  const code = /setup code: (\S+)/i.exec(srv.log)?.[1];
  assert.ok(code, 'the setup code is in the log');
  for (const c of [admin, alice]) assert.equal((await c.api('/api/setup/unlock', { code })).status, 200);
  // Unlocked, but nobody is signed in yet: routes that need Seerr still say it isn't connected
  assert.equal((await admin.api('/api/profiles')).status, 503);

  // Connecting: a wrong password and a non-admin are turned away
  const signin = (c, email, password) => c.api('/api/setup/signin', { seerrUrl: seerr, method: 'local', email, password });
  r = await signin(admin, 'admin@mock', 'nope');
  assert.equal(r.status, 400);
  assert.match(r.data.error, /rejected/);
  r = await signin(alice, 'alice@mock', 'pw');
  assert.equal(r.status, 400);
  assert.match(r.data.error, /only a Seerr admin/);
  assert.equal((await admin.api('/api/config')).data.configured, false);
  r = await signin(admin, 'admin@mock', 'pw');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.signedInAs, 'Admin');
  assert.equal(JSON.parse(fs.readFileSync(path.join(cfg, 'settings.json'), 'utf8')).apiKey, 'mock-key');
  // ...and whoever connected it is signed in
  assert.deepEqual((await admin.api('/api/auth/me')).data.user, { id: 1, name: 'Admin', admin: true });

  // The key never comes back out
  r = await admin.api('/api/settings', { seerrUrl: seerr, apiKey: 'secret-key', minQuality: 0, language: 'en' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const settings = await admin.api('/api/settings');
  assert.ok(!JSON.stringify(settings.data).includes('secret-key'), 'API key leaked by GET /api/settings');
  assert.equal(settings.data.apiKeySet, true);
}

async function gate(admin, alice) {
  // Signed out: every route but the public ones says "sign in"
  const { ROUTES } = require('../lib/routes');
  const nobody = client();
  for (const r of ROUTES.filter((x) => x.access !== 'public')) {
    const res = await nobody.api(r.path, r.method === 'POST' ? {} : undefined, r.method);
    assert.equal(res.status, 401, `${r.method} ${r.path} without a session: ${res.status}`);
    assert.equal(res.data.signin, true);
  }
  assert.equal((await nobody.api('/api/config')).data.user, null);

  // Signing in: a Seerr account, or the API key (as its owner, an admin)
  assert.equal((await alice.api('/api/auth/signin', { method: 'local', email: 'alice@mock', password: 'no' })).status, 400);
  let r = await alice.api('/api/auth/signin', { method: 'local', email: 'alice@mock', password: 'pw' });
  assert.deepEqual(r.data.user, { id: 2, name: 'Alice', admin: false });
  // Seerr opens a session but can't say whose: the sign-in fails, and that Seerr session is closed
  for (const mode of ['error', 'drop']) {
    await fetch(`${seerr}/_fail?what=me&on=1&mode=${mode}`);
    const n = (await calls()).length;
    r = await client().api('/api/auth/signin', { method: 'local', email: 'alice@mock', password: 'pw' });
    await fetch(`${seerr}/_fail?what=me&on=0`);
    assert.equal(r.status, 400, `${mode}: ${JSON.stringify(r.data)}`);
    assert.match(r.data.error, /couldn't say who you are/);
    assert.ok(said(await callsSince(n)).includes('POST /auth/logout'), `${mode}: the Seerr session was left open`);
  }
  const keyed = client();
  assert.equal((await keyed.api('/api/auth/signin', { method: 'apikey', apiKey: 'wrong-key' })).status, 400);
  r = await keyed.api('/api/auth/signin', { method: 'apikey', apiKey: 'secret-key' });
  assert.deepEqual(r.data.user, { id: 1, name: 'Admin', admin: true });

  // Admin only
  const lists = [['/api/lists', { list: { name: 'x' } }], ['/api/lists/delete', { id: 'x' }], ['/api/lists/preview', { list: {} }]];
  for (const [p, body] of [['/api/settings', { language: 'fr' }], ['/api/settings/test', {}], ['/api/setup/signin', {}], ...lists]) {
    assert.equal((await alice.api(p, body)).status, 403, p);
  }
  assert.equal((await alice.api('/api/seerr/users')).status, 403);
  // Anyone may read the list options: the lists page names genres and services with them
  assert.equal((await alice.api('/api/lists/options?types=movie&region=US')).status, 200);
  assert.equal((await alice.api('/api/settings')).status, 200);

  // Signing out ends that browser's session only
  assert.equal((await keyed.api('/api/auth/signout', {})).status, 200);
  assert.equal(keyed.cookie, '');
  assert.equal((await keyed.api('/api/stats')).status, 401);
  assert.equal((await admin.api('/api/stats')).status, 200);
}

async function addUndo(admin) {
  // A fresh add, as the admin's own Seerr session: undo removes the media (and its Radarr files)
  assert.equal((await admin.api('/api/feed?section=trending&n=3')).data.items.length, 3);
  let n = (await calls()).length;
  assert.equal((await admin.act('movie:1000', 'add')).status, 200);
  let c = await callsSince(n);
  assert.deepEqual(said(c), ['POST /request']);
  assert.deepEqual(c[0].body, { mediaType: 'movie', mediaId: 1000 });
  assert.equal(c[0].as, 1, 'requested with the admin\'s own Seerr session');
  n = (await calls()).length;
  assert.equal((await admin.undo('movie:1000')).status, 200);
  assert.deepEqual(said(await callsSince(n)), ['DELETE /media/8000/file', 'DELETE /media/8000']);

  // Already in Radarr before the add: undo only takes the request back
  assert.equal((await admin.act('movie:1005', 'add')).status, 200);
  n = (await calls()).length;
  assert.equal((await admin.undo('movie:1005')).status, 200);
  assert.deepEqual(said(await callsSince(n)), ['DELETE /request/901']);

  // Series add asks for every season
  n = (await calls()).length;
  await admin.act('tv:3002', 'add');
  assert.deepEqual((await callsSince(n))[0].body, { mediaType: 'tv', mediaId: 3002, seasons: 'all' });

  // Someone else requested it too before the undo: only this request goes, not their files
  assert.equal((await admin.act('movie:1012', 'add')).status, 200);
  await fetch(`${seerr}/api/v1/request`, { method: 'POST', headers: { 'X-Api-Key': 'mock-key', 'Content-Type': 'application/json' }, body: JSON.stringify({ mediaType: 'movie', mediaId: 1012, userId: 2 }) });
  n = (await calls()).length;
  assert.equal((await admin.undo('movie:1012')).status, 200);
  const undone = said(await callsSince(n));
  assert.equal(undone.length, 1, undone.join(', '));
  assert.match(undone[0], /^DELETE \/request\/\d+$/);

  // Radarr can't be reached: the undo fails and stays possible
  assert.equal((await admin.act('movie:1013', 'add')).status, 200);
  await fetch(`${seerr}/_fail?what=mediaFile&on=1`);
  n = (await calls()).length;
  assert.equal((await admin.undo('movie:1013')).status, 502);
  assert.deepEqual(said(await callsSince(n)), ['DELETE /media/8013/file']);
  await fetch(`${seerr}/_fail?what=mediaFile&on=0`);
  n = (await calls()).length;
  assert.equal((await admin.undo('movie:1013')).status, 200);
  assert.deepEqual(said(await callsSince(n)), ['DELETE /media/8013/file', 'DELETE /media/8013']);

  // Every season already requested: Seerr creates nothing, so nothing is recorded
  const before = (await admin.api('/api/stats')).data.add;
  const r = await admin.act('tv:3009', 'add');
  assert.equal(r.status, 409);
  assert.match(r.data.error, /No seasons/);
  assert.equal((await admin.api('/api/stats')).data.add, before);
}

async function rights(admin, alice) {
  // A failed Radarr lookup isn't kept: profiles come back as soon as Radarr answers
  await fetch(`${seerr}/_fail?what=service&on=1`);
  assert.equal((await admin.api('/api/profiles')).data.movie, null);
  await fetch(`${seerr}/_fail?what=service&on=0`);
  assert.equal((await admin.api('/api/profiles')).data.movie?.profiles.length, 2);

  // Picking a quality profile needs Seerr's advanced requests permission (Seerr doesn't check it)
  assert.equal((await alice.api('/api/profiles')).data.movie, null);
  let n = (await calls()).length;
  let r = await alice.api('/api/action', { mediaType: 'movie', tmdbId: 1014, action: 'add', title: 'x', profileId: 2 });
  assert.equal(r.status, 403);
  assert.match(r.data.error, /advanced/i);
  assert.equal((await callsSince(n)).length, 0);
  const carol = client();
  r = await carol.api('/api/auth/signin', { method: 'local', email: 'carol@mock', password: 'pw' });
  assert.deepEqual(r.data.user, { id: 4, name: 'Carol', admin: false });
  assert.equal((await carol.api('/api/profiles')).data.movie?.profiles.length, 2);
  n = (await calls()).length;
  assert.equal((await carol.api('/api/action', { mediaType: 'movie', tmdbId: 1015, action: 'add', title: 'x', profileId: 2 })).status, 200);
  assert.equal((await callsSince(n))[0].body.profileId, 2);
  // Seerr can't say what she may do right now: no profile pick on the permissions from her sign-in
  await fetch(`${seerr}/_fail?what=user&on=1`);
  n = (await calls()).length;
  r = await carol.api('/api/action', { mediaType: 'movie', tmdbId: 1004, action: 'add', title: 'x', profileId: 2 });
  await fetch(`${seerr}/_fail?what=user&on=0`);
  assert.equal(r.status, 503, JSON.stringify(r.data));
  assert.equal((await callsSince(n)).length, 0);
  // Seerr answered but sessions.json can't be written: the pick still goes through
  const sessionsPath = path.join(cfg, 'sessions.json');
  const sessionsText = fs.readFileSync(sessionsPath);
  fs.rmSync(sessionsPath);
  fs.mkdirSync(path.join(sessionsPath, 'x'), { recursive: true });
  r = await carol.api('/api/action', { mediaType: 'movie', tmdbId: 1006, action: 'add', title: 'x', profileId: 2 });
  const out = client(); // a sign-out the file can't record still signs out
  await out.api('/api/auth/signin', { method: 'local', email: 'bob@mock', password: 'pw' });
  assert.equal((await out.api('/api/stats')).status, 200);
  assert.equal((await out.api('/api/auth/signout', {})).status, 200);
  assert.equal((await out.api('/api/stats')).status, 401);
  fs.rmSync(sessionsPath, { recursive: true });
  fs.writeFileSync(sessionsPath, sessionsText);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  // Her admin takes the permission away: her next profile pick is refused at once, not within the hour
  await fetch(`${seerr}/_perms?uid=4&p=32`);
  n = (await calls()).length;
  r = await carol.api('/api/action', { mediaType: 'movie', tmdbId: 1004, action: 'add', title: 'x', profileId: 2 });
  assert.equal(r.status, 403, JSON.stringify(r.data));
  assert.equal((await callsSince(n)).length, 0);

  // Removed from Seerr: a profile pick says to sign in again, not to try again
  await fetch(`${seerr}/_remove?uid=4`);
  r = await carol.api('/api/action', { mediaType: 'movie', tmdbId: 1011, action: 'add', title: 'x', profileId: 2 });
  assert.equal(r.status, 401, JSON.stringify(r.data));
  assert.equal(r.data.signin, true);

  // settings.json can't be written: the save fails and nothing of it applies
  const settingsPath = path.join(cfg, 'settings.json');
  const settingsText = fs.readFileSync(settingsPath);
  fs.rmSync(settingsPath);
  fs.mkdirSync(path.join(settingsPath, 'x'), { recursive: true });
  r = await admin.api('/api/settings', { language: 'fr' });
  fs.rmSync(settingsPath, { recursive: true });
  fs.writeFileSync(settingsPath, settingsText);
  assert.ok(r.status >= 400, JSON.stringify(r.data));
  assert.equal((await admin.api('/api/settings')).data.values.language, 'en');
  assert.equal((await admin.api('/api/settings', { laterDays: 15 })).status, 200); // the next save doesn't write it either
  assert.equal(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).language, 'en');
  assert.equal((await admin.api('/api/settings', { laterDays: 14 })).status, 200);

  // A list deleted while a settings save makes it the start page: the start page goes back to the default
  r = await admin.api('/api/lists', { list: { name: 'Race', mediaTypes: ['movie'] } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const race = `list-${r.data.list.id}`;
  await fetch(`${seerr}/_slow?ms=400`);
  const [saved] = await Promise.all([
    admin.api('/api/settings', { apiKey: 'mock-key', defaultSection: race }), // a new key: the save checks it with Seerr
    sleep(100).then(() => admin.api('/api/lists/delete', { id: r.data.list.id })),
  ]);
  await fetch(`${seerr}/_slow?ms=0`);
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.notEqual((await admin.api('/api/settings')).data.values.defaultSection, race);
  assert.equal((await admin.api('/api/settings', { apiKey: 'secret-key' })).status, 200);

  // An API-key sign-in still waiting on Seerr when the key changes: it doesn't come out as the new key's
  // (the key's owner is already known from earlier sign-ins, so the sign-in's one Seerr call is /user/:id, slowed)
  const late = client();
  await fetch(`${seerr}/_slow?ms=400&what=user`);
  const [lateIn] = await Promise.all([
    late.api('/api/auth/signin', { method: 'apikey', apiKey: 'secret-key' }),
    sleep(100).then(() => admin.api('/api/settings', { apiKey: 'mock-key' })),
  ]);
  await fetch(`${seerr}/_slow?ms=0&what=user`);
  assert.equal(lateIn.status, 200, JSON.stringify(lateIn.data));
  assert.equal((await late.api('/api/stats')).status, 401, 'signed in with the old key, kept with the new one');
  assert.equal((await admin.api('/api/settings', { apiKey: 'secret-key' })).status, 200);

  // A title is a short line of text: anything else is refused, a long one is cut
  const deep = '['.repeat(20000) + ']'.repeat(20000);
  const raw = await fetch(`${base}/api/action`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
    body: `{"mediaType":"movie","tmdbId":1019,"action":"skip","title":${deep}}`,
  });
  assert.equal(raw.status, 400);
  assert.equal((await alice.api('/api/action', { mediaType: 'movie', tmdbId: 1018, action: 'unplayable', title: `a\nb${'x'.repeat(5000)}` })).status, 200);

  // Seerr's statuses: 6 is blocklisted (not wanted), 7 is deleted (wanted again)
  assert.equal((await alice.api('/api/item?key=movie:1016')).data.status, 6);
  assert.equal((await alice.api('/api/item?key=movie:1017')).data.status, null);
  // Cast: billing order, at most 8, TMDB photo URL or null.
  const cast = (await alice.api('/api/item?key=movie:1017')).data.cast;
  assert.equal(cast.length, 8);
  assert.deepEqual(cast[0], { name: 'Actor 0', character: 'Role 0', photo: 'https://image.tmdb.org/t/p/w185/p0.jpg', url: 'https://www.themoviedb.org/person/100' });
  assert.equal(cast[1].photo, null);
}

async function perPerson(admin, alice) {
  // Alice's skip is hers alone
  await alice.act('movie:1003', 'skip');
  assert.ok(!(await alice.drain('trending')).includes('movie:1003'));
  assert.ok((await admin.drain('trending')).includes('movie:1003'));
  assert.equal((await alice.api('/api/stats')).data.skip, 1);
  assert.equal((await admin.api('/api/stats')).data.skip, 0);

  // Alice's request goes out as Alice
  let n = (await calls()).length;
  assert.equal((await alice.act('movie:1007', 'add')).status, 200);
  const c = await callsSince(n);
  assert.equal(c[0].as, 2);
  assert.equal(c[0].body.userId, undefined);

  // Seerr itself says no (no right to request): its reason, and the session stays
  const bob = client();
  await bob.api('/api/auth/signin', { method: 'local', email: 'bob@mock', password: 'pw' });
  let r0 = await bob.act('movie:1009', 'add');
  assert.equal(r0.status, 403);
  assert.match(r0.data.error, /permission to make movie requests/);
  assert.equal((await bob.api('/api/auth/me')).data.user.name, 'Bob');

  // Her Seerr session expires: the next add asks her to sign in again
  await fetch(`${seerr}/_expire?uid=2`);
  n = (await calls()).length;
  const r = await alice.act('movie:1008', 'add');
  assert.equal(r.status, 401);
  assert.equal(r.data.signin, true);
  assert.match(r.data.error, /expired/);
  assert.equal((await alice.api('/api/auth/me')).data.user, null);
  await alice.api('/api/auth/signin', { method: 'local', email: 'alice@mock', password: 'pw' });
  assert.equal((await alice.api('/api/stats')).data.skip, 1, 'her history is still there');
}

async function main() {
  start('test/mock.js', { MOCK_PORT: String(MOCK) });
  await up(`${seerr}/api/v1/status`);
  let srv = await startServer();
  const admin = client();
  const alice = client();

  await setup(admin, alice, srv);
  await gate(admin, alice);
  await addUndo(admin);
  await rights(admin, alice);
  await perPerson(admin, alice);

  // Decisions and sign-ins survive a restart (SIGTERM writes the state at once);
  // a history from before per-person history goes to the API key's owner.
  await admin.act('tv:3001', 'skip');
  await admin.act('movie:1002', 'add');
  const older = client(); // a sign-in from before permissions were kept: dropped at the next start
  await older.api('/api/auth/signin', { method: 'local', email: 'alice@mock', password: 'pw' });
  await stop(srv);
  const sessionsFile = path.join(cfg, 'sessions.json');
  const saved = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
  const newest = Object.values(saved).filter((x) => x.uid === 2).sort((a, b) => b.created - a.created)[0];
  delete newest.perms;
  fs.writeFileSync(sessionsFile, JSON.stringify(saved));
  const file = path.join(cfg, 'state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  const decisions = state.users['1'].decisions;
  assert.equal(decisions['tv:3001'].action, 'skip');
  assert.equal(state.users['2'].decisions['movie:1018'].title, `a b${'x'.repeat(297)}`);
  decisions['movie:1002'].at = Date.now() - 11 * 60 * 1000; // past the undo window
  state.decisions = { 'movie:1010': { action: 'later', at: Date.now(), title: 'from before' } };
  fs.writeFileSync(file, JSON.stringify(state));
  srv = await startServer();
  await sleep(500);
  assert.deepEqual((await admin.api('/api/stats')).data, { add: 2, skip: 1, later: 1, unplayable: 0 });
  assert.equal((await older.api('/api/stats')).status, 401);
  assert.ok(!Object.values(JSON.parse(fs.readFileSync(sessionsFile, 'utf8'))).some((x) => x.perms === undefined), 'a session without permissions is still in the file');
  assert.equal((await alice.api('/api/stats')).data.later, 0);
  let n = (await calls()).length;
  const r = await admin.undo('movie:1002');
  assert.equal(r.status, 409);
  assert.equal((await callsSince(n)).length, 0, 'a late undo must not touch Seerr');

  // Decided titles stay out of that person's feed
  assert.ok(!(await admin.drain('trending')).includes('movie:1002'));
  const series = await admin.drain('popular');
  assert.ok(!series.includes('tv:3001') && !series.includes('tv:3002'));
  assert.ok(series.some((k) => k.startsWith('tv:')));

  // Clearing skips is per person too
  assert.equal((await alice.api('/api/history/clear', { actions: ['skip'] })).data.cleared, 1);
  assert.equal((await admin.api('/api/stats')).data.skip, 1);

  // One start with a broken connection (an API key but no URL): sign-ins are kept for the next start
  await stop(srv);
  const withOld = JSON.parse(fs.readFileSync(path.join(cfg, 'sessions.json'), 'utf8'));
  withOld.stale = { uid: 9, name: 'old', via: 'seerr', created: Date.now() }; // no perms: dropped at load, so the file is written
  fs.writeFileSync(path.join(cfg, 'sessions.json'), JSON.stringify(withOld));
  srv = await startServer({ SEERR_API_KEY: 'mock-key' });
  assert.equal((await admin.api('/api/config')).data.configured, false);
  await stop(srv);
  srv = await startServer();
  assert.equal((await admin.api('/api/stats')).status, 200, 'the sign-in was lost');

  // settings.json unreadable at one start, setup done again from the page: the others' sign-ins come back
  await stop(srv);
  const settingsKept = fs.readFileSync(path.join(cfg, 'settings.json'));
  fs.writeFileSync(path.join(cfg, 'settings.json'), 'not json');
  srv = await startServer();
  const fresh = /setup code: (\S+)/i.exec(srv.log)?.[1];
  assert.equal((await admin.api('/api/setup/unlock', { code: fresh })).status, 200);
  assert.equal((await admin.api('/api/setup/signin', { seerrUrl: seerr, method: 'local', email: 'admin@mock', password: 'pw' })).status, 200);
  assert.equal((await alice.api('/api/stats')).status, 200, "Alice's sign-in was lost");
  await stop(srv);
  fs.writeFileSync(path.join(cfg, 'settings.json'), settingsKept);
  srv = await startServer();

  // A new API key in the config file (as with environment variables) and a
  // restart: the key's sign-ins stop working, Seerr accounts' don't
  const keyed = client();
  await keyed.api('/api/auth/signin', { method: 'apikey', apiKey: 'secret-key' });
  assert.equal((await keyed.api('/api/stats')).status, 200);
  await stop(srv);
  const settingsFile = path.join(cfg, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(settingsFile, 'utf8')), apiKey: 'mock-key' }));
  srv = await startServer();
  assert.equal((await keyed.api('/api/stats')).status, 401);
  assert.equal((await admin.api('/api/stats')).status, 200);
  const hasKeyed = () => Object.values(JSON.parse(fs.readFileSync(path.join(cfg, 'sessions.json'), 'utf8'))).some((x) => x.via === 'apikey');
  for (const t = Date.now(); hasKeyed() && Date.now() - t < 5000;) await sleep(50); // the load-time save isn't awaited
  assert.ok(!hasKeyed(), 'a configured start keeps another key\'s sign-ins on disk');

  // Another Seerr: everyone signs in again, and its user ids start with no
  // history (user 2 there isn't our Alice); back on the first one, hers returns
  await alice.act('movie:1002', 'skip');
  const aliceBefore = (await alice.api('/api/stats')).data;
  assert.ok(aliceBefore.skip > 0);
  const other = seerr.replace('127.0.0.1', 'localhost');
  n = (await admin.api('/api/settings', { seerrUrl: other, apiKey: 'mock-key' })).status;
  assert.equal(n, 200);
  assert.equal((await admin.api('/api/stats')).status, 401);
  assert.equal((await alice.api('/api/stats')).status, 401);
  await alice.api('/api/auth/signin', { method: 'local', email: 'alice@mock', password: 'pw' });
  assert.deepEqual((await alice.api('/api/stats')).data, { add: 0, skip: 0, later: 0, unplayable: 0 });
  await alice.act('movie:1001', 'skip');
  await admin.api('/api/auth/signin', { method: 'local', email: 'admin@mock', password: 'pw' });
  assert.equal((await admin.api('/api/settings', { seerrUrl: seerr, apiKey: 'mock-key' })).status, 200);
  await alice.api('/api/auth/signin', { method: 'local', email: 'alice@mock', password: 'pw' });
  assert.deepEqual((await alice.api('/api/stats')).data, aliceBefore);
  await stop(srv);
  console.log('api test: all passed');
}

main()
  .catch((e) => {
    console.error('api test FAILED:', e.stack || e.message);
    for (const p of procs) if (p.log) console.error('--- log:\n' + p.log.slice(-2500));
    process.exitCode = 1;
  })
  .finally(() => {
    for (const p of procs) p.kill('SIGKILL');
    fs.rmSync(cfg, { recursive: true, force: true });
  });
