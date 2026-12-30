// Generates the PWA PNG icons (no dependencies): dark parchment background
// and a wax seal with a four-pointed star. Run by `npm run icons`.

import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(here, '..', 'public', 'icons');
mkdirSync(outDir, { recursive: true });

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
const mix = (a, b, t) => a + (b - a) * t;
const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const mixRgb = (a, b, t) => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)];
const smooth = (edge0, edge1, x) => {
  const t = clamp((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
};

function renderIcon(size) {
  const buf = Buffer.alloc(size * size * 4);
  const S = size;
  const cx = 0.5 * S;
  const cy = 0.52 * S;
  const R = 0.335 * S;
  const bgTop = hex('#3a2414');
  const bgBottom = hex('#150d08');
  const waxHi = hex('#c23132');
  const waxMid = hex('#8f1a1d');
  const waxLo = hex('#520b0f');
  const cream = hex('#f6e0b8');
  const gold = hex('#d3a250');

  // deterministic pseudo-random hash for the grain
  const rand = (x, y) => {
    const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
    return n - Math.floor(n);
  };

  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const nx = x / S;
      const ny = y / S;
      // background: warm radial gradient + vignette + grain
      const dxb = nx - 0.5;
      const dyb = ny - 0.32;
      const db = Math.sqrt(dxb * dxb + dyb * dyb);
      let col = mixRgb(bgTop, bgBottom, clamp(db / 0.72));
      const vign = clamp(1 - Math.sqrt((nx - 0.5) ** 2 + (ny - 0.5) ** 2) * 1.25);
      col = col.map((v) => v * (0.72 + 0.28 * vign));
      const grain = (rand(x, y) - 0.5) * 10;
      col = col.map((v) => v + grain);

      // drop shadow of the seal
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.sqrt(dx * dx + dy * dy);
      const ang = Math.atan2(dy, dx);
      const shadowR = R * (1 + 0.03 * Math.sin(ang * 5 + 0.6) + 0.022 * Math.sin(ang * 8 + 2.2));
      const shadow = 1 - smooth(shadowR, shadowR + 0.022 * S, Math.sqrt((x - cx - 0.012 * S) ** 2 + (y - cy - 0.022 * S) ** 2));
      col = col.map((v) => v * (1 - 0.55 * shadow));

      // wax seal (irregular edge)
      const edge = R * (1 + 0.035 * Math.sin(ang * 5 + 0.6) + 0.024 * Math.sin(ang * 8 + 2.2) + 0.012 * Math.sin(ang * 13 + 1.1));
      const blob = 1 - smooth(edge - 1.2, edge + 1.2, dist);
      if (blob > 0) {
        const lightT = clamp(0.5 - (dx * 0.55 + dy * 0.75) / (R * 1.5));
        let wax = mixRgb(waxLo, waxHi, lightT * 0.92);
        // specular highlight at the top left
        const hl = Math.exp(-(((x - (cx - 0.12 * S)) ** 2 + (y - (cy - 0.13 * S)) ** 2) / (2 * (0.06 * S) ** 2)));
        wax = mixRgb(wax, [255, 190, 160], hl * 0.5);
        // raised ring
        const ringR = R * 0.79;
        const ringBand = Math.exp(-((dist - ringR) ** 2) / (2 * (0.018 * S) ** 2));
        wax = mixRgb(wax, hex('#d0504a'), ringBand * 0.55);
        // recessed centre medallion
        const coreR = R * 0.63;
        const core = 1 - smooth(coreR - 1.2, coreR + 1.2, dist);
        wax = mixRgb(wax, hex('#5c0d11'), core * 0.72);
        // four-pointed star in the centre
        const ax = Math.abs(dx) / S;
        const ay = Math.abs(dy) / S;
        const starK = 0.135;
        const starR = Math.pow(ax, 0.55) + Math.pow(ay, 0.55);
        const starEdge = Math.pow(starK * 0.62, 0.55);
        const star = 1 - smooth(starEdge - 0.004, starEdge + 0.004, starR);
        const starGlow = 1 - smooth(starEdge, starEdge + 0.03, starR);
        wax = mixRgb(wax, gold, starGlow * 0.25);
        wax = mixRgb(wax, cream, star);
        col = mixRgb(col, wax, blob);
      }

      const i = (y * S + x) * 4;
      buf[i] = Math.round(clamp(col[0], 0, 255));
      buf[i + 1] = Math.round(clamp(col[1], 0, 255));
      buf[i + 2] = Math.round(clamp(col[2], 0, 255));
      buf[i + 3] = 255;
    }
  }
  return encodePng(S, S, buf);
}

const targets = [
  ['icon-192.png', 192],
  ['icon-512.png', 512],
  ['apple-touch-icon.png', 180],
];

for (const [name, size] of targets) {
  const png = renderIcon(size);
  writeFileSync(resolve(outDir, name), png);
  console.log(`icon ${name} (${size}×${size}, ${png.length} bytes)`);
}
