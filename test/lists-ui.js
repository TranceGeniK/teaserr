const { chromium } = require(process.argv[2]); const out = process.argv[3];
const { signedIn } = require('./session');
(async () => {
  const b = await signedIn(await chromium.launch({ executablePath: '/usr/bin/google-chrome-stable', headless: true }));
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route('**/api/action', (r) => r.abort());
  const p = await ctx.newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(e.message)); p.on('dialog', (d) => d.accept());
  await p.goto('http://localhost:8484/lists.html?new=1'); await p.waitForTimeout(1800);
  console.log('types checked:', await p.$$eval('input[name="mediaTypes"]:checked', (x) => x.map((i) => i.value)), '| genres', await p.locator('#genres .toggle').count(), '| marked', await p.locator('#genres .only').count());
  await p.fill('#name', 'Short & good');
  // runtime: keyboard on the upper handle (240 -> 120), lower by drag
  const hi = p.locator('#runtime input').nth(1); await hi.focus(); for (let i = 0; i < 24; i++) await hi.press('ArrowLeft');
  const box = await p.locator('#runtime').boundingBox();
  await p.mouse.move(box.x + 2, box.y + box.height / 2); await p.mouse.down(); await p.mouse.move(box.x + box.width * 0.25, box.y + box.height / 2, { steps: 8 }); await p.mouse.up();
  console.log('runtime:', await p.textContent('#runtime-out'));
  // score lower handle -> 7
  const lo = p.locator('#score input').nth(0); await lo.focus(); for (let i = 0; i < 14; i++) await lo.press('ArrowRight');
  console.log('score:', await p.textContent('#score-out'));
  // try to cross: drag upper score handle all the way left
  const sh = p.locator('#score input').nth(1); await sh.focus(); for (let i = 0; i < 30; i++) await sh.press('ArrowLeft');
  console.log('score after cross attempt:', await p.textContent('#score-out'));
  for (let i = 0; i < 20; i++) await sh.press('ArrowRight');
  console.log('score restored:', await p.textContent('#score-out'));
  const v = p.locator('#votes'); await v.focus(); for (let i = 0; i < 5; i++) await v.press('ArrowRight');
  console.log('votes:', await p.textContent('#votes-out'));
  // languages
  const li = p.locator('.picker[data-kind="language"] input');
  await li.fill('kor'); await li.press('Enter'); await li.fill('jap'); await li.press('Enter'); await li.fill('fr'); await p.waitForTimeout(100);
  console.log('lang suggestions for "fr":', await p.locator('.picker[data-kind="language"] .suggest li').allTextContents());
  await li.press('Escape'); await li.fill('');
  console.log('lang chips:', await p.locator('#originalLanguages .chip-x').allTextContents());
  await p.click('#genres .toggle:has-text("Horror")'); await p.waitForTimeout(1500);
  console.log('horror preview:', await p.textContent('#pv-count'), '| note:', await p.textContent('#pv-note'));
  await p.click('#genres .toggle:has-text("Horror")'); await p.waitForTimeout(1500);
  await p.screenshot({ path: `${out}/ed2-desk.png`, fullPage: true });
  console.log('preview:', await p.textContent('#pv-count'));
  await p.click('#save'); await p.waitForTimeout(800);
  console.log('rows:', await p.locator('.list-row .dim').allTextContents());
  // reopen: values restored?
  await p.click('.list-row button:has-text("Edit")'); await p.waitForTimeout(1500);
  console.log('reloaded:', await p.textContent('#runtime-out'), '|', await p.textContent('#score-out'), '|', await p.textContent('#votes-out'), '|', await p.locator('#originalLanguages .chip-x').allTextContents());
  // series only: no studio, status shown
  await p.uncheck('input[name="mediaTypes"][value="movie"]', { force: true }); await p.waitForTimeout(1500);
  console.log('series only: studio hidden', await p.isHidden('#studio-field'), '| status shown', await p.isVisible('#status-group'), '| marked', await p.locator('#genres .only').count());
  // cannot uncheck both
  await p.locator('input[name="mediaTypes"][value="tv"]').evaluate((c) => c.click()); await p.waitForTimeout(300);
  console.log('still checked:', await p.$$eval('input[name="mediaTypes"]:checked', (x) => x.map((i) => i.value)));
  await p.click('#delete'); await p.waitForTimeout(600);
  const m = await b.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  m.on('pageerror', (e) => errs.push('m:' + e.message));
  await m.goto('http://localhost:8484/lists.html?new=1'); await m.waitForTimeout(2000);
  await m.evaluate(() => document.getElementById('runtime').scrollIntoView({ block: 'center' })); await m.waitForTimeout(200);
  await m.screenshot({ path: `${out}/ed2-phone.png` });
  console.log('phone overflow', await m.evaluate(() => document.documentElement.scrollWidth > innerWidth));
  console.log('errors', errs);
  await b.close();
})();
