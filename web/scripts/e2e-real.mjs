// End-to-end integration test against the REAL Go backend (capsule.exe):
// collection served by `capsule.exe` (PocketBase + API + embedded front), then
// archive served by `capsule.exe serve-archive <downloaded zip>`.
//
// The harness starts and stops both processes itself, uses a temporary DATA_DIR
// deleted at the end, and drives headless Edge through playwright-core
// (mobile 390×844 @2x, like the mock harness `e2e.mjs`).
//
// Usage: `npm run test:e2e:real` (requires capsule.exe at the repository root,
// ffmpeg/ffprobe in PATH and Edge installed).

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { chromium } from 'playwright-core';
import {
  assert,
  assertEq,
  createRunner,
  expectedEntryDate,
  layoutAudit,
  writeTestPhoto,
} from './e2e-lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(HERE, '..');
const ROOT = resolve(WEB, '..');
const ART = join(WEB, 'test-artifacts');
const SHOTS = join(ART, 'screens-real');
const ZIP_PATH = join(ART, 'capsule-december-2027-real.zip');
const BIN = process.env.CAPSULE_BIN || join(ROOT, 'capsule.exe');
const BACKUP_PASSWORD = 'e2e-test-password-do-not-log';

// Leaves enough time to run the whole collection flow (~80 s including
// screenshots, photos with/without caption, audio and the sealing animation)
// AND verify the sealed archive before the deadline (~20 s margin).
// Can be overridden via E2E_OPEN_DELAY_MS.
const OPEN_DELAY_MS = Number(process.env.E2E_OPEN_DELAY_MS || 120000);
const openAtDate = new Date(Math.ceil((Date.now() + OPEN_DELAY_MS) / 1000) * 1000);
const OPEN_AT = `${openAtDate.toISOString().slice(0, 19)}Z`;
const OPENING_AT_MS = openAtDate.getTime();

const MARKERS = [
  'attic of the house',
  'Hand-retouched',
  'morning light',
  'secret of the butterflies',
  'lots of cinnamon',
];
const PARTNER_MARKERS = ['secret of the butterflies', 'lots of cinnamon'];

const { step, results } = createRunner();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let browser = null;
let ctxA = null;
let ctxB = null;
let pageA = null;
let pageB = null;
let pageC = null;
let ctxC = null;
let reqC = [];
let originBefore = null;
let reqCountSealed = 0;
let collect = null; // { child, port, base, logs, url, token }
let archive = null; // { child, port, base, logs, url, token }
let token = '';
let base = '';
let archivePort = 0;
let archiveBase = '';
let openToken = '';
let openUrl = '';
let downloadUrl = '';
let logSha = '';
let sealedAt = '';
let zipInfo = null;
let archiveData = null;
let archiveDataEntries = null;
let recoveryA = '';
let archiveTempBefore = new Set();

const screenshots = [];
const consoleErrors = [];
const artifactSummary = {};

function listTempDirs(prefix) {
  try {
    return readdirSync(tmpdir()).filter((n) => n.startsWith(prefix));
  } catch {
    return [];
  }
}

// ------------------------------------------------------------------ process logs

function makeLogs(child) {
  const decOut = new StringDecoder('utf8');
  const decErr = new StringDecoder('utf8');
  const logs = { text: '', err: '', child, exited: false, exitCode: null };
  child.once('exit', (code) => {
    logs.exited = true;
    logs.exitCode = code;
  });
  child.stdout.on('data', (chunk) => {
    logs.text += decOut.write(chunk);
  });
  child.stderr.on('data', (chunk) => {
    logs.err += decErr.write(chunk);
  });
  return logs;
}

function logLines(text) {
  return text
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean);
}

async function waitForLog(logs, regex, { from = 0, timeout = 20000 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const m = regex.exec(logs.text.slice(from));
    if (m) return m;
    if (Date.now() > deadline) {
      throw new Error(
        `expected log not found (${regex}) after ${timeout} ms.\n--- stdout ---\n${logs.text.slice(from)}\n--- stderr ---\n${logs.err}`,
      );
    }
    await sleep(50);
  }
}

async function waitHealth(urlBase, timeout = 20000) {
  const deadline = Date.now() + timeout;
  let lastErr = 'no response';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${urlBase}/healthz`);
      if (res.ok) {
        const body = await res.json();
        if (body && body.status === 'ok') return;
      }
      lastErr = `HTTP ${res.status}`;
    } catch (err) {
      lastErr = err?.message || String(err);
    }
    await sleep(150);
  }
  throw new Error(`/healthz unavailable at ${urlBase} after ${timeout} ms (${lastErr})`);
}

function freePort() {
  return new Promise((resolvePromise, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolvePromise(port));
    });
  });
}

async function stopChild(logs) {
  if (!logs || !logs.child) return true;
  if (logs.exited) return true;
  const child = logs.child;
  const exited = new Promise((r) => child.once('exit', () => r(true)));
  try {
    child.kill();
  } catch {
    /* ignore */
  }
  const ok = await Promise.race([exited, sleep(2500).then(() => false)]);
  if (!ok && !logs.exited) {
    try {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      /* ignore */
    }
    await Promise.race([exited, sleep(2000)]);
  }
  return logs.exited;
}

// ------------------------------------------------------------------ screenshots

async function shot(page, name, opts = {}) {
  const type = opts.type || 'png';
  const ext = type === 'jpeg' ? 'jpg' : 'png';
  if (!opts.instant) await page.waitForTimeout(opts.settle ?? 420);
  const path = join(SHOTS, `${name}.${ext}`);
  await page.screenshot({
    path,
    fullPage: opts.fullPage !== false,
    type,
    ...(type === 'jpeg' ? { quality: 90 } : {}),
  });
  screenshots.push(`${name}.${ext}`);
  return path;
}

async function waitToastGone(page, timeout = 7000) {
  await page
    .waitForFunction(
      () => {
        const r = document.getElementById('toast-region');
        return !r || r.children.length === 0;
      },
      null,
      { timeout },
    )
    .catch(() => {});
}

// ------------------------------------------------------------------ real ZIP (deflate)

/** Reads a real ZIP through its central directory (stored and deflate methods). */
function readZip(buf) {
  let eocd = -1;
  const min = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert(eocd >= 0, 'ZIP: end of central directory (EOCD) not found');
  const total = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const map = new Map();
  let p = cdOffset;
  for (let i = 0; i < total; i++) {
    assertEq(buf.readUInt32LE(p), 0x02014b50, 'ZIP: central directory signature');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString(flags & 0x0800 ? 'utf8' : 'latin1');
    assertEq(buf.readUInt32LE(localOffset), 0x04034b50, `ZIP: local header for ${name}`);
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + compSize);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = inflateRawSync(raw);
    else throw new Error(`ZIP: unsupported compression method (${method}) for ${name}`);
    assertEq(data.length, size, `ZIP: decompressed size of ${name}`);
    map.set(name, { name, method, flags, size, data });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { map, names: [...map.keys()] };
}

// ------------------------------------------------------------------ redaction variants

/**
 * Inspects every redacted card on the page: either the collection timeline
 * (`entry-card[data-redacted=true]` > `[data-testid=redacted-content]`) or the
 * sealed archive before opening (`archive-redacted-card` > `.entry__redacted`).
 */
async function inspectRedactedCards(page, { archive = false } = {}) {
  return await page.evaluate((isArchive) => {
    const cardSel = isArchive
      ? '[data-testid=archive-redacted-card]'
      : '[data-testid=entry-card][data-redacted="true"]';
    const bodySel = isArchive ? '.entry__redacted' : '[data-testid=redacted-content]';
    const shapeSel = {
      text: '.redacted-text__lines',
      photo: '.redacted-photo__frame',
      audio: '.redacted-audio__wave',
    };
    const labelSel = {
      text: '.redacted-text__label',
      photo: '.redacted-photo__label',
      audio: '.redacted-audio__label',
    };
    const mediaSel = 'img, audio, video, source, iframe, object, embed, canvas, picture, [src], [href]';
    return [...document.querySelectorAll(cardSel)].map((card) => {
      const kind = card.dataset.kind || '';
      const body = card.querySelector(bodySel);
      const root = body ? body.querySelector('.redacted') : null;
      const shapeEl = root && shapeSel[kind] ? root.querySelector(shapeSel[kind]) : null;
      const labelEl = root && labelSel[kind] ? root.querySelector(labelSel[kind]) : null;
      const noteEl = body ? body.querySelector('.redacted-note') : null;
      return {
        kind,
        hasBody: !!body,
        hasRoot: !!root,
        rootClass: root ? root.className : '',
        ariaHidden: root ? root.getAttribute('aria-hidden') : null,
        shapes: {
          text: !!(root && root.querySelector(shapeSel.text)),
          photo: !!(root && root.querySelector(shapeSel.photo)),
          audio: !!(root && root.querySelector(shapeSel.audio)),
        },
        legacyBars: card.querySelectorAll('.redacted-bars, .redacted-bar').length,
        label: labelEl ? labelEl.textContent.trim() : '',
        note: noteEl ? noteEl.textContent.trim() : '',
        mediaInShape: shapeEl ? shapeEl.querySelectorAll(mediaSel).length : -1,
        variantText: root ? root.textContent || '' : '',
        audioBars: root ? root.querySelectorAll('.redacted-audio__bar').length : 0,
        audioStrike: !!(root && root.querySelector('.redacted-audio__strike')),
        audioBadgeSvg: !!(root && root.querySelector('.redacted-audio__badge svg')),
        textWords: root ? root.querySelectorAll('.redacted-text__word').length : 0,
        photoSeal: !!(root && root.querySelector('.redacted-photo__seal')),
        photoSealSvg: !!(root && root.querySelector('.redacted-photo__seal svg')),
        photoTape: !!(root && root.querySelector('.redacted-photo__tape')),
      };
    });
  }, archive);
}

/** Checks the shared decorative redaction structure for a list of cards in order. */
function assertRedactedVariantCards(cards, expectedKinds, expectedNote, label) {
  const expectedLabels = { text: 'Sealed text', photo: 'Sealed photo', audio: 'Sealed audio' };
  assertEq(cards.length, expectedKinds.length, `${label}: number of redacted cards`);
  assertEq(cards.map((c) => c.kind), expectedKinds, `${label}: chronological kinds of redacted cards`);
  cards.forEach((card, index) => {
    const kind = expectedKinds[index];
    const where = `${label} card ${index} (${kind})`;
    assert(card.hasBody, `${where}: redacted body present`);
    assert(card.hasRoot, `${where}: .redacted root present`);
    assert(
      card.rootClass.split(/\s+/).includes('redacted') && card.rootClass.split(/\s+/).includes(`redacted--${kind}`),
      `${where}: variant class redacted--${kind} expected (got "${card.rootClass}")`,
    );
    assertEq(card.ariaHidden, 'true', `${where}: aria-hidden="true" on the decorative variant`);
    for (const shape of ['text', 'photo', 'audio']) {
      assertEq(card.shapes[shape], shape === kind, `${where}: ${shape} shape presence`);
    }
    assertEq(card.legacyBars, 0, `${where}: no legacy .redacted-bars/.redacted-bar`);
    assertEq(card.label, expectedLabels[kind], `${where}: variant label`);
    assert(
      card.note.includes(expectedNote),
      `${where}: note must contain "${expectedNote}" (got "${card.note}")`,
    );
    assertEq(card.mediaInShape, 0, `${where}: no media-like node inside the decorative shape`);
    assert(!/\d/.test(card.variantText), `${where}: no digit in the decorative variant text ("${card.variantText}")`);
    if (kind === 'audio') {
      assert(card.audioBars >= 12, `${where}: at least 12 .redacted-audio__bar (got ${card.audioBars})`);
      assert(card.audioStrike, `${where}: .redacted-audio__strike present`);
      assert(card.audioBadgeSvg, `${where}: inline SVG mic in .redacted-audio__badge`);
    } else if (kind === 'text') {
      assert(card.textWords >= 8, `${where}: at least 8 .redacted-text__word (got ${card.textWords})`);
    } else {
      assert(card.photoSeal, `${where}: .redacted-photo__seal present`);
      assert(card.photoSealSvg, `${where}: inline SVG lock in .redacted-photo__seal`);
      assert(card.photoTape, `${where}: .redacted-photo__tape present`);
    }
  });
}

// ------------------------------------------------------------------ browser

async function newContext(browser, opts = {}) {
  const context = await browser.newContext({
    viewport: opts.viewport || { width: 390, height: 844 },
    deviceScaleFactor: opts.dsf ?? 2,
    isMobile: opts.desktop ? false : true,
    hasTouch: opts.desktop ? false : true,
    locale: 'en-GB',
    timezoneId: opts.timezoneId || 'Europe/Paris',
    reducedMotion: opts.reducedMotion || 'no-preference',
    acceptDownloads: true,
  });
  await context.grantPermissions(['microphone', 'clipboard-read', 'clipboard-write']);
  return context;
}

function watchPage(tag, page) {
  page.on('pageerror', (err) => consoleErrors.push(`${tag}: ${err.message}`));
}

// ------------------------------------------------------------------ collection flow

async function fillRegister(page, name, expectedTz) {
  await page.waitForSelector('[data-testid=screen-register]', { timeout: 15000 });
  await page.click('[data-testid=register-submit]');
  await page.waitForSelector('[data-testid=register-error]:not([hidden])');
  const err = (await page.textContent('[data-testid=register-error]')) || '';
  assert(/first name/i.test(err), `unexpected registration error message: ${err}`);
  const tz = (await page.textContent('[data-testid=tz-label]')) || '';
  assert(tz.includes(expectedTz), `detected time zone "${tz}", expected ${expectedTz}`);
  await page.fill('[data-testid=register-name]', name);
  await page.click('[data-testid=register-submit]');
  await page.waitForSelector('[data-testid=screen-recovery]', { timeout: 10000 });
  const url = ((await page.textContent('[data-testid=recovery-url]')) || '').trim();
  assert(url.startsWith(`${base}/recover/`), `unexpected recovery URL: ${url}`);
  assert(/^[A-Za-z0-9_-]{40,}$/.test(url.slice(url.lastIndexOf('/') + 1)), `unexpected recovery token: ${url}`);
  assert(await page.isDisabled('[data-testid=recovery-continue]'), 'Continue must be disabled before the box is ticked');
  return { url, tz };
}

async function leaveRecovery(page) {
  await page.check('[data-testid=recovery-check]');
  assert(!(await page.isDisabled('[data-testid=recovery-continue]')), 'Continue must be enabled after the box is ticked');
  await page.click('[data-testid=recovery-continue]');
  await page.waitForSelector('[data-testid=screen-collecte]', { timeout: 10000 });
  await page.waitForSelector('[data-testid=timeline-empty], [data-testid=entry-card]', { timeout: 10000 });
}

async function openComposer(page) {
  if (await page.locator('#composer-body').isVisible()) return;
  await page.click('[data-testid=composer-toggle]');
  await page.waitForSelector('#composer-body', { state: 'visible' });
}

async function submitComposer(page) {
  await page.click('[data-testid=composer-submit]');
  await page.waitForSelector('#composer-body', { state: 'hidden', timeout: 30000 });
}

async function createText(page, text) {
  await openComposer(page);
  await page.fill('[data-testid=composer-textarea]', text);
  await submitComposer(page);
}

function cardWithText(page, needle) {
  return page.locator('[data-testid=entry-card]', { hasText: needle }).first();
}

async function waitEntryText(page, needle, timeout = 20000) {
  await page.locator('[data-testid=entry-text]', { hasText: needle }).first().waitFor({ state: 'visible', timeout });
}

async function focusPoll(page) {
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
}

/** IndexedDB drafts (or [] if the database does not exist yet) — without creating the database. */
async function idbDrafts(page) {
  return await page.evaluate(async () => {
    if (typeof indexedDB === 'undefined' || typeof indexedDB.databases !== 'function') return null;
    const dbs = await indexedDB.databases();
    if (!dbs.some((d) => d.name === 'temporal-capsule')) return [];
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('temporal-capsule');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    try {
      if (!db.objectStoreNames.contains('drafts')) return [];
      const tx = db.transaction('drafts', 'readonly');
      const req = tx.objectStore('drafts').getAll();
      const all = await new Promise((res, rej) => {
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(req.error);
      });
      return all.map((d) => ({ id: d.id, kind: d.kind, text: d.text ?? '', capsuleToken: d.capsuleToken }));
    } finally {
      db.close();
    }
  });
}

async function apiJson(context, path) {
  const res = await context.request.get(`${base}${path}`);
  assert(res.ok(), `GET ${path} → ${res.status()}`);
  return await res.json();
}

async function apiErrorInfo(res) {
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* ignore */
  }
  return { status: res.status(), body };
}

// ------------------------------------------------------------------ preparation

function prepare() {
  assert(existsSync(BIN), `binary not found: ${BIN} (rebuild with "go build -o capsule.exe .")`);
  rmSync(SHOTS, { recursive: true, force: true });
  mkdirSync(SHOTS, { recursive: true });
  rmSync(ZIP_PATH, { force: true });
  artifactSummary.binary = {
    path: BIN,
    bytes: statSync(BIN).size,
    mtime: statSync(BIN).mtime.toISOString(),
  };
  artifactSummary.openAt = OPEN_AT;
  artifactSummary.openDelayMs = OPEN_DELAY_MS;
}

async function startCollect() {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const dataDir = join(tmpdir(), `capsule-e2e-real-${Date.now().toString(36)}-${process.pid}`);
  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });
  artifactSummary.dataDir = dataDir;

  const env = {
    ...process.env,
    DATA_DIR: dataDir,
    PORT: String(port),
    PUBLIC_URL: baseUrl,
    OPENING_PUBLIC_URL: archiveBase,
    OPEN_AT,
    BACKUP_PASSWORD,
  };
  delete env.ARCHIVE_PATH;

  const child = spawn(BIN, [], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logs = makeLogs(child);
  const m = await waitForLog(logs, /Capsule ready: (http:\/\/\S+\/c\/([A-Za-z0-9_-]+)\/)/, { timeout: 25000 });
  const url = m[1];
  const capsuleToken = m[2];
  assertEq(url, `${baseUrl}/c/${capsuleToken}/`, 'capsule URL in the real logs');
  await waitHealth(baseUrl);
  const listen = /HTTP listening on :(\d+) \(data: (.*), opening: (.*)\)/.exec(logs.text);
  assert(listen, `listen line missing from the logs:\n${logs.text}`);
  assertEq(listen[1], String(port), 'port in the listen line');
  assertEq(listen[3], OPEN_AT, 'OPEN_AT in the listen line');
  return { child, port, base: baseUrl, dataDir, logs, url, token: capsuleToken };
}

async function startArchive(zipPath, port) {
  const baseUrl = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    PORT: String(port),
    PUBLIC_URL: baseUrl,
    OPEN_AT,
  };
  delete env.ARCHIVE_PATH;
  delete env.DATA_DIR;
  delete env.BACKUP_PASSWORD;
  delete env.OPENING_PUBLIC_URL;

  const child = spawn(BIN, ['serve-archive', zipPath], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logs = makeLogs(child);
  const m = await waitForLog(logs, /Archive served: (http:\/\/\S+)/, { timeout: 15000 });
  await waitHealth(baseUrl, 15000);
  return { child, port, base: baseUrl, logs, url: m[1] };
}

// ------------------------------------------------------------------ main test

async function main() {
  prepare();
  archiveTempBefore = new Set([...listTempDirs('capsule-archive-'), ...listTempDirs('capsule-e2e-real-')]);
  archivePort = await freePort();
  archiveBase = `http://127.0.0.1:${archivePort}`;

  const photoPath = join(ART, 'photo-test-real.png');
  const photoBytes = writeTestPhoto(photoPath, 2400, 1600);
  console.log(`Test photo: 2400×1600, ${photoBytes} bytes`);
  console.log(`Real OPEN_AT: ${OPEN_AT} (in ${Math.round((OPENING_AT_MS - Date.now()) / 1000)} s)`);

  collect = await startCollect();
  base = collect.base;
  token = collect.token;
  const capsuleUrl = collect.url;
  artifactSummary.collectPort = collect.port;
  artifactSummary.archivePort = archivePort;
  artifactSummary.capsuleUrl = capsuleUrl;
  console.log(`Real server: ${capsuleUrl} — logs:\n  ${logLines(collect.logs.text).join('\n  ')}`);

  browser = await chromium.launch({
    channel: 'msedge',
    headless: true,
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });

  ctxA = await newContext(browser, { timezoneId: 'Europe/Paris' });
  ctxB = await newContext(browser, { timezoneId: 'America/Mexico_City' });
  pageA = await ctxA.newPage();
  pageB = await ctxB.newPage();
  watchPage('A', pageA);
  watchPage('B', pageB);
  const reqA = [];
  pageA.on('request', (r) => reqA.push(r.url()));

  let recoveryB = '';

  await step('Registration profile 1 (Camille, France) + mandatory recovery link (real backend)', async () => {
    // Real unauthenticated state: strictly 4 fields, openAt = OPEN_AT.
    const rawState = await (await fetch(`${base}/api/capsule/${token}/state`)).json();
    assertEq(Object.keys(rawState).sort(), ['canRegister', 'openAt', 'profileCount', 'sealed'], 'unauthenticated state keys');
    assertEq(rawState.openAt, OPEN_AT, 'openAt returned by the real API');
    assertEq(rawState.profileCount, 0, 'initial profileCount');
    assertEq(rawState.canRegister, true, 'initial canRegister');
    assertEq(rawState.sealed, false, 'initial sealed');

    await pageA.goto(capsuleUrl);
    await pageA.waitForSelector('[data-testid=screen-register]');
    await shot(pageA, '01-register');
    const reg = await fillRegister(pageA, 'Camille', 'France');
    recoveryA = reg.url;
    await shot(pageA, '02-recovery');
    await leaveRecovery(pageA);
    await shot(pageA, '03-timeline-empty');
    const st = await apiJson(ctxA, `/api/capsule/${token}/state`);
    assertEq(st.profile.name, 'Camille', 'real profile created');
    assertEq(st.profile.timezone, 'Europe/Paris', 'real profile time zone');
    assertEq(st.partner, null, 'no partner yet');
    assertEq(st.ready, { me: false, partner: false, both: false }, 'initial ready flags');
    assertEq(st.openAt, OPEN_AT, 'authenticated openAt');
    const audit = await layoutAudit(pageA);
    return `time zone ${reg.tz}, API state compliant, overflow ${audit.overflow}px, small targets ${audit.small.length}`;
  });

  await step('Registration profile 2 (Mateo, Mexico) + 3rd visitor "capsule full" + recovery link (new session)', async () => {
    await pageB.goto(capsuleUrl);
    await pageB.waitForSelector('[data-testid=screen-register]');
    const places = (await pageB.textContent('.places-line')) || '';
    assert(/one place remains/i.test(places), `unexpected places text: ${places}`);
    const reg = await fillRegister(pageB, 'Mateo', 'Mexico');
    recoveryB = reg.url;
    await leaveRecovery(pageB);
    await shot(pageB, '04-timeline-mateo-empty');

    // 3rd visitor without session: "capsule full" screen + recovery link explanation.
    const ctxC = await newContext(browser, {});
    const pageCfull = await ctxC.newPage();
    watchPage('C-full', pageCfull);
    await pageCfull.goto(capsuleUrl);
    await pageCfull.waitForSelector('[data-testid=screen-full]', { timeout: 10000 });
    const fullText = (await pageCfull.textContent('[data-testid=screen-full]')) || '';
    assert(/recovery link/i.test(fullText), 'the capsule full screen must explain the recovery link');
    await shot(pageCfull, '05-capsule-complete');

    // Direct registration of a 3rd profile refused by the real backend.
    const intruder = await fetch(`${base}/api/capsule/${token}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Intruder', timezone: 'UTC' }),
    });
    assertEq(intruder.status, 409, 'registration of a 3rd profile refused');
    assertEq((await intruder.json()).error, 'capsule_full', 'capsule_full error code');

    // Camille's recovery link: finds her session again in a fresh browser.
    await pageCfull.goto(recoveryA);
    await pageCfull.waitForSelector('[data-testid=screen-collecte]', { timeout: 10000 });
    const hello = (await pageCfull.textContent('.collecte-hero__title')) || '';
    assert(hello.includes('Camille'), `the recovery link must reconnect Camille, saw: ${hello}`);
    const stC = await ctxC.request.get(`${base}/api/capsule/${token}/state`).then((r) => r.json());
    assertEq(stC.profile.name, 'Camille', 'recovery session attached to Camille');
    assertEq(stC.partner.name, 'Mateo', 'partner visible through the recovery session');
    await ctxC.close();
    return `recovery link works (new session), 3rd visitor -> capsule_full, Mateo profile time zone ${reg.tz}`;
  });

  const textV1 =
    'The day we discovered the attic of the house in the countryside. A smell of old paper and lavender still hung in the air.';
  const textFinal = textV1 + '\n\nHand-retouched, a year later, without changing anything essential.';
  const photoCaption = 'The morning light on the kitchen table, just before coffee.';
  const audioCaption = 'A whisper recorded in Mexico, just for you: "the secret of the butterflies".';
  const mateoText = 'Sunday evening hot chocolate, with lots of cinnamon and biscuits.';

  await step('Offline draft (IndexedDB): "Waiting to sync", ready disabled, real sync and createdAt preserved', async () => {
    const draftStartedAt = Date.now();
    await ctxA.setOffline(true);
    await createText(pageA, textV1);
    await pageA.waitForSelector('[data-testid=draft-card]', { timeout: 10000 });
    const status = (await pageA.textContent('[data-testid=draft-status]')) || '';
    assert(status.includes('Waiting to sync'), `unexpected draft status: ${status}`);
    assert(await pageA.isDisabled('[data-testid=ready-toggle]'), 'Ready to seal must be disabled while a draft remains');
    const blocked = (await pageA.textContent('[data-testid=ready-blocked-note]')) || '';
    assert(/draft is waiting to sync/i.test(blocked), `missing explanation: ${blocked}`);
    const banner = await pageA.locator('[data-testid=conn-banner]').isVisible();
    assert(banner, 'the offline banner must be visible');
    await waitToastGone(pageA);
    await pageA.locator('[data-testid=ready-panel]').scrollIntoViewIfNeeded();
    await shot(pageA, '06-offline-draft');
    await ctxA.setOffline(false);
    await pageA.locator('[data-testid=draft-card]').waitFor({ state: 'detached', timeout: 20000 });
    await waitEntryText(pageA, 'attic of the house');
    assert(!(await pageA.isDisabled('[data-testid=ready-toggle]')), 'Ready must become enabled again after synchronisation');

    const tl = await apiJson(ctxA, `/api/capsule/${token}/timeline`);
    assertEq(tl.entries.length, 1, 'one real entry after sync');
    const entry = tl.entries[0];
    assertEq(entry.kind, 'text', 'type of the synchronised entry');
    assert(entry.text.includes('attic of the house'), 'text of the real entry');
    assertEq(entry.author.name, 'Camille', 'author of the real entry');
    const createdMs = new Date(entry.createdAt).getTime();
    assert(
      Math.abs(createdMs - draftStartedAt) < 5000,
      `createdAt must be the draft time (${new Date(draftStartedAt).toISOString()}), got ${entry.createdAt}`,
    );
    assert(new Date(entry.updatedAt).getTime() >= createdMs, 'updatedAt >= createdAt');
    return `draft created offline then synchronised; createdAt=${entry.createdAt} (local draft ${new Date(draftStartedAt).toISOString().slice(11, 23)})`;
  });

  await step('Photo (profile 1): 2048 px JPEG canvas compression, real upload, caption, protected media', async () => {
    await openComposer(pageA);
    await pageA.click('[data-testid=tab-photo]');
    const accept = await pageA.getAttribute('[data-testid=photo-input]', 'accept');
    assertEq(accept, 'image/*', 'photo input accept attribute');
    await pageA.setInputFiles('[data-testid=photo-input]', photoPath);
    await pageA.waitForSelector('[data-testid=photo-preview]', { timeout: 15000 });
    const meta = (await pageA.textContent('[data-testid=photo-meta]')) || '';
    assert(/Compressed JPEG/.test(meta), `unexpected photo meta: ${meta}`);
    const dims = /(\d+) × (\d+) px/.exec(meta);
    assert(dims && Math.max(Number(dims[1]), Number(dims[2])) === 2048, `the photo must be bounded to 2048 px: ${meta}`);
    await shot(pageA, '07-composer-photo');
    await pageA.fill('[data-testid=composer-caption]', photoCaption);
    await submitComposer(pageA);
    await pageA.waitForSelector('[data-testid=entry-photo]', { timeout: 30000 });
    await pageA.waitForFunction(
      () => {
        const img = document.querySelector('[data-testid=entry-photo]');
        return !!img && img.complete && img.naturalWidth > 0;
      },
      null,
      { timeout: 15000 },
    );
    const nat = await pageA.evaluate(() => {
      const img = document.querySelector('[data-testid=entry-photo]');
      return { w: img.naturalWidth, h: img.naturalHeight };
    });
    assertEq(Math.max(nat.w, nat.h), 2048, 'natural width of the displayed photo');

    const tl = await apiJson(ctxA, `/api/capsule/${token}/timeline`);
    const photo = tl.entries.find((e) => e.kind === 'photo');
    assert(photo, 'photo entry missing from the real API');
    assertEq(photo.redacted, false, 'personal photo not redacted');
    assertEq(photo.mediaMime, 'image/jpeg', 'real photo MIME');
    assertEq(photo.text, photoCaption, 'real photo caption');
    assertEq(photo.mediaUrl, `/api/capsule/${token}/media/${photo.id}`, 'real media URL');
    assert(!('durationMs' in photo), 'no durationMs for a photo');
    const media = await ctxA.request.get(`${base}${photo.mediaUrl}`);
    assertEq(media.status(), 200, 'photo media served to the owner');
    assert((media.headers()['content-type'] || '').startsWith('image/jpeg'), `photo content-type: ${media.headers()['content-type']}`);
    assert((media.headers()['cache-control'] || '').includes('no-store'), 'Cache-Control no-store on the media');
    const mediaBytes = (await media.body()).length;
    assert(mediaBytes > 1000, `photo media too small: ${mediaBytes}`);
    artifactSummary.photo = { id: photo.id, mediaBytes, displayed: `${nat.w}×${nat.h}` };
    return `${meta} — displayed ${nat.w}×${nat.h}, API ${photo.mediaMime} (${mediaBytes} B), mediaUrl ${photo.mediaUrl}`;
  });

  await step('Photo without caption (profile 1): optional caption, synced offline draft (real 201, text=""), displayed, editable', async () => {
    await openComposer(pageA);
    await pageA.click('[data-testid=tab-photo]');
    // Label and hint: optional caption for photo, as for audio (CONTRACT.md §1/§3.4/§6).
    const capLabel = (await pageA.textContent('label[for=composer-caption]')) || '';
    assert(/caption/i.test(capLabel) && /optional/i.test(capLabel), `unexpected photo caption label: ${capLabel}`);
    assert(!/required/i.test(capLabel), `the photo caption must not be presented as required: ${capLabel}`);
    const capFoot = (await pageA.textContent('#composer-caption-foot')) || '';
    assert(/optional caption/i.test(capFoot), `unexpected photo caption hint: ${capFoot}`);
    assertEq(await pageA.getAttribute('[data-testid=composer-caption]', 'aria-required'), null, 'no aria-required on the photo caption');

    // Offline draft: photo without caption -> kept locally then synchronised when the network returns.
    await ctxA.setOffline(true);
    await pageA.setInputFiles('[data-testid=photo-input]', photoPath);
    await pageA.waitForSelector('[data-testid=photo-preview]', { timeout: 15000 });
    // Empty caption (whitespace only): submission must be accepted without error.
    await pageA.fill('[data-testid=composer-caption]', '   ');
    await submitComposer(pageA);
    await pageA.waitForSelector('[data-testid=draft-card]', { timeout: 10000 });
    const draftStatus = (await pageA.textContent('[data-testid=draft-card] [data-testid=draft-status]')) || '';
    assert(draftStatus.includes('Waiting to sync'), `unexpected photo draft status: ${draftStatus}`);
    assertEq(await pageA.locator('[data-testid=draft-card] .entry__caption').count(), 0, 'no caption in the photo draft');
    assert(await pageA.locator('[data-testid=draft-card] [data-testid=draft-photo]').isVisible(), 'photo draft preview visible');
    const storedDrafts = await idbDrafts(pageA);
    assertEq(storedDrafts.length, 1, 'photo draft stored in IndexedDB');
    assertEq(storedDrafts[0].kind, 'photo', 'stored draft kind');
    assertEq(storedDrafts[0].text, '', 'empty caption (after trim) in the draft');
    await shot(pageA, '07b-draft-photo-no-caption');
    await waitToastGone(pageA);
    // Network return: sync sends the photo without caption -> real 201.
    const postPromise = pageA.waitForResponse(
      (r) => r.request().method() === 'POST' && /\/api\/capsule\/[^/]+\/entries$/.test(new URL(r.url()).pathname),
    );
    await ctxA.setOffline(false);
    const postResp = await postPromise;
    assertEq(postResp.status(), 201, 'real POST photo without caption -> 201');
    const created = await postResp.json();
    assertEq(created.kind, 'photo', 'created entry is a photo');
    assertEq(created.text, '', 'text="" for the photo without caption (201 response)');
    assertEq(created.redacted, false, 'photo without caption not redacted');
    await pageA.locator('[data-testid=draft-card]').waitFor({ state: 'detached', timeout: 15000 });
    const cardSel = `[data-testid=entry-card][data-entry-id="${created.id}"]`;
    await pageA.waitForSelector(`${cardSel} [data-testid=entry-photo]`, { timeout: 20000 });
    await pageA.waitForFunction(
      (sel) => {
        const img = document.querySelector(`${sel} [data-testid=entry-photo]`);
        return !!img && img.complete && img.naturalWidth > 0;
      },
      cardSel,
      { timeout: 15000 },
    );
    const disp = await pageA.evaluate((sel) => {
      const card = document.querySelector(sel);
      const img = card.querySelector('[data-testid=entry-photo]');
      return {
        imgW: img.naturalWidth,
        imgH: img.naturalHeight,
        caption: card.querySelector('.entry__caption') ? card.querySelector('.entry__caption').textContent : null,
      };
    }, cardSel);
    assertEq(disp.caption, null, 'no caption displayed for the photo without caption');
    assertEq(Math.max(disp.imgW, disp.imgH), 2048, 'photo without caption displayed at 2048 px');

    const tl = await apiJson(ctxA, `/api/capsule/${token}/timeline`);
    const createdApi = tl.entries.find((e) => e.id === created.id);
    assert(createdApi, 'photo without caption present in the real timeline');
    assertEq(createdApi.text, '', 'text="" on the real API side for the photo without caption');
    assertEq(createdApi.mediaMime, 'image/jpeg', 'real JPEG MIME for the photo without caption');
    assertEq(createdApi.mediaUrl, `/api/capsule/${token}/media/${created.id}`, 'real media URL for the photo without caption');
    assertEq(createdApi.author.name, 'Camille', 'real author of the photo without caption');
    const mediaRes = await ctxA.request.get(`${base}${createdApi.mediaUrl}`);
    assertEq(mediaRes.status(), 200, 'photo media without caption served to the owner');
    assert((mediaRes.headers()['content-type'] || '').startsWith('image/jpeg'), `photo content-type without caption: ${mediaRes.headers()['content-type']}`);
    const mediaBytes = (await mediaRes.body()).length;
    assert(mediaBytes > 1000, `photo media without caption too small: ${mediaBytes}`);
    artifactSummary.photoNoCaption = { id: created.id, mediaBytes, displayed: `${disp.imgW}×${disp.imgH}` };
    await pageA.locator(cardSel).scrollIntoViewIfNeeded();
    await shot(pageA, '07c-photo-no-caption');

    // Editable: add a caption then remove it (empty caption also accepted by the real PUT).
    await pageA.locator(`${cardSel} [data-testid=entry-edit]`).click();
    await pageA.waitForSelector('#composer-body', { state: 'visible' });
    assertEq(await pageA.inputValue('[data-testid=composer-caption]'), '', 'empty caption prefilled when editing');
    await pageA.fill('[data-testid=composer-caption]', 'Temporary caption added then removed.');
    await submitComposer(pageA);
    await pageA.waitForFunction(
      (sel) => {
        const c = document.querySelector(`${sel} .entry__caption`);
        return !!c && c.textContent.includes('Temporary caption');
      },
      cardSel,
      { timeout: 15000 },
    );
    const afterAdd = await apiJson(ctxA, `/api/capsule/${token}/timeline`);
    const added = afterAdd.entries.find((e) => e.id === created.id);
    assertEq(added.text, 'Temporary caption added then removed.', 'caption added through real editing');
    assertEq(added.createdAt, created.createdAt, 'createdAt preserved after editing the photo without caption');
    await pageA.locator(`${cardSel} [data-testid=entry-edit]`).click();
    await pageA.waitForSelector('#composer-body', { state: 'visible' });
    assertEq(
      await pageA.inputValue('[data-testid=composer-caption]'),
      'Temporary caption added then removed.',
      'caption prefilled after adding it',
    );
    await pageA.fill('[data-testid=composer-caption]', '');
    const putPromise = pageA.waitForResponse((r) => r.request().method() === 'PUT' && r.url().includes(`/entries/${created.id}`));
    await submitComposer(pageA);
    const putResp = await putPromise;
    assertEq(putResp.status(), 200, 'real PUT photo with emptied caption -> 200');
    const putBody = await putResp.json();
    assertEq(putBody.text, '', 'caption removed: text="" after real PUT');
    await pageA.waitForFunction(
      (sel) => {
        const c = document.querySelector(sel);
        return !!c && !c.querySelector('.entry__caption');
      },
      cardSel,
      { timeout: 15000 },
    );
    const tlFinal = await apiJson(ctxA, `/api/capsule/${token}/timeline`);
    const finalApi = tlFinal.entries.find((e) => e.id === created.id);
    assertEq(finalApi.text, '', 'text="" on the real API side after removing the caption');
    return `optional caption; offline draft synchronised -> real 201 text=""; displayed ${disp.imgW}×${disp.imgH} without caption (media ${mediaBytes} B); editable (caption added then removed -> PUT 200 text="")`;
  });

  await step('Audio without caption (profile 2): label "optional", real upload accepted (201, text=""), created and displayed without caption', async () => {
    await openComposer(pageB);
    await pageB.click('[data-testid=tab-audio]');
    const capLabel = (await pageB.textContent('label[for=composer-caption]')) || '';
    assert(/caption/i.test(capLabel) && /optional/i.test(capLabel), `unexpected audio caption label: ${capLabel}`);
    assert(!/required/i.test(capLabel), `the audio caption must stay optional: ${capLabel}`);
    const capFoot = (await pageB.textContent('#composer-caption-foot')) || '';
    assert(/optional caption/i.test(capFoot), `unexpected audio caption hint: ${capFoot}`);
    assertEq(await pageB.getAttribute('[data-testid=composer-caption]', 'aria-required'), null, 'no aria-required on the audio caption');
    await pageB.click('[data-testid=start-record]');
    await pageB.waitForSelector('[data-testid=recorder]', { timeout: 10000 });
    await pageB.waitForTimeout(1300);
    await pageB.click('[data-testid=stop-record]');
    await pageB.waitForSelector('[data-testid=audio-preview]', { timeout: 10000 });
    // Caption left empty: the audio must be accepted.
    const postPromise = pageB.waitForResponse(
      (r) => r.request().method() === 'POST' && /\/api\/capsule\/[^/]+\/entries$/.test(new URL(r.url()).pathname),
    );
    await submitComposer(pageB);
    const postResp = await postPromise;
    assertEq(postResp.status(), 201, 'real POST audio without caption -> 201');
    const created = await postResp.json();
    assertEq(created.kind, 'audio', 'created entry is an audio');
    assertEq(created.text, '', 'text="" for the audio without caption (201 response)');
    await pageB.waitForFunction(
      () => {
        const audio = document.querySelector('[data-testid=entry-audio]');
        const card = audio && audio.closest('[data-testid=entry-card]');
        return !!card && !card.querySelector('.entry__caption');
      },
      null,
      { timeout: 30000 },
    );
    const tlB = await apiJson(ctxB, `/api/capsule/${token}/timeline`);
    const createdApi = tlB.entries.find((e) => e.id === created.id);
    assert(createdApi, 'audio without caption present in the real timeline');
    assertEq(createdApi.text, '', 'empty caption on the real API side for the audio');
    assert(/^audio\/(mp4|webm)$/.test(createdApi.mediaMime || ''), `unexpected real audio MIME: ${createdApi.mediaMime}`);
    assert(
      typeof createdApi.durationMs === 'number' && createdApi.durationMs > 500 && createdApi.durationMs <= 5000,
      `duration computed by the backend for the audio without caption: ${createdApi.durationMs} ms`,
    );
    const mediaRes = await ctxB.request.get(`${base}${createdApi.mediaUrl}`);
    assertEq(mediaRes.status(), 200, 'audio media without caption served to the owner');
    const mediaBytes = (await mediaRes.body()).length;
    assert(mediaBytes > 1000, `audio media without caption too small: ${mediaBytes}`);
    const cardText = await pageB.evaluate(() => {
      const a = document.querySelector('[data-testid=entry-audio]');
      return a.closest('[data-testid=entry-card]').innerText;
    });
    assert(/Duration/.test(cardText), `duration displayed on the audio card without caption: ${cardText}`);
    await pageB.locator('[data-testid=entry-audio]').scrollIntoViewIfNeeded();
    await shot(pageB, '08a-audio-no-caption');
    // Cleanup: real deletion of the test audio without caption for the rest of the flow.
    const delRes = await ctxB.request.delete(`${base}/api/capsule/${token}/entries/${created.id}`);
    assertEq(delRes.status(), 204, 'real API deletion of the audio without caption');
    await sleep(1300);
    await focusPoll(pageB);
    await pageB.waitForFunction(() => !document.querySelector('[data-testid=entry-audio]'), null, { timeout: 15000 });
    const tlAfter = await apiJson(ctxB, `/api/capsule/${token}/timeline`);
    assert(!tlAfter.entries.some((e) => e.id === created.id), 'audio without caption deleted from the real timeline');
    return `optional caption confirmed, real audio created without caption (${createdApi.mediaMime}, ${createdApi.durationMs} ms, ${mediaBytes} B) and displayed without caption, then deleted`;
  });

  await step('Audio (profile 2): MediaRecorder, timer, manual stop, preview, real upload, ffprobe computes duration', async () => {
    await openComposer(pageB);
    await pageB.click('[data-testid=tab-audio]');
    await pageB.click('[data-testid=start-record]');
    await pageB.waitForSelector('[data-testid=recorder]', { timeout: 10000 });
    await pageB.waitForTimeout(1700);
    const chrono = (await pageB.textContent('[data-testid=rec-chrono]')) || '';
    assert(/^0:0[1-9]$/.test(chrono), `unexpected timer: ${chrono}`);
    await shot(pageB, '08-composer-audio-recording');
    await pageB.click('[data-testid=stop-record]');
    await pageB.waitForSelector('[data-testid=audio-preview]', { timeout: 10000 });
    const meta = (await pageB.textContent('[data-testid=audio-meta]')) || '';
    assert(/Duration/.test(meta), `unexpected audio meta: ${meta}`);
    await pageB.fill('[data-testid=composer-caption]', audioCaption);
    await shot(pageB, '09-composer-audio-preview');
    await submitComposer(pageB);
    await pageB.waitForSelector('[data-testid=entry-audio]', { timeout: 30000 });

    const tlB = await apiJson(ctxB, `/api/capsule/${token}/timeline`);
    const audio = tlB.entries.find((e) => e.kind === 'audio');
    assert(audio, 'audio entry missing from the real API');
    assertEq(audio.redacted, false, 'personal audio not redacted');
    assert(/^audio\/(mp4|webm)$/.test(audio.mediaMime), `unexpected real audio MIME: ${audio.mediaMime}`);
    assertEq(audio.text, audioCaption, 'real audio caption');
    assertEq(audio.mediaUrl, `/api/capsule/${token}/media/${audio.id}`, 'real audio media URL');
    assert(typeof audio.durationMs === 'number' && audio.durationMs > 500 && audio.durationMs <= 5000, `unexpected duration computed by the backend: ${audio.durationMs} ms`);
    const media = await ctxB.request.get(`${base}${audio.mediaUrl}`);
    assertEq(media.status(), 200, 'audio media served to the owner');
    assert((media.headers()['content-type'] || '').startsWith('audio/'), `audio content-type: ${media.headers()['content-type']}`);
    const mediaBytes = (await media.body()).length;
    assert(mediaBytes > 1000, `audio media too small: ${mediaBytes}`);
    artifactSummary.audio = { id: audio.id, mime: audio.mediaMime, durationMs: audio.durationMs, mediaBytes };
    return `timer ${chrono}, ${meta}, real MIME ${audio.mediaMime}, backend duration ${audio.durationMs} ms (${mediaBytes} B)`;
  });

  await step('Text then temporary photo (profile 2): 3 redaction variants side by side + strict redaction on Camille side (DOM, network, real API, other person\'s media)', async () => {
    await createText(pageB, mateoText);
    await waitEntryText(pageB, 'lots of cinnamon');

    // Temporary photo from Mateo just to prove the 3 distinct redaction variants
    // (audio, text, photo) side by side in Camille's timeline.
    const tempPhotoCaption = 'Temporary photo from Mateo (redacted for Camille).';
    await openComposer(pageB);
    await pageB.click('[data-testid=tab-photo]');
    await pageB.setInputFiles('[data-testid=photo-input]', photoPath);
    await pageB.waitForSelector('[data-testid=photo-preview]', { timeout: 15000 });
    await pageB.fill('[data-testid=composer-caption]', tempPhotoCaption);
    const tempPostPromise = pageB.waitForResponse(
      (r) => r.request().method() === 'POST' && /\/api\/capsule\/[^/]+\/entries$/.test(new URL(r.url()).pathname),
    );
    await submitComposer(pageB);
    const tempPostResp = await tempPostPromise;
    assertEq(tempPostResp.status(), 201, 'real POST temporary photo by Mateo -> 201');
    const tempPhoto = await tempPostResp.json();
    assertEq(tempPhoto.kind, 'photo', 'temporary entry created by Mateo is a photo');
    const tempPhotoId = tempPhoto.id;
    assert(tempPhotoId, 'temporary photo id returned by the real API');
    const tempCardSel = `[data-testid=entry-card][data-entry-id="${tempPhotoId}"]`;
    await pageB.waitForSelector(`${tempCardSel} [data-testid=entry-photo]`, { timeout: 30000 });

    await sleep(1300);
    await focusPoll(pageA);
    await pageA.waitForFunction(
      () => document.querySelectorAll('[data-testid=entry-card] [data-testid=redacted-content]').length === 3,
      null,
      { timeout: 15000 },
    );

    const dom = await pageA.evaluate(() => ({
      html: document.body.innerHTML,
      text: document.body.innerText,
      audios: document.querySelectorAll('[data-testid=timeline] audio, [data-testid=redacted-content] audio').length,
      imgs: [...document.querySelectorAll('[data-testid=timeline] img, [data-testid=redacted-content] img')].map(
        (i) => `${i.getAttribute('data-testid') || i.className}@${i.closest('[data-testid]')?.getAttribute('data-testid') || 'body'}`,
      ),
      mediaUrls: [...document.querySelectorAll('#app img[src], #app audio[src], #app video[src], #app source[src]')]
        .map((n) => n.getAttribute('src') || '')
        .filter((s) => !s.startsWith('blob:')),
      redacted: document.querySelectorAll('[data-testid=redacted-content]').length,
    }));
    const leakMarkers = [...PARTNER_MARKERS, tempPhotoCaption];
    for (const marker of leakMarkers) {
      assert(!dom.html.includes(marker), `DOM leak (innerHTML) of redacted content: ${marker}`);
      assert(!dom.text.includes(marker), `DOM leak (visible text) of redacted content: ${marker}`);
    }
    assertEq(dom.audios, 0, 'no audio player must exist for redacted memories');
    assertEq(dom.mediaUrls, [], 'no non-blob media URL in Camille\'s DOM');
    assertEq(dom.imgs.length, 2, `Camille's two own photos (with and without caption) are displayed (images: ${dom.imgs.join(' ; ')})`);
    assertEq(dom.redacted, 3, 'three redacted cards');
    const redactedText = await pageA.evaluate(() =>
      [...document.querySelectorAll('[data-testid=redacted-content]')]
        .map((n) => n.closest('[data-testid=entry-card]').innerText)
        .join('\n'),
    );
    assert(redactedText.includes('Mateo') && redactedText.includes('Mexico'), 'the redacted cards show name + time zone');
    assert(
      /audio/i.test(redactedText) && /text/i.test(redactedText) && /photo/i.test(redactedText),
      'the redacted cards show all three kinds',
    );

    // Per-card decorative structure: 3 distinct variants in chronological order (audio, text, photo).
    const timelineCards = await inspectRedactedCards(pageA);
    assertRedactedVariantCards(
      timelineCards,
      ['audio', 'text', 'photo'],
      'Content sealed until the capsule opens.',
      'Timeline',
    );

    // Screenshot and layout audit while the 3 variants are present side by side.
    await pageA.evaluate(() => window.scrollTo(0, 0));
    await shot(pageA, '10-camille-redacted-timeline');
    const audit = await layoutAudit(pageA);
    assert(audit.overflow <= 1, `horizontal overflow of ${audit.overflow}px on the timeline`);

    // Remove Mateo's temporary photo so it never affects the downstream counts or the archive.
    const delTemp = await ctxB.request.delete(`${base}/api/capsule/${token}/entries/${tempPhotoId}`);
    assertEq(delTemp.status(), 204, 'real API deletion of Mateo\'s temporary photo');
    await sleep(1300);
    await focusPoll(pageA);
    await pageA.waitForFunction(
      () => document.querySelectorAll('[data-testid=entry-card] [data-testid=redacted-content]').length === 2,
      null,
      { timeout: 15000 },
    );

    // Real API as seen by Camille: strict keys, no markers, no media fields.
    const tlA = await apiJson(ctxA, `/api/capsule/${token}/timeline`);
    assertEq(tlA.profile.name, 'Camille', 'profile of the real timeline');
    assertEq(tlA.entries.length, 5, '5 entries in the real timeline');
    const redacted = tlA.entries.filter((e) => e.redacted);
    assertEq(redacted.length, 2, 'two redacted entries in the real API');
    for (const r of redacted) {
      assertEq(
        Object.keys(r).sort(),
        ['author', 'createdAt', 'id', 'kind', 'redacted', 'timezone'],
        'strict keys of a redacted entry',
      );
      assertEq(Object.keys(r.author).sort(), ['id', 'name'], 'strict keys of the redacted author');
      assertEq(r.author.name, 'Mateo', 'redacted author');
      assertEq(r.timezone, 'America/Mexico_City', 'redacted time zone');
      const serialized = JSON.stringify(r);
      for (const marker of PARTNER_MARKERS) {
        assert(!serialized.includes(marker), `leak in the redacted JSON: ${marker}`);
      }
      assert(!('text' in r) && !('mediaUrl' in r) && !('mediaMime' in r) && !('durationMs' in r) && !('updatedAt' in r), 'no content field in a redacted entry');
    }
    const own = tlA.entries.filter((e) => !e.redacted);
    assertEq(own.length, 3, 'three complete entries (Camille\'s own)');
    assert(own.every((e) => e.author.name === 'Camille'), 'the complete entries are Camille\'s');
    const ownNoCaption = own.find((e) => e.id === artifactSummary.photoNoCaption.id);
    assert(ownNoCaption && ownNoCaption.text === '', 'photo without caption present with text="" in the real timeline');

    // Network: only Camille's two media (photos with and without caption) are loaded, never Mateo's.
    const tlB = await apiJson(ctxB, `/api/capsule/${token}/timeline`);
    const audioB = tlB.entries.find((e) => e.kind === 'audio');
    assertEq(audioB.id, artifactSummary.audio.id, 'Mateo\'s audio id');
    // Media are reloaded when updatedAt changes (editing the photo without caption):
    // we therefore check the full set of DISTINCT media requested, never Mateo's.
    const mediaReqs = reqA.filter((u) => u.includes('/api/') && u.includes('/media/'));
    const mediaIds = [...new Set(mediaReqs.map((u) => u.split('/media/')[1]))].sort();
    const photoIds = [artifactSummary.photo.id, artifactSummary.photoNoCaption.id].sort();
    assertEq(mediaIds, photoIds, `only Camille's photo media are loaded: ${mediaReqs.join(', ')}`);
    assert(!reqA.some((u) => u.includes(`/media/${audioB.id}`)), 'no request for Mateo\'s audio media');
    // Real backend refusal: Camille cannot retrieve Mateo's media.
    const stolen = await ctxA.request.get(`${base}${audioB.mediaUrl}`);
    assertEq(stolen.status(), 404, 'Mateo\'s media refused (404) to Camille');
    assert(!(await stolen.text()).includes('secret of the butterflies'), 'no content in the 404 response');

    return `3 decorative redaction variants (audio/text/photo) side by side, temporary photo removed; 2 redacted cards (6 strict keys), 0 audio, 2 distinct media (Camille's photos only), Mateo media -> 404, targets < 44px: ${audit.small.length}`;
  });

  await step('HEIC photo (profile 1): dedicated preview (no img, no alt), real server conversion to JPEG, photo displayed (naturalWidth > 0), Mateo sees only the photo redaction, then deleted', async () => {
    const heicPath = join(HERE, 'fixtures', 'synthetic.heic');
    assert(existsSync(heicPath), `missing HEIC fixture: ${heicPath}`);
    const fixtureBytes = readFileSync(heicPath);
    const beforeA = await apiJson(ctxA, `/api/capsule/${token}/timeline`);
    assertEq(beforeA.entries.length, 5, '5 entries before the HEIC upload');
    const heicCaption = 'HEIC photo converted by the real server.';

    await openComposer(pageA);
    await pageA.click('[data-testid=tab-photo]');
    const hint = (await pageA.textContent('.media-block .field__hint')) || '';
    assert(/HEIC\/HEIF photos are converted to JPEG by the server/.test(hint), `unexpected photo hint: ${hint}`);
    assert(/Accepted formats: JPEG, PNG, WebP, HEIC, HEIF/.test(hint), `unexpected accepted formats: ${hint}`);
    await pageA.setInputFiles('[data-testid=photo-input]', heicPath);
    await pageA.waitForSelector('[data-testid=photo-preview-heic]', { timeout: 15000 });
    const preview = await pageA.evaluate(() => {
      const card = document.querySelector('[data-testid=photo-preview]');
      const inner = document.querySelector('[data-testid=photo-preview-heic]');
      const block = document.querySelector('.media-block');
      return {
        format: card?.getAttribute('data-format') || '',
        heicClass: !!card && card.classList.contains('media-preview--heic'),
        imgs: card ? card.querySelectorAll('img').length : -1,
        blockImgs: block ? block.querySelectorAll('img').length : -1,
        innerText: inner?.innerText || '',
        previewText: card?.innerText || '',
        blockText: block?.innerText || '',
        meta: document.querySelector('[data-testid=photo-meta]')?.textContent || '',
        hidden: card ? card.getBoundingClientRect().height <= 0 : true,
      };
    });
    assertEq(preview.format, 'heic', 'HEIC preview data-format');
    assert(preview.heicClass, 'HEIC preview uses the parchment card .media-preview--heic');
    assertEq(preview.imgs, 0, 'HEIC preview: no <img> element (no broken image)');
    assertEq(preview.blockImgs, 0, 'HEIC composer block: no <img> element');
    assert(!preview.hidden, 'HEIC preview card is visible');
    assert(/HEIC photo/.test(preview.innerText), `HEIC preview title: ${preview.innerText}`);
    assert(/Will be converted to JPEG when saved/.test(preview.innerText), `HEIC preview subtext: ${preview.innerText}`);
    assert(!/Preview of the photo to add/i.test(preview.blockText), 'HEIC preview: no alt text displayed');
    assert(!/Preview of the photo to add/i.test(preview.previewText), 'HEIC preview: no alt text in the card');
    assert(/^Original HEIC photo · .+ · converted to JPEG when saved$/.test(preview.meta), `unexpected HEIC meta: ${preview.meta}`);
    await shot(pageA, '07d-composer-heic');

    // Save: the real server converts the HEIC bytes to JPEG on upload.
    await pageA.fill('[data-testid=composer-caption]', heicCaption);
    const postPromise = pageA.waitForResponse(
      (r) => r.request().method() === 'POST' && /\/api\/capsule\/[^/]+\/entries$/.test(new URL(r.url()).pathname),
    );
    await submitComposer(pageA);
    const postResp = await postPromise;
    assertEq(postResp.status(), 201, 'real POST HEIC photo -> 201');
    const created = await postResp.json();
    assertEq(created.kind, 'photo', 'created HEIC entry kind photo');
    assertEq(created.mediaMime, 'image/jpeg', 'real HEIC photo converted to image/jpeg');
    assertEq(created.text, heicCaption, 'HEIC photo caption');
    assertEq(created.mediaUrl, `/api/capsule/${token}/media/${created.id}`, 'real mediaUrl of the HEIC photo');
    const heicId = created.id;
    const heicCardSel = `[data-testid=entry-card][data-entry-id="${heicId}"]`;

    // Displayed photo on Camille's side: a real decoded JPEG, never the fallback nor the alt text.
    await pageA.waitForSelector(`${heicCardSel} [data-testid=entry-photo]`, { timeout: 20000 });
    await pageA.waitForFunction(
      (sel) => {
        const img = document.querySelector(`${sel} [data-testid=entry-photo]`);
        return !!img && img.complete && img.naturalWidth > 0;
      },
      heicCardSel,
      { timeout: 15000 },
    );
    const shown = await pageA.evaluate((sel) => {
      const card = document.querySelector(sel);
      const img = card.querySelector('[data-testid=entry-photo]');
      return {
        w: img.naturalWidth,
        h: img.naturalHeight,
        alt: img.getAttribute('alt') || '',
        placeholder: !!card.querySelector('[data-testid=photo-unavailable]'),
        text: card.innerText,
        html: card.innerHTML,
        caption: card.querySelector('.entry__caption')?.textContent || '',
      };
    }, heicCardSel);
    assert(shown.w > 0 && shown.h > 0, `HEIC photo decoded in the timeline: ${shown.w}×${shown.h}`);
    assert(!shown.placeholder, 'no "Photo unavailable" placeholder for the converted photo');
    assertEq(shown.alt, `Photo: ${heicCaption}`, 'alt text of the displayed photo');
    assertEq(shown.caption, heicCaption, 'caption displayed under the converted photo');
    assert(!/Photo unavailable/i.test(shown.text), 'timeline shows the photo, not the fallback');
    assert(!/Photo deposited in the capsule/i.test(shown.text), 'timeline does not show the alt text');
    await pageA.locator(heicCardSel).scrollIntoViewIfNeeded();
    await shot(pageA, '07e-heic-photo');

    // Real media: JPEG bytes (SOI magic), served as image/jpeg; the HEIC MIME is gone from the API.
    const mediaRes = await ctxA.request.get(`${base}${created.mediaUrl}`);
    assertEq(mediaRes.status(), 200, 'converted HEIC media served to the owner');
    assert((mediaRes.headers()['content-type'] || '').startsWith('image/jpeg'), `converted HEIC content-type: ${mediaRes.headers()['content-type']}`);
    const mediaBytes = await mediaRes.body();
    assert(mediaBytes.length > 1000, `converted JPEG too small: ${mediaBytes.length}`);
    assertEq([mediaBytes[0], mediaBytes[1], mediaBytes[2]], [0xff, 0xd8, 0xff], 'converted media starts with JPEG SOI');
    const tlAfter = await apiJson(ctxA, `/api/capsule/${token}/timeline`);
    assertEq(tlAfter.entries.length, 6, '6 entries after the HEIC upload (5 + 1 temporary HEIC photo)');
    const heicApi = tlAfter.entries.find((e) => e.id === heicId);
    assert(heicApi && heicApi.kind === 'photo' && !heicApi.redacted, 'HEIC photo entry present in the real timeline');
    assertEq(heicApi.mediaMime, 'image/jpeg', 'real API mediaMime image/jpeg for the HEIC photo');
    assertEq(heicApi.author.name, 'Camille', 'HEIC photo author');
    assert(!JSON.stringify(heicApi).includes('image/heic') && !JSON.stringify(heicApi).includes('image/heif'), 'no HEIC mime left in the real API entry');
    artifactSummary.heicPhoto = {
      id: heicId,
      fixtureBytes: fixtureBytes.length,
      mediaBytes: mediaBytes.length,
      displayed: `${shown.w}×${shown.h}`,
    };

    // Other profile (Mateo): only the photo redaction variant, no content/media/URL leak.
    await sleep(1300);
    await focusPoll(pageB);
    await pageB.waitForFunction(
      () => document.querySelectorAll('[data-testid=entry-card][data-redacted="true"] [data-testid=redacted-content]').length === 4,
      null,
      { timeout: 15000 },
    );
    const tlB = await apiJson(ctxB, `/api/capsule/${token}/timeline`);
    assertEq(tlB.entries.length, 6, '6 entries for Mateo after the HEIC upload');
    const heicRedacted = tlB.entries.find((e) => e.id === heicId);
    assert(heicRedacted && heicRedacted.redacted === true && heicRedacted.kind === 'photo', 'Mateo sees the HEIC entry as a redacted photo');
    assertEq(Object.keys(heicRedacted).sort(), ['author', 'createdAt', 'id', 'kind', 'redacted', 'timezone'], 'strict keys of the redacted HEIC entry');
    assert(!JSON.stringify(heicRedacted).includes(heicCaption), 'no caption leak in the redacted HEIC entry');
    assert(!('mediaUrl' in heicRedacted) && !('mediaMime' in heicRedacted) && !('text' in heicRedacted), 'no media/text field in the redacted HEIC entry');
    const stolenHeic = await ctxB.request.get(`${base}${created.mediaUrl}`);
    assertEq(stolenHeic.status(), 404, 'converted HEIC media refused (404) to Mateo');
    const mateoCards = await inspectRedactedCards(pageB);
    assertRedactedVariantCards(mateoCards, ['text', 'photo', 'photo', 'photo'], 'Content sealed until the capsule opens.', 'Mateo timeline');
    const mateoHeic = await pageB.evaluate((sel) => {
      const card = document.querySelector(sel);
      const body = card ? card.querySelector('[data-testid=redacted-content]') : null;
      const root = body ? body.querySelector('.redacted') : null;
      const timeline = document.querySelector('[data-testid=timeline]');
      return {
        exists: !!card,
        redactedAttr: card?.getAttribute('data-redacted') || '',
        kind: card?.getAttribute('data-kind') || '',
        variantClass: root ? root.className : '',
        shapes: root
          ? {
              text: !!root.querySelector('.redacted-text__lines'),
              photo: !!root.querySelector('.redacted-photo__frame'),
              audio: !!root.querySelector('.redacted-audio__wave'),
            }
          : null,
        label: root?.querySelector('.redacted-photo__label')?.textContent || '',
        media: card ? card.querySelectorAll('img, audio, video, source, iframe, object, embed, canvas, picture, [src], [href]').length : -1,
        text: card?.innerText || '',
        html: timeline?.innerHTML || '',
      };
    }, `[data-testid=entry-card][data-entry-id="${heicId}"]`);
    assert(mateoHeic.exists, 'redacted HEIC card present in Mateo\'s timeline');
    assertEq(mateoHeic.redactedAttr, 'true', 'HEIC card redacted for Mateo');
    assertEq(mateoHeic.kind, 'photo', 'HEIC redacted card data-kind photo');
    assert(/redacted--photo/.test(mateoHeic.variantClass), `HEIC redacted variant class: ${mateoHeic.variantClass}`);
    assertEq(mateoHeic.shapes, { text: false, photo: true, audio: false }, 'HEIC redacted card: photo shape only');
    assertEq(mateoHeic.label, 'Sealed photo', 'HEIC redacted card label');
    assertEq(mateoHeic.media, 0, 'HEIC redacted card: zero media/URL node');
    assert(!mateoHeic.text.includes(heicCaption) && !mateoHeic.html.includes(heicCaption), 'Mateo: no HEIC caption leak');
    assert(!mateoHeic.text.includes('Photo unavailable'), 'Mateo: no fallback text in the redacted card');
    await pageB.locator(`[data-testid=entry-card][data-entry-id="${heicId}"]`).scrollIntoViewIfNeeded();
    await shot(pageB, '07f-mateo-heic-redacted', { fullPage: false });

    // Delete the HEIC photo through the UI: downstream counts unchanged (5 entries, 3 media).
    await pageA.locator(`${heicCardSel} [data-testid=entry-delete]`).click();
    await pageA.waitForSelector('[data-testid=confirm-dialog]');
    await pageA.click('[data-testid=confirm-dialog] [data-action=confirm]');
    await pageA.waitForSelector('[data-testid=confirm-dialog]', { state: 'detached' });
    await pageA.locator(heicCardSel).waitFor({ state: 'detached', timeout: 10000 });
    const finalA = await apiJson(ctxA, `/api/capsule/${token}/timeline`);
    assertEq(finalA.entries.length, 5, '5 entries after deleting the HEIC photo');
    assert(!finalA.entries.some((e) => e.id === heicId), 'HEIC photo removed from the real API timeline');
    const goneMedia = await ctxA.request.get(`${base}${created.mediaUrl}`);
    assertEq(goneMedia.status(), 404, 'converted HEIC media gone after deletion');
    await sleep(1300);
    await focusPoll(pageB);
    await pageB.waitForFunction(
      () => document.querySelectorAll('[data-testid=entry-card][data-redacted="true"] [data-testid=redacted-content]').length === 3,
      null,
      { timeout: 15000 },
    );
    const mateoGone = await pageB.evaluate(
      (id) => ({
        card: !!document.querySelector(`[data-testid=entry-card][data-entry-id="${id}"]`),
        leak: (document.querySelector('[data-testid=timeline]')?.innerHTML || '').includes('HEIC photo converted by the real server.'),
      }),
      heicId,
    );
    assert(!mateoGone.card && !mateoGone.leak, 'Mateo: redacted HEIC card removed after deletion');
    const layout = await layoutAudit(pageA);
    assert(layout.overflow <= 1, `horizontal overflow of ${layout.overflow}px after the HEIC photo`);
    return `HEIC ${fixtureBytes.length} B -> JPEG ${mediaBytes.length} B (${shown.w}×${shown.h}), API mediaMime image/jpeg, no img/alt in the HEIC preview, Mateo sees only the photo redaction (4 redacted cards -> 3 after deletion), 5 entries / 3 media unchanged`;
  });

  let camilleTextId = '';
  let camilleTextCreatedAt = '';

  await step('Editing a memory (prefilled, createdAt preserved) and real deletion with confirmation', async () => {
    const before = await apiJson(ctxA, `/api/capsule/${token}/timeline`);
    const original = before.entries.find((e) => !e.redacted && e.kind === 'text');
    assert(original, 'Camille\'s text entry not found');
    camilleTextId = original.id;
    camilleTextCreatedAt = original.createdAt;

    const card = cardWithText(pageA, 'attic of the house');
    await card.locator('[data-testid=entry-edit]').click();
    await pageA.waitForSelector('#composer-body', { state: 'visible' });
    const prefill = await pageA.inputValue('[data-testid=composer-textarea]');
    assert(prefill.includes('attic of the house'), 'the edit form must be prefilled');
    assert(/Edit memory/.test((await pageA.textContent('.composer__heading')) || ''), 'expected edit heading');
    await pageA.fill('[data-testid=composer-textarea]', textFinal);
    await shot(pageA, '11-composer-edit');
    await submitComposer(pageA);
    await waitEntryText(pageA, 'Hand-retouched');

    const afterEdit = await apiJson(ctxA, `/api/capsule/${token}/timeline`);
    const edited = afterEdit.entries.find((e) => e.id === camilleTextId);
    assert(edited && edited.text.includes('Hand-retouched') && edited.text.includes('attic of the house'), 'text edited on the real API side');
    // Chromium normalises line endings to CRLF in multipart/form-data (HTML spec).
    assert(
      edited.text.replace(/\r\n/g, '\n') === textFinal,
      `text stored after editing differs from the entered text:\n  expected ${JSON.stringify(textFinal)}\n  got      ${JSON.stringify(edited.text)}`,
    );
    assertEq(edited.createdAt, camilleTextCreatedAt, 'createdAt preserved after editing');
    assert(new Date(edited.updatedAt).getTime() > new Date(edited.createdAt).getTime(), 'updatedAt updated after editing');

    // Add then delete a temporary memory.
    await createText(pageA, 'Temporary memory to delete.');
    await waitEntryText(pageA, 'Temporary memory');
    const tmp = cardWithText(pageA, 'Temporary memory');
    await tmp.scrollIntoViewIfNeeded();
    await tmp.locator('[data-testid=entry-delete]').click();
    await pageA.waitForSelector('[data-testid=confirm-dialog]');
    const dialogText = (await pageA.textContent('[data-testid=confirm-dialog]')) || '';
    assert(/Delete this memory\?/.test(dialogText) && /cannot be undone/.test(dialogText), 'expected delete confirmation');
    await shot(pageA, '12-delete-confirmation');
    await pageA.click('[data-testid=confirm-dialog] [data-action=confirm]');
    await pageA.waitForSelector('[data-testid=confirm-dialog]', { state: 'detached' });
    await cardWithText(pageA, 'Temporary memory').waitFor({ state: 'detached', timeout: 10000 });
    const stillThere = (await pageA.textContent('[data-testid=timeline]')) || '';
    assert(!stillThere.includes('Temporary memory'), 'the deleted memory must no longer appear');

    const afterDelete = await apiJson(ctxA, `/api/capsule/${token}/timeline`);
    assertEq(afterDelete.entries.length, 5, '5 entries after deleting the temporary memory (3 Camille + 2 Mateo)');
    assert(!afterDelete.entries.some((e) => (e.text || '').includes('Temporary memory')), 'temporary memory absent from the real API');
    return 'text edited (createdAt preserved, updatedAt updated), deletion confirmed and real (5 entries remaining)';
  });

  let sealClickAt = 0;

  await step('Dual cross-confirmation: Camille ready -> waiting, seal refused (409 not_ready), Mateo ready -> Seal button', async () => {
    await pageA.locator('[data-testid=ready-toggle]').scrollIntoViewIfNeeded();
    await pageA.click('[data-testid=ready-toggle]');
    await pageA.waitForFunction(
      () => {
        const m = document.querySelector('[data-testid=ready-message]')?.textContent || '';
        return m.includes('Waiting for Mateo…') && m.includes('withdraw your agreement');
      },
      null,
      { timeout: 10000 },
    );
    assert(await pageA.isDisabled('[data-testid=composer-toggle]'), 'the composer must be locked when ready');
    assert(await pageA.locator('[data-testid=composer-lock-note]').isVisible(), 'lock note expected');
    assertEq(await pageA.locator('[data-testid=entry-edit]').count(), 0, 'no Edit button left when ready');
    assertEq(await pageA.locator('[data-testid=seal-button]').count(), 0, 'no Seal button while Mateo is not ready');
    await waitToastGone(pageA);
    await shot(pageA, '13-camille-ready-waiting');

    // Real backend: sealing with only one ready profile -> 409 not_ready, capsule still open.
    const early = await ctxA.request.post(`${base}/api/capsule/${token}/seal`, { data: {} });
    const earlyInfo = await apiErrorInfo(early);
    assertEq(earlyInfo.status, 409, 'seal with only one ready profile refused');
    assertEq(earlyInfo.body?.error, 'not_ready', 'not_ready error code');
    const stAfterEarly = await apiJson(ctxA, `/api/capsule/${token}/state`);
    assertEq(stAfterEarly.sealed, false, 'capsule not sealed after not_ready refusal');
    assertEq(stAfterEarly.ready, { me: true, partner: false, both: false }, 'real ready flags after Camille is ready');

    await focusPoll(pageB);
    await pageB.waitForFunction(
      () => (document.querySelector('[data-testid=ready-message]')?.textContent || '').includes('Camille is ready'),
      null,
      { timeout: 12000 },
    );
    await pageB.locator('[data-testid=ready-panel]').scrollIntoViewIfNeeded();
    await shot(pageB, '14-mateo-partner-ready', { fullPage: false });
    await pageB.click('[data-testid=ready-toggle]');
    await pageB.waitForSelector('[data-testid=seal-button]', { timeout: 10000 });
    const msg = (await pageB.textContent('[data-testid=ready-message]')) || '';
    assert(/You are both ready/.test(msg), `expected both-ready message: ${msg}`);
    const stBoth = await apiJson(ctxB, `/api/capsule/${token}/state`);
    assertEq(stBoth.ready, { me: true, partner: true, both: true }, 'real ready flags when both are ready');
    await waitToastGone(pageB);
    await pageB.locator('[data-testid=seal-button]').scrollIntoViewIfNeeded();
    await shot(pageB, '15-both-ready-seal', { fullPage: false });
    return 'Camille ready -> waiting; early seal -> 409 not_ready; Mateo ready -> Seal button unlocked (real ready both)';
  });

  await step('Real sealing: confirmation, letter -> envelope -> seal animation (~3-4 s), contractual logs, sealed page', async () => {
    const sealLogFrom = collect.logs.text.length;
    await pageB.click('[data-testid=seal-button]');
    await pageB.waitForSelector('[data-testid=confirm-dialog]');
    // Observer on Camille's side: when does polling show her the sealing?
    await pageA.evaluate(() => {
      window.__sealSeen = null;
      const obs = new MutationObserver(() => {
        if (window.__sealSeen === null && document.querySelector('[data-testid=screen-sealed], [data-testid=seal-stage]')) {
          window.__sealSeen = Date.now();
          obs.disconnect();
        }
      });
      obs.observe(document.getElementById('view'), { childList: true, subtree: true });
    });
    await sleep(120);
    const t0 = Date.now();
    sealClickAt = t0;
    await pageB.click('[data-testid=confirm-dialog] [data-action=confirm]');
    await pageB.waitForSelector('[data-testid=seal-stage]', { timeout: 8000 });
    const frames = [
      [640, '16-anim-lettre'],
      [1010, '17-anim-pliage'],
      [1830, '18-anim-enveloppe'],
      [2960, '19-anim-sceau'],
    ];
    for (const [at, name] of frames) {
      const wait = at - (Date.now() - t0);
      if (wait > 0) await pageB.waitForTimeout(wait);
      await shot(pageB, name, { fullPage: false, type: 'jpeg', instant: true });
    }
    await pageB.waitForSelector('[data-testid=seal-stage]', { state: 'detached', timeout: 9000 });
    const elapsed = Date.now() - t0;
    await pageB.waitForSelector('[data-testid=screen-sealed]', { timeout: 5000 });
    assert(elapsed >= 3200 && elapsed <= 6500, `unexpected animation duration: ${elapsed} ms`);
    const stageFlag = await pageB.evaluate((tok) => sessionStorage.getItem(`capsule.sealAnim.${tok}`), token);
    assertEq(stageFlag, '1', 'animation-played-once flag');
    await waitToastGone(pageB);
    await pageB.evaluate(() => window.scrollTo(0, 0));
    await shot(pageB, '20-sealed-page-mateo');

    // Real contractual logs (CONTRACT.md §4.3).
    const slice = { text: collect.logs.text, err: collect.logs.err };
    const sealedLine = await waitForLog(slice, /^Capsule sealed: (\S+)$/m, { from: sealLogFrom, timeout: 10000 });
    sealedAt = sealedLine[1];
    const dlLine = await waitForLog(slice, /^Download: (\S+)$/m, { from: sealLogFrom, timeout: 5000 });
    downloadUrl = dlLine[1];
    const dirLine = await waitForLog(slice, /^Opening folder: (\S+)$/m, { from: sealLogFrom, timeout: 5000 });
    openToken = dirLine[1];
    const urlLine = await waitForLog(slice, /^Opening URL: (\S+)$/m, { from: sealLogFrom, timeout: 5000 });
    openUrl = urlLine[1];
    const shaLine = await waitForLog(slice, /^SHA-256: ([0-9a-f]{64})$/m, { from: sealLogFrom, timeout: 5000 });
    logSha = shaLine[1];
    const genLine = /^Archive generated: (\d+) entries, (\d+) media files, (\d+) bytes$/m.exec(collect.logs.text.slice(sealLogFrom));
    assert(genLine, '"Archive generated" line missing from the real logs');
    const logEntries = Number(genLine[1]);
    const logMedia = Number(genLine[2]);
    const logSize = Number(genLine[3]);
    assertEq(logEntries, 5, 'logged number of memories');
    assertEq(logMedia, 3, 'logged number of media');
    assert(logSize > 20000, `unexpected logged archive size: ${logSize}`);
    assert(/^[A-Za-z0-9_-]{40,}$/.test(openToken), `unexpected real opening token: ${openToken}`);
    assert(/^http:\/\/127\.0\.0\.1:\d+\/d\/[A-Za-z0-9_-]{40,}\/capsule-december-2027\.zip$/.test(downloadUrl), `unexpected real download URL: ${downloadUrl}`);
    assertEqual3(openUrl, `${archiveBase}/${openToken}/`, 'real opening URL (OPENING_PUBLIC_URL)');
    assert(Math.abs(new Date(sealedAt).getTime() - Date.now()) < 40000, `inconsistent real sealedAt: ${sealedAt}`);
    artifactSummary.seal = { sealedAt, downloadUrl, openToken, openUrl, sha256: logSha, archiveSize: logSize, entries: logEntries, media: logMedia };
    artifactSummary.animationMs = elapsed;
    return `animation ${elapsed} ms; real logs: ${logEntries} memories, ${logMedia} media, ${logSize} B, SHA ${logSha.slice(0, 12)}…, opening ${openUrl}`;
  });

  await step('Polling detection (~4 s): Camille sees the real sealing and lands on the sealed page', async () => {
    await pageA.waitForSelector('[data-testid=screen-sealed]', { timeout: 25000 });
    const seenAt = await pageA.evaluate(() => window.__sealSeen);
    assert(typeof seenAt === 'number', 'polling should have detected the sealing on Camille\'s side');
    const detectMs = seenAt - sealClickAt;
    assert(detectMs > 0 && detectMs <= 7000, `unexpected polling detection delay: ${detectMs} ms`);
    await pageA.waitForSelector('[data-testid=seal-stage]', { state: 'detached', timeout: 10000 }).catch(() => {});
    const text = (await pageA.textContent('[data-testid=screen-sealed]')) || '';
    assert(text.includes('Camille & Mateo'), 'both names appear on the seal');
    const shaA = ((await pageA.textContent('[data-testid=sha256]')) || '').trim();
    assertEq(shaA, logSha, 'SHA-256 displayed for Camille = real log');
    await pageA.evaluate(() => window.scrollTo(0, 0));
    await waitToastGone(pageA);
    await shot(pageA, '21-sealed-page-camille');
    const audit = await layoutAudit(pageA);
    assert(audit.overflow <= 1, `horizontal overflow of ${audit.overflow}px on the sealed page`);
    artifactSummary.pollDetectMs = detectMs;
    return `detected by polling ${detectMs} ms after Mateo's click (animation included before the page), matching SHA, targets < 44px: ${audit.small.length}`;
  });

  await step('Real sealed page: API state, displayed SHA, ZIP downloaded by the browser, file SHA = displayed = API = log', async () => {
    await pageB.bringToFront();
    assertEq(await pageB.locator('[data-testid=composer]').count(), 0, 'no composer after sealing');
    assertEq(await pageB.locator('[data-testid=entry-edit]').count(), 0, 'no Edit button after sealing');

    const state = await apiJson(ctxB, `/api/capsule/${token}/state`);
    assertEq(state.sealed, true, 'real state.sealed');
    assertEq(state.ready, undefined, 'no ready field after sealing');
    assertEq(state.sealedAt, sealedAt, 'API sealedAt = log');
    assertEq(state.download.url, downloadUrl, 'API download.url = log');
    assertEq(state.download.filename, 'capsule-december-2027.zip', 'API download.filename');
    assertEq(state.download.sizeBytes, artifactSummary.seal.archiveSize, 'API download.sizeBytes = log');
    assertEq(state.download.sha256, logSha, 'API download.sha256 = log');
    assertEq(state.opening.token, openToken, 'API opening.token = log');
    assertEq(state.opening.url, openUrl, 'API opening.url = log');

    const shaShown = ((await pageB.textContent('[data-testid=sha256]')) || '').trim();
    assert(/^[0-9a-f]{64}$/.test(shaShown), `invalid displayed SHA-256: ${shaShown}`);
    assertEqual3(shaShown, state.download.sha256, 'displayed SHA-256 = API');
    assertEqual3(shaShown, logSha, 'displayed SHA-256 = log');
    const fileName = ((await pageB.textContent('[data-testid=download-filename]')) || '').trim();
    assertEq(fileName, 'capsule-december-2027.zip', 'displayed file name');
    const sizeTxt = ((await pageB.textContent('[data-testid=download-size]')) || '').trim();
    assert(sizeTxt.length > 2, 'displayed file size');
    const tokenShown = ((await pageB.textContent('[data-testid=opening-token]')) || '').trim();
    assertEq(tokenShown, openToken, 'displayed opening token = log');
    const urlShown = ((await pageB.textContent('[data-testid=opening-url]')) || '').trim();
    assertEq(urlShown, openUrl, 'displayed opening URL = log');
    const dlHref = await pageB.getAttribute('[data-testid=download-zip]', 'href');
    assertEq(dlHref, downloadUrl, 'real download link');
    assertEq(await pageB.locator('[data-testid=opening-url]').evaluate((n) => n.tagName), 'A', 'clickable opening URL');
    const reminders = (await pageB.textContent('[data-testid=sealed-reminders]')) || '';
    for (const word of ['Drive', 'SHA-256', 'teardown']) assert(reminders.includes(word), `missing reminder: ${word}`);
    const cd = (await pageB.textContent('[data-testid=sealed-countdown]')) || '';
    assert(/\d/.test(cd) && /second/i.test(cd), `missing countdown: ${cd}`);

    await pageB.click('[data-testid=copy-opening-token]');
    await pageB.waitForTimeout(200);
    const clip = await pageB.evaluate(() => navigator.clipboard.readText());
    assertEq(clip, openToken, 'token copied to clipboard');
    await pageB.click('[data-testid=copy-sha]');
    await pageB.waitForTimeout(200);
    const clipSha = await pageB.evaluate(() => navigator.clipboard.readText());
    assertEq(clipSha, shaShown, 'SHA copied to clipboard');

    // REAL download by the browser (no fetch fallback).
    const [download] = await Promise.all([
      pageB.waitForEvent('download', { timeout: 15000 }),
      pageB.click('[data-testid=download-zip]'),
    ]);
    await download.saveAs(ZIP_PATH);
    const downloaded = download.suggestedFilename();
    assertEq(downloaded, 'capsule-december-2027.zip', 'file name downloaded by the browser');
    assert(existsSync(ZIP_PATH), 'downloaded ZIP missing');
    const zipBuf = readFileSync(ZIP_PATH);
    const shaFile = createHash('sha256').update(zipBuf).digest('hex');
    assertEq(shaFile, shaShown, 'SHA-256 of downloaded file = displayed SHA');
    assertEq(shaFile, state.download.sha256, 'SHA-256 of downloaded file = API state');
    assertEq(shaFile, logSha, 'SHA-256 of downloaded file = log');
    assertEq(zipBuf.length, state.download.sizeBytes, 'file size = API state');

    // Real ZIP contents (deflate, central directory).
    const zip = readZip(zipBuf);
    const names = zip.names;
    for (const required of ['robots.txt', '_headers', 'README.txt', `${openToken}/index.html`, `${openToken}/data.js`]) {
      assert(names.includes(required), `missing ZIP entry: ${required}`);
    }
    assert(names.some((n) => n.startsWith(`${openToken}/assets/`) && n.endsWith('.js')), 'archive JS bundles missing from the ZIP');
    assert(names.some((n) => n.startsWith(`${openToken}/assets/`) && n.endsWith('.css')), 'archive CSS missing from the ZIP');
    const robots = zip.map.get('robots.txt').data.toString('utf8');
    assert(/Disallow: \//.test(robots), 'ZIP robots.txt');
    const headers = zip.map.get('_headers').data.toString('utf8');
    assert(/X-Robots-Tag:\s*noindex/i.test(headers) && /X-Content-Type-Options:\s*nosniff/i.test(headers), 'ZIP _headers');
    const readme = zip.map.get('README.txt').data.toString('utf8');
    assert(readme.includes('TEMPORAL CAPSULE — SEALED ARCHIVE'), 'README.txt: English title');
    assert(readme.includes(`Opening URL: ${openUrl}`), 'README.txt: opening URL line');
    assert(readme.includes(`Opening token (folder): ${openToken}`), 'README.txt: opening token line');
    assert(readme.includes(`Opening date (UTC): ${OPEN_AT}`), 'README.txt: opening date line');
    assert(readme.includes(`Sealed at (UTC): ${sealedAt}`), 'README.txt: sealed-at line');
    assert(readme.includes('Contents: 5 memories, 3 media files'), 'README.txt: contents summary');
    assert(readme.includes('capsule serve-archive capsule-december-2027.zip'), 'README.txt: serve-archive instruction');
    assert(readme.includes(openToken) && readme.includes(openUrl), 'README.txt: opening token and URL');
    assert(readme.includes(OPEN_AT), 'README.txt: opening date');
    assert(!readme.includes(token), 'README.txt must not contain the capsule token');
    assert(!readme.includes(downloadUrl.split('/d/')[1].split('/')[0]), 'README.txt must not contain the download token');

    const mediaNames = names.filter((n) => n.startsWith(`${openToken}/media/`));
    assertEq(mediaNames.length, 3, `3 media expected in the ZIP: ${mediaNames.join(', ')}`);
    assert(mediaNames.includes(`${openToken}/media/${artifactSummary.photo.id}.jpg`), `normalised JPEG photo expected: ${mediaNames.join(', ')}`);
    assert(mediaNames.includes(`${openToken}/media/${artifactSummary.photoNoCaption.id}.jpg`), `normalised JPEG photo without caption expected: ${mediaNames.join(', ')}`);
    assert(mediaNames.includes(`${openToken}/media/${artifactSummary.audio.id}.mp3`), `converted MP3 audio expected: ${mediaNames.join(', ')}`);

    const dataText = zip.map.get(`${openToken}/data.js`).data.toString('utf8');
    assert(dataText.startsWith('window.__CAPSULE_ARCHIVE__ = '), 'exact prefix of real data.js');
    archiveData = JSON.parse(dataText.slice('window.__CAPSULE_ARCHIVE__ = '.length).trim().replace(/;$/, ''));
    assertEq(archiveData.version, 1, 'data.js version');
    assertEq(archiveData.openingAt, OPEN_AT, 'data.js openingAt = OPEN_AT');
    assertEq(archiveData.sealedAt, sealedAt, 'data.js sealedAt = log');
    assertEq(archiveData.entries.length, 5, '5 entries in data.js');
    assertEq(archiveData.entries.map((e) => e.kind), ['text', 'photo', 'photo', 'audio', 'text'], 'chronological order in data.js');
    assertEq(
      archiveData.entries.map((e) => e.author.name),
      ['Camille', 'Camille', 'Camille', 'Mateo', 'Mateo'],
      'authors in data.js',
    );
    assert(archiveData.entries[0].text.includes('Hand-retouched') && archiveData.entries[0].text.includes('attic of the house'), 'Camille\'s final text in data.js');
    assertEq(archiveData.entries[1].text, photoCaption, 'photo caption in data.js');
    assertEq(archiveData.entries[1].caption, photoCaption, 'photo caption field in data.js');
    assertEq(archiveData.entries[1].media, `media/${artifactSummary.photo.id}.jpg`, 'relative photo path in data.js');
    assertEq(archiveData.entries[1].mediaMime, 'image/jpeg', 'photo MIME in data.js');
    // Photo without caption: present in data.js with text="" and no caption (omitempty on the backend).
    assertEq(archiveData.entries[2].id, artifactSummary.photoNoCaption.id, 'photo without caption id in data.js');
    assertEq(archiveData.entries[2].text, '', 'text="" for the photo without caption in data.js');
    assertEq(archiveData.entries[2].caption ?? '', '', 'caption absent or empty for the photo without caption in data.js');
    assertEq(archiveData.entries[2].media, `media/${artifactSummary.photoNoCaption.id}.jpg`, 'relative photo without caption path in data.js');
    assertEq(archiveData.entries[2].mediaMime, 'image/jpeg', 'photo without caption MIME in data.js');
    assertEq(archiveData.entries[3].text, audioCaption, 'audio caption in data.js');
    assertEq(archiveData.entries[3].media, `media/${artifactSummary.audio.id}.mp3`, 'relative audio path in data.js');
    assertEq(archiveData.entries[3].mediaMime, 'audio/mpeg', 'audio MIME in data.js');
    assert(typeof archiveData.entries[3].durationMs === 'number' && archiveData.entries[3].durationMs > 500, `audio duration in data.js: ${archiveData.entries[3].durationMs}`);
    assertEq(archiveData.entries[4].text, mateoText, 'Mateo\'s text in data.js');
    assert(!dataText.includes(token), 'data.js must not contain the capsule token');
    assert(!dataText.includes('/api/capsule/'), 'data.js must not reference the collection API');

    archiveDataEntries = archiveData.entries;
    zipInfo = { bytes: zipBuf.length, sha256: shaFile, entries: names.length, mediaNames };
    artifactSummary.zip = { path: ZIP_PATH, bytes: zipBuf.length, sha256: shaFile, entries: names.length, mediaNames, downloadSuggested: downloaded };
    return `ZIP ${zipBuf.length} B downloaded by Edge (${download.suggestedFilename()}), ${names.length} entries, 3 media (${mediaNames.map((n) => n.split('/').pop()).join(', ')}), photo without caption data.js text="" caption absent, SHA identical displayed/API/log/file`;
  });

  await step('After sealing: no mutation possible (UI + real API 409 sealed), public download, recovery link still valid', async () => {
    for (const [label, page] of [
      ['Mateo', pageB],
      ['Camille', pageA],
    ]) {
      assertEq(await page.locator('[data-testid=composer]').count(), 0, `${label}: composer absent`);
      assertEq(await page.locator('[data-testid=composer-toggle]').count(), 0, `${label}: composer toggle button absent`);
      assertEq(await page.locator('[data-testid=entry-edit]').count(), 0, `${label}: Edit button absent`);
      assertEq(await page.locator('[data-testid=entry-delete]').count(), 0, `${label}: Delete button absent`);
      assertEq(await page.locator('[data-testid=ready-toggle]').count(), 0, `${label}: Ready button absent`);
      assertEq(await page.locator('[data-testid=seal-button]').count(), 0, `${label}: Seal button absent`);
    }

    // Public state without session: strictly 4 fields, no download/opening.
    const pub = await (await fetch(`${base}/api/capsule/${token}/state`)).json();
    assertEq(Object.keys(pub).sort(), ['canRegister', 'openAt', 'profileCount', 'sealed'], 'sealed public state keys');
    assertEq(pub.sealed, true, 'public state sealed');
    assertEq(pub.canRegister, false, 'public state canRegister=false');
    assertEq(pub.profileCount, 2, 'public state profileCount=2');
    assert(!('download' in pub) && !('opening' in pub), 'no link exposed without a session');

    // Registration after sealing refused.
    const regAfter = await fetch(`${base}/api/capsule/${token}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Latecomer', timezone: 'UTC' }),
    });
    assertEq(regAfter.status, 409, 'registration after sealing refused');
    assertEq((await regAfter.json()).error, 'sealed', 'sealed code on registration');

    // Mutations refused with Camille's real session.
    const postEntry = await ctxA.request.post(`${base}/api/capsule/${token}/entries`, {
      multipart: { kind: 'text', text: 'Attempt after sealing' },
    });
    const postInfo = await apiErrorInfo(postEntry);
    assertEq(postInfo.status, 409, 'POST entries after sealing refused');
    assertEq(postInfo.body?.error, 'sealed', 'sealed code on POST entries');

    const putEntry = await ctxA.request.put(`${base}/api/capsule/${token}/entries/${camilleTextId}`, {
      multipart: { text: 'Attempted edit after sealing' },
    });
    const putInfo = await apiErrorInfo(putEntry);
    assertEq(putInfo.status, 409, 'PUT entries after sealing refused');
    assertEq(putInfo.body?.error, 'sealed', 'sealed code on PUT entries');

    const delEntry = await ctxA.request.delete(`${base}/api/capsule/${token}/entries/${camilleTextId}`);
    const delInfo = await apiErrorInfo(delEntry);
    assertEq(delInfo.status, 409, 'DELETE entries after sealing refused');
    assertEq(delInfo.body?.error, 'sealed', 'sealed code on DELETE entries');

    for (const [label, sidCtx] of [
      ['Camille', ctxA],
      ['Mateo', ctxB],
    ]) {
      const readyAfter = await sidCtx.request.post(`${base}/api/capsule/${token}/ready`, { data: { ready: false } });
      const readyInfo = await apiErrorInfo(readyAfter);
      assertEq(readyInfo.status, 409, `POST ready after sealing refused (${label})`);
      assertEq(readyInfo.body?.error, 'sealed', `sealed code on ready (${label})`);
    }

    // Idempotent sealing: same payload, same SHA.
    const reseal = await ctxA.request.post(`${base}/api/capsule/${token}/seal`, { data: {} });
    assertEq(reseal.status(), 200, 'idempotent seal -> 200');
    const resealBody = await reseal.json();
    assertEq(resealBody.sealed, true, 'idempotent seal sealed=true');
    assertEq(resealBody.sealedAt, sealedAt, 'idempotent seal sealedAt unchanged');
    assertEq(resealBody.download.sha256, logSha, 'idempotent seal sha256 unchanged');
    assertEq(resealBody.download.url, downloadUrl, 'idempotent seal download.url unchanged');
    assertEq(resealBody.opening.token, openToken, 'idempotent seal opening.token unchanged');

    // Content intact after attempts.
    const tlFinal = await apiJson(ctxA, `/api/capsule/${token}/timeline`);
    assertEq(tlFinal.entries.length, 5, 'timeline unchanged after mutation attempts');
    const noCapFinal = tlFinal.entries.find((e) => e.id === artifactSummary.photoNoCaption.id);
    assert(noCapFinal && noCapFinal.kind === 'photo' && noCapFinal.text === '', 'photo without caption intact (text="") after attempts');
    const textFinalApi = tlFinal.entries.find((e) => e.id === camilleTextId);
    assert(
      textFinalApi && textFinalApi.text.replace(/\r\n/g, '\n') === textFinal,
      `Camille's text unchanged after attempts: ${JSON.stringify(textFinalApi?.text)}`,
    );
    assert(!JSON.stringify(tlFinal).includes('Attempt'), 'no trace of the attempts in the timeline');
    const ownPhoto = tlFinal.entries.find((e) => e.kind === 'photo' && !e.redacted);
    const mediaOwn = await ctxA.request.get(`${base}${ownPhoto.mediaUrl}`);
    assertEq(mediaOwn.status(), 200, 'own media still served after sealing');
    const partnerAudio = tlFinal.entries.find((e) => e.kind === 'audio' && e.redacted);
    const mediaPartner = await ctxA.request.get(`${base}/api/capsule/${token}/media/${partnerAudio.id}`);
    assertEq(mediaPartner.status(), 404, 'the other person\'s media still refused after sealing');

    // Public secret download without cookie + identical SHA; wrong token/file -> 404.
    const pubZip = await fetch(downloadUrl);
    assertEq(pubZip.status, 200, 'public download without cookie');
    assert((pubZip.headers.get('content-type') || '').includes('application/zip'), 'public ZIP Content-Type');
    assert(/attachment/.test(pubZip.headers.get('content-disposition') || ''), 'Content-Disposition attachment');
    assert((pubZip.headers.get('cache-control') || '').includes('no-store'), 'Cache-Control no-store on the ZIP');
    const pubBuf = Buffer.from(await pubZip.arrayBuffer());
    assertEq(pubBuf.length, zipInfo.bytes, 'public ZIP size = downloaded file');
    assertEq(createHash('sha256').update(pubBuf).digest('hex'), logSha, 'public ZIP SHA = log');
    const badToken = await fetch(`${base}/d/${'A'.repeat(43)}/capsule-december-2027.zip`);
    assertEq(badToken.status, 404, 'wrong download token -> 404');
    const badName = await fetch(downloadUrl.replace('capsule-december-2027.zip', 'other.zip'));
    assertEq(badName.status, 404, 'wrong file name -> 404');

    // The recovery link stays valid after sealing (new session).
    const ctxR = await newContext(browser, {});
    const pageR = await ctxR.newPage();
    watchPage('R', pageR);
    await pageR.goto(recoveryB);
    await pageR.waitForSelector('[data-testid=screen-sealed]', { timeout: 10000 });
    await pageR.waitForSelector('[data-testid=seal-stage]', { state: 'detached', timeout: 10000 }).catch(() => {});
    const txtR = (await pageR.textContent('[data-testid=screen-sealed]')) || '';
    // Names are displayed "logged-in profile & partner": Mateo sees "Mateo & Camille".
    assert(
      txtR.includes('Mateo & Camille') && txtR.includes('capsule-december-2027.zip'),
      `sealed page reachable through Mateo's recovery link (url ${pageR.url()}, text ${JSON.stringify(txtR.slice(0, 400))})`,
    );
    await ctxR.close();

    return 'UI without controls; real API: register/POST/PUT/DELETE/ready -> 409 sealed, idempotent seal 200, timeline intact, other person\'s media 404; public ZIP 200 identical SHA; recovery link valid';
  });

  await step('Real archive (serve-archive) before the deadline: sealed, redacted, 0 content, 0 media loaded, local requests only', async () => {
    archive = await startArchive(ZIP_PATH, archivePort);
    openUrl = `${archiveBase}/${openToken}/`;
    assertEq(archive.url, openUrl, 'real "Archive served" line');
    artifactSummary.archiveServeLog = archive.url;
    console.log(`Real archive server: ${archive.url} (port ${archive.port})`);

    // serve-archive protocol: robots, redirect, 404, headers.
    const robotsRes = await fetch(`${archiveBase}/robots.txt`);
    assertEq(robotsRes.status, 200, 'archive robots.txt');
    assert(/Disallow: \//.test(await robotsRes.text()), 'archive robots.txt content');
    const redirectRes = await fetch(`${archiveBase}/${openToken}`, { redirect: 'manual' });
    assertEq(redirectRes.status, 308, 'redirect /<token> -> /<token>/');
    assertEq(redirectRes.headers.get('location'), `/${openToken}/`, 'redirect target');
    const unknownRes = await fetch(`${archiveBase}/unknown-route`);
    assertEq(unknownRes.status, 404, 'unknown archive route -> 404');
    const indexRes = await fetch(openUrl);
    assertEq(indexRes.status, 200, 'archive index 200');
    assert(/noindex/i.test(indexRes.headers.get('x-robots-tag') || ''), 'X-Robots-Tag noindex on the archive');
    assertEq(indexRes.headers.get('x-content-type-options'), 'nosniff', 'X-Content-Type-Options nosniff');
    assert((indexRes.headers.get('cache-control') || '').includes('no-cache'), 'Cache-Control no-cache on index.html');
    const dataRes = await fetch(`${openUrl}data.js`);
    assertEq(dataRes.status, 200, 'archive data.js 200');
    assert((dataRes.headers.get('cache-control') || '').includes('no-cache'), 'Cache-Control no-cache on data.js');

    const remaining = OPENING_AT_MS - Date.now();
    assert(remaining > 2500, `deadline too close to verify the archive before opening (${remaining} ms): increase E2E_OPEN_DELAY_MS`);
    console.log(`  (archive before opening: ${Math.round(remaining / 1000)} s remaining)`);

    ctxC = await newContext(browser, { timezoneId: 'Europe/Paris' });
    pageC = await ctxC.newPage();
    watchPage('C', pageC);
    reqC = [];
    pageC.on('request', (r) => reqC.push(r.url()));

    await pageC.goto(openUrl);
    await pageC.waitForSelector('[data-testid=sealed-list]', { timeout: 10000 });
    assertEq(new URL(pageC.url()).pathname, `/${openToken}/`, 'URL under /<openingToken>/');
    const info = await pageC.evaluate(() => {
      const root = document.getElementById('archive-app');
      const attrs = [...root.querySelectorAll('[src],[href],[poster],[data]')].map(
        (n) => n.getAttribute('src') || n.getAttribute('href') || n.getAttribute('poster') || n.getAttribute('data') || '',
      );
      return {
        html: root.innerHTML,
        text: root.innerText,
        redacted: root.querySelectorAll('[data-testid=archive-redacted-card]').length,
        mediaNodes: root.querySelectorAll('img,audio,video,source,iframe,object,embed').length,
        attrs,
        opened: !!root.querySelector('[data-testid=archive-opened]'),
        countdown: root.querySelector('[data-testid=archive-countdown]')?.textContent || '',
        seal: root.querySelectorAll('[data-testid=wax-seal]').length,
      };
    });
    assertEq(info.redacted, 5, '5 redacted cards before opening');
    assertEq(info.mediaNodes, 0, 'no media node before opening');
    assert(!info.opened, 'no content revealed before opening');
    assert(info.seal >= 1 && /to open in december 2027/i.test(info.html), 'wax seal with expected text');
    assert(/\d/.test(info.countdown) && /second/i.test(info.countdown), `expected countdown: ${info.countdown}`);
    for (const marker of MARKERS) {
      assert(!info.html.includes(marker), `innerHTML leak before opening: ${marker}`);
      assert(!info.text.includes(marker), `text leak before opening: ${marker}`);
    }
    assert(!info.html.includes('./media/') && !info.attrs.some((a) => a.includes('media')), 'no media reference before opening');
    const apiReqs = reqC.filter((u) => /\/api\/|\/d\/|\/recover\//.test(u));
    assertEq(apiReqs, [], 'no API/download/recovery call from the archive');
    const mediaReqs = reqC.filter((u) => u.includes('/media/'));
    assertEq(mediaReqs, [], 'no media loaded before opening');
    const foreign = reqC.filter((u) => !u.startsWith(openUrl));
    assertEq(foreign, [], 'all requests stay inside the archive folder');
    const collectReqs = reqC.filter((u) => u.startsWith(base));
    assertEq(collectReqs, [], 'no request to the collection server from the archive');
    assert(/Camille/.test(info.text) && /Mateo/.test(info.text), 'author names are visible');
    assert(/France/.test(info.text) && /Mexico/.test(info.text), 'time zone labels are visible');

    // Per-card decorative structure: 5 redacted cards with the 3 distinct variants in chronological order.
    const archiveCards = await inspectRedactedCards(pageC, { archive: true });
    assertRedactedVariantCards(
      archiveCards,
      ['text', 'photo', 'photo', 'audio', 'text'],
      'Content sealed until opening day.',
      'Archive',
    );

    await shot(pageC, '22-archive-sealed');
    const audit = await layoutAudit(pageC);
    assert(audit.overflow <= 1, `horizontal overflow of ${audit.overflow}px on the sealed archive`);

    reqCountSealed = reqC.length;
    originBefore = await pageC.evaluate(() => performance.timeOrigin);
    return `5 redacted cards with distinct variants (text/photo/audio in chronological order), 0 media, ${reqC.length} local requests (assets + data.js), ${Math.round(remaining / 1000)} s before deadline, targets < 44px: ${audit.small.length}`;
  });

  await step('Real archive: automatic reveal at the deadline WITHOUT reload (decoded photo, audio with player, France/Mexico dates)', async () => {
    const timeout = Math.max(15000, OPENING_AT_MS - Date.now() + 15000);
    await pageC.waitForSelector('[data-testid=archive-opened]', { timeout });
    const revealAt = Date.now();
    const revealLagMs = revealAt - OPENING_AT_MS;
    assert(revealLagMs >= -250 && revealLagMs <= 4500, `reveal outside the window after the deadline: ${revealLagMs} ms`);
    const originAfter = await pageC.evaluate(() => performance.timeOrigin);
    assertEq(originAfter, originBefore, 'the reveal must happen without a reload (timeOrigin unchanged)');
    assertEq(await pageC.locator('[data-testid=archive-redacted-card]').count(), 0, 'no redacted card left after opening');

    // Scroll to trigger lazy loading of the photos.
    await pageC.evaluate(async () => {
      const stepY = window.innerHeight * 0.6;
      for (let y = 0; y <= document.body.scrollHeight + stepY; y += stepY) {
        window.scrollTo(0, y);
        await new Promise((r) => setTimeout(r, 150));
      }
      window.scrollTo(0, document.body.scrollHeight);
    });
    await pageC.waitForFunction(
      () => {
        const img = document.querySelector('[data-testid=archive-photo]');
        return !!img && img.complete && img.naturalWidth > 0;
      },
      null,
      { timeout: 15000 },
    );
    await pageC.waitForFunction(
      () => {
        const a = document.querySelector('[data-testid=archive-audio]');
        return !!a && (a.readyState >= 1 || !!a.error);
      },
      null,
      { timeout: 15000 },
    );
    await pageC.waitForTimeout(400);
    const opened = await pageC.evaluate(() => {
      const root = document.getElementById('archive-app');
      const cards = [...root.querySelectorAll('[data-testid=archive-entry-card]')].map((card) => {
        const img = card.querySelector('[data-testid=archive-photo]');
        const audio = card.querySelector('[data-testid=archive-audio]');
        return {
          kind: card.dataset.kind,
          author: card.querySelector('.entry__author-name')?.textContent || '',
          date: card.querySelector('.entry__date')?.textContent || '',
          text: card.querySelector('[data-testid=archive-text]')?.textContent || '',
          caption: card.querySelector('.entry__caption')?.textContent || '',
          imgSrc: img ? img.getAttribute('src') : null,
          imgOk: img ? img.complete && img.naturalWidth > 0 : null,
          imgW: img ? img.naturalWidth : null,
          imgH: img ? img.naturalHeight : null,
          audioSrc: audio ? audio.getAttribute('src') : null,
          audioControls: audio ? audio.controls : null,
          audioReadyState: audio ? audio.readyState : null,
          audioDuration: audio ? audio.duration : null,
          audioError: audio && audio.error ? audio.error.code : null,
          audioPaused: audio ? audio.paused : null,
          duration: card.querySelector('.entry__meta')?.textContent || '',
        };
      });
      return { cards, text: root.innerText, announcer: root.querySelector('[data-testid=archive-announcer]')?.textContent || '' };
    });
    assertEq(opened.cards.map((c) => c.kind), ['text', 'photo', 'photo', 'audio', 'text'], 'chronological order of the memories');
    assertEq(opened.cards.map((c) => c.author), ['Camille', 'Camille', 'Camille', 'Mateo', 'Mateo'], 'authors in order');
    const tzs = ['Europe/Paris', 'Europe/Paris', 'Europe/Paris', 'America/Mexico_City', 'America/Mexico_City'];
    archiveDataEntries.forEach((e, i) => {
      const expected = expectedEntryDate(e.createdAt, tzs[i]);
      assert(opened.cards[i].date.includes(expected), `localised date card ${i}: expected "${expected}", saw "${opened.cards[i].date}"`);
    });
    assert(
      opened.cards[0].date.includes('France') && opened.cards[1].date.includes('France') && opened.cards[2].date.includes('France'),
      'France label on Camille\'s cards',
    );
    assert(opened.cards[3].date.includes('Mexico') && opened.cards[4].date.includes('Mexico'), 'Mexico label on Mateo\'s cards');
    assert(opened.cards[0].text.includes('Hand-retouched') && opened.cards[0].text.includes('attic of the house'), 'Camille\'s full text');
    assert(opened.cards[1].caption.includes('morning light'), 'photo caption');
    assertEq(opened.cards[1].imgSrc, `./media/${artifactSummary.photo.id}.jpg`, 'relative photo path');
    assertEq(opened.cards[1].imgOk, true, 'photo loaded and decoded');
    assertEq(Math.max(opened.cards[1].imgW, opened.cards[1].imgH), 2048, 'photo decoded at 2048 px');
    // Photo without caption: displayed and decoded in the archive, without figcaption.
    assertEq(opened.cards[2].caption, '', 'no caption displayed for the photo without caption in the archive');
    assertEq(opened.cards[2].imgSrc, `./media/${artifactSummary.photoNoCaption.id}.jpg`, 'relative path of the photo without caption');
    assertEq(opened.cards[2].imgOk, true, 'photo without caption loaded and decoded');
    assertEq(Math.max(opened.cards[2].imgW, opened.cards[2].imgH), 2048, 'photo without caption decoded at 2048 px');
    assert(opened.cards[3].caption.includes('secret of the butterflies'), 'audio caption');
    assertEq(opened.cards[3].audioSrc, `./media/${artifactSummary.audio.id}.mp3`, 'relative audio path');
    assertEq(opened.cards[3].audioControls, true, 'audio player with controls');
    assertEq(opened.cards[3].audioError, null, 'no audio decoding error');
    assert(typeof opened.cards[3].audioDuration === 'number' && opened.cards[3].audioDuration > 0.5, `audio duration decoded by Edge: ${opened.cards[3].audioDuration}`);
    assert(/Duration/.test(opened.cards[3].duration), 'displayed audio duration');
    assert(opened.cards[4].text.includes('lots of cinnamon'), 'Mateo\'s full text');
    assert(/memories are now revealed/i.test(opened.announcer), 'aria-live reveal announcement');
    for (const marker of MARKERS) {
      assert(opened.text.includes(marker), `revealed content missing: ${marker}`);
    }

    // Range request support on the audio (serve-archive / http.ServeContent).
    const audioUrl = `${openUrl}media/${artifactSummary.audio.id}.mp3`;
    const rangeRes = await fetch(audioUrl, { headers: { Range: 'bytes=0-99' } });
    assertEq(rangeRes.status, 206, 'Range request on the audio -> 206');
    assert(/^bytes 0-99\//.test(rangeRes.headers.get('content-range') || ''), `unexpected Content-Range: ${rangeRes.headers.get('content-range')}`);
    assertEq((await rangeRes.arrayBuffer()).byteLength, 100, 'Range response length');
    const audioHead = await fetch(audioUrl);
    assert((audioHead.headers.get('cache-control') || '').includes('max-age=3600'), 'archive media Cache-Control');
    assert(/^audio\/mpeg/.test(audioHead.headers.get('content-type') || ''), `archive audio Content-Type: ${audioHead.headers.get('content-type')}`);

    const mediaBefore = reqC.slice(0, reqCountSealed).filter((u) => u.includes('/media/'));
    const mediaAfter = reqC.slice(reqCountSealed).filter((u) => u.includes('/media/'));
    assertEq(mediaBefore, [], 'no media requested before the reveal');
    assert(mediaAfter.length >= 3, `media requested after reveal: ${mediaAfter.length}`);
    assert(reqC.slice(reqCountSealed).every((u) => u.startsWith(openUrl)), 'reveal requests stay local to the archive');
    assertEq(reqC.filter((u) => u.startsWith(base)), [], 'no request to the collection server from the archive');
    assertEq(reqC.filter((u) => /\/api\/|\/d\/|\/recover\//.test(u)), [], 'no API/download/recovery call from the archive');

    await pageC.evaluate(() => window.scrollTo(0, 0));
    await pageC.waitForTimeout(900);
    await shot(pageC, '23-archive-opened');
    const audit = await layoutAudit(pageC);
    assert(audit.overflow <= 1, `horizontal overflow of ${audit.overflow}px on the opened archive`);

    // Wide (desktop) view of the real opened archive.
    const ctxD = await newContext(browser, { desktop: true, viewport: { width: 1280, height: 900 }, dsf: 1 });
    const pageD = await ctxD.newPage();
    watchPage('D', pageD);
    await pageD.goto(openUrl);
    await pageD.waitForSelector('[data-testid=archive-opened]', { timeout: 8000 });
    await pageD.evaluate(async () => {
      for (let y = 0; y <= document.body.scrollHeight; y += 500) {
        window.scrollTo(0, y);
        await new Promise((r) => setTimeout(r, 130));
      }
    });
    await pageD.waitForFunction(
      () => {
        const img = document.querySelector('[data-testid=archive-photo]');
        return !!img && img.complete && img.naturalWidth > 0;
      },
      null,
      { timeout: 10000 },
    );
    await pageD.evaluate(() => window.scrollTo(0, 0));
    await pageD.waitForTimeout(900);
    await shot(pageD, '24-archive-opened-desktop');
    await ctxD.close();
    await ctxC.close();

    artifactSummary.archive = {
      revealLagMs,
      audioDuration: opened.cards[3].audioDuration,
      mediaAfter: mediaAfter.length,
    };
    return `revealed ${revealLagMs} ms after the deadline without reload, 5 complete cards (including photo without caption displayed and decoded), 2048 px photos decoded, MP3 audio ${opened.cards[3].audioDuration.toFixed(2)} s with controls, Range 206, exact France/Mexico dates, ${mediaAfter.length} local media`;
  });

  await step('Real log consistency and no JavaScript errors', async () => {
    const lines = logLines(collect.logs.text);
    for (const expected of [
      `Capsule ready: ${capsuleUrl}`,
      `Capsule sealed: ${sealedAt}`,
      `Download: ${downloadUrl}`,
      `Opening folder: ${openToken}`,
      `Opening URL: ${openUrl}`,
      `SHA-256: ${logSha}`,
      'Archive generated: 5 entries, 3 media files,',
    ]) {
      assert(lines.some((l) => l === expected || l.startsWith(expected)), `missing log line: ${expected}`);
    }
    assert(!collect.logs.text.includes(BACKUP_PASSWORD), 'the backup password must never appear in the logs');
    assert(!collect.logs.err.trim(), `collection server stderr not empty: ${collect.logs.err}`);
    const archiveLines = logLines(archive.logs.text);
    assert(
      archiveLines.includes(`Archive served: ${openUrl}`),
      `serve-archive log: "Archive served: ${openUrl}" expected, saw ${JSON.stringify(archiveLines)}`,
    );
    assert(!archive.logs.err.trim(), `serve-archive stderr not empty: ${archive.logs.err}`);
    assertEq(consoleErrors, [], 'no JavaScript error in the pages');
    return `${lines.length} collection log lines + ${archiveLines.length} archive log line(s) compliant, 0 JS error`;
  });

  function assertEqual3(a, b, label) {
    if (a !== b) throw new Error(`${label}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
  }
}

// ------------------------------------------------------------------ execution

let exitCode = 0;
let failure = null;

try {
  await main();
  console.log('\nAll real E2E scenarios passed.');
} catch (err) {
  exitCode = 1;
  failure = String(err?.stack || err);
  console.error('\nE2E real FAILED:', err?.message || err);
  // Diagnostic screenshots (best effort) if the pages are still open.
  for (const [name, page] of [
    ['debug-failure-A', pageA],
    ['debug-failure-B', pageB],
    ['debug-failure-C', pageC],
  ]) {
    try {
      if (page && !page.isClosed()) {
        await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: false });
        screenshots.push(`${name}.png`);
      }
    } catch {
      /* ignore */
    }
  }
} finally {
  try {
    if (browser) await browser.close();
  } catch {
    /* ignore */
  }
  const collectStopped = await stopChild(collect?.logs);
  const archiveStopped = await stopChild(archive?.logs);
  await sleep(300);

  // Delete the temporary DATA_DIR (Windows retries).
  const dataDir = artifactSummary.dataDir;
  if (dataDir) {
    try {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
    } catch {
      /* ignore */
    }
  }
  const tempDataDirsLeft = dataDir && existsSync(dataDir) ? [dataDir] : [];
  if (dataDir && existsSync(dataDir)) {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
  }
  // Temporary folders left by the killed servers (serve-archive extraction, staging).
  const tempAfter = [...listTempDirs('capsule-archive-'), ...listTempDirs('capsule-e2e-real-')];
  const newTempDirs = tempAfter.filter((n) => !archiveTempBefore.has(n));
  for (const n of newTempDirs) {
    try {
      rmSync(join(tmpdir(), n), { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
    } catch {
      /* ignore */
    }
  }
  const tempDirsLeft = [...listTempDirs('capsule-archive-'), ...listTempDirs('capsule-e2e-real-')].filter(
    (n) => !archiveTempBefore.has(n),
  );

  const summary = {
    date: new Date().toISOString(),
    mode: 'real',
    backend: 'capsule.exe (Go, PocketBase, API + embedded front) + capsule.exe serve-archive',
    browser: 'Microsoft Edge (playwright-core, channel msedge, headless)',
    viewport: '390×844 @2x (mobile), 1280×900 (desktop archive)',
    ok: exitCode === 0,
    failure,
    durationMs: results.reduce((acc, r) => acc + (r.ms || 0), 0),
    openAt: OPEN_AT,
    collectUrl: artifactSummary.capsuleUrl || null,
    archiveUrl: openUrl ? `${archiveBase}/${openToken}/` : null,
    artifacts: { ...artifactSummary, zipPath: zipInfo ? ZIP_PATH : undefined },
    results,
    screenshots,
    browserErrors: consoleErrors,
    cleanup: {
      collectStopped,
      archiveStopped,
      dataDirRemoved: !dataDir || !existsSync(dataDir),
      tempDataDirsLeft,
      tempArchiveDirsRemoved: newTempDirs,
      tempArchiveDirsLeft: tempDirsLeft,
    },
    logs: {
      collect: logLines(collect?.logs.text || ''),
      collectStderr: (collect?.logs.err || '').trim(),
      archive: logLines(archive?.logs.text || ''),
      archiveStderr: (archive?.logs.err || '').trim(),
    },
  };
  mkdirSync(ART, { recursive: true });
  writeFileSync(join(ART, 'report-real.json'), JSON.stringify(summary, null, 2));
  console.log(`Report: ${join(ART, 'report-real.json')}`);
  console.log(
    `Cleanup: collect stopped=${collectStopped}, archive stopped=${archiveStopped}, DATA_DIR removed=${summary.cleanup.dataDirRemoved}, temp dirs left=${tempDirsLeft.length}`,
  );
  process.exit(exitCode);
}
