const { chromium } = require(process.argv[2]); const out = process.argv[3];
const { signedIn } = require('./session');
const VP = { desk: [1440, 900, false], tab: [820, 1180, true], port: [390, 844, true], land: [844, 390, true] };
(async () => {
  const b = await signedIn(await chromium.launch({ executablePath: '/usr/bin/google-chrome-stable', headless: true }));
  const only = process.argv[4] ? process.argv[4].split(',') : null;
  for (const [name, [w, h, mob]] of Object.entries(VP)) {
    if (only && !only.includes(name)) continue;
    const ctx = await b.newContext({ viewport: { width: w, height: h }, isMobile: mob, hasTouch: mob, deviceScaleFactor: 1 });
    const p = await ctx.newPage();
    const errs = []; p.on('pageerror', (e) => errs.push(e.message));
    const tap = (sel) => (mob ? p.tap(sel) : p.click(sel));
    await p.goto('http://localhost:8484/'); await p.evaluate(() => localStorage.removeItem('teaserr.toured'));
    await p.reload(); await p.waitForTimeout(3000);
    // Nothing on the landing may scroll sideways (a too-wide poster row did on phones); the section tabs are meant to.
    const wide = await p.evaluate(() => {
      const t = document.querySelector('#upnext .p-title'); // the longest title a row may get
      if (t) t.textContent = 'The Extraordinarily Long Title of a Film That Never Ends: Part Two';
      return ['landing'].map((id) => document.getElementById(id)).concat(document.documentElement)
      .filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => `${el.id || el.tagName} scrolls sideways: ${el.clientWidth} -> ${el.scrollWidth}`);
    });
    errs.push(...wide);
    await p.screenshot({ path: `${out}/${name}-landing.png` });
    await p.screenshot({ path: `${out}/${name}-landing-full.png`, fullPage: true });
    await tap('#btn-start'); await p.waitForTimeout(600);
    await p.screenshot({ path: `${out}/${name}-tour.png` });
    await tap('#tour-skip'); await p.waitForTimeout(4000);
    await p.screenshot({ path: `${out}/${name}-player.png` });
    await tap('#btn-skip'); await p.waitForTimeout(700);
    await p.screenshot({ path: `${out}/${name}-toast.png` });
    await tap('#toast-undo'); await p.waitForTimeout(1500);
    await p.evaluate(() => { document.getElementById('empty-msg').textContent = 'You have seen everything in Trending for now. Try another section:'; document.getElementById('empty').classList.remove('hidden'); });
    await p.waitForTimeout(300);
    await p.screenshot({ path: `${out}/${name}-empty.png` });
    await p.goto('http://localhost:8484/settings.html'); await p.waitForTimeout(1500);
    await p.screenshot({ path: `${out}/${name}-settings.png`, fullPage: true });
    console.log(name, 'errors:', errs);
    await ctx.close();
  }
  await b.close();
})();
