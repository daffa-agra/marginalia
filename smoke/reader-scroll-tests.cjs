/*
 * Browser tests: scroll mode and full screen in the reader.
 *
 * Scroll mode exists because on a phone a paginated spread can leave the
 * bottom of the page unreachable; these tests anchor the behaviour of the
 * scrolling layout the same way reader-behaviour-tests anchors pagination:
 * through the real built app in a real Chromium.
 *
 * Run with the dist server up:  node smoke/serve-dist.cjs &  then this file.
 */
const path = require('path');
const playwright = require('C:/Users/PAB-EDU-NB4282/AppData/Local/npm-cache/_npx/41b79885fbdb2a18/node_modules/playwright');

const BASE = 'http://127.0.0.1:4173/';
const FIXTURE = path.join(__dirname, '..', '.review', 'fixtures', 'reader-test.epub');
let pass = 0;
let fail = 0;

function check(name, ok, detail) {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function openReader(page) {
  await page.locator('.header-actions').getByRole('button', { name: /Add book/ }).click();
  await page.waitForTimeout(400);
  await page.locator('input[type=file]').setInputFiles(FIXTURE);
  await page.waitForTimeout(1500);
  await page.locator('.modal-panel').getByRole('button', { name: 'Add book', exact: true }).click();
  await page.waitForTimeout(1200);
  await page.getByRole('button', { name: /^Read$/ }).click();
  await page.waitForSelector('.reader-frame', { timeout: 15000 });
  await page.waitForTimeout(2600);
}

async function reopenReader(page) {
  await page.getByRole('button', { name: /Six Chapters of Sea/ }).first().click();
  await page.waitForTimeout(400);
  await page.getByRole('button', { name: /^Continue reading$|^Read$/ }).first().click();
  await page.waitForSelector('.reader-frame', { timeout: 15000 });
  await page.waitForTimeout(2600);
}

async function chooseLayout(page, label) {
  await page.getByRole('button', { name: 'Reading settings' }).click();
  await page.waitForTimeout(300);
  await page.getByRole('group', { name: 'Layout' }).getByRole('button', { name: label }).click();
  await page.waitForTimeout(1500);
  // Close the panel so the page is fully visible again.
  await page.getByRole('button', { name: 'Close settings' }).click();
  await page.waitForTimeout(300);
}

(async () => {
  const browser = await playwright.chromium.launch({ channel: 'chrome' });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.evaluate(() => localStorage.clear());
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await openReader(page);

  /* --- switch to scroll mode --- */
  await chooseLayout(page, 'Scroll');

  const scrollState = await page.evaluate(() => {
    const doc = document.querySelector('.reader-frame').contentDocument;
    const body = doc.body;
    const cs = doc.defaultView.getComputedStyle(body);
    return {
      bodyHeight: cs.height,
      bodyOverflow: cs.overflow,
      transform: body.style.transform,
      rootOverflow: doc.defaultView.getComputedStyle(doc.documentElement).overflow,
    };
  });
  check(
    'scroll mode: body flows naturally (auto height, no transform)',
    scrollState.bodyHeight === 'auto' && scrollState.transform === 'none' || scrollState.transform === '',
    JSON.stringify(scrollState),
  );
  check(
    'scroll mode: the frame scrolls instead of clipping',
    scrollState.rootOverflow !== 'hidden',
    scrollState.rootOverflow,
  );

  /* --- scrolling works and drives progress --- */
  const percentBefore = await page.locator('.reader-progress-label').textContent();
  await page.evaluate(() => {
    const doc = document.querySelector('.reader-frame').contentDocument;
    doc.defaultView.scrollBy(0, 800);
  });
  await page.waitForTimeout(900);
  const scrollAfter = await page.evaluate(() => {
    const doc = document.querySelector('.reader-frame').contentDocument;
    return { scrollY: doc.defaultView.scrollY, height: doc.documentElement.scrollHeight };
  });
  check('scroll mode: the document actually scrolls', scrollAfter.scrollY > 400, `scrollY=${scrollAfter.scrollY} of ${scrollAfter.height}`);
  const percentAfter = await page.locator('.reader-progress-label').textContent();
  check(
    'scroll mode: progress follows the scroll',
    parseFloat(percentAfter) > parseFloat(percentBefore),
    `${percentBefore} → ${percentAfter}`,
  );

  /* --- the footer next button scrolls, not page-flips --- */
  await page.evaluate(() => {
    const doc = document.querySelector('.reader-frame').contentDocument;
    doc.defaultView.scrollTo(0, 0);
  });
  await page.waitForTimeout(700);
  const y0 = await page.evaluate(() => document.querySelector('.reader-frame').contentDocument.defaultView.scrollY);
  await page.getByRole('button', { name: 'Next page' }).click();
  await page.waitForTimeout(900);
  const y1 = await page.evaluate(() => document.querySelector('.reader-frame').contentDocument.defaultView.scrollY);
  check('scroll mode: next advances about one viewport', y1 > y0 + 300, `${y0} → ${y1}`);

  /* --- position survives a reload in scroll mode --- */
  await page.evaluate(() => {
    const doc = document.querySelector('.reader-frame').contentDocument;
    doc.defaultView.scrollBy(0, 1500);
  });
  await page.waitForTimeout(1200); // longer than the 350ms save debounce
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(800);
  await reopenReader(page);
  const restored = await page.evaluate(() => document.querySelector('.reader-frame').contentDocument.defaultView.scrollY);
  check('scroll mode: place survives a reload', restored > 400, `scrollY=${restored}`);

  /* --- back to pages: pagination returns --- */
  await chooseLayout(page, 'Pages');
  const paged = await page.evaluate(() => {
    const doc = document.querySelector('.reader-frame').contentDocument;
    const cs = doc.defaultView.getComputedStyle(doc.body);
    return { columnWidth: cs.columnWidth, height: cs.height };
  });
  check('pages mode: column layout and fixed page height return', paged.columnWidth !== 'auto' && paged.height !== 'auto', JSON.stringify(paged));

  /* --- full screen --- */
  const supported = await page.evaluate(() => document.fullscreenEnabled === true);
  const hasButton = await page.getByRole('button', { name: 'Full screen' }).count();
  if (supported && hasButton === 1) {
    await page.getByRole('button', { name: 'Full screen' }).click();
    await page.waitForTimeout(600);
    const entered = await page.evaluate(() => Boolean(document.fullscreenElement));
    check('full screen: reader fills the screen', entered, entered ? '' : 'fullscreenElement stayed null');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(600);
    const exited = await page.evaluate(() => document.fullscreenElement === null);
    check('full screen: Escape leaves it', exited);
  } else {
    check('full screen: button hidden when unsupported', hasButton === 0, `enabled=${supported}`);
  }

  /* --- mobile viewport: no page text below the visible stage --- */
  // Reuse the book already added: the mobile header hides the Add control.
  await page.keyboard.press('Escape'); // leave the reader for the book page
  await page.waitForTimeout(600);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  await page.getByRole('button', { name: /^Continue reading$|^Read$/ }).first().click();
  await page.waitForSelector('.reader-frame', { timeout: 15000 });
  await page.waitForTimeout(2600);
  const vertical = await page.evaluate(() => {
    const frame = document.querySelector('.reader-frame');
    const doc = frame.contentDocument;
    const fr = frame.getBoundingClientRect();
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    let below = 0;
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (!node.textContent.trim()) continue;
      const range = doc.createRange();
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) {
        if (rect.width < 1 || rect.height < 1) continue;
        if (rect.top >= fr.bottom - 1) below += 1;
      }
    }
    const reader = document.querySelector('.reader');
    return { below, readerHeight: reader.getBoundingClientRect().height, viewport: window.innerHeight };
  });
  check(
    'mobile: every line of the page sits inside the visible frame',
    vertical.below === 0,
    `${vertical.below} line(s) below the frame`,
  );
  check(
    'mobile: reader tracks the dynamic viewport (dvh)',
    Math.abs(vertical.readerHeight - vertical.viewport) < 2,
    `reader ${vertical.readerHeight}px vs viewport ${vertical.viewport}px`,
  );

  check('no console or page errors', errors.length === 0, errors.slice(0, 3).join(' | '));

  await browser.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
