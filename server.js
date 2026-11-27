'use strict';
// Reelseerr: a trailer feed for Seerr. Zero dependencies, Node >= 20.

const http = require('node:http');
const { CFG, PORT, SETTINGS, VERSION, configured, log } = require('./lib/config');
const { sectionDefs } = require('./lib/lists');
const { handle } = require('./lib/routes');
const { allSessions, loadSessions } = require('./lib/sessions');
const { getViewer, keyOwner } = require('./lib/viewers');
const { flushState, loadState, useSeerr } = require('./lib/state');
const { logSetupCode } = require('./lib/setup-code');

// Checked here, not in SETTINGS: loadSettings() runs before the sections exist.
// An unknown saved value would otherwise make every later save fail.
if (!sectionDefs().some((d) => d.id === CFG.defaultSection)) {
  console.error(`ignoring default section "${CFG.defaultSection}": no such section`);
  CFG.defaultSection = SETTINGS.defaultSection[1];
}

const server = http.createServer(handle);

// The history from before per-person history goes to the key's owner once
// Seerr says who that is; while it's down, ask again every minute.
function handOver() {
  keyOwner().catch(() => setTimeout(handOver, 60e3).unref());
}

loadState();
useSeerr(CFG.seerrUrl);
loadSessions();
server.listen(PORT, () => {
  // Warm up the feeds of the people signed in; the key's owner first, for the history from before.
  if (configured()) keyOwner().catch(() => setTimeout(handOver, 60e3).unref()).finally(() => { for (const s of allSessions()) getViewer(s.uid, s.name); });
  log(`Reelseerr ${VERSION} listening on :${PORT}` + (configured() ? `, Seerr at ${CFG.seerrUrl}, language ${CFG.language}` : ', not connected to Seerr yet: open the page to set it up'));
  logSetupCode();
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
