// The sign-in flow in a browser, against the fake Seerr (no real accounts
// needed): signed out -> sign-in page -> back where you were; a non-admin's
// Settings; signing out. Run: node test/signin-ui.js <playwright> <out dir>
const { spawn } = require('child_process');
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require(process.argv[2]);

const out = process.argv[3];
const ROOT = path.join(__dirname, '..');
const BASE = 'http://127.0.0.1:18497';
const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'reelseerr-signin-'));
fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({ seerrUrl: 'http://127.0.0.1:5097', apiKey: 'mock-key', minQuality: 0 }));
const procs = [
  spawn(process.execPath, ['test/mock.js'], { cwd: ROOT, env: { PATH: process.env.PATH, MOCK_PORT: '5097' } }),
  spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { PATH: process.env.PATH, PORT: '18497', CONFIG_DIR: cfg, HOME: os.tmpdir() } }),
];

async function up(url) {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(url)).ok) return; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${url} never came up`);
}

async function signInAs(page, email) {
  if (await page.isHidden('#cred')) await page.click('.method.local');
  await page.fill('#cred-user', email);
  await page.fill('#cred-pass', 'pw');
  await page.click('#cred button[type="submit"]');
}

(async () => {
  await up(`${BASE}/healthz`);
  const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome-stable', headless: true });
  const errs = [];
  try {
    const p = await (await b.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    p.on('pageerror', (e) => errs.push(e.message));
    await p.goto(`${BASE}/settings.html#history`);
    await p.waitForURL(/signin\.html\?next=/);
    await p.waitForSelector('.method.local:not(.hidden)');
    assert.equal(await p.isVisible('.method.plex'), false);
    assert.equal(await p.textContent('.method.jellyfin .srv'), 'Jellyfin');
    await p.screenshot({ path: `${out}/signin-desk.png` });
    await signInAs(p, 'alice@mock');
    await p.waitForURL(`${BASE}/settings.html#history`);
    await p.waitForSelector('#account-name:has-text("Alice")');
    assert.equal(await p.isVisible('#g-connection'), false, 'connection settings hidden from non-admins');
    assert.equal(await p.isVisible('#save'), false);
    assert.equal(await p.isVisible('#g-history'), true);
    await p.screenshot({ path: `${out}/settings-alice.png`, fullPage: true });
    await p.click('#signout');
    await p.waitForURL(/signin\.html/);

    // A wrong password stays on the page and says so; then the admin
    await signInAs(p, 'nobody@mock');
    await p.waitForSelector('#result.err');
    await signInAs(p, 'admin@mock');
    await p.waitForURL(`${BASE}/`);
    await p.goto(`${BASE}/settings.html`);
    await p.waitForSelector('#account-name:has-text("Admin (Seerr admin)")');
    assert.equal(await p.isVisible('#g-connection'), true);

    const m = await (await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })).newPage();
    m.on('pageerror', (e) => errs.push(`m:${e.message}`));
    await m.goto(`${BASE}/signin.html`);
    await m.waitForSelector('.method.local:not(.hidden)');
    await m.click('.method.local');
    await m.screenshot({ path: `${out}/signin-phone.png` });
    assert.equal(await m.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'phone overflow');
    assert.deepEqual(errs, []);
    console.log('signin ui: all passed');
  } catch (e) {
    console.error('signin ui FAILED:', e.message);
    process.exitCode = 1;
  } finally {
    await b.close();
    for (const p of procs) p.kill('SIGKILL');
    fs.rmSync(cfg, { recursive: true, force: true });
  }
})();
