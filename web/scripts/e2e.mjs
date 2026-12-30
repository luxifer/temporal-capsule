// End-to-end test (real Edge browser via playwright-core):
// two profiles, text/photo/audio content, offline draft + sync,
// strict redaction, edit/delete, two-person confirmation, animated sealing,
// sealed page + ZIP + SHA-256, sealed archive before/after opening without
// reload, no network, missing data, reduced motion.
// Usage: `npm run test:e2e` (starts the mock on port 8123 then stops it).

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import {
  assert,
  assertEq,
  createRunner,
  expectedEntryDate,
  layoutAudit,
  listZipEntries,
  writeTestPhoto,
} from './e2e-lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(HERE, '..');
const ART = join(WEB, 'test-artifacts');
const SHOTS = join(ART, 'screens');
const PORT = 8123;
const BASE = `http://localhost:${PORT}`;
const TOKEN = 'demo-capsule';
const OPENING = 'opening-december-2027';
const CAPSULE_URL = `${BASE}/c/${TOKEN}/`;
const ARCHIVE_URL = `${BASE}/${OPENING}/`;
const PROFILE_DIR = process.env.E2E_PROFILE_DIR || join(ART, 'edge-profile');

const MARKERS = [
  'attic of the house',
  'Touched up by hand',
  'morning light',
  'secret of the butterflies',
  'lots of cinnamon',
];
// Mateo's content that must never appear on Camille's side (collection).
const PARTNER_MARKERS = ['secret of the butterflies', 'lots of cinnamon'];

const REDACTED_LABELS = { text: 'Sealed text', photo: 'Sealed photo', audio: 'Sealed audio' };
const REDACTED_SHAPES = ['text', 'photo', 'audio'];
const TIMELINE_REDACTED_NOTE = 'Content sealed until the capsule opens.';
const ARCHIVE_REDACTED_NOTE = 'Content sealed until opening day.';

const { step, results } = createRunner();
let browser = null;
let server = null;
const screenshots = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function shot(page, name, opts = {}) {
  const type = opts.type || 'png';
  const ext = type === 'jpeg' ? 'jpg' : 'png';
  // Let the screen fade-in (~0.35 s) finish for crisp screenshots;
  // the seal animation phases pass `instant: true`.
  if (!opts.instant) await page.waitForTimeout(opts.settle ?? 420);
  const path = join(SHOTS, `${name}.${ext}`);
  await page.screenshot({ path, fullPage: opts.fullPage !== false, type, ...(type === 'jpeg' ? { quality: 90 } : {}) });
  screenshots.push(`${name}.${ext}`);
  return path;
}

async function mockState() {
  const res = await fetch(`${BASE}/__mock/state`);
  assert(res.ok, 'unreadable mock state');
  return await res.json();
}

async function mockPost(path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  assert(res.ok, `POST ${path} -> ${res.status}`);
  return await res.json();
}

function startServer() {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [join(HERE, 'mock-server.mjs'), '--port', String(PORT)], {
      cwd: WEB,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const onData = (chunk) => {
      out += chunk.toString();
      if (out.includes('OPEN_AT =')) resolvePromise(child);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (chunk) => {
      out += chunk.toString();
      process.stderr.write(`[mock:err] ${chunk}`);
    });
    child.on('exit', (code) => {
      if (!out.includes('OPEN_AT =')) reject(new Error(`mock stopped (${code}): ${out}`));
    });
    setTimeout(() => reject(new Error(`mock did not start: ${out}`)), 10000);
  });
}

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

// ------------------------------------------------------------------ registration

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
  assert(url.startsWith(`${BASE}/recover/`), `unexpected recovery URL: ${url}`);
  assert(await page.isDisabled('[data-testid=recovery-continue]'), 'Continue must be disabled before the box is checked');
  return { url, tz };
}

async function leaveRecovery(page) {
  await page.check('[data-testid=recovery-check]');
  assert(!(await page.isDisabled('[data-testid=recovery-continue]')), 'Continue must be enabled after the box is checked');
  await page.click('[data-testid=recovery-continue]');
  await page.waitForSelector('[data-testid=screen-collecte]', { timeout: 10000 });
  await page.waitForSelector('[data-testid=timeline-empty], [data-testid=entry-card]', { timeout: 10000 });
}

// ------------------------------------------------------------------ composer

async function openComposer(page) {
  if (await page.locator('#composer-body').isVisible()) return;
  await page.click('[data-testid=composer-toggle]');
  await page.waitForSelector('#composer-body', { state: 'visible' });
}

async function submitComposer(page) {
  await page.click('[data-testid=composer-submit]');
  await page.waitForSelector('#composer-body', { state: 'hidden', timeout: 20000 });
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

/** Waits for the global toast to disappear (4.2 s) so screenshots are not hidden. */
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

// ------------------------------------------------------------------ caption / draft helpers

/** IndexedDB drafts (or [] if the database does not exist yet) - without creating the database. */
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

/** Capsule timeline on the API side (mock) via the context cookie. */
async function timelineJson(context) {
  const res = await context.request.get(`${BASE}/api/capsule/${TOKEN}/timeline`);
  assert(res.ok(), `GET timeline -> ${res.status()}`);
  return await res.json();
}

// ------------------------------------------------------------------ redaction structure helpers

/**
 * Runs in the browser: inspects the decorative redaction of each redacted card.
 * `bodySelector` targets the `.entry__redacted` wrapper inside each card
 * (collection: [data-testid=redacted-content]; archive: .entry__redacted).
 */
function collectRedactedFramesInPage({ cardSelector, bodySelector }) {
  const MEDIA_SELECTOR = 'img, audio, video, source, iframe, object, embed, canvas, picture, [src], [href]';
  const SHAPE_SELECTOR = {
    text: '.redacted-text__lines',
    photo: '.redacted-photo__frame',
    audio: '.redacted-audio__wave',
  };
  const LABEL_SELECTOR = {
    text: '.redacted-text__label',
    photo: '.redacted-photo__label',
    audio: '.redacted-audio__label',
  };
  return [...document.querySelectorAll(cardSelector)].map((card) => {
    const body = card.querySelector(bodySelector);
    const root = body ? body.querySelector(':scope > .redacted') : null;
    const kind = card.dataset.kind || '';
    const shapeSel = SHAPE_SELECTOR[kind] || '';
    const shape = root && shapeSel ? root.querySelector(shapeSel) : null;
    const labelEl = root && LABEL_SELECTOR[kind] ? root.querySelector(LABEL_SELECTOR[kind]) : null;
    const noteEl = body ? body.querySelector(':scope > .redacted-note') : null;
    return {
      kind,
      hasRoot: !!root,
      rootClass: root ? root.className : '',
      ariaHidden: root ? root.getAttribute('aria-hidden') : null,
      shapes: {
        text: !!(root && root.querySelector('.redacted-text__lines')),
        photo: !!(root && root.querySelector('.redacted-photo__frame')),
        audio: !!(root && root.querySelector('.redacted-audio__wave')),
      },
      label: labelEl ? (labelEl.textContent || '').trim() : null,
      note: noteEl ? (noteEl.textContent || '').trim() : null,
      legacyBars: card.querySelectorAll('.redacted-bars, .redacted-bar').length,
      shapeMedia: shape ? shape.querySelectorAll(MEDIA_SELECTOR).length : -1,
      shapeDigits: shape ? /\d/.test(shape.textContent || '') : null,
      audioBars: root ? root.querySelectorAll('.redacted-audio__bar').length : 0,
      audioStrike: !!(root && root.querySelector('.redacted-audio__strike')),
      textWords: root ? root.querySelectorAll('.redacted-text__word').length : 0,
      hasSeal: !!(root && root.querySelector('.redacted-photo__seal')),
      hasTape: !!(root && root.querySelector('.redacted-photo__tape')),
    };
  });
}

/** Verifies the per-card decorative redaction variants (text / photo / audio). */
function assertRedactedVariant(frames, expectedKinds, expectedNote, contextLabel) {
  assertEq(frames.length, expectedKinds.length, `${contextLabel}: number of redacted cards`);
  assertEq(frames.map((f) => f.kind), expectedKinds, `${contextLabel}: kinds in chronological order`);
  frames.forEach((f, i) => {
    const kind = expectedKinds[i];
    const where = `${contextLabel}, card ${i + 1} (${kind})`;
    assert(f.hasRoot, `${where}: .redacted root missing`);
    assert(
      String(f.rootClass || '').split(/\s+/).includes(`redacted--${kind}`),
      `${where}: root must carry the class redacted--${kind} (got "${f.rootClass}")`,
    );
    assertEq(f.ariaHidden, 'true', `${where}: aria-hidden on .redacted`);
    for (const shape of REDACTED_SHAPES) {
      assertEq(f.shapes[shape], shape === kind, `${where}: shape ${shape} present only for its own kind`);
    }
    assertEq(f.legacyBars, 0, `${where}: no legacy .redacted-bars/.redacted-bar`);
    assertEq(f.label, REDACTED_LABELS[kind], `${where}: label`);
    assert(
      typeof f.note === 'string' && f.note.includes(expectedNote),
      `${where}: note must contain "${expectedNote}" (got ${JSON.stringify(f.note)})`,
    );
    assertEq(f.shapeMedia, 0, `${where}: no media-like node inside the decorative shape`);
    assertEq(f.shapeDigits, false, `${where}: no digit in the decorative shape (no fake duration)`);
    if (kind === 'audio') {
      assert(f.audioBars >= 12, `${where}: at least 12 .redacted-audio__bar (got ${f.audioBars})`);
      assert(f.audioStrike, `${where}: .redacted-audio__strike present`);
    } else if (kind === 'text') {
      assert(f.textWords >= 8, `${where}: at least 8 .redacted-text__word (got ${f.textWords})`);
    } else if (kind === 'photo') {
      assert(f.hasSeal, `${where}: .redacted-photo__seal present`);
      assert(f.hasTape, `${where}: .redacted-photo__tape present`);
    }
  });
}

// ------------------------------------------------------------------ main test

async function main() {
  rmSync(SHOTS, { recursive: true, force: true });
  rmSync(PROFILE_DIR, { recursive: true, force: true });
  mkdirSync(SHOTS, { recursive: true });
  const photoPath = join(ART, 'photo-test.png');
  const photoBytes = writeTestPhoto(photoPath, 2400, 1600);
  console.log(`Test photo: 2400×1600, ${photoBytes} bytes`);

  server = await startServer();
  browser = await chromium.launch({
    channel: 'msedge',
    headless: true,
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });

  const ctxA = await newContext(browser, { timezoneId: 'Europe/Paris' });
  const ctxB = await newContext(browser, { timezoneId: 'America/Mexico_City' });
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  const consoleErrors = [];
  for (const [tag, page] of [['A', pageA], ['B', pageB]]) {
    page.on('pageerror', (err) => consoleErrors.push(`${tag}: ${err.message}`));
  }
  const reqA = [];
  pageA.on('request', (r) => reqA.push(r.url()));
  const writes = { A: [], B: [] };
  for (const [tag, page] of [
    ['A', pageA],
    ['B', pageB],
  ]) {
    page.on('request', (r) => {
      if (!['GET', 'HEAD', 'OPTIONS'].includes(r.method())) {
        writes[tag].push({ method: r.method(), url: r.url(), at: Date.now() });
      }
    });
  }

  let recoveryA = '';
  let recoveryB = '';

  await step('Registration profile 1 (Camille, France) + mandatory recovery link', async () => {
    await pageA.goto(CAPSULE_URL);
    await pageA.waitForSelector('[data-testid=screen-register]');
    await shot(pageA, '01-register');
    const reg = await fillRegister(pageA, 'Camille', 'France');
    recoveryA = reg.url;
    await shot(pageA, '02-recovery');
    await leaveRecovery(pageA);
    await shot(pageA, '03-timeline-empty');
    const writeErr = await layoutAudit(pageA);
    return `time zone ${reg.tz}, overflow ${writeErr.overflow}px, small targets ${writeErr.small.length}`;
  });

  await step('Registration profile 2 (Mateo, Mexico) + full capsule for a 3rd visitor', async () => {
    await pageB.goto(CAPSULE_URL);
    await pageB.waitForSelector('[data-testid=screen-register]');
    const places = await pageB.textContent('.places-line');
    assert(/one place remains/i.test(places || ''), `unexpected places text: ${places}`);
    const reg = await fillRegister(pageB, 'Mateo', 'Mexico');
    recoveryB = reg.url;
    await leaveRecovery(pageB);
    await shot(pageB, '04-timeline-mateo-empty');
    // 3rd visitor without a session: "capsule full" screen + recovery link explanation.
    const ctxC = await newContext(browser, {});
    const pageC = await ctxC.newPage();
    await pageC.goto(CAPSULE_URL);
    await pageC.waitForSelector('[data-testid=screen-full]', { timeout: 10000 });
    const fullText = (await pageC.textContent('[data-testid=screen-full]')) || '';
    assert(/recovery link/i.test(fullText), 'the capsule full screen must explain the recovery link');
    await shot(pageC, '05-capsule-complete');
    // Camille's recovery link: finds her session again in a fresh browser.
    await pageC.goto(recoveryA);
    await pageC.waitForSelector('[data-testid=screen-collecte]', { timeout: 10000 });
    const hello = (await pageC.textContent('.collecte-hero__title')) || '';
    assert(hello.includes('Camille'), `the recovery link must reconnect Camille, saw: ${hello}`);
    await ctxC.close();
    return `recovery link works, Mateo profile time zone ${reg.tz}`;
  });

  const textV1 =
    'The day we discovered the attic of the house in the countryside. A smell of old paper and lavender still hung in the air.';
  const textFinal =
    textV1 + '\n\nTouched up by hand, a year later, without changing anything essential.';
  const photoCaption = 'The morning light on the kitchen table, just before coffee.';
  const audioCaption = 'A whisper recorded in Mexico City, just for you: "the secret of the butterflies".';
  const mateoText = 'Sunday evening hot chocolate, with lots of cinnamon and biscuits.';

  await step('Offline draft (IndexedDB): "Waiting to sync", ready toggle disabled, automatic sync', async () => {
    await ctxA.setOffline(true);
    await createText(pageA, textV1);
    await pageA.waitForSelector('[data-testid=draft-card]', { timeout: 10000 });
    const status = (await pageA.textContent('[data-testid=draft-status]')) || '';
    assert(status.includes('Waiting to sync'), `unexpected draft status: ${status}`);
    assert(await pageA.isDisabled('[data-testid=ready-toggle]'), 'Ready to seal must be disabled while a draft is pending');
    const blocked = (await pageA.textContent('[data-testid=ready-blocked-note]')) || '';
    assert(/draft is waiting to sync/i.test(blocked), `missing explanation: ${blocked}`);
    const banner = await pageA.locator('[data-testid=conn-banner]').isVisible();
    assert(banner, 'the offline banner must be visible');
    await waitToastGone(pageA);
    await pageA.locator('[data-testid=ready-panel]').scrollIntoViewIfNeeded();
    await shot(pageA, '06-offline-draft');
    await ctxA.setOffline(false);
    await pageA.locator('[data-testid=draft-card]').waitFor({ state: 'detached', timeout: 15000 });
    await waitEntryText(pageA, 'attic of the house');
    assert(!(await pageA.isDisabled('[data-testid=ready-toggle]')), 'Ready must be enabled again after sync');
    return 'draft created offline then synced when the network returned';
  });

  await step('Photo: 2048 px JPEG canvas compression + caption + display in the timeline', async () => {
    await openComposer(pageA);
    await pageA.click('[data-testid=tab-photo]');
    const accept = await pageA.getAttribute('[data-testid=photo-input]', 'accept');
    assertEq(accept, 'image/*', 'photo input accept');
    await pageA.setInputFiles('[data-testid=photo-input]', photoPath);
    await pageA.waitForSelector('[data-testid=photo-preview]', { timeout: 15000 });
    const meta = (await pageA.textContent('[data-testid=photo-meta]')) || '';
    assert(/Compressed JPEG/.test(meta), `unexpected photo meta: ${meta}`);
    const dims = /(\d+) × (\d+) px/.exec(meta);
    assert(dims && Math.max(Number(dims[1]), Number(dims[2])) === 2048, `the photo must be capped at 2048 px: ${meta}`);
    await shot(pageA, '07-composer-photo');
    await pageA.fill('[data-testid=composer-caption]', photoCaption);
    await submitComposer(pageA);
    try {
      await pageA.waitForSelector('[data-testid=entry-photo]', { timeout: 20000 });
    } catch (err) {
      const tl = await pageA.evaluate(() => document.querySelector('[data-testid=timeline]')?.innerText || '');
      console.log('    DEBUG timeline:', JSON.stringify(tl.slice(0, 900)));
      console.log('    DEBUG mock:', JSON.stringify(await mockState()));
      await shot(pageA, 'debug-photo-failure');
      throw err;
    }
    await pageA.waitForFunction(() => {
      const img = document.querySelector('[data-testid=entry-photo]');
      return !!img && img.complete && img.naturalWidth > 0;
    }, null, { timeout: 15000 });
    const nat = await pageA.evaluate(() => {
      const img = document.querySelector('[data-testid=entry-photo]');
      return { w: img.naturalWidth, h: img.naturalHeight };
    });
    assertEq(Math.max(nat.w, nat.h), 2048, 'natural width of the displayed photo');
    return `${meta} - displayed ${nat.w}×${nat.h}`;
  });

  // Media URL of the temporary HEIC entry (deleted at the end of its step): it is
  // excluded from the later "only Camille's photo media are loaded" check.
  let heicTempMediaUrl = '';

  await step('Photo HEIC/HEIF (profile 1): dedicated parchment preview (no broken image, no alt), POST sent as image/heic, clean timeline fallback, then deleted', async () => {
    const heicPath = join(HERE, 'fixtures', 'synthetic.heic');
    const heifPath = join(HERE, 'fixtures', 'synthetic.heif');
    assert(existsSync(heicPath), `missing HEIC fixture: ${heicPath}`);
    assert(existsSync(heifPath), `missing HEIF fixture: ${heifPath}`);
    const beforeCount = (await timelineJson(ctxA)).entries.length;

    await openComposer(pageA);
    await pageA.click('[data-testid=tab-photo]');
    const hint = (await pageA.textContent('.media-block .field__hint')) || '';
    assert(/HEIC\/HEIF photos are converted to JPEG by the server/.test(hint), `unexpected photo hint: ${hint}`);
    assert(/Accepted formats: JPEG, PNG, WebP, HEIC, HEIF/.test(hint), `unexpected accepted formats: ${hint}`);

    // 1) HEIF selection: same dedicated card, no <img> at all.
    await pageA.setInputFiles('[data-testid=photo-input]', heifPath);
    await pageA.waitForSelector('[data-testid=photo-preview-heic]', { timeout: 15000 });
    const heifState = await pageA.evaluate(() => {
      const card = document.querySelector('[data-testid=photo-preview]');
      return {
        format: card?.getAttribute('data-format') || '',
        imgs: card ? card.querySelectorAll('img').length : -1,
        text: card?.innerText || '',
        meta: document.querySelector('[data-testid=photo-meta]')?.textContent || '',
      };
    });
    assertEq(heifState.format, 'heif', 'HEIF preview data-format');
    assertEq(heifState.imgs, 0, 'HEIF preview: no <img> element');
    assert(/HEIC photo/.test(heifState.text) && /Will be converted to JPEG when saved/.test(heifState.text), `unexpected HEIF preview text: ${heifState.text}`);
    assert(/^Original HEIC photo · .+ · converted to JPEG when saved$/.test(heifState.meta), `unexpected HEIF meta: ${heifState.meta}`);
    await pageA.click('[data-action=remove-photo]');
    await pageA.waitForSelector('[data-testid=photo-input]', { timeout: 10000 });

    // 2) HEIC selection: dedicated parchment preview card (no broken img / no alt text).
    await pageA.setInputFiles('[data-testid=photo-input]', heicPath);
    await pageA.waitForSelector('[data-testid=photo-preview-heic]', { timeout: 15000 });
    const heic = await pageA.evaluate(() => {
      const card = document.querySelector('[data-testid=photo-preview]');
      const inner = document.querySelector('[data-testid=photo-preview-heic]');
      const mediaBlock = document.querySelector('.media-block');
      const img = card ? card.querySelector('img') : null;
      return {
        format: card?.getAttribute('data-format') || '',
        heicClass: !!card && card.classList.contains('media-preview--heic'),
        imgs: card ? card.querySelectorAll('img').length : -1,
        brokenImgs: img ? (!img.complete || img.naturalWidth === 0 ? 1 : 0) : 0,
        innerText: inner?.innerText || '',
        meta: document.querySelector('[data-testid=photo-meta]')?.textContent || '',
        previewText: card?.innerText || '',
        blockText: mediaBlock?.innerText || '',
        blockImgs: mediaBlock ? mediaBlock.querySelectorAll('img').length : -1,
        hasPhotoPreviewAttr: !!document.querySelector('[data-testid=photo-preview]'),
        hidden: card ? card.getBoundingClientRect().height <= 0 : true,
        bg: card ? getComputedStyle(card).backgroundImage : '',
        color: card ? getComputedStyle(card).color : '',
      };
    });
    assertEq(heic.format, 'heic', 'HEIC preview data-format');
    assert(heic.heicClass, 'HEIC preview uses the parchment card .media-preview--heic');
    assert(heic.hasPhotoPreviewAttr, 'HEIC preview keeps [data-testid=photo-preview]');
    assertEq(heic.imgs, 0, 'HEIC preview: no <img> element at all (no broken image)');
    assertEq(heic.blockImgs, 0, 'HEIC composer photo block: no <img> at all');
    assertEq(heic.brokenImgs, 0, 'HEIC preview: no broken image');
    assert(!heic.hidden, 'HEIC preview card is visible');
    assert(/HEIC photo/.test(heic.innerText), `HEIC preview title: ${heic.innerText}`);
    assert(/Will be converted to JPEG when saved/.test(heic.innerText), `HEIC preview subtext: ${heic.innerText}`);
    assert(!/Preview of the photo to add/i.test(heic.blockText), 'HEIC preview: no alt text displayed');
    assert(!/Preview of the photo to add/i.test(heic.previewText), 'HEIC preview: no alt text in the card');
    assert(/^Original HEIC photo · .+ · converted to JPEG when saved$/.test(heic.meta), `unexpected HEIC meta: ${heic.meta}`);
    assert(/gradient/.test(heic.bg), `HEIC preview card must be styled: ${heic.bg}`);
    await shot(pageA, '07d-composer-heic');

    // 3) Submission: the original HEIC bytes leave as image/heic in the multipart part.
    // (The mock only accepts image/heic for a photo part and stores the received MIME.)
    const postPromise = pageA.waitForResponse(
      (r) => r.request().method() === 'POST' && /\/api\/capsule\/[^/]+\/entries$/.test(new URL(r.url()).pathname),
    );
    await submitComposer(pageA);
    const postResp = await postPromise;
    assertEq(postResp.status(), 201, 'POST HEIC photo -> 201');
    const created = await postResp.json();
    assertEq(created.kind, 'photo', 'created HEIC entry kind photo');
    assertEq(created.mediaMime, 'image/heic', 'HEIC photo sent and stored as image/heic');
    assert(created.id, 'created HEIC entry id');
    heicTempMediaUrl = created.mediaUrl || '';
    const fixtureBytes = readFileSync(heicPath);
    const sentMedia = await ctxA.request.get(`${BASE}${created.mediaUrl}`);
    assertEq(sentMedia.status(), 200, 'stored HEIC media readable by its owner');
    assertEq(sentMedia.headers()['content-type'], 'image/heic', 'stored HEIC media Content-Type');
    const sentBytes = await sentMedia.body();
    assertEq(sentBytes.length, fixtureBytes.length, 'POST sent the original HEIC bytes (same length as the fixture)');
    assert(sentBytes.equals(fixtureBytes), 'POST sent the original HEIC bytes unchanged');

    // 4) Timeline (mock keeps the raw HEIC bytes, which Edge cannot decode): the card must show the
    // clean parchment placeholder, never the alt text nor a broken image icon.
    const heicCardSel = `[data-testid=entry-card][data-entry-id="${created.id}"]`;
    await pageA.waitForSelector(`${heicCardSel} [data-testid=photo-unavailable]`, { timeout: 20000 });
    const fallback = await pageA.evaluate((sel) => {
      const card = document.querySelector(sel);
      const placeholder = card ? card.querySelector('[data-testid=photo-unavailable]') : null;
      return {
        text: card?.innerText || '',
        placeholder: placeholder?.innerText || '',
        placeholderImgs: placeholder ? placeholder.querySelectorAll('img').length : -1,
        brokenImgs: card ? [...card.querySelectorAll('img')].filter((i) => !i.complete || i.naturalWidth === 0).length : -1,
        imgs: card ? card.querySelectorAll('img').length : -1,
        html: card?.innerHTML || '',
        hasEntryPhoto: !!card && !!card.querySelector('[data-testid=entry-photo]'),
      };
    }, heicCardSel);
    assert(/Photo unavailable/.test(fallback.placeholder), `unexpected timeline placeholder: ${fallback.placeholder}`);
    assertEq(fallback.placeholderImgs, 0, 'timeline placeholder contains no <img>');
    assert(!fallback.hasEntryPhoto, 'broken entry-photo img removed from the timeline card');
    assertEq(fallback.imgs, 0, 'timeline card: no leftover img');
    assertEq(fallback.brokenImgs, 0, 'timeline card: no broken img');
    assert(!/Photo deposited in the capsule/.test(fallback.text), 'timeline: alt text must not be displayed');
    assert(!/Photo deposited in the capsule/.test(fallback.html), 'timeline: broken img (and its alt) removed');
    assert(/Photo unavailable/.test((await pageA.textContent('[data-testid=timeline]')) || ''), 'placeholder visible in the timeline');
    await pageA.locator(heicCardSel).scrollIntoViewIfNeeded();
    await shot(pageA, '07e-heic-timeline-fallback');

    // 5) Delete the HEIC entry through the UI: downstream counts stay unchanged.
    await pageA.locator(`${heicCardSel} [data-testid=entry-delete]`).click();
    await pageA.waitForSelector('[data-testid=confirm-dialog]');
    await pageA.click('[data-testid=confirm-dialog] [data-action=confirm]');
    await pageA.waitForSelector('[data-testid=confirm-dialog]', { state: 'detached' });
    await pageA.locator(heicCardSel).waitFor({ state: 'detached', timeout: 10000 });
    const after = await timelineJson(ctxA);
    assertEq(after.entries.length, beforeCount, 'HEIC entry removed: entry count unchanged');
    assert(!after.entries.some((e) => e.id === created.id), 'HEIC entry removed from the API timeline');
    return 'HEIF + HEIC dedicated preview cards (no img, no alt), POST image/heic, timeline fallback "Photo unavailable", entry deleted';
  });

  let photoNoCaptionId = '';

  await step('Photo without caption (profile 1): optional caption, offline draft synced (201, text=""), displayed, editable', async () => {
    await openComposer(pageA);
    await pageA.click('[data-testid=tab-photo]');
    // Label and hint: optional caption for the photo, as for the audio.
    const capLabel = (await pageA.textContent('label[for=composer-caption]')) || '';
    assert(/caption/i.test(capLabel) && /optional/i.test(capLabel), `unexpected photo caption label: ${capLabel}`);
    assert(!/required/i.test(capLabel), `the photo caption must not be presented as required: ${capLabel}`);
    const capFoot = (await pageA.textContent('#composer-caption-foot')) || '';
    assert(/optional caption/i.test(capFoot), `unexpected photo caption hint: ${capFoot}`);
    assertEq(await pageA.getAttribute('[data-testid=composer-caption]', 'aria-required'), null, 'no aria-required on the photo caption');

    // Offline draft: photo without caption -> kept locally then synced when the network returns.
    await ctxA.setOffline(true);
    await pageA.setInputFiles('[data-testid=photo-input]', photoPath);
    await pageA.waitForSelector('[data-testid=photo-preview]', { timeout: 15000 });
    // Empty caption (spaces only): submission must be accepted without error.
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
    // Network back: sync sends the photo without caption -> 201.
    const postPromise = pageA.waitForResponse(
      (r) => r.request().method() === 'POST' && /\/api\/capsule\/[^/]+\/entries$/.test(new URL(r.url()).pathname),
    );
    await ctxA.setOffline(false);
    const postResp = await postPromise;
    assertEq(postResp.status(), 201, 'POST photo without caption -> 201');
    const created = await postResp.json();
    assertEq(created.kind, 'photo', 'created entry kind photo');
    assertEq(created.text, '', 'text="" for the photo without caption');
    await pageA.locator('[data-testid=draft-card]').waitFor({ state: 'detached', timeout: 15000 });
    photoNoCaptionId = created.id;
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
    const tl = await timelineJson(ctxA);
    const createdApi = tl.entries.find((e) => e.id === created.id);
    assert(createdApi, 'photo without caption present in the timeline');
    assertEq(createdApi.text, '', 'text="" on the API side for the photo without caption');
    assertEq(createdApi.mediaMime, 'image/jpeg', 'JPEG mime of the photo without caption');
    assertEq(createdApi.redacted, false, 'photo without caption not redacted');
    await pageA.locator(cardSel).scrollIntoViewIfNeeded();
    await shot(pageA, '07c-photo-no-caption');

    // Editable: add a caption then remove it (empty caption is also accepted on PUT).
    await pageA.locator(`${cardSel} [data-testid=entry-edit]`).click();
    await pageA.waitForSelector('#composer-body', { state: 'visible' });
    assertEq(await pageA.inputValue('[data-testid=composer-caption]'), '', 'empty caption prefilled in edit mode');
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
    const afterAdd = await timelineJson(ctxA);
    const added = afterAdd.entries.find((e) => e.id === created.id);
    assertEq(added.text, 'Temporary caption added then removed.', 'caption added in edit mode');
    assertEq(added.createdAt, created.createdAt, 'createdAt kept after edit');
    await pageA.locator(`${cardSel} [data-testid=entry-edit]`).click();
    await pageA.waitForSelector('#composer-body', { state: 'visible' });
    assertEq(await pageA.inputValue('[data-testid=composer-caption]'), 'Temporary caption added then removed.', 'caption prefilled after adding');
    await pageA.fill('[data-testid=composer-caption]', '');
    const putPromise = pageA.waitForResponse((r) => r.request().method() === 'PUT' && r.url().includes(`/entries/${created.id}`));
    await submitComposer(pageA);
    const putResp = await putPromise;
    assertEq(putResp.status(), 200, 'PUT photo with emptied caption -> 200');
    const putBody = await putResp.json();
    assertEq(putBody.text, '', 'caption removed: text="" after PUT');
    await pageA.waitForFunction(
      (sel) => {
        const c = document.querySelector(sel);
        return !!c && !c.querySelector('.entry__caption');
      },
      cardSel,
      { timeout: 15000 },
    );
    return `optional caption; offline draft synced -> 201 text=""; displayed ${disp.imgW}×${disp.imgH} without caption; editable (caption added then removed -> PUT 200 text="")`;
  });

  await step('Audio without caption (profile 2): "optional" label, submission accepted, created and displayed without caption', async () => {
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
    assertEq(postResp.status(), 201, 'POST audio without caption -> 201');
    const created = await postResp.json();
    assertEq(created.kind, 'audio', 'created entry kind audio');
    assertEq(created.text, '', 'text="" for the audio without caption');
    await pageB.waitForFunction(
      () => {
        const audio = document.querySelector('[data-testid=entry-audio]');
        const card = audio && audio.closest('[data-testid=entry-card]');
        return !!card && !card.querySelector('.entry__caption');
      },
      null,
      { timeout: 20000 },
    );
    const tl = await timelineJson(ctxB);
    const createdApi = tl.entries.find((e) => e.id === created.id);
    assert(createdApi, 'audio without caption present in the timeline');
    assertEq(createdApi.text, '', 'empty caption on the API side for the audio');
    assert(/^audio\//.test(createdApi.mediaMime || ''), `unexpected audio mime: ${createdApi.mediaMime}`);
    const cardText = await pageB.evaluate(() => {
      const a = document.querySelector('[data-testid=entry-audio]');
      return a.closest('[data-testid=entry-card]').innerText;
    });
    assert(/Duration/.test(cardText), `duration displayed on the audio card without caption: ${cardText}`);
    await pageB.locator('[data-testid=entry-audio]').scrollIntoViewIfNeeded();
    await shot(pageB, '08a-audio-no-caption');
    // Cleanup: delete the test audio without caption for the rest of the flow.
    const delRes = await ctxB.request.delete(`${BASE}/api/capsule/${TOKEN}/entries/${created.id}`);
    assertEq(delRes.status(), 204, 'API delete of the audio without caption');
    await sleep(1300);
    await focusPoll(pageB);
    await pageB.waitForFunction(() => !document.querySelector('[data-testid=entry-audio]'), null, { timeout: 15000 });
    return `optional caption confirmed, audio created without caption (${createdApi.mediaMime}, ${createdApi.durationMs} ms) and displayed without caption, then deleted`;
  });

  await step('Audio (profile 2): MediaRecorder, timer, manual stop, preview, caption', async () => {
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
    await pageB.waitForSelector('[data-testid=entry-audio]', { timeout: 20000 });
    const mime = await pageB.evaluate(async () => {
      const res = await fetch('/api/capsule/demo-capsule/timeline');
      const data = await res.json();
      return data.entries.filter((e) => e.kind === 'audio').map((e) => e.mediaMime);
    });
    assert(mime.length === 1 && /^audio\/(mp4|webm|ogg)$/.test(mime[0]), `unexpected audio mime: ${mime}`);
    return `timer ${chrono}, ${meta}, mime ${mime[0]}`;
  });

  await step('Text (profile 2) then strict redaction on Camille\'s side (DOM, network, API)', async () => {
    await createText(pageB, mateoText);
    await waitEntryText(pageB, 'lots of cinnamon');
    // The other person's cards must expose the 3 distinct decorative variants side by side
    // (audio, text, photo). Mateo adds a temporary photo (deleted after the checks) so the
    // photo variant appears on Camille's timeline.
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
    assertEq(tempPostResp.status(), 201, 'POST temporary photo from Mateo -> 201');
    const tempPhoto = await tempPostResp.json();
    assertEq(tempPhoto.kind, 'photo', 'temporary entry created with kind photo');
    const tempPhotoId = tempPhoto.id;
    await pageB.waitForSelector(
      `[data-testid=entry-card][data-entry-id="${tempPhotoId}"] [data-testid=entry-photo]`,
      { timeout: 20000 },
    );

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
      imgs: [...document.querySelectorAll('[data-testid=timeline] img, [data-testid=redacted-content] img')].map((i) => `${i.getAttribute('data-testid') || i.className}@${i.closest('[data-testid]')?.getAttribute('data-testid') || 'body'}:${(i.getAttribute('src') || '').slice(0, 24)}`),
      mediaUrls: [...document.querySelectorAll('#app img[src], #app audio[src], #app video[src], #app source[src]')].map((n) => n.getAttribute('src') || '').filter((s) => !s.startsWith('blob:')),
      redacted: document.querySelectorAll('[data-testid=redacted-content]').length,
    }));
    for (const marker of [...PARTNER_MARKERS, tempPhotoCaption]) {
      assert(!dom.html.includes(marker), `DOM leak (innerHTML) of redacted content: ${marker}`);
      assert(!dom.text.includes(marker), `DOM leak (visible text) of redacted content: ${marker}`);
    }
    assertEq(dom.audios, 0, 'no audio player must exist for redacted memories');
    assertEq(dom.mediaUrls, [], 'no non-blob media URL in Camille\'s DOM');
    const photoImgs = dom.imgs.filter((s) => s.includes('entry-photo'));
    assertEq(photoImgs.length, 2, `Camille's two own photos (with and without caption) are displayed (images: ${dom.imgs.join(' ; ')})`);
    assertEq(dom.imgs.length, 2, `no other image (images: ${dom.imgs.join(' ; ')})`);

    // Per-card decorative redaction variants: 3 cards side by side (audio, text, photo).
    const frames = await pageA.evaluate(collectRedactedFramesInPage, {
      cardSelector: '[data-testid=entry-card][data-redacted="true"]',
      bodySelector: '[data-testid=redacted-content]',
    });
    assertEq(dom.redacted, 3, 'three redacted cards displayed in Camille\'s timeline');
    assertRedactedVariant(frames, ['audio', 'text', 'photo'], TIMELINE_REDACTED_NOTE, 'Timeline redaction');

    const redactedText = await pageA.evaluate(() =>
      [...document.querySelectorAll('[data-testid=redacted-content]')].map((n) => n.closest('[data-testid=entry-card]').innerText).join('\n'),
    );
    assert(redactedText.includes('Mateo') && redactedText.includes('Mexico'), 'the redacted card shows name + time zone');
    assert(/audio/i.test(redactedText) && /text/i.test(redactedText) && /photo/i.test(redactedText), 'the redacted cards show the kind');
    await pageA.evaluate(() => window.scrollTo(0, 0));
    await shot(pageA, '10-camille-redacted-timeline');
    const audit = await layoutAudit(pageA);
    assert(audit.overflow <= 1, `horizontal overflow of ${audit.overflow}px on the timeline`);

    // Remove Mateo's temporary photo: back to 2 redacted entries, downstream counts unchanged (5 entries).
    const delTemp = await ctxB.request.delete(`${BASE}/api/capsule/${TOKEN}/entries/${tempPhotoId}`);
    assertEq(delTemp.status(), 204, 'API delete of Mateo\'s temporary photo');
    await sleep(1300);
    await focusPoll(pageA);
    await pageA.waitForFunction(
      () => document.querySelectorAll('[data-testid=entry-card] [data-testid=redacted-content]').length === 2,
      null,
      { timeout: 15000 },
    );

    // Media are reloaded when updatedAt changes (editing the photo without caption):
    // we therefore check the set of DISTINCT media requested, never Mateo's.
    // The temporary HEIC entry (deleted earlier, raw image/heic in the mock) was
    // requested once while its card was displayed: exclude its now-deleted media URL.
    const mediaReqs = reqA.filter(
      (u) => u.includes('/api/') && u.includes('/media/') && !(heicTempMediaUrl && u.includes(heicTempMediaUrl)),
    );
    const mediaIds = [...new Set(mediaReqs.map((u) => u.split('/media/')[1]))].sort();
    const tl = await pageA.evaluate(async () => (await fetch('/api/capsule/demo-capsule/timeline')).json());
    assertEq(tl.entries.length, 5, 'five entries in total (3 Camille + 2 Mateo) after removing the temporary photo');
    assert(!tl.entries.some((e) => e.id === tempPhotoId), 'the temporary photo is removed from the API timeline');
    const ownPhotoIds = tl.entries.filter((e) => e.kind === 'photo' && !e.redacted).map((e) => e.id).sort();
    assertEq(mediaIds, ownPhotoIds, `only Camille's photo media are loaded: ${mediaReqs.join(', ')}`);
    assert(mediaIds.includes(photoNoCaptionId), 'the photo without caption is indeed loaded through its protected media');
    const redacted = tl.entries.filter((e) => e.redacted);
    assertEq(redacted.length, 2, 'two redacted entries in the API');
    for (const r of redacted) {
      assertEq(Object.keys(r).sort(), ['author', 'createdAt', 'id', 'kind', 'redacted', 'timezone'], 'strict keys of a redacted entry');
    }
    const own = tl.entries.filter((e) => !e.redacted);
    assert(own.every((e) => e.author.name === 'Camille'), 'the full entries are Camille\'s');
    return `3 redacted cards side by side (audio, text, photo) with the 3 distinct decorative variants verified, temporary photo removed (back to 2 redacted cards), 0 audio players, 2 distinct media (Camille photos only), targets < 44px: ${audit.small.length}`;
  });

  await step('Editing a memory (prefilled) and deleting with confirmation', async () => {
    const card = cardWithText(pageA, 'attic of the house');
    await card.locator('[data-testid=entry-edit]').click();
    await pageA.waitForSelector('#composer-body', { state: 'visible' });
    const prefill = await pageA.inputValue('[data-testid=composer-textarea]');
    assert(prefill.includes('attic of the house'), 'the edit form must be prefilled');
    assert(/Edit memory/.test((await pageA.textContent('.composer__heading')) || ''), 'expected edit heading');
    await pageA.fill('[data-testid=composer-textarea]', textFinal);
    await shot(pageA, '11-composer-edit');
    await submitComposer(pageA);
    await waitEntryText(pageA, 'Touched up by hand');
    // Add then delete a temporary memory.
    await createText(pageA, 'Temporary memory to delete.');
    await waitEntryText(pageA, 'Temporary memory');
    const tmp = cardWithText(pageA, 'Temporary memory');
    await tmp.scrollIntoViewIfNeeded();
    await tmp.locator('[data-testid=entry-delete]').click();
    await pageA.waitForSelector('[data-testid=confirm-dialog]');
    const dialogText = (await pageA.textContent('[data-testid=confirm-dialog]')) || '';
    assert(/Delete this memory/.test(dialogText) && /cannot be undone/.test(dialogText), 'expected delete confirmation');
    await shot(pageA, '12-delete-confirmation');
    await pageA.click('[data-testid=confirm-dialog] [data-action=confirm]');
    await pageA.waitForSelector('[data-testid=confirm-dialog]', { state: 'detached' });
    await cardWithText(pageA, 'Temporary memory').waitFor({ state: 'detached', timeout: 10000 });
    const stillThere = (await pageA.textContent('[data-testid=timeline]')) || '';
    assert(!stillThere.includes('Temporary memory'), 'the deleted memory must no longer appear');
    return 'text edited (createdAt kept), deletion confirmed';
  });

  await step('Two-person confirmation: ready -> waiting for partner -> both ready -> Seal button', async () => {
    await pageA.locator('[data-testid=ready-toggle]').scrollIntoViewIfNeeded();
    await pageA.click('[data-testid=ready-toggle]');
    // Careful: "Waiting for Mateo." also appears BEFORE being ready
    // ("Waiting for Mateo. You can add, edit or delete..."). We wait for the message specific to the ready state.
    await pageA.waitForFunction(
      () => {
        const m = document.querySelector('[data-testid=ready-message]')?.textContent || '';
        return m.includes('Waiting for Mateo') && m.includes('withdraw your agreement');
      },
      null,
      { timeout: 10000 },
    );
    assert(await pageA.isDisabled('[data-testid=composer-toggle]'), 'the composer must be locked once ready');
    assert(await pageA.locator('[data-testid=composer-lock-note]').isVisible(), 'expected lock note');
    assertEq(await pageA.locator('[data-testid=entry-edit]').count(), 0, 'no Edit button once ready');
    assertEq(await pageA.locator('[data-testid=seal-button]').count(), 0, 'no Seal button while Mateo is not ready');
    await waitToastGone(pageA);
    await shot(pageA, '13-camille-ready-waiting');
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
    assert(/both ready/i.test(msg), `expected both-ready message: ${msg}`);
    await waitToastGone(pageB);
    await pageB.locator('[data-testid=seal-button]').scrollIntoViewIfNeeded();
    await shot(pageB, '15-both-ready-seal', { fullPage: false });
    return 'Camille ready -> waiting; Mateo ready -> Seal button unlocked';
  });

  let sealClickAt = 0;

  await step('Sealing: confirmation, letter -> envelope -> seal animation (~3-4 s), sealed page', async () => {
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
    await pageB.waitForSelector('[data-testid=seal-stage]', { timeout: 5000 });
    // Instants chosen from the CSS timeline: letter unfolded (~0.43 s),
    // folds closing (~0.9 s), slide into the envelope (~1.75 s),
    // seal stamped + sparks (~2.98 s), before the exit fade (3.35 s).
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
    assert(elapsed >= 3200 && elapsed <= 6000, `unexpected animation duration: ${elapsed} ms`);
    const stageText = await pageB.evaluate(() => sessionStorage.getItem('capsule.sealAnim.demo-capsule'));
    assertEq(stageText, '1', 'animation-played flag set once');
    await waitToastGone(pageB);
    await pageB.evaluate(() => window.scrollTo(0, 0));
    await shot(pageB, '20-sealed-page-mateo');
    return `animation played in ${elapsed} ms (letter, fold, envelope, seal), overlay removed`;
  });

  await step('Polling detection (~4 s): Camille sees the sealing and lands on the sealed page', async () => {
    await pageA.waitForSelector('[data-testid=screen-sealed]', { timeout: 25000 });
    const seenAt = await pageA.evaluate(() => window.__sealSeen);
    assert(typeof seenAt === 'number', 'polling should have detected the sealing on Camille\'s side');
    const detectMs = seenAt - sealClickAt;
    assert(detectMs > 0 && detectMs <= 6000, `unexpected polling detection delay: ${detectMs} ms`);
    await pageA.waitForSelector('[data-testid=seal-stage]', { state: 'detached', timeout: 10000 }).catch(() => {});
    const text = (await pageA.textContent('[data-testid=screen-sealed]')) || '';
    assert(text.includes('Camille & Mateo'), 'both names appear on the seal');
    await pageA.evaluate(() => window.scrollTo(0, 0));
    await waitToastGone(pageA);
    await shot(pageA, '21-sealed-page-camille');
    const audit = await layoutAudit(pageA);
    assert(audit.overflow <= 1, `horizontal overflow of ${audit.overflow}px on the sealed page`);
    return `detected by polling ${detectMs} ms after Mateo's click (animation included before the page), targets < 44px: ${audit.small.join(' | ') || 0}`;
  });

  await step('Sealed page: ZIP downloaded, matching SHA-256, opening link/token, copy, reminders', async () => {
    await pageB.bringToFront();
    assertEq(await pageB.locator('[data-testid=composer]').count(), 0, 'no composer after sealing');
    assertEq(await pageB.locator('[data-testid=entry-edit]').count(), 0, 'no Edit button after sealing');
    const state = await mockState();
    const shaShown = ((await pageB.textContent('[data-testid=sha256]')) || '').trim();
    assert(/^[0-9a-f]{64}$/.test(shaShown), `invalid displayed SHA-256: ${shaShown}`);
    assertEq(shaShown, state.zip.sha256, 'displayed SHA-256 = SHA-256 of the generated ZIP');
    const fileName = ((await pageB.textContent('[data-testid=download-filename]')) || '').trim();
    assertEq(fileName, 'capsule-december-2027.zip', 'file name');
    const sizeTxt = ((await pageB.textContent('[data-testid=download-size]')) || '').trim();
    assert(sizeTxt.length > 2, 'file size displayed');
    const tokenShown = ((await pageB.textContent('[data-testid=opening-token]')) || '').trim();
    assertEq(tokenShown, state.tokens.opening, 'displayed opening token');
    const urlShown = ((await pageB.textContent('[data-testid=opening-url]')) || '').trim();
    assertEq(urlShown, ARCHIVE_URL, 'displayed opening URL');
    const dlHref = await pageB.getAttribute('[data-testid=download-zip]', 'href');
    assertEq(dlHref, `${BASE}/d/${state.tokens.download}/capsule-december-2027.zip`, 'download link');
    const reminders = (await pageB.textContent('[data-testid=sealed-reminders]')) || '';
    for (const word of ['Drive', 'SHA-256', 'teardown']) assert(reminders.includes(word), `missing reminder: ${word}`);
    const cd = (await pageB.textContent('[data-testid=sealed-countdown]')) || '';
    assert(/\d/.test(cd) && /days/.test(cd), `missing countdown: ${cd}`);
    await pageB.click('[data-testid=copy-opening-token]');
    await pageB.waitForTimeout(200);
    const clip = await pageB.evaluate(() => navigator.clipboard.readText());
    assertEq(clip, state.tokens.opening, 'token copied to the clipboard');
    const zipPath = join(ART, 'capsule-december-2027.zip');
    let downloaded = null;
    try {
      const [download] = await Promise.all([
        pageB.waitForEvent('download', { timeout: 8000 }),
        pageB.click('[data-testid=download-zip]'),
      ]);
      await download.saveAs(zipPath);
      downloaded = download.suggestedFilename();
    } catch (err) {
      console.log(`    (browser download unavailable: ${err.message.split('\n')[0]} - falling back to request)`);
    }
    if (!existsSync(zipPath)) {
      const res = await fetch(dlHref);
      assert(res.ok, `ZIP download -> ${res.status}`);
      writeFileSync(zipPath, Buffer.from(await res.arrayBuffer()));
    }
    const zipBuf = readFileSync(zipPath);
    const shaFile = createHash('sha256').update(zipBuf).digest('hex');
    assertEq(shaFile, shaShown, 'SHA-256 of the downloaded file');
    const entries = listZipEntries(zipBuf);
    const names = entries.map((e) => e.name);
    for (const required of ['robots.txt', '_headers', 'README.txt', `${OPENING}/index.html`, `${OPENING}/data.js`]) {
      assert(names.includes(required), `missing ZIP entry: ${required}`);
    }
    const mediaNames = names.filter((n) => n.startsWith(`${OPENING}/media/`));
    assert(mediaNames.length >= 2, `expected media in the ZIP: ${mediaNames.join(', ')}`);
    return `ZIP ${zipBuf.length} bytes (${downloaded ? 'browser download' : 'fetch'}), ${names.length} entries, ${mediaNames.length} media, matching SHA`;
  });

  await step('Archive before opening: sealed scroll, countdown, everything redacted, no API/media network', async () => {
    const ctxC = await newContext(browser, {});
    const pageC = await ctxC.newPage();
    const reqC = [];
    pageC.on('request', (r) => reqC.push(r.url()));
    await pageC.goto(ARCHIVE_URL);
    await pageC.waitForSelector('[data-testid=sealed-list]', { timeout: 10000 });
    assertEq(new URL(pageC.url()).pathname, `/${OPENING}/`, 'URL under /<openingToken>/');
    const info = await pageC.evaluate(() => {
      const root = document.getElementById('archive-app');
      const attrs = [...root.querySelectorAll('[src],[href],[poster],[data]')].map((n) => n.getAttribute('src') || n.getAttribute('href') || n.getAttribute('poster') || n.getAttribute('data') || '');
      return {
        html: root.innerHTML,
        text: root.innerText,
        lang: document.documentElement.lang,
        title: document.title,
        redacted: root.querySelectorAll('[data-testid=archive-redacted-card]').length,
        mediaNodes: root.querySelectorAll('img,audio,video,source,iframe,object,embed').length,
        attrs,
        opened: !!root.querySelector('[data-testid=archive-opened]'),
        countdown: root.querySelector('[data-testid=archive-countdown]')?.textContent || '',
        seal: root.querySelectorAll('[data-testid=wax-seal]').length,
      };
    });
    assertEq(info.lang, 'en', 'archive document language');
    assert(/Temporal Capsule/.test(info.title) && /Sealed archive/i.test(info.title), `archive title: ${info.title}`);
    assertEq(info.redacted, 5, '5 redacted cards before opening');
    assertEq(info.mediaNodes, 0, 'no media node before opening');
    assert(!info.opened, 'no content revealed before opening');
    assert(info.seal >= 1 && /to open in december 2027/i.test(info.html), 'wax seal with expected text');
    assert(/\d/.test(info.countdown) && /days/.test(info.countdown), `expected countdown: ${info.countdown}`);
    for (const marker of MARKERS) {
      assert(!info.html.includes(marker), `innerHTML leak before opening: ${marker}`);
      assert(!info.text.includes(marker), `text leak before opening: ${marker}`);
    }
    assert(!info.html.includes('./media/') && !info.attrs.some((a) => a.includes('media')), 'no media reference before opening');
    const apiReqs = reqC.filter((u) => /\/api\/|\/d\/|\/recover\//.test(u));
    assertEq(apiReqs, [], 'no API/download/recovery call from the archive');
    const mediaReqs = reqC.filter((u) => u.includes('/media/'));
    assertEq(mediaReqs, [], 'no media loaded before opening');
    const foreign = reqC.filter((u) => !u.startsWith(`${BASE}/${OPENING}/`));
    assertEq(foreign, [], 'all requests stay inside the archive folder');
    // Per-card decorative redaction variants (archive: no data-testid on the redacted body, root inside .entry__redacted).
    const frames = await pageC.evaluate(collectRedactedFramesInPage, {
      cardSelector: '[data-testid=archive-redacted-card]',
      bodySelector: '.entry__redacted',
    });
    assertRedactedVariant(frames, ['text', 'photo', 'photo', 'audio', 'text'], ARCHIVE_REDACTED_NOTE, 'Archive redaction before opening');
    const text = info.text;
    assert(/Camille/.test(text) && /Mateo/.test(text), 'authors\' names are visible');
    assert(/France/.test(text) && /Mexico/.test(text), 'time zone labels are visible');
    await shot(pageC, '22-archive-sealed');
    const audit = await layoutAudit(pageC);
    assert(audit.overflow <= 1, `horizontal overflow of ${audit.overflow}px on the sealed archive`);
    await ctxC.close();
    return `5 redacted cards (text, photo, photo, audio, text) with the 5 distinct decorative variants verified, 0 media, ${reqC.length} local requests (assets + data.js), targets < 44px: ${audit.small.length}`;
  });

  let revealInfo = null;

  await step('Archive: opening at the appointed time WITHOUT reload - full reveal, chronological, relative media', async () => {
    const ctxC = await newContext(browser, {});
    const pageC = await ctxC.newPage();
    let reqC = [];
    pageC.on('request', (r) => reqC.push(r.url()));
    await mockPost('/__mock/open-at', { openAt: new Date(Date.now() + 8000).toISOString() });
    await pageC.goto(ARCHIVE_URL);
    await pageC.waitForSelector('[data-testid=sealed-list]', { timeout: 10000 });
    assertEq(await pageC.locator('[data-testid=archive-redacted-card]').count(), 5, 'redacted cards before the appointed time');
    assertEq(await pageC.locator('[data-testid=archive-entry-card]').count(), 0, 'no revealed card before the appointed time');
    const originBefore = await pageC.evaluate(() => performance.timeOrigin);
    const preText = await pageC.evaluate(() => document.getElementById('archive-app').innerText);
    for (const marker of MARKERS) assert(!preText.includes(marker), `leak before the appointed time: ${marker}`);
    assertEq(reqC.filter((u) => u.includes('/media/')), [], 'no media loaded before the appointed time');
    await shot(pageC, '23-archive-before-imminent-opening', { instant: true });
    // Last sealed instant: freeze the list of requests actually issued before the deadline.
    assertEq(await pageC.locator('[data-testid=archive-opened]').count(), 0, 'still sealed just before the deadline');
    assertEq(reqC.filter((u) => u.includes('/media/')), [], 'still no media while waiting');
    const reqCountSealed = reqC.length;
    const t0 = Date.now();
    await pageC.waitForSelector('[data-testid=archive-opened]', { timeout: 15000 });
    const revealMs = Date.now() - t0;
    const originAfter = await pageC.evaluate(() => performance.timeOrigin);
    assertEq(originAfter, originBefore, 'the reveal must happen without reload (timeOrigin unchanged)');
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
    await pageC.waitForFunction(() => {
      const img = document.querySelector('[data-testid=archive-photo]');
      return !!img && img.complete && img.naturalWidth > 0;
    }, null, { timeout: 15000 });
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
          audioSrc: audio ? audio.getAttribute('src') : null,
          audioControls: audio ? audio.controls : null,
          duration: card.querySelector('.entry__meta')?.textContent || '',
        };
      });
      return { cards, text: root.innerText, announcer: root.querySelector('[data-testid=archive-announcer]')?.textContent || '' };
    });
    assertEq(opened.cards.map((c) => c.kind), ['text', 'photo', 'photo', 'audio', 'text'], 'chronological order of memories');
    assertEq(opened.cards.map((c) => c.author), ['Camille', 'Camille', 'Camille', 'Mateo', 'Mateo'], 'authors in order');
    const st = await mockState();
    const tzs = ['Europe/Paris', 'Europe/Paris', 'Europe/Paris', 'America/Mexico_City', 'America/Mexico_City'];
    st.entries.forEach((e, i) => {
      const expected = expectedEntryDate(e.createdAt, tzs[i]);
      assert(opened.cards[i].date.includes(expected), `localised date card ${i}: expected "${expected}", saw "${opened.cards[i].date}"`);
    });
    assert(
      opened.cards[0].date.includes('France') && opened.cards[1].date.includes('France') && opened.cards[2].date.includes('France'),
      'France label on Camille\'s cards',
    );
    assert(opened.cards[3].date.includes('Mexico') && opened.cards[4].date.includes('Mexico'), 'Mexico label on Mateo\'s cards');
    assert(opened.cards[0].text.includes('Touched up by hand') && opened.cards[0].text.includes('attic of the house'), 'Camille\'s full text');
    assert(opened.cards[1].caption.includes('morning light'), 'photo caption');
    assert(opened.cards[1].imgSrc && /^\.\/media\/[^/]+\.(jpg|jpeg|png|webp)$/.test(opened.cards[1].imgSrc), `relative photo path: ${opened.cards[1].imgSrc}`);
    assertEq(opened.cards[1].imgOk, true, 'photo loaded and decoded');
    // Photo without caption: displayed without figcaption in the archive.
    assertEq(opened.cards[2].caption, '', 'no caption for the photo without caption in the archive');
    assert(opened.cards[2].imgSrc && /^\.\/media\/[^/]+\.(jpg|jpeg|png|webp)$/.test(opened.cards[2].imgSrc), `relative path of the photo without caption: ${opened.cards[2].imgSrc}`);
    assertEq(opened.cards[2].imgOk, true, 'photo without caption loaded and decoded');
    assert(opened.cards[3].caption.includes('secret of the butterflies'), 'audio caption');
    assert(opened.cards[3].audioSrc && /^\.\/media\/[^/]+\.(m4a|webm|ogg|mp3|wav)$/.test(opened.cards[3].audioSrc), `relative audio path: ${opened.cards[3].audioSrc}`);
    assertEq(opened.cards[3].audioControls, true, 'audio player with controls');
    assert(/Duration/.test(opened.cards[3].duration), 'audio duration displayed');
    assert(opened.cards[4].text.includes('lots of cinnamon'), 'Mateo\'s full text');
    assert(/all memories are now revealed/i.test(opened.announcer), 'aria-live reveal announcement');
    // Mock archive data.js: the photo without caption appears there with text="" and caption="".
    const dataRes = await fetch(`${ARCHIVE_URL}data.js`);
    const dataText = await dataRes.text();
    assert(dataText.startsWith('window.__CAPSULE_ARCHIVE__ = '), 'prefix of the mock archive data.js');
    const archiveData = JSON.parse(dataText.slice('window.__CAPSULE_ARCHIVE__ = '.length).trim().replace(/;$/, ''));
    const photoNoCapData = archiveData.entries.find((e) => e.id === photoNoCaptionId);
    assert(photoNoCapData, 'photo without caption present in data.js');
    assertEq(photoNoCapData.kind, 'photo', 'photo kind in data.js');
    assertEq(photoNoCapData.text, '', 'text="" for the photo without caption in data.js');
    assertEq(photoNoCapData.caption, '', 'caption="" for the photo without caption in data.js');
    const mediaBefore = reqC.slice(0, reqCountSealed).filter((u) => u.includes('/media/'));
    const mediaAfter = reqC.slice(reqCountSealed).filter((u) => u.includes('/media/'));
    assertEq(mediaBefore, [], 'no media requested before the reveal');
    assert(mediaAfter.length >= 3, `media requested after the reveal: ${mediaAfter.length}`);
    assert(reqC.slice(reqCountSealed).every((u) => u.startsWith(`${BASE}/${OPENING}/`)), 'reveal requests stay local to the archive');
    await pageC.evaluate(() => window.scrollTo(0, 0));
    await pageC.waitForTimeout(900);
    await shot(pageC, '24-archive-opened');
    const audit = await layoutAudit(pageC);
    assert(audit.overflow <= 1, `horizontal overflow of ${audit.overflow}px on the opened archive`);
    revealInfo = { revealMs, mediaAfter: mediaAfter.length };
    // Wide (desktop) view of the opened archive.
    const ctxD = await newContext(browser, { desktop: true, viewport: { width: 1280, height: 900 }, dsf: 1 });
    const pageD = await ctxD.newPage();
    await pageD.goto(ARCHIVE_URL);
    await pageD.waitForSelector('[data-testid=archive-opened]', { timeout: 8000 });
    await pageD.evaluate(async () => {
      for (let y = 0; y <= document.body.scrollHeight; y += 500) {
        window.scrollTo(0, y);
        await new Promise((r) => setTimeout(r, 130));
      }
    });
    await pageD.waitForFunction(() => {
      const img = document.querySelector('[data-testid=archive-photo]');
      return !!img && img.complete && img.naturalWidth > 0;
    }, null, { timeout: 10000 });
    await pageD.evaluate(() => window.scrollTo(0, 0));
    await pageD.waitForTimeout(900);
    await shot(pageD, '25-archive-opened-desktop');
    await ctxD.close();
    await ctxC.close();
    return `revealed ${revealMs} ms after the deadline without reload, 5 complete cards (including the photo without caption, data.js text=""), ${mediaAfter.length} relative media loaded, targets < 44px: ${audit.small.length}`;
  });

  await step('Archive: missing data or invalid date -> clear message, no content displayed (fail-closed)', async () => {
    const ctxC = await newContext(browser, {});
    const pageE = await ctxC.newPage();
    await pageE.route('**/data.js', (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: 'window.__CAPSULE_ARCHIVE__ = null;' }));
    await pageE.goto(ARCHIVE_URL);
    await pageE.waitForSelector('[data-testid=archive-error]', { timeout: 8000 });
    const t1 = (await pageE.textContent('[data-testid=archive-error]')) || '';
    assert(/missing or invalid/i.test(t1) && /data\.js/.test(t1), `unexpected missing-data message: ${t1}`);
    await shot(pageE, '26-archive-missing-data');
    const pageF = await ctxC.newPage();
    await pageF.route('**/data.js', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/javascript',
        body: "window.__CAPSULE_ARCHIVE__ = {version:1, openingAt:'tomorrow', entries:[{id:'x',kind:'text',text:'SECRET-BEFORE-OPENING',createdAt:'2027-01-01T00:00:00Z',timezone:'Europe/Paris',author:{name:'Camille'}}]};",
      }),
    );
    await pageF.goto(ARCHIVE_URL);
    await pageF.waitForSelector('[data-testid=archive-error]', { timeout: 8000 });
    const leak = await pageF.evaluate(() => document.getElementById('archive-app').innerHTML);
    assert(!leak.includes('SECRET-BEFORE-OPENING'), 'no content must be displayed if the opening date is invalid');
    await ctxC.close();
    return 'data.js missing -> error; invalid openingAt -> error without leak';
  });

  await step('Service worker: scope /c/<token>/, shell cache only (never /api/, /d/, /recover/) + offline shell', async () => {
    await pageA.bringToFront();
    const sw = await pageA.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return { supported: false };
      const reg = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise((r) => setTimeout(() => r(null), 5000)),
      ]);
      const keys = await caches.keys();
      const entries = {};
      for (const key of keys) {
        const cache = await caches.open(key);
        entries[key] = (await cache.keys()).map((req) => new URL(req.url).pathname);
      }
      return { supported: true, scope: reg ? reg.scope : null, active: reg ? !!reg.active : false, keys, entries };
    });
    assert(sw.supported && sw.scope, 'service worker registered');
    assertEq(new URL(sw.scope).pathname, `/c/${TOKEN}/`, 'service worker scope');
    const key = sw.keys.find((k) => k.startsWith('capsule-shell-'));
    assert(key, `shell cache present: ${sw.keys.join(', ')}`);
    const cached = sw.entries[key];
    assert(cached.includes(`/c/${TOKEN}/index.html`), `index.html in cache: ${cached.join(', ')}`);
    const forbidden = cached.filter((p) => p.startsWith('/api/') || p.startsWith('/d/') || p.startsWith('/recover/'));
    assertEq(forbidden, [], 'no API/download/recovery response in the cache');
    // Offline reload: the shell must come from the cache and show the app error screen (not the browser network page).
    await ctxA.setOffline(true);
    await pageA.reload({ waitUntil: 'domcontentloaded' }).catch((err) => console.log('    DEBUG reload:', err.message.split('\n')[0]));
    try {
      await pageA.waitForSelector('[data-testid=screen-fatal]', { timeout: 10000 });
    } catch (err) {
      console.log('    DEBUG sw:', JSON.stringify(sw).slice(0, 700));
      console.log('    DEBUG page:', JSON.stringify({ url: pageA.url(), title: await pageA.title(), text: (await pageA.evaluate(() => document.body?.innerText || '')).slice(0, 300) }));
      await shot(pageA, 'debug-offline');
      throw err;
    }
    const fatal = (await pageA.textContent('[data-testid=screen-fatal]')) || '';
    assert(/Unable to reach the capsule/.test(fatal), `expected offline message: ${fatal}`);
    await shot(pageA, '27-offline-shell');
    await ctxA.setOffline(false);
    return `scope ${sw.scope}, ${cached.length} cached entries, 0 forbidden, shell served offline`;
  });

  await step('prefers-reduced-motion: sealing skips the animation and shows the sealed page directly', async () => {
    await mockPost('/__mock/reset', {});
    const reg1 = await registerViaApi('Camille', 'Europe/Paris');
    const reg2 = await registerViaApi('Mateo', 'America/Mexico_City');
    await readyViaApi(reg1.sid, true);
    await readyViaApi(reg2.sid, true);
    const ctxE = await newContext(browser, { reducedMotion: 'reduce' });
    await ctxE.addCookies([{ name: 'capsule_session', value: reg2.sid, url: BASE }]);
    const pageE = await ctxE.newPage();
    await pageE.addInitScript(() => {
      window.__sealStageSeen = false;
      new MutationObserver(() => {
        if (document.querySelector('[data-testid=seal-stage]')) window.__sealStageSeen = true;
      }).observe(document, { childList: true, subtree: true });
    });
    await pageE.goto(CAPSULE_URL);
    await pageE.waitForSelector('[data-testid=seal-button]', { timeout: 10000 });
    await pageE.locator('[data-testid=seal-button]').scrollIntoViewIfNeeded();
    await pageE.click('[data-testid=seal-button]');
    await pageE.waitForSelector('[data-testid=confirm-dialog]');
    const t0 = Date.now();
    await pageE.click('[data-testid=confirm-dialog] [data-action=confirm]');
    await pageE.waitForSelector('[data-testid=screen-sealed]', { timeout: 5000 });
    const elapsed = Date.now() - t0;
    await pageE.waitForTimeout(1200);
    const seen = await pageE.evaluate(() => window.__sealStageSeen);
    assertEq(seen, false, 'no animation overlay with prefers-reduced-motion');
    assert(elapsed < 2500, `direct display expected, measured ${elapsed} ms`);
    await pageE.waitForTimeout(250);
    await shot(pageE, '28-sealing-reduced-motion');
    await ctxE.close();
    return `sealed page in ${elapsed} ms, animation overlay never mounted`;
  });

  assertEq(consoleErrors, [], 'no JavaScript error in the collection pages');
}

async function registerViaApi(name, timezone) {
  const res = await fetch(`${BASE}/api/capsule/${TOKEN}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, timezone }),
  });
  assert(res.status === 201, `API registration ${name} -> ${res.status}`);
  const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')];
  const sid = /capsule_session=([^;]+)/.exec(cookies[0] || '')[1];
  const body = await res.json();
  return { sid, recoveryUrl: body.recoveryUrl };
}

async function readyViaApi(sid, ready) {
  const res = await fetch(`${BASE}/api/capsule/${TOKEN}/ready`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `capsule_session=${sid}` },
    body: JSON.stringify({ ready }),
  });
  assert(res.ok, `ready API -> ${res.status}`);
}

// ------------------------------------------------------------------ execution

let exitCode = 0;
try {
  await main();
  console.log('\nAll E2E scenarios passed.');
} catch (err) {
  exitCode = 1;
  console.error('\nE2E FAILURE:', err?.message || err);
} finally {
  try {
    if (browser) await browser.close();
  } catch {
    /* ignore */
  }
  if (server) {
    const exited = new Promise((r) => server.once('exit', r));
    server.kill();
    await Promise.race([exited, sleep(1500)]);
  }
  const summary = {
    date: new Date().toISOString(),
    browser: 'Microsoft Edge (playwright-core, channel msedge, headless)',
    viewport: '390×844 @2x (mobile), 1280×900 (desktop archive)',
    ok: exitCode === 0,
    results,
    screenshots,
  };
  writeFileSync(join(ART, 'report.json'), JSON.stringify(summary, null, 2));
  console.log(`Report: ${join(ART, 'report.json')}`);
  process.exit(exitCode);
}
