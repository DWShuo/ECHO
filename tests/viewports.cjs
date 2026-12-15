// Run against a fresh local ECHO demo only. Requires Playwright and Chromium.
const { chromium } = require('playwright');
const sizes =
  '360x800 385x833 430x932 480x900 768x1024 814x1031 900x900 1024x768 1239x1368 1280x800 1366x768 1429x881 1440x900 1540x1140 1600x900 1660x1006 1710x980 1710x1112 1920x1080 2027x2088 2560x1440 4075x2088'.split(
    ' ',
  );
const assert = require('node:assert/strict');
(async () => {
  const b = await chromium.launch({
    executablePath: process.env.CHROMIUM,
    headless: true,
    args: ['--disable-background-networking', '--no-first-run'],
  });
  try {
    const p = await b.newPage({ hasTouch: true, reducedMotion: 'reduce' });
    p.setDefaultTimeout(4000);
    let errors = [];
    p.on('pageerror', console.log);
    p.on('pageerror', (e) => errors.push(e.message));
    const url = 'http://127.0.0.1:' + (process.env.DEMO_PORT || 4367) + '/';
    await p.goto(url);
    await p.waitForSelector('#app[aria-busy=false]');
    if (process.env.DEMO_PASSWORD) {
      for (const input of await p.locator('input[type=password]').all()) await input.fill(process.env.DEMO_PASSWORD);
      if (await p.locator('input[type=password]').count()) await p.click('button[type=submit]');
    }
    await p.waitForSelector('.brand.demo');
    assert.ok((await (await p.request.get(url + 'api/state')).json()).demo);
    await p.waitForSelector('.system-strip');
    console.log(await p.locator('.system-strip').innerText());
    async function go(hash, sel) {
      await p.goto(url + '#' + hash);
      await p.waitForSelector(sel);
    }
    let issues = {};
    let count = 0;
    for (const [hash, sel] of Object.entries({
      mirrors: '.system-strip',
      add: '#editor #url:not([readonly])',
      'edit/1': '#editor #url[readonly]',
      activity: '.row.event',
      'detail/1': '.runs',
      storage: '.bay',
      'storage/trends': '.graph',
      destination: '[data-view=destination] #auto',
      schedule: '#enabled',
      'schedule/1': '#schedule-status a',
      admin: '[data-view=admin]',
      help: '.help',
    })) {
      await go(hash, sel);
      if (hash === 'add') {
        await p.fill('#url', 'https://github.com/BaaRai/ARTEX.git');
        await p.waitForSelector('#submit:enabled');
        await p.click('#mode2');
        await p.click('#list input[value=develop]');
      }
      if (hash === 'edit/1') {
        await p.waitForSelector('#discovery.good');
        await p.click('#mode1');
        await p.click('#submit');
        assert.ok(await p.isVisible('#remove'), 'Branch-only exclusions must offer removal');
        await p.click('#back');
        await p.click('#tags');
        await p.click('#submit');
        await p.click('#review details summary');
        await p.click('#review #remove');
      }
      for (const s of sizes) {
        const [width, height] = s.split('x').map(Number);
        await p.setViewportSize({ width, height });
        const problems = await p.evaluate(() => {
          const list = [];
          if (document.documentElement.scrollWidth > innerWidth) list.push('overflow');
          for (const el of document.querySelectorAll(
            'nav,nav a,button,.act,.status,.summary,.summary .log,.system-strip,.tools,.actions,.metrics,.row.head>.caps,.row>.act,.panel,.row.head .scale,.switch,.form-footer,.properties,.inline',
          )) {
            if (el.clientWidth && el.scrollWidth > el.clientWidth + 2)
              list.push(el.tagName + '.' + el.className + ' ' + el.textContent.trim().slice(0, 14));
          }
          for (const el of document.querySelectorAll('.toggle small, .branch small')) {
            if (el.clientHeight > parseFloat(getComputedStyle(el).lineHeight) + 1) list.push('wrapped state label');
          }
          return [...new Set(list)];
        });
        for (let issue of problems) (issues[hash + ' ' + issue] ??= []).push(width);
        count++;
        if (
          process.env.SCREENSHOTS &&
          ['schedule', 'schedule/1'].includes(hash) &&
          ['360x800', '768x1024', '900x900', '1366x768', '2560x1440'].includes(s)
        )
          await p.screenshot({ path: 'actual-' + hash.replace('/', '-') + '-' + s + '.png', fullPage: true });
        if (hash === 'add') {
          await p.tap('#ns');
          let box = await p.locator('#menu').boundingBox();
          assert.ok(box.x >= 0 && box.x + box.width <= width + 1 && box.y >= -1 && box.y + box.height <= height + 1, s);
          await p.keyboard.press('Escape');
        }
      }
      if (hash === 'edit/1') {
        assert.ok(await p.isDisabled('#apply'));
        await p.fill('#typed', 'upstream/atlas');
        assert.ok(await p.isEnabled('#apply'));
        await p.click('#back');
      }
    }
    console.log({ issues, count, errors });
    assert.deepEqual(issues, {});
    await p.setViewportSize({ width: 385, height: 833 });
    const saveTiming=async()=>{
      const response=p.waitForResponse(r=>r.url().endsWith('/api/schedule'));
      await p.tap('#save-schedule');
      assert.ok((await response).ok());
      await p.waitForSelector('#save-schedule:enabled');
    };
    await go('schedule','#enabled');
    assert.equal(await p.getAttribute('#enabled','aria-checked'),'false');
    await p.tap('#enabled');
    await p.tap('#cadence');
    await p.keyboard.press('End');
    await p.keyboard.press('Enter');
    await p.fill('#minutes','0');
    assert.ok(await p.isDisabled('#save-schedule'));
    await p.fill('#minutes','37');
    await saveTiming();
    assert.match(await p.innerText('#schedule-status'),/active/i);
    await p.fill('#find-schedule','atlas');
    await p.tap('.schedule-row');
    await p.waitForSelector('#schedule-status a');
    await p.tap('#cadence');
    await p.tap('#menu [data-opt="1"]');
    await saveTiming();
    assert.match(await p.innerText('#schedule-status'),/Manual only/);
    await p.tap('#schedule-status a');
    await p.waitForSelector('.scope-label');
    assert.match(await p.innerText('.scope-label'),/Manual only/);
    await go('schedule','#enabled');
    await p.tap('#enabled');
    await saveTiming();
    assert.match(await p.innerText('#schedule-status'),/paused/i);
    await go('mirrors', '.system-strip');
    await p.click('[data-filter=status]');
    await p.keyboard.press('End');
    await p.keyboard.press('Enter');
    await go('add', '#editor #name');
    await p.fill('#url', 'https://github.com/BaaRai/ARTEX.git');
    await p.waitForSelector('#submit:enabled');
    assert.equal(await p.inputValue('#name'), 'ARTEX');
    await p.fill('#name', 'custom');
    await p.fill('#url', 'https://github.com/BaaRai/ARTEX2.git');
    await p.waitForSelector('#submit:enabled');
    assert.equal(await p.inputValue('#name'), 'custom');
    await p.click('#autoName');
    await p.click('#mode2');
    await p.click('#tags');
    await p.fill('#filter', 'DEV');
    await p.click('#list input');
    await p.click('#head');
    await p.keyboard.press('Home');
    await p.keyboard.press('Enter');
    await p.click('#visibility');
    await p.keyboard.press('End');
    await p.keyboard.press('Enter');
    await p.click('#submit');
    assert.ok(await p.isDisabled('#apply'));
    await p.check('#consent');
    await p.click('#apply');
    await p.waitForSelector('.runs');
    assert.match(await p.innerText('.scope-label'), /develop, main · default develop · Tags off/);
    await go('destination', '#auto');
    await p.click('#tags');
    await p.click('#mode1');
    await p.click('#ns');
    await p.keyboard.press('End');
    await p.keyboard.press('Enter');
    await Promise.all([p.waitForResponse((r) => r.url().endsWith('/api/defaults') && r.ok()), p.click('#submit')]);
    await go('add', '#name');
    assert.equal(await p.getAttribute('#tags', 'aria-checked'), 'false');
    assert.equal(await p.getAttribute('#mode1', 'aria-pressed'), 'true');
    assert.equal(await p.innerText('#ns'), 'infrastructure/networking');
    assert.equal(await p.locator('select').count(), 0);
    const long = 'release/' + 'x'.repeat(120);
    await p.route('**/api/discover', (r) =>
      r.fulfill({
        json: { branch: long, branches: [long, ...Array.from({ length: 2000 }, (_, i) => 'topic/' + i)], tags: 111 },
      }),
    );
    await p.fill('#url', 'https://example.org/org/' + 'tool'.repeat(30) + '.git');
    await p.waitForSelector('#discovery.good');
    await p.tap('#mode2');
    await p.fill('#filter', 'topic/1999');
    await p.tap('#list input');
    await p.waitForSelector('#head');
    for (const s of sizes) {
      const [width, height] = s.split('x').map(Number);
      await p.setViewportSize({ width, height });
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth), width, s);
    }
    await p.route('**/api/state', async (r) => {
      const res = await r.fetch();
      const state = await res.json();
      state.demo = false;
      await r.fulfill({ json: state });
    });
    await go('destination', 'form[data-form=destination]');
    for (const s of sizes) {
      const [width, height] = s.split('x').map(Number);
      await p.setViewportSize({ width, height });
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth), width, s);
    }
    assert.deepEqual(errors, []);
    console.log('Passed touch, keyboard, consent, saved defaults, long names and configured connection layout.');
  } finally {
    await b.close();
  }
})();
