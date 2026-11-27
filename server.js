'use strict';
// Reelseerr: a trailer feed for Seerr. Zero dependencies, Node >= 20.

const http = require('node:http');
const { CFG, PORT, SETTINGS, VERSION, configured, log } = require('./lib/config');
const { sectionDefs } = require('./lib/lists');
const { handle, viewerFor } = require('./lib/routes');
const { flushState, loadState } = require('./lib/state');

// Checked here, not in SETTINGS: loadSettings() runs before the sections exist.
// An unknown saved value would otherwise make every later save fail.
if (!sectionDefs().some((d) => d.id === CFG.defaultSection)) {
  console.error(`ignoring default section "${CFG.defaultSection}": no such section`);
  CFG.defaultSection = SETTINGS.defaultSection[1];
}

const server = http.createServer(handle);

loadState();
server.listen(PORT, () => {
  if (configured()) viewerFor().catch(() => {}); // warm up the owner's feeds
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
