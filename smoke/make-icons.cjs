/* Generates the PWA icon set into public/ — run once with `node smoke/make-icons.cjs`.
 *
 * No image tooling is assumed: the PNGs are encoded by hand (zlib + CRC32) and
 * the artwork is drawn per pixel from signed-distance functions with 3x
 * supersampling for smooth edges. The glyph is the same open book as the
 * favicon in index.html: a rounded page block with a spine down the middle.
 *
 * Outputs (see public/manifest.webmanifest):
 *   icon-192.png / icon-512.png            "any" purpose, rounded-square tile
 *   icon-maskable-192.png / icon-maskable-512.png  full-bleed, glyph in the
 *                                          safe zone the OS can crop to
 *   apple-touch-icon.png (180)             iOS home screen, opaque
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT = path.join(__dirname, '..', 'public');

/* ---------------------------------------------------------------- PNG ---- */

let CRC_TABLE;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c;
    }
  }
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buf[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

/** Encodes an RGBA8 buffer (width*height*4 bytes) as a PNG. */
function encodePng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  // One filter byte (0 = None) per scanline.
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ------------------------------------------------------------- drawing ---- */

const BG = [0xa8, 0x45, 0x1f]; // --accent, the bookbinder's thread rust
const FG = [0xfa, 0xf7, 0xf2]; // rag paper, the page colour

/**
 * Signed distance to a rounded box centred at (cx, cy) with half extents
 * (hx, hy) and corner radius r; negative inside.
 */
function sdRoundBox(px, py, cx, cy, hx, hy, r) {
  const qx = Math.abs(px - cx) - (hx - r);
  const qy = Math.abs(py - cy) - (hy - r);
  const ax = Math.max(qx, 0);
  const ay = Math.max(qy, 0);
  return Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - r;
}

/**
 * Renders one icon. Geometry, in canvas fractions (0..1):
 *  - tile: rounded square covering the canvas (margin 2%, radius 21%) unless
 *    fullBleed, in which case it covers everything (maskable/iOS crop it).
 *  - glyph: open-book outline + spine, sized by glyphScale (1 = the "any"
 *    sizing; maskable icons shrink it into the centre safe zone).
 */
function renderIcon({ size, fullBleed = false, glyphScale = 1 }) {
  const rgba = Buffer.alloc(size * size * 4);
  const SS = 3; // 3x3 supersamples per pixel
  const half = 1 / SS;

  const margin = fullBleed ? 0 : 0.02 * size;
  const tileRadius = 0.21 * size;
  const tileHx = size / 2 - margin;
  const tileHy = size / 2 - margin;

  // Book outline: a rounded box stroked, not filled.
  const bookHx = 0.235 * size * glyphScale;
  const bookHy = 0.165 * size * glyphScale;
  const bookRadius = 0.02 * size * glyphScale;
  const stroke = 0.052 * size * glyphScale; // outline weight

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let tileCov = 0;
      let glyphCov = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = x + (sx + 0.5) * half;
          const py = y + (sy + 0.5) * half;
          // Tile (the accent background).
          const dTile = sdRoundBox(px, py, size / 2, size / 2, tileHx, tileHy, tileRadius);
          if (dTile <= 0) tileCov++;
          // Book outline: between the outer box and the box inset by the stroke.
          const dOuter = sdRoundBox(px, py, size / 2, size / 2, bookHx, bookHy, bookRadius);
          const dInner = sdRoundBox(px, py, size / 2, size / 2, bookHx - stroke, bookHy - stroke, Math.max(bookRadius - stroke, 0));
          const inOutline = dOuter <= 0 && dInner >= 0;
          // Spine: a vertical bar between the outline's top and bottom rails.
          const inSpine =
            Math.abs(px - size / 2) <= stroke / 2 &&
            Math.abs(py - size / 2) <= bookHy - (stroke * 3) / 2;
          if (inOutline || inSpine) glyphCov++;
        }
      }
      tileCov /= SS * SS;
      glyphCov /= SS * SS;

      // Paint the tile, then the glyph over it.
      const aFg = glyphCov;
      const aBg = tileCov * (1 - aFg);
      const alpha = aFg + aBg;
      const offset = (y * size + x) * 4;
      if (alpha <= 0) continue; // transparent corner
      for (let c = 0; c < 3; c++) {
        rgba[offset + c] = Math.round((FG[c] * aFg + BG[c] * aBg) / alpha);
      }
      rgba[offset + 3] = Math.round(alpha * 255);
    }
  }
  return encodePng(size, size, rgba);
}

fs.mkdirSync(OUT, { recursive: true });
const icons = {
  'icon-192.png': renderIcon({ size: 192 }),
  'icon-512.png': renderIcon({ size: 512 }),
  // Maskable: full-bleed background, glyph inside the safe zone (the OS may
  // crop the tile to a circle, so the book shrinks to ~70%).
  'icon-maskable-192.png': renderIcon({ size: 192, fullBleed: true, glyphScale: 0.7 }),
  'icon-maskable-512.png': renderIcon({ size: 512, fullBleed: true, glyphScale: 0.7 }),
  // iOS ignores the manifest icons and wants this exact name/size.
  'apple-touch-icon.png': renderIcon({ size: 180, fullBleed: true }),
};
for (const [name, png] of Object.entries(icons)) {
  fs.writeFileSync(path.join(OUT, name), png);
  console.log(`wrote public/${name} (${png.length} bytes)`);
}
