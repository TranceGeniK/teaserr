# Tests

- `node test/api.test.js`: API against a fake Seerr (`test/mock.js`): setup, add/undo and what they delete, history across a restart. Seconds.
- `node test/signin-ui.js <playwright> <out dir>`: the sign-in flow in a browser, on the fake Seerr (an admin and a regular account). About 20 seconds.
- `test/outage.sh`: Seerr goes down mid-feed; no title may be lost (expects 100/100). About 2 minutes.
- Browser checks against a dev server on :8484 (real Seerr, `/api/action` blocked; they sign in with the API key from `config/settings.json` and out again), given the path to a Playwright install:
  `node test/smoke.js <playwright>`, `node test/uireview.js <playwright> <out dir>`, `node test/lists-ui.js <playwright> <out dir>` (screenshots in the out dir).
