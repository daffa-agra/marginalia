import { readTextEntry } from './zip';

export interface ParsedHighlight {
  text: string;
  note?: string;
  position?: string;
  /** Order as found in the source document. */
  index: number;
}

export interface ParsedDoc {
  /** Book title, taken from the doc's heading structure. */
  bookTitle: string;
  /** Author if the export includes one. */
  author?: string;
  highlights: ParsedHighlight[];
}

export interface ParsedFile {
  filename: string;
  kind: 'playbooks-doc' | 'generic';
  /** One per book section found (Play Books docs have exactly one). */
  docs: ParsedDoc[];
  warnings: string[];
}

const HIGHLIGHT_LINE =
  /^\s*(?:(\d+)\.\s*)?(?:Highlights?)\s*(?:\(page\s+(\d+[^)]*)\)|\(loc(?:ation)?\s+(\d+[^)]*)\)|\((?:p(?:g)?\.?\s*)?(\d+(?:\.\d+)?)%\)|\(p(?:g)?\.?\s*(\d+[a-z]?)\))?\s*(?:[:·-]\s*)?(.*)$/i;
const NOTE_LINE = /^\s*Note\s*(?:\(([^)]*)\))?\s*[:·-]\s*(.*)$/i;
const POSITION_ONLY = /^\s*(?:page\s+|loc(?:ation)?\s+|loc\.\s+)?(\d+(?:\.\d+)?)\s*%\s*:?\s*$/i;

/**
 * Parse Play Books "Export notes" documents.
 *
 * Structure is heading-per-book, then per highlight a block of:
 *   1. Highlight (42%) "quoted text"
 *   Note (43%): your note
 * or line-based variants. Anything unrecognized is kept as plain text
 * lines so nothing silently disappears.
 */
export function parseAnnotationFile(filename: string, content: string): ParsedFile {
  const warnings: string[] = [];
  const isHtml = /\.html?$/i.test(filename) || /^\s*<(?:!doctype|html)/i.test(content);
  const text = isHtml ? htmlToLines(content) : content;

  const lines = text.split(/\r\n|\r|\n/);
  const docs: ParsedDoc[] = [];

  let current: ParsedDoc | null = null;
  let lastHighlight: ParsedHighlight | null = null;

  for (const rawLine of lines) {
    const line = rawLine.replace(/\u00a0/g, ' ').trimEnd();
    const trimmed = line.trim();
    if (!trimmed) continue;

    const heading = headingTitle(line);
    if (heading) {
      current = { bookTitle: heading, highlights: [] };
      docs.push(current);
      lastHighlight = null;
      continue;
    }

    if (!current) {
      // Tolerate exports without headings: treat everything as one doc.
      current = { bookTitle: guessTitleFromFilename(filename), highlights: [] };
      docs.push(current);
      lastHighlight = null;
      warnings.push('No headings found; assumed the whole file is one book.');
    }
    const doc: ParsedDoc = current;
    const highlight = matchHighlight(trimmed);
    if (highlight) {
      const hl: ParsedHighlight = {
        text: highlight.text,
        position: highlight.position,
        index: doc.highlights.length,
      };
      doc.highlights.push(hl);
      lastHighlight = hl;
      continue;
    }

    const note = matchNote(trimmed);
    if (note) {
      if (lastHighlight && !lastHighlight.note) {
        lastHighlight.note = note.text;
        if (note.position && !lastHighlight.position) {
          lastHighlight.position = note.position;
        }
      } else {
        // Standalone note becomes its own entry so it is not lost.
        doc.highlights.push({
          text: note.text,
          position: note.position,
          index: doc.highlights.length,
        });
        lastHighlight = doc.highlights[doc.highlights.length - 1];
      }
      continue;
    }

    const posOnly = POSITION_ONLY.exec(trimmed);
    if (posOnly && lastHighlight) {
      lastHighlight.position = `${posOnly[1]}%`;
      continue;
    }

    // Author line right after the title.
    if (
      doc.highlights.length === 0 &&
      !doc.author &&
      /^(by|author)\s+/i.test(trimmed)
    ) {
      doc.author = trimmed.replace(/^(by|author)\s+/i, '').trim();
      continue;
    }

    // Plain text fallback: attach to the last highlight as text continuation,
    // otherwise treat the line as a quote itself.
    if (lastHighlight) {
      lastHighlight.text = `${lastHighlight.text} ${trimmed}`.trim();
    } else {
      doc.highlights.push({ text: trimmed, index: doc.highlights.length });
      lastHighlight = doc.highlights[doc.highlights.length - 1];
    }
  }

  for (const doc of docs) {
    doc.highlights = doc.highlights.filter((h) => h.text.replace(/\s+/g, '').length > 1);
  }
  const usable = docs.filter((d) => d.highlights.length > 0);
  if (docs.length > 0 && usable.length === 0) {
    warnings.push('No highlights found in this file.');
  }

  return {
    filename,
    kind: 'playbooks-doc',
    docs: usable.length > 0 ? usable : docs.slice(0, 1),
    warnings,
  };
}

function headingTitle(line: string): string | null {
  const md = /^#{1,6}\s+(.+)$/.exec(line);
  if (md) return md[1].trim();
  const html = /^<h[1-6][^>]*>(.*?)<\/h[1-6]>$/i.exec(line.trim());
  if (html) return stripTags(html[1]);
  return null;
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function htmlToLines(html: string): string {
  return (
    html
      .replace(/<(?:script|style)[\s\S]*?<\/(?:script|style)>/gi, '')
      // Keep headings detectable after tag-stripping by promoting them to markdown.
      .replace(
        /<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi,
        (_m, level: string, inner: string) => `\n${'#'.repeat(Number(level))} ${stripTags(inner)}\n`,
      )
      .replace(/<\/(p|div|li|tr|blockquote)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]*>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&quot;/g, '"')
  );
}

function matchHighlight(
  line: string,
): { text: string; position?: string } | null {
  const m = HIGHLIGHT_LINE.exec(line);
  if (!m) return null;
  // The line starts with an optional "12." prefix, so search the head
  // for the word rather than anchoring to the very start.
  const head = m[0].slice(0, 24);
  if (!/\bhighlights?\b/i.test(head)) return null;

  const position =
    (m[2] && `p. ${m[2]}`) ||
    (m[3] && `loc. ${m[3]}`) ||
    (m[4] && `${m[4]}%`) ||
    (m[5] && `p. ${m[5]}`) ||
    undefined;

  let text = (m[6] ?? '').trim();
  // "Highlight (42%) "quoted text"" — quotes around the body.
  const quoted = /^["“](.*)["”]$/.exec(text);
  if (quoted) text = quoted[1].trim();
  if (!text) return null;
  return { text, position };
}

function matchNote(line: string): { text: string; position?: string } | null {
  const m = NOTE_LINE.exec(line);
  if (!m) return null;
  let text = (m[2] ?? '').trim();
  const quoted = /^["“](.*)["”]$/.exec(text);
  if (quoted) text = quoted[1].trim();
  if (!text) return null;
  const posRaw = (m[1] ?? '').trim();
  let position: string | undefined;
  if (/^\d+(\.\d+)?%$/.test(posRaw)) position = posRaw;
  else if (/^page/i.test(posRaw)) position = `p. ${posRaw.replace(/^page\s*/i, '')}`;
  else if (/^loc/i.test(posRaw)) position = `loc. ${posRaw.replace(/^loc(?:ation)?\.?\s*/i, '')}`;
  return { text, position };
}

function guessTitleFromFilename(filename: string): string {
  const base = filename.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
  return base.length > 0 ? base : 'Imported highlights';
}

// ---------------------------------------------------------------------------
// Play Books .docx exports
//
// "Export notes" in Google Play Books saves a Word (.docx) document. A .docx
// is a ZIP archive holding word/document.xml. Rather than pulling in a docx
// dependency we unzip with our own zip.ts reader and scan the XML with small
// regexes - the markup Play Books emits is machine-generated and stable.
//
// Observed structure of a real export:
//   Heading1  book title
//   (plain)   author, publisher, "This document is overwritten..." boilerplate
//   Heading1  section headings ("Annotations by color", "All your annotations")
//   Heading2  color name / chapter name
//   then, per annotation, a block of paragraphs:
//     highlight text - runs carry a shading fill with the highlight color
//                      (e.g. fde096 for yellow); that shading is the marker
//     note           - plain paragraph, only when the user wrote one
//     date           - "November 26, 2026"
//     page number    - digits, usually wrapped in a hyperlink, e.g. "10"
//     bookmarks      - a block with only a date and a page, no text
//   The document repeats every highlight once per section, so results are
//   deduped by their text before being returned.
// ---------------------------------------------------------------------------

interface DocxParagraph {
  /** Word paragraph style, e.g. "Heading1"; empty for normal paragraphs. */
  style: string;
  /** Visible text (all w:t runs joined). */
  text: string;
  /** True when a run in this paragraph has a highlight shading color. */
  shaded: boolean;
}

// A paragraph starts at <w:p>, <w:p ...> or the empty <w:p/>. Other tags that
// begin with "w:p" (w:pPr, w:pStyle, w:pgSz...) cannot match because the next
// character is a letter, not whitespace or the tag close.
const W_PARA_START = /<w:p(?:\s[^<>]*)?\/>|<w:p(?:\s[^<>]*)?>/g;
const W_TEXT_RUN = /<w:t(?:\s[^<>]*)?>([\s\S]*?)<\/w:t>/g;
const W_SHADING = /<w:shd\s[^<>]*?w:fill="([^"]*)"/g;
const W_PARA_STYLE = /<w:pStyle\s[^<>]*?w:val="([^"]*)"/;
const W_PARA_END = '</w:p>';

/** Decodes the five XML entities plus numeric character references. */
function xmlDecode(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    // &amp; last so double escapes (&amp;lt;) resolve once, not twice.
    .replace(/&amp;/g, '&');
}

/** Scans document.xml into an ordered list of paragraphs. */
function parseDocxParagraphs(xml: string): DocxParagraph[] {
  const paragraphs: DocxParagraph[] = [];
  W_PARA_START.lastIndex = 0;
  for (let start = W_PARA_START.exec(xml); start !== null; start = W_PARA_START.exec(xml)) {
    if (start[0].endsWith('/>')) continue; // empty paragraph, nothing to read
    const end = xml.indexOf(W_PARA_END, start.index + start[0].length);
    if (end < 0) break; // truncated XML; keep what we have
    W_PARA_START.lastIndex = end + W_PARA_END.length;

    const body = xml.slice(start.index, end);
    const styleMatch = W_PARA_STYLE.exec(body);
    const style = styleMatch ? styleMatch[1] : '';

    let text = '';
    W_TEXT_RUN.lastIndex = 0;
    for (let run = W_TEXT_RUN.exec(body); run !== null; run = W_TEXT_RUN.exec(body)) {
      text += xmlDecode(run[1]);
    }

    let shaded = false;
    W_SHADING.lastIndex = 0;
    for (let shd = W_SHADING.exec(body); shd !== null; shd = W_SHADING.exec(body)) {
      // Every paragraph carries a <w:shd w:fill="auto"> placeholder; only a
      // real color marks a highlighted passage.
      const fill = shd[1].toLowerCase();
      if (fill !== 'auto' && fill !== 'ffffff' && fill !== '') {
        shaded = true;
        break;
      }
    }

    paragraphs.push({ style, text, shaded });
  }
  return paragraphs;
}

const DOCX_DATE =
  /^(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}$/i;
/** The page/percent line: a bare number, optionally a percentage. */
const DOCX_PAGE = /^\d+(?:\.\d+)?%?$/;

interface DocxBlock {
  text: string;
  note: string;
  /** Set once the date line is seen; note text after it is not expected. */
  dated: boolean;
  position?: string;
}

/**
 * Parse a Play Books notes export saved as a Word document.
 *
 * Returns the same ParsedFile shape as parseAnnotationFile, so the import
 * review UI needs no special handling for .docx uploads.
 */
export async function parseDocxAnnotationFile(filename: string, buffer: ArrayBuffer): Promise<ParsedFile> {
  const warnings: string[] = [];
  const xml = await readTextEntry(buffer, 'word/document.xml');
  if (xml === null) {
    throw new Error('Not a Word document: word/document.xml is missing.');
  }

  let bookTitle = '';
  let author: string | undefined;
  let authorFound = false;
  let block: DocxBlock | null = null;
  const highlights: ParsedHighlight[] = [];

  // A block becomes a highlight when its text is meaningful. Blocks without
  // text (bookmarks: date + page only) are dropped.
  const flush = () => {
    if (block && block.text.replace(/\s+/g, '').length > 1) {
      highlights.push({
        text: block.text.trim(),
        note: block.note.trim() || undefined,
        position: block.position,
        index: highlights.length,
      });
    }
    block = null;
  };

  for (const paragraph of parseDocxParagraphs(xml)) {
    const text = paragraph.text.trim();
    if (!text && !paragraph.shaded) continue;

    const heading = /^Heading([1-6])$/i.exec(paragraph.style);
    if (heading) {
      flush();
      // The first Heading1 is the book title; later ones ("Annotations by
      // color", "All your annotations") only structure the document.
      if (heading[1] === '1' && !bookTitle && text) bookTitle = text;
      continue;
    }

    if (paragraph.shaded && text) {
      // Highlighted passage: the shading fill marks where a block starts.
      flush();
      block = { text, note: '', dated: false };
      continue;
    }

    if (DOCX_DATE.test(text)) {
      if (block) block.dated = true;
      continue;
    }

    if (DOCX_PAGE.test(text)) {
      if (block) {
        if (!block.position) block.position = text.endsWith('%') ? text : `p. ${text}`;
        flush(); // the page line is the last paragraph of a block
      }
      continue;
    }

    if (block && !block.dated) {
      // Plain paragraph between the highlight and the date is the user's note
      // (multi-paragraph notes are joined with a space).
      block.note = block.note ? `${block.note} ${text}` : text;
      continue;
    }

    if (bookTitle && !authorFound) {
      // First plain paragraph after the title is the author; the publisher and
      // boilerplate lines that follow are ignored.
      author = text;
      authorFound = true;
      continue;
    }
    // Anything else is noise (publisher, boilerplate, color/chapter names).
  }
  flush();

  if (!bookTitle) bookTitle = guessDocxTitle(filename);

  // The export repeats every highlight once per section ("Annotations by
  // color" then "All your annotations"); keep the first copy of each.
  const seen = new Set<string>();
  const deduped: ParsedHighlight[] = [];
  for (const highlight of highlights) {
    const key = `${highlight.text}\n${highlight.note ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({ ...highlight, index: deduped.length });
  }

  if (deduped.length === 0) warnings.push('No highlights found in this Word document.');
  const docs: ParsedDoc[] =
    deduped.length > 0 ? [{ bookTitle, author, highlights: deduped }] : [];

  return { filename, kind: 'playbooks-doc', docs, warnings };
}

/** Fallback title when the document has no Heading1: read it from the file
 *  name, which Play Books names "Notes from _Book Title_.docx". */
function guessDocxTitle(filename: string): string {
  let base = filename.replace(/\.docx$/i, '');
  const fromName = /(?:^|\s)Notes from\s*[_"\u201c](.+?)[_"\u201d]\s*$/i.exec(base);
  if (fromName) base = fromName[1];
  base = base.replace(/_+/g, ' ').trim();
  return base.length > 0 ? base : 'Imported highlights';
}
