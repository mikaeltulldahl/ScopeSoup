// The app's icon, drawn here so no image file is kept: the board's mark (a lamp, src: web/index.html's favicon) on a dark
// rounded square, as SVG and as PNG at the sizes an installable web app needs (192 and 512 pixels).

import { crc32, deflateSync } from "node:zlib";

const BACKGROUND: [number, number, number] = [0x1f, 0x26, 0x2e];
const STEM: [number, number, number] = [0xc2, 0x57, 0x1a];
const LIGHT: [number, number, number] = [0xe8, 0xa3, 0x3d];

/** The mark on a 16-unit square: the stem from (6,15)-(10,15) up to (7,6)-(9,6), the light a circle at (8,4) of radius 2.5. */
export const ICON_SVG = [
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">`,
  `<rect width="16" height="16" rx="3.2" fill="#1f262e"/>`,
  `<g transform="translate(2.4 1.6) scale(0.7)"><path d="M6 15h4l-1-9H7z" fill="#c2571a"/><circle cx="8" cy="4" r="2.5" fill="#e8a33d"/></g>`,
  `</svg>`,
].join("");

/** What colour the point (x, y) on the 16-unit square is, or null outside the rounded square. */
function colourAt(x: number, y: number): [number, number, number] | null {
  const r = 3.2;
  const cx = Math.min(Math.max(x, r), 16 - r);
  const cy = Math.min(Math.max(y, r), 16 - r);
  if ((x - cx) ** 2 + (y - cy) ** 2 > r * r) return null;
  // Into the mark's own units.
  const u = (x - 2.4) / 0.7;
  const v = (y - 1.6) / 0.7;
  if ((u - 8) ** 2 + (v - 4) ** 2 <= 2.5 * 2.5) return LIGHT;
  if (v >= 6 && v <= 15) {
    const half = 1 + (v - 6) / 9;
    if (Math.abs(u - 8) <= half) return STEM;
  }
  return BACKGROUND;
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** The icon's pixels, `size` × `size`, top row first, 4 bytes a pixel (red, green, blue, alpha), smoothed with 4 × 4 samples a pixel. */
export function iconRgba(size: number): Buffer {
  const samples = 4;
  const pixels = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let red = 0, green = 0, blue = 0, alpha = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const colour = colourAt(((px + (sx + 0.5) / samples) / size) * 16, ((py + (sy + 0.5) / samples) / size) * 16);
          if (!colour) continue;
          red += colour[0];
          green += colour[1];
          blue += colour[2];
          alpha += 1;
        }
      }
      const at = (py * size + px) * 4;
      if (alpha > 0) {
        pixels[at] = Math.round(red / alpha);
        pixels[at + 1] = Math.round(green / alpha);
        pixels[at + 2] = Math.round(blue / alpha);
      }
      pixels[at + 3] = Math.round((alpha / (samples * samples)) * 255);
    }
  }
  return pixels;
}

/** The icon as a PNG of `size` × `size` pixels. */
export function iconPng(size: number): Buffer {
  const pixels = iconRgba(size);
  const rows = Buffer.alloc((size * 4 + 1) * size);
  for (let py = 0; py < size; py++) pixels.copy(rows, py * (size * 4 + 1) + 1, py * size * 4, (py + 1) * size * 4);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bits per channel
  header[9] = 6; // RGBA
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}
