// API regression test against the fake Seerr: setup from scratch, add/undo
// (which deletes things in Radarr/Sonarr), history surviving a restart.
// Run: node test/api.test.js
const { spawn } = require('child_process');
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MOCK = 5099;
const PORT = 18496;
const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'reelseerr-api-'));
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
const startServer = async () => {
  const p = start('server.js', { PORT: String(PORT), CONFIG_DIR: cfg, HOME: os.tmpdir() });
  await up(`${base}/healthz`);
  return p;
};
const stop = (p) => new Promise((r) => { p.on('exit', r); p.kill('SIGTERM'); });
async function api(p, body, method = body ? 'POST' : 'GET') {
  const res = await fetch(base + p, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json().catch(() => null) };
}
const calls = async () => (await fetch(`${seerr}/_calls`)).json();
const callsSince = async (n) => (await calls()).slice(n);
const act = (key, action) => {
  const [mediaType, id] = key.split(':');
  return api('/api/action', { mediaType, tmdbId: Number(id), action, title: key });
};
const undo = (key) => {
  const [mediaType, id] = key.split(':');
  return api('/api/undo', { mediaType, tmdbId: Number(id) });
};
async function drain(section) {
  const keys = [];
  for (let i = 0; i < 6; i++) {
    const { data } = await api(`/api/feed?section=${section}&n=10`);
    if (!data.items.length) break;
    keys.push(...data.items.map((x) => x.key));
  }
  return keys;
}

async function main() {
  start('test/mock.js', { MOCK_PORT: String(MOCK) });
  await up(`${seerr}/api/v1/status`);
  let srv = await startServer();

  // Unconfigured boot
  let r = await api('/api/config');
  assert.equal(r.data.configured, false);
  assert.equal((await api('/api/feed?section=trending')).status, 503);

  // Signing in: a wrong password and a non-admin are turned away
  const signin = (email, password) => api('/api/setup/signin', { seerrUrl: seerr, method: 'local', email, password });
  r = await signin('admin@mock', 'nope');
  assert.equal(r.status, 400);
  assert.match(r.data.error, /rejected/);
  r = await signin('alice@mock', 'pw');
  assert.equal(r.status, 400);
  assert.match(r.data.error, /only a Seerr admin/);
  assert.equal((await api('/api/config')).data.configured, false);
  r = await signin('admin@mock', 'pw');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.signedInAs, 'Admin');
  assert.equal((await api('/api/config')).data.configured, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cfg, 'settings.json'), 'utf8')).apiKey, 'mock-key');

  // Settings save connects it; the key never comes back out
  r = await api('/api/settings', { seerrUrl: seerr, apiKey: 'secret-key', minQuality: 0, language: 'en' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await api('/api/config')).data.configured, true);
  const settings = await api('/api/settings');
  assert.ok(!JSON.stringify(settings.data).includes('secret-key'), 'API key leaked by GET /api/settings');
  assert.equal(settings.data.apiKeySet, true);

  // A fresh add: undo removes the media (and its Radarr files)
  assert.equal((await api('/api/feed?section=trending&n=3')).data.items.length, 3);
  let n = (await calls()).length;
  assert.equal((await act('movie:1000', 'add')).status, 200);
  let c = await callsSince(n);
  assert.deepEqual(c.map((x) => `${x.method} ${x.path}`), ['POST /request']);
  assert.deepEqual(c[0].body, { mediaType: 'movie', mediaId: 1000 });
  n = (await calls()).length;
  assert.equal((await undo('movie:1000')).status, 200);
  assert.deepEqual((await callsSince(n)).map((x) => `${x.method} ${x.path}`), ['DELETE /media/8000/file', 'DELETE /media/8000']);

  // Already in Radarr before the add: undo only takes the request back
  assert.equal((await act('movie:1005', 'add')).status, 200);
  n = (await calls()).length;
  assert.equal((await undo('movie:1005')).status, 200);
  assert.deepEqual((await callsSince(n)).map((x) => `${x.method} ${x.path}`), ['DELETE /request/901']);

  // Series add asks for every season
  n = (await calls()).length;
  await act('tv:3002', 'add');
  assert.deepEqual((await callsSince(n))[0].body, { mediaType: 'tv', mediaId: 3002, seasons: 'all' });

  // Decisions survive a restart (SIGTERM writes the state at once)
  await act('tv:3001', 'skip');
  await act('movie:1002', 'add');
  await stop(srv);
  const file = path.join(cfg, 'state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  const decisions = Object.values(state.users)[0].decisions;
  assert.equal(decisions['tv:3001'].action, 'skip');
  decisions['movie:1002'].at = Date.now() - 11 * 60 * 1000; // past the undo window
  fs.writeFileSync(file, JSON.stringify(state));
  srv = await startServer();
  assert.deepEqual((await api('/api/stats')).data, { add: 2, skip: 1, later: 0, unplayable: 0 });
  n = (await calls()).length;
  r = await undo('movie:1002');
  assert.equal(r.status, 409);
  assert.equal((await callsSince(n)).length, 0, 'a late undo must not touch Seerr');

  // Decided titles stay out of the feed
  const trending = await drain('trending');
  assert.ok(!trending.includes('movie:1002'));
  const series = await drain('popular');
  assert.ok(!series.includes('tv:3001') && !series.includes('tv:3002'));
  assert.ok(series.some((k) => k.startsWith('tv:')));

  // Clearing the skips brings them back
  r = await api('/api/history/clear', { actions: ['skip'] });
  assert.equal(r.data.cleared, 1);
  await stop(srv);
  console.log('api test: all passed');
}

main()
  .catch((e) => {
    console.error('api test FAILED:', e.message);
    for (const p of procs) if (p.log) console.error('--- log:\n' + p.log.slice(-2000));
    process.exitCode = 1;
  })
  .finally(() => {
    for (const p of procs) p.kill('SIGKILL');
    fs.rmSync(cfg, { recursive: true, force: true });
  });
