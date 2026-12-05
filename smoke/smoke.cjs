/* Headless smoke test: renders the whole app and exercises core logic.
 * Run with the bundled Node: node smoke/smoke.cjs
 */
const path = require('path');
const assert = require('assert');

// --- Browser stubs (renderToString runs useState initializers) ---
const store = new Map();
global.window = {
  localStorage: {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  },
  scrollTo: () => {},
};
global.document = {
  addEventListener: () => {},
  removeEventListener: () => {},
  body: { style: {} },
  activeElement: null,
  createElement: () => ({ click: () => {}, remove: () => {}, set href(v) {}, set download(v) {} }),
};
global.navigator = { clipboard: { writeText: () => {} } };

const { renderToString } = require('react-dom/server');
const React = require('react');

const dist = path.join(__dirname, '..', 'dist-smoke');

// --- 1. App renders the sample library ---
const App = require(path.join(dist, 'App')).default;
const html = renderToString(React.createElement(App));
const checks = [
  ['brand', 'Marginalia'],
  ['library heading', 'Library'],
  ['add button', 'Add book'],
  ['sample book', 'Piranesi'],
  ['sample book 2', 'Tomorrow, and Tomorrow, and Tomorrow'],
  ['status menu', 'Want to read'],
  ['rating stars (authored icons carry an accessible name)', 'aria-label="Rated 5 of 5"'],
  ['import button', 'Import notes'],
  ['demo banner', 'sample books'],
];
for (const [name, needle] of checks) {
  assert.ok(html.includes(needle), `render missing ${name}: "${needle}"`);
}
console.log(`✓ App server-renders (${html.length} chars, ${checks.length} content checks)`);

// --- 2. Play Books parser ---
const { parseAnnotationFile } = require(path.join(dist, 'lib', 'playbooks.js'));
const playDoc = [
  '<html><body>',
  '<h1>Piranesi</h1>',
  '<p>by Susanna Clarke</p>',
  '<p>1. Highlight (12%) The Beauty of the House is immeasurable.</p>',
  '<p>Note (13%): The house as a kind character.</p>',
  '<p>2. Highlight (58%) "I realize that I have been walking in circles."</p>',
  '<p>3. Highlight (p. 210) Third quote without a note.</p>',
  '</body></html>',
].join('\n');
const parsed = parseAnnotationFile('notes.html', playDoc);
assert.strictEqual(parsed.docs.length, 1, 'one doc');
assert.strictEqual(parsed.docs[0].bookTitle, 'Piranesi', 'title from heading');
assert.strictEqual(parsed.docs[0].author, 'Susanna Clarke', 'author line');
assert.strictEqual(parsed.docs[0].highlights.length, 3, 'three highlights');
assert.strictEqual(parsed.docs[0].highlights[0].note, 'The house as a kind character.', 'note attached');
assert.strictEqual(parsed.docs[0].highlights[0].position, '12%', 'percent position');
assert.strictEqual(parsed.docs[0].highlights[1].text, 'I realize that I have been walking in circles.', 'quotes stripped');
assert.strictEqual(parsed.docs[0].highlights[2].position, 'p. 210', 'page position');

const mdDoc = '# The Sirens\n\nHighlight (44%): The sea does not forgive.\nNote: sea as memory.\n';
const parsedMd = parseAnnotationFile('notes.md', mdDoc);
assert.strictEqual(parsedMd.docs[0].bookTitle, 'The Sirens');
assert.strictEqual(parsedMd.docs[0].highlights.length, 1);
assert.strictEqual(parsedMd.docs[0].highlights[0].note, 'sea as memory.');
console.log('✓ Play Books parser (html + md, notes, positions)');

// --- 3. Storage sanitize + merge ---
const { sanitizeData, mergeData } = require(path.join(dist, 'storage.js'));
const dirty = {
  version: 1,
  books: [
    { id: 'b1', title: '  Circe ', author: '', status: 'bogus', currentPage: -5, rating: 99, genres: ['Myth', 42], extra: 'drop' },
    { title: 'no id' },
    'garbage',
  ],
  quotes: [
    { id: 'q1', bookId: 'b1', text: 'Witchery.', position: '9%' },
    { id: 'q2', bookId: 'missing', text: 'orphan' },
    null,
  ],
};
const clean = sanitizeData(dirty);
assert.strictEqual(clean.books.length, 1);
const b1 = clean.books[0];
assert.strictEqual(b1.title, 'Circe');
assert.strictEqual(b1.author, 'Unknown author');
assert.strictEqual(b1.status, 'want-to-read');
assert.strictEqual(b1.currentPage, 0);
assert.strictEqual(b1.rating, undefined, 'rating 99 clamps out');
assert.deepStrictEqual(b1.genres, ['Myth']);
assert.strictEqual(clean.quotes.length, 1, 'orphan quote dropped');
assert.strictEqual(clean.quotes[0].text, 'Witchery.');

const merged = mergeData({ version: 1, books: [b1], quotes: [] }, clean);
assert.strictEqual(merged.books.length, 1, 'merge dedupes by id');
console.log('✓ Storage sanitize + merge (drops malformed, clamps, dedupes)');

// --- 4. Exporters ---
const { exportJson, exportCsv, exportMarkdown } = require(path.join(dist, 'lib', 'exporters.js'));
const data = sanitizeData({
  version: 1,
  books: [{ id: 'b1', title: 'Piranesi', author: 'Susanna Clarke', status: 'finished', rating: 5, totalPages: 245, currentPage: 245, genres: ['Fantasy'], finishedAt: '2026-10-11' }],
  quotes: [{ id: 'q1', bookId: 'b1', text: 'The Beauty of the House is immeasurable.', position: '38%' }],
});
const json = JSON.parse(exportJson(data).content);
assert.strictEqual(json.books[0].title, 'Piranesi');
const csv = exportCsv(data).content;
assert.ok(csv.includes('"Piranesi"'), 'csv has title');
assert.ok(csv.split('\r\n').length === 2, 'csv header + row');
const md = exportMarkdown(data).content;
assert.ok(md.includes('## Piranesi'), 'md heading');
assert.ok(md.includes('★★★★★'), 'md stars');
assert.ok(md.includes('> The Beauty of the House'), 'md quote');
console.log('✓ Exporters (JSON / CSV / Markdown)');

// --- 5. Utils ---
const { daysBetween, formatDate } = require(path.join(dist, 'lib', 'utils.js'));
const { progressPercent } = require(path.join(dist, 'types.js'));
assert.strictEqual(daysBetween('2026-10-02', '2026-10-11'), 9);
assert.ok(formatDate('2026-10-11').length > 6);
const fakeBook = { totalPages: 242, currentPage: 121, status: 'reading' };
assert.strictEqual(progressPercent(fakeBook), 50);
console.log('✓ Utils (dates, progress)');

// --- 6. PWA manifest, icons, service worker ---
const fs = require('fs');
const publicDir = path.join(__dirname, '..', 'public');
const manifest = JSON.parse(fs.readFileSync(path.join(publicDir, 'manifest.webmanifest'), 'utf8'));
assert.strictEqual(manifest.name, 'Marginalia — Book Journal');
assert.strictEqual(manifest.display, 'standalone', 'opens in its own window');
assert.strictEqual(manifest.start_url, '/');
assert.ok(
  manifest.icons.some((icon) => icon.purpose === 'maskable'),
  'maskable icon for Android adaptive shapes',
);
for (const icon of manifest.icons) {
  const file = path.join(publicDir, icon.src.replace(/^\//, ''));
  const bytes = fs.readFileSync(file);
  assert.ok(bytes.slice(0, 4).toString('latin1') === '\u0089PNG', `icon is a PNG: ${icon.src}`);
  const [w, h] = icon.sizes.split('x').map(Number);
  assert.strictEqual(bytes.readUInt32BE(16), w, `icon width matches manifest: ${icon.src}`);
  assert.strictEqual(bytes.readUInt32BE(20), h, `icon height matches manifest: ${icon.src}`);
}
assert.ok(fs.existsSync(path.join(publicDir, 'apple-touch-icon.png')), 'iOS apple-touch-icon exists');

const swSource = fs.readFileSync(path.join(publicDir, 'sw.js'), 'utf8');
new Function(swSource); // throws on a syntax error
assert.ok(/addEventListener\('fetch'/.test(swSource), 'service worker handles fetch');
assert.ok(
  /url\.origin !== self\.location\.origin/.test(swSource),
  'service worker never caches cross-origin (API + R2 book files)',
);
assert.ok(/request\.mode === 'navigate'/.test(swSource), 'service worker answers offline navigations');

const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
assert.ok(indexHtml.includes('/manifest.webmanifest'), 'index.html links the manifest');
assert.ok(indexHtml.includes('/apple-touch-icon.png'), 'index.html links the iOS icon');
console.log('✓ PWA manifest, icon set, service worker');

// --- 6. Play Books .docx parser ---
// A .docx is a ZIP; build a minimal one with stored (uncompressed) entries so
// the test needs no DecompressionStream. The document mirrors a real Google
// Play Books notes export: title/author block, a "Annotations by color"
// section, and an "All your annotations" section repeating the same
// highlights, plus a bookmark (date + page, no text).
function zipStored(entries) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.from(content, 'utf8');
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); // local file header signature
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0, 8); // method 0 = stored
    lfh.writeUInt32LE(data.length, 18); // compressed size
    lfh.writeUInt32LE(data.length, 22); // uncompressed size
    lfh.writeUInt16LE(nameBuf.length, 26);
    local.push(lfh, nameBuf, data);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0); // central directory signature
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(0, 10); // method
    cdh.writeUInt32LE(data.length, 20);
    cdh.writeUInt32LE(data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42); // local header offset
    central.push(Buffer.concat([cdh, nameBuf]));

    offset += 30 + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central directory
  eocd.writeUInt16LE(entries.length, 10); // entry count
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16); // central directory offset
  return Buffer.concat([...local, centralBuf, eocd]);
}

const docxXml = [
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
  '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>',
  '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>How to Know a Person</w:t></w:r></w:p>',
  '<w:p><w:r><w:t>David Brooks</w:t></w:r></w:p>',
  '<w:p><w:r><w:t>Random House Publishing Group</w:t></w:r></w:p>',
  '<w:p><w:r><w:t>This document is overwritten when you make changes in Play Books.</w:t></w:r></w:p>',
  '<w:p/>',
  '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Annotations by color</w:t></w:r></w:p>',
  '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Yellow</w:t></w:r></w:p>',
  // Highlight with a note; the page number sits in a hyperlink like the real export.
  '<w:p><w:r><w:rPr><w:shd w:fill="fde096" w:val="clear"/><w:i w:val="1"/></w:rPr><w:t>You can be loved by a person yet not be known by them.</w:t></w:r></w:p>',
  '<w:p><w:r><w:t>Love does not guarantee knowing.</w:t></w:r></w:p>',
  '<w:p><w:r><w:t>November 26, 2026</w:t></w:r></w:p>',
  '<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:hyperlink><w:r><w:t>28</w:t></w:r></w:hyperlink></w:p>',
  // Highlight without a note; w:t carries an XML entity that must be decoded.
  '<w:p><w:r><w:rPr><w:shd w:fill="fde096" w:val="clear"/></w:rPr><w:t xml:space="preserve">Ickes finds that the longer many couples are married, the less accurate they are &amp; stay.</w:t></w:r></w:p>',
  '<w:p><w:r><w:t>November 26, 2026</w:t></w:r></w:p>',
  '<w:p><w:hyperlink><w:r><w:t>19</w:t></w:r></w:hyperlink></w:p>',
  // Bookmark: date + page but no highlighted text; must be skipped.
  '<w:p><w:r><w:t>November 26, 2026</w:t></w:r></w:p>',
  '<w:p><w:hyperlink><w:r><w:t>43</w:t></w:r></w:hyperlink></w:p>',
  // Second section repeats the same annotations; results must dedupe.
  '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>All your annotations</w:t></w:r></w:p>',
  '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Part 1: I See You</w:t></w:r></w:p>',
  '<w:p><w:r><w:rPr><w:shd w:fill="fde096" w:val="clear"/></w:rPr><w:t>You can be loved by a person yet not be known by them.</w:t></w:r></w:p>',
  '<w:p><w:r><w:t>Love does not guarantee knowing.</w:t></w:r></w:p>',
  '<w:p><w:r><w:t>November 26, 2026</w:t></w:r></w:p>',
  '<w:p><w:hyperlink><w:r><w:t>28</w:t></w:r></w:hyperlink></w:p>',
  '</w:body></w:document>',
].join('\n');
const docxBuffer = zipStored([
  ['[Content_Types].xml', '<Types/>'],
  ['word/document.xml', docxXml],
]);

const { parseDocxAnnotationFile } = require(path.join(dist, 'lib', 'playbooks.js'));

(async () => {
  const arrayBuffer = docxBuffer.buffer.slice(
    docxBuffer.byteOffset,
    docxBuffer.byteOffset + docxBuffer.byteLength,
  );
  const parsedDocx = await parseDocxAnnotationFile(
    'TwfRdwc5-Notes from _How to Know a Person_.docx',
    arrayBuffer,
  );
  assert.strictEqual(parsedDocx.kind, 'playbooks-doc');
  assert.strictEqual(parsedDocx.docs.length, 1, 'one doc from the docx');
  assert.strictEqual(parsedDocx.docs[0].bookTitle, 'How to Know a Person', 'title from Heading1');
  assert.strictEqual(parsedDocx.docs[0].author, 'David Brooks', 'author line');
  assert.strictEqual(parsedDocx.docs[0].highlights.length, 2, 'duplicate section deduped, bookmark skipped');
  assert.strictEqual(parsedDocx.docs[0].highlights[0].note, 'Love does not guarantee knowing.', 'note attached');
  assert.strictEqual(parsedDocx.docs[0].highlights[0].position, 'p. 28', 'page position from hyperlink');
  assert.strictEqual(
    parsedDocx.docs[0].highlights[1].text.includes(' & stay.'),
    true,
    'XML entities decoded in highlight text',
  );
  assert.strictEqual(parsedDocx.docs[0].highlights[1].position, 'p. 19');

  // Title fallback for exports without any Heading1 paragraphs.
  const untitledXml = docxXml.replace(
    /<w:p><w:pPr><w:pStyle w:val="Heading1"\/><\/w:pPr>[\s\S]*?<\/w:p>/g,
    '',
  );
  const untitledBuffer = zipStored([['word/document.xml', untitledXml]]);
  const untitledArray = untitledBuffer.buffer.slice(
    untitledBuffer.byteOffset,
    untitledBuffer.byteOffset + untitledBuffer.byteLength,
  );
  const parsedUntitled = await parseDocxAnnotationFile('Notes from _War and Peace_.docx', untitledArray);
  assert.strictEqual(parsedUntitled.docs[0].bookTitle, 'War and Peace', 'title from filename fallback');

  console.log('✓ Play Books .docx parser (zip read, notes, pages, dedupe, title fallback)');
  console.log('\nAll smoke tests passed.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
