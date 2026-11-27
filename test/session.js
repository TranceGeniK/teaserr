// The browser checks sign in like a person would: through /api/auth/signin,
// with the API key from the dev server's config (as the key's owner), and sign
// out when the browser closes. No test-only way in.
const fs = require('fs');
const path = require('path');

const BASE = 'http://localhost:8484';
const post = (p, body, cookie) => fetch(BASE + p, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: `reelseerr=${cookie}` } : {}) },
  body: JSON.stringify(body),
});

// Every context (and page) this browser opens is signed in.
async function signedIn(browser) {
  const { apiKey } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'settings.json'), 'utf8'));
  const res = await post('/api/auth/signin', { method: 'apikey', apiKey });
  if (!res.ok) throw new Error(`sign-in failed: ${res.status} ${await res.text()}`);
  const value = /reelseerr=([^;]+)/.exec(res.headers.get('set-cookie'))[1];
  const newContext = browser.newContext.bind(browser);
  const close = browser.close.bind(browser);
  browser.newContext = async (opts) => {
    const ctx = await newContext(opts);
    await ctx.addCookies([{ name: 'reelseerr', value, url: BASE }]);
    return ctx;
  };
  browser.newPage = async (opts) => (await browser.newContext(opts)).newPage();
  browser.close = async () => {
    await post('/api/auth/signout', {}, value);
    return close();
  };
  return browser;
}

module.exports = { signedIn };
