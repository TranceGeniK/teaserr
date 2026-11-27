'use strict';

const crypto = require('node:crypto');
const { configured, log } = require('./config');

// Until Reelseerr is connected, its setup is open to whoever reaches it first,
// who could point it at a Seerr of their own and collect everyone's sign-ins.
// A one-time code in the server's log shows it's the person who started it.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 letters: no 0/O, 1/I
const CODE = Array.from(crypto.randomBytes(10), (b) => ALPHABET[b % 32]).join('');
const COOKIE = 'reelseerr_setup';
const shown = `${CODE.slice(0, 5)}-${CODE.slice(5)}`;

const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function logSetupCode() {
  if (!configured()) log(`Setup code: ${shown} (the setup page asks for it once)`);
}

function setupUnlocked(req) {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Z0-9]+)`).exec(req.headers.cookie || '');
  return Boolean(m) && same(m[1], CODE);
}

// The browser that typed the code keeps it in a cookie until setup is done.
function unlockSetup(code) {
  if (configured()) return null;
  if (!same(String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''), CODE)) {
    throw Object.assign(new Error("That isn't the setup code: it's in Reelseerr's log, on the line that starts with \"Setup code\""), { status: 403 });
  }
  return `${COOKIE}=${CODE}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400`;
}

module.exports = { logSetupCode, setupUnlocked, unlockSetup };
