/**
 * Scroll-mode reading flow.
 *
 * In scroll mode a chapter is one tall, natively scrolling document — no
 * pagination, no translate. Position is still stored as (chapter, fraction of
 * the chapter's text), the same unit the paginated reader uses, so a book
 * keeps its place when the reader switches layouts, font sizes or devices.
 *
 * The mapping runs through character offsets, not scroll pixels: a fraction of
 * the scroll height moves as images load and fonts arrive, but the first
 * visible *character* does not.
 */

import { locateOffset, textLength } from './pagination';

/** Where on the first visible line the caret probe reads: centred, just inside. */
const PROBE_INSET_PX = 6;
/** Gap kept between the top of the viewport and the line scrolled to. */
const SCROLL_LAND_PAD_PX = 8;

/**
 * Fraction of the chapter's text that sits above the top of the viewport.
 *
 * Probes the first visible character with the browser's caret resolver, which
 * works at any depth of the document; falls back to the raw scroll proportion
 * when the probe hits whitespace only (a tall image at the top of the screen,
 * say), which is close enough for a position.
 */
export function textFractionAtScroll(doc: Document): number {
  const total = textLength(doc);
  if (total === 0) return 0;
  const view = doc.defaultView;
  const root = doc.documentElement;
  if (!view || !root) return 0;

  const offset = textOffsetAtScrollTop(doc);
  if (offset !== null) {
    return Math.min(1, Math.max(0, offset / total));
  }
  const max = Math.max(1, root.scrollHeight - view.innerHeight);
  return Math.min(1, Math.max(0, view.scrollY / max));
}

/**
 * Character offset of the first visible text, or null when the top of the
 * viewport holds no text.
 */
function textOffsetAtScrollTop(doc: Document): number | null {
  const view = doc.defaultView;
  if (!view) return null;
  const x = Math.max(PROBE_INSET_PX, Math.round(doc.documentElement.clientWidth / 2));
  const content = doc.getElementById('book-content');
  for (let y = PROBE_INSET_PX; y < view.innerHeight / 2; y += PROBE_INSET_PX * 4) {
    const local = caretOffset(doc, x, y);
    if (local === null) continue;
    if (content && !content.contains(local.node)) continue;
    return globalOffset(doc, local.node, local.offset);
  }
  return null;
}

/** The browser's caret resolver, across the two APIs the engines ship. */
function caretOffset(doc: Document, x: number, y: number): { node: Text; offset: number } | null {
  const hit = (doc as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null })
    .caretRangeFromPoint?.(x, y);
  if (hit && hit.startContainer.nodeType === Node.TEXT_NODE) {
    return { node: hit.startContainer as Text, offset: hit.startOffset };
  }
  const pos = (
    doc as Document & {
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    }
  ).caretPositionFromPoint?.(x, y);
  if (pos && pos.offsetNode.nodeType === Node.TEXT_NODE) {
    return { node: pos.offsetNode as Text, offset: pos.offset };
  }
  return null;
}

/** Document-wide character offset of a position inside a text node. */
export function globalOffset(doc: Document, node: Text, offset: number): number {
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  let seen = 0;
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    if (current === node) {
      return seen + offset;
    }
    seen += current.nodeValue?.length ?? 0;
  }
  return seen;
}

/**
 * Scrolls the document to the point carrying a fraction of its text.
 *
 * Resolves the fraction to a character, then to that character's line — the
 * same resolution the paginated reader uses, so both layouts land on the same
 * words for the same stored position.
 */
export function scrollToFraction(doc: Document, fraction: number): void {
  const view = doc.defaultView;
  if (!view || !doc.body) return;
  const total = textLength(doc);
  const clamped = Math.min(1, Math.max(0, fraction));

  if (clamped <= 0) {
    view.scrollTo(0, 0);
    return;
  }
  if (clamped >= 1) {
    view.scrollTo(0, doc.documentElement.scrollHeight);
    return;
  }

  const target = locateOffset(doc, Math.round(clamped * (total - 1)));
  if (!target) {
    view.scrollTo(0, 0);
    return;
  }
  const range = doc.createRange();
  const length = target.node.nodeValue?.length ?? 0;
  range.setStart(target.node, target.local);
  range.setEnd(target.node, Math.min(length, target.local + 1));
  const rects = range.getClientRects();
  if (rects.length === 0) {
    view.scrollTo(0, 0);
    return;
  }
  // Document coordinates: a rect is viewport-relative, scroll compounds it.
  const top = rects[0].top + view.scrollY - SCROLL_LAND_PAD_PX;
  view.scrollTo(0, Math.max(0, top));
}
