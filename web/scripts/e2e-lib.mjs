// Small helpers for the E2E test (no dependencies other than playwright-core).

import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

export function assertEq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${label || 'equality'} : expected ${e}, got ${a}`);
}

/** Runs a step, logs it and records the result. Stops at the first error. */
export function createRunner() {
  const results = [];
  return {
    results,
    async step(name, fn) {
      const t0 = Date.now();
      try {
        const detail = await fn();
        results.push({ name, ok: true, ms: Date.now() - t0, detail: detail ?? null });
        console.log(`  OK  ${name}${detail ? ` — ${detail}` : ''}`);
        return detail;
      } catch (err) {
        results.push({ name, ok: false, ms: Date.now() - t0, error: String(err?.stack || err) });
        console.log(`  FAIL  ${name} — ${err?.message || err}`);
        throw err;
      }
    },
  };
}

// ------------------------------------------------------------------ test PNG image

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

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

/** Creates a 2400×1600 PNG (larger than 2048 px to prove compression works). */
export function writeTestPhoto(path, width = 2400, height = 1600) {
  mkdirSync(dirname(path), { recursive: true });
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const u = x / width;
      const v = y / height;
      rgba[i] = Math.round(60 + 170 * u * (0.5 + 0.5 * Math.sin(v * 9)));
      rgba[i + 1] = Math.round(40 + 130 * v + 50 * Math.cos(u * 7));
      rgba[i + 2] = Math.round(90 + 120 * (1 - u) * (0.4 + 0.6 * v));
      rgba[i + 3] = 255;
    }
  }
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  writeFileSync(path, png);
  return png.length;
}

// ------------------------------------------------------------------ ZIP reading (stored)

/** Lists the entries of a ZIP produced by the mock (stored method). */
export function listZipEntries(buf) {
  const names = [];
  let offset = 0;
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const flags = buf.readUInt16LE(offset + 6);
    const method = buf.readUInt16LE(offset + 8);
    const size = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString(flags & 0x0800 ? 'utf8' : 'latin1');
    names.push({ name, method, size });
    offset += 30 + nameLen + extraLen + size;
  }
  return names;
}

// ------------------------------------------------------------------ expected dates

export function expectedEntryDate(iso, tz) {
  const d = new Date(iso);
  const date = new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: 'numeric', month: 'long', year: 'numeric' }).format(d);
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
  return `${date} at ${time}`;
}

/** Horizontal overflow + tap targets that are too small check. */
export async function layoutAudit(page) {
  return await page.evaluate(() => {
    const doc = document.documentElement;
    const overflow = doc.scrollWidth - window.innerWidth;
    const small = [];
    const seen = new Set();
    const nodes = document.querySelectorAll('button, a[href], input, select, textarea, summary, [role="tab"], audio[controls]');
    for (const node of nodes) {
      const el = node;
      if (el.closest('[hidden]')) continue;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      // Links embedded in a paragraph of text are not standalone tap targets.
      if (el.tagName === 'A' && style.display === 'inline' && el.closest('p, figcaption, .card__text, .reminders')) continue;
      // Checkboxes: the actual target is the <label> wrapping them (min-height 44px).
      if (el.tagName === 'INPUT' && el.type === 'checkbox') continue;
      const label = (el.getAttribute('aria-label') || el.getAttribute('data-testid') || el.textContent || el.tagName)
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, 40);
      const key = `${el.tagName}:${label}:${Math.round(rect.width)}x${Math.round(rect.height)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (rect.height < 43.5 || rect.width < 43.5) {
        small.push(`${el.tagName} "${label}" ${Math.round(rect.width)}×${Math.round(rect.height)}`);
      }
    }
    return { overflow, innerWidth: window.innerWidth, scrollWidth: doc.scrollWidth, small };
  });
}
