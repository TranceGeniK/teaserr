const { chromium } = require(process.argv[2]);
const { signedIn } = require('./session');
(async () => {
  const b = await signedIn(await chromium.launch({ executablePath: '/usr/bin/google-chrome-stable', headless: true }));
  const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
  const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  await p.goto('http://localhost:8484/'); await p.evaluate(() => localStorage.setItem('reelseerr.toured', '1')); await p.waitForTimeout(1500);
  await p.click('#btn-start'); await p.waitForTimeout(3500);
  const t1 = await p.textContent('#title');
  await p.keyboard.press('ArrowRight'); await p.waitForTimeout(1500);
  const t2 = await p.textContent('#title');
  const undoVisible = await p.isVisible('#toast-undo');
  await p.keyboard.press('ArrowLeft'); await p.waitForTimeout(2000);
  const t3 = await p.textContent('#title');
  console.log({ t1, t2, undoVisible, t3, backToFirst: t3 === t1, state: await p.evaluate(() => player.getPlayerState()), errs });
  await b.close();
})();
