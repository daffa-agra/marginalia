/* Browser test for bulk EPUB upload: several files at once, a review list,
 * the per-book Open Library fill, and duplicate rejection.
 * Run: node smoke/bulk-upload-tests.cjs  (serves dist via make, or expects it)
 * Serves the built dist itself so it can run standalone.
 */
const path = require('path');
const { execFileSync } = require('child_process');

const BASE = 'http://127.0.0.1:4173/';
const FIXTURES = path.join(__dirname, '..', '.review', 'fixtures');
const BOOK_A = path.join(FIXTURES, 'tide-logs.epub');
const BOOK_B = path.join(FIXTURES, 'salt-roads.epub');
const TITLE_A = 'Tide Logs';
const TITLE_B = 'Salt Roads';

let pass = 0;
let fail = 0;
function check(name, ok, detail) {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

function buildFixtures() {
  execFileSync(process.execPath, [path.join(__dirname, 'make-epub-fixture.cjs'), BOOK_A, '--title', TITLE_A, '--author', 'Mara Quill'], { stdio: 'ignore' });
  execFileSync(process.execPath, [path.join(__dirname, 'make-epub-fixture.cjs'), BOOK_B, '--title', TITLE_B, '--author', 'Ines Calder'], { stdio: 'ignore' });
}

(async () => {
  buildFixtures();
  // The make-epub-fixture script also writes a "-broken" twin of each; ignore those.
  const playwright = require('C:/Users/PAB-EDU-NB4282/AppData/Local/npm-cache/_npx/41b79885fbdb2a18/node_modules/playwright');
  const browser = await playwright.chromium.launch({ channel: 'chrome' });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.evaluate(() => localStorage.clear());
  await page.goto(BASE, { waitUntil: 'networkidle' });

  /* ---- 1. Dropping several EPUBs opens the bulk review ---- */
  await page.locator('.header-actions').getByRole('button', { name: /Add book/ }).click();
  await page.waitForTimeout(300);
  await page.locator('input[type=file]').setInputFiles([BOOK_A, BOOK_B]);
  await page.waitForTimeout(1500);

  const review = await page.evaluate(() => ({
    hasList: !!document.querySelector('.bulk-list'),
    rows: document.querySelectorAll('.bulk-row').length,
    readyRows: document.querySelectorAll('.bulk-row-ready').length,
    titles: [...document.querySelectorAll('.bulk-title-input')].map((i) => i.value),
    authors: [...document.querySelectorAll('.bulk-author-input')].map((i) => i.value),
    summary: document.querySelector('.bulk-summary')?.textContent ?? null,
    addLabel: [...document.querySelectorAll('.form-actions .btn-primary')].pop()?.textContent ?? null,
    lookupChecked: document.querySelector('.bulk-lookup-toggle input')?.checked ?? null,
  }));
  check('several files open the bulk review list', review.hasList && review.rows === 2, JSON.stringify(review));
  check('both books are ready to add', review.readyRows === 2 && review.summary?.includes('2 books ready'), review.summary);
  check('titles extracted per file', review.titles.includes(TITLE_A) && review.titles.includes(TITLE_B), JSON.stringify(review.titles));
  check('authors extracted per file', review.authors.includes('Mara Quill') && review.authors.includes('Ines Calder'), JSON.stringify(review.authors));
  check('add button counts the batch', /Add 2 books/.test(review.addLabel ?? ''), review.addLabel);
  check('web fill is on by default', review.lookupChecked === true);

  /* ---- 2. A title can be corrected before adding ---- */
  const fixed = 'Tide Logs (corrected)';
  await page.locator('.bulk-title-input').first().fill(fixed);
  await page.getByRole('button', { name: /Add 2 books/ }).click();
  // Adding runs one Open Library lookup per book; wait for the modal to close
  // rather than guessing how long the network takes.
  await page.waitForFunction(() => !document.querySelector('.bulk-list'), null, { timeout: 60000 });
  await page.waitForTimeout(500);

  const added = await page.evaluate(() => {
    const raw = JSON.parse(localStorage.getItem('marginalia.journal.v1'));
    return raw.books.map((b) => ({ title: b.title, file: b.file }));
  });
  check('both books were added', added.length === 2, JSON.stringify(added));
  check('corrected title is what was saved', added.some((b) => b.title === 'Tide Logs (corrected)'), JSON.stringify(added.map((b) => b.title)));
  check('each book keeps its file reference', added.every((b) => b.file && b.file.kind === 'epub'), JSON.stringify(added));

  const stored = await page.evaluate(async () => {
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('marginalia', 1);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const keys = await new Promise((res, rej) => {
      const tx = db.transaction('files', 'readonly');
      const req = tx.objectStore('files').getAllKeys();
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
    return keys.length;
  });
  check('both EPUBs stored locally', stored === 2, String(stored));

  /* ---- 3. Re-uploading a book that is already there is refused ---- */
  // "Salt Roads" kept its title, so it matches the library; "Tide Logs" was
  // renamed before saving, so it is legitimately allowed in as a new book.
  await page.locator('.header-actions').getByRole('button', { name: /Add book/ }).click();
  await page.waitForTimeout(300);
  await page.locator('input[type=file]').setInputFiles([BOOK_A, BOOK_B]);
  await page.waitForTimeout(1500);
  const dupes = await page.evaluate(() => ({
    errors: document.querySelectorAll('.bulk-row-error').length,
    ready: document.querySelectorAll('.bulk-row-ready').length,
    notes: [...document.querySelectorAll('.bulk-note-error')].map((n) => n.textContent),
    addLabel: [...document.querySelectorAll('.form-actions .btn-primary')].pop()?.textContent ?? null,
  }));
  check('the unchanged book is refused', dupes.errors === 1, JSON.stringify(dupes));
  check('the refusal names the book', dupes.notes.length === 1 && dupes.notes[0].includes('Salt Roads'), JSON.stringify(dupes.notes));
  check('the renamed book stays ready', dupes.ready === 1 && /Add 1 book\b/.test(dupes.addLabel ?? ''), JSON.stringify(dupes));

  check('no console or page errors', errors.length === 0, JSON.stringify(errors));

  await browser.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
