# Temporal Capsule — frontend (`web/` package)

Complete frontend for **Temporal Capsule**: the memory collection application
(`web/dist/index.html`) and the sealed archive viewer (`web/dist/archive.html`),
in accordance with `CONTRACT.md` (§1, 2, 4, 6, 7). No framework, no animation
library, no CDN, no external font or image: TypeScript + Vite, "parchment /
brown ink / wax seal" CSS (gradients, inline SVG grain, CSS seal with inline
SVG circular text).

## Getting started

```bash
cd web
npm install
npm run build        # tsc --noEmit && vite build → web/dist/
npm run preview:mock # dev/test server (http://localhost:8123)
npm run test:e2e     # real-browser E2E suite (Microsoft Edge headless, mock)
npm run test:e2e:real # integration against the real Go backend (capsule.exe, ffmpeg/ffprobe)
```

- `npm run dev`: Vite server (port 5173) with an `/api` proxy → `http://localhost:8090`
  to work with the Go backend. The routes `/c/<token>/` and `/<openingToken>/`
  are served by the binary; in development, `preview:mock` reproduces these routes.
- `npm run icons`: regenerates the PNG icons (192/512/apple-touch) from `public/icons/icon.svg`
  (pure Node, no dependency).

### With the mock server (`scripts/mock-server.mjs`, no dependency)

| URL | Role |
|---|---|
| `http://localhost:8123/c/demo-capsule/` | Collect (308 redirect from `/c/demo-capsule`) |
| `http://localhost:8123/recover/<token>` | Recovery link (303 to collect, new session) |
| `http://localhost:8123/opening-december-2027/` | Static archive (after sealing) |
| `http://localhost:8123/d/dl-secret-2027/capsule-december-2027.zip` | Archive ZIP (after sealing) |
| `GET /__mock/state`, `POST /__mock/open-at {"openAt":"..."}`, `POST /__mock/reset` | Test-only control endpoints |

The mock implements the whole contract needed by the frontend (sign-up, sessions/recovery,
server-side redacted timeline, private media, multipart create/edit/delete,
ready, seal, ZIP generated with `node:zlib.crc32`, archive + `data.js` + `media/`).
Options: `--port`, `--capsule-token`, `--open-at`.

## Build output

```
web/dist/
  index.html            collect (relative ./ paths)
  archive.html          viewer (template copied to <openingToken>/index.html)
  assets/               hashed JS/CSS bundles
  sw.js                 collect shell service worker
  manifest.webmanifest  PWA (192/512 icons)
  icons/                icon.svg, icon-192.png, icon-512.png, apple-touch-icon.png
  data.js               demo sample (overwritten by the backend in the archive)
  media/                sample media for data.js (never loaded by the collect app)
```

- `base: './'`: everything works under `/c/<token>/` as well as under `/<openingToken>/`.
- `archive.html` loads `./data.js` (classic script, before the bundle) then reads
  `window.__CAPSULE_ARCHIVE__`. Expected Vite warning at build:
  `<script src="./data.js"> in "/archive.html" can't be bundled without type="module"` —
  `data.js` must remain a classic, non-bundled script, copied as-is to `dist/`.
- Both pages carry `<meta name="robots" content="noindex, nofollow, noarchive">`
  and `referrer: no-referrer`.

## Architecture

```
src/
  shared/      types, dom (el/toast/accessible dialogs), format (en-GB Intl dates + time zones),
               countdown (+ UI), icons (inline SVG), wax (wax seal)
  collecte/    main, app (state machine, polling, sealing), collecte-controller
               (timeline/drafts/sync/ready/seal), composer (text/photo/audio),
               timeline-view, views-entry (sign-up, recovery, capsule full,
               fatal), view-recovery, view-sealed, api, db (IndexedDB), media (canvas
               compression, MediaRecorder), seal-animation
  archive/     main (standalone viewer, zero network calls except local assets/data/media)
  styles/      base.css (variables, parchment, buttons, seal, dialogs), cards.css
               (cards, timeline, redaction, countdown), collecte.css, archive.css
public/        sw.js, manifest.webmanifest, data.js (sample), icons/, media/ (samples)
scripts/       mock-server.mjs, e2e.mjs, e2e-lib.mjs, e2e-real.mjs, make-icons.mjs
```

Cross-cutting rules:

- **No HTML injection of data**: user content goes through
  `textContent`/text nodes; `innerHTML` is reserved for code constants (icons, seal).
- **Client-side redaction**: for an entry with `redacted:true`, the card only shows
  the name, local date/time + time zone label and kind; no media URL is created,
  no `<img>`/`<audio>` exists, no request is emitted. For the other person and
  before opening, redaction uses three distinct decorative variants depending on
  the kind — crossed-out text lines ("Sealed text"), a tilted photo frame with a
  wax stamp ("Sealed photo"), a barred audio wave ("Sealed audio") — 100% CSS/DOM
  (no external image, no content, no URL, no media).
- **Dates**: `Intl.DateTimeFormat('en-GB', { timeZone: entry.timezone, ... })`
  (e.g. "25 December 2027 at 19:00"); labels `Europe/Paris` → "France",
  `America/Mexico_City` → "Mexico", otherwise city / IANA time zone; the order
  remains the API order (UTC).

## Key behaviours

### Collect

- Token read from `location.pathname` (`/c/<token>/`), same-origin API calls with
  `credentials: 'include'`, errors in English.
- Sign-up: name 1–40 characters (after trim), IANA time zone detected via `Intl`
  (displayed and validated). 409 `capsule_full` → "capsule full" screen explaining
  the recovery link; 409 `sealed` → sealed page.
- After sign-up: recovery screen with `recoveryUrl` in full, copy button, mandatory
  checkbox before "Enter the capsule".
- Composer: Text (max 5,000 characters, counter), Photo (`accept="image/*"`,
  canvas compression ≤ 2048 px to JPEG ~0.82, preview, optional caption — empty
  accepted, `text=""`, max 1,000 characters), Audio (`MediaRecorder`, `audio/mp4` if
  supported, otherwise `audio/webm;codecs=opus`, timer, manual stop + auto stop at
  300 s, readable preview, optional caption; microphone denial and missing
  `MediaRecorder` handled with explicit messages).
- Submission: `multipart/form-data` (`kind, text, timezone, createdAt, durationMs, media`).
  Edit prefilled with optional media replacement (`PUT`), delete with accessible
  confirmation (custom dialog, trapped focus).
- **Offline drafts**: every new memory first goes through IndexedDB
  (metadata + `Blob`), is shown as "Waiting to sync" with a draft badge, then is
  sent automatically (return to `online`, `focus`, 8 s interval, and at startup).
  Fallback to direct submission if IndexedDB is unavailable. A draft's `createdAt`
  = its creation instant. 4xx error → `error` state (retry / delete); 5xx or
  network → `pending`, retried automatically. The draft can be deleted. "Ready to
  seal" is disabled as long as a draft remains, with an explanation.
- **Service worker** (`public/sw.js`, cache `capsule-shell-v4`): precaches the shell
  and the bundles referenced by `index.html`, cache-first with network fallback.
  Never caches `/api/`, `/d/`, `/recover/`, nor non-GET/Range requests. Offline,
  the shell comes from the cache and the app shows "Unable to reach the capsule".
- **Double validation**: "I am ready to seal" toggle; once ready, the composer is
  locked and the Edit/Delete actions hidden ("Withdraw my agreement (edit my
  memories)" to edit). Messages "Waiting for <partner>" / "<partner> is ready" /
  "You are both ready"; the "Seal the capsule" button only appears when both are
  ready (confirmation before the `POST seal` call).
- Polling of `state` + `timeline` every ~4 s while the tab is visible, plus on
  `focus`, `online` and `visibilitychange`.
- **Sealing**: CSS/JS animation ~3.8 s (handwritten letter "To open in December
  2027" that folds, slides into the envelope, flap that closes, wax seal
  "to open in december 2027" that stamps, sparks), played only once per
  session (`sessionStorage`), "Skip animation" button, `prefers-reduced-motion`
  respected (no overlay, sealed page straight away). Triggered on click or by
  polling detection. The archive content is never loaded before the sealed page.
- **Sealed page**: ZIP download (`download.url` from the API, file
  `capsule-december-2027.zip`), link copy, name/size, SHA-256 fingerprint
  (copyable), opening URL and token (copyable), local countdown to `openAt`,
  numbered reminders (Drive, SHA-256 verification, keeping the token/link,
  teardown). No edit controls anymore.

### Archive (`archive.html`)

- Reads only `window.__CAPSULE_ARCHIVE__` (data.js) and its own assets +
  relative media `./media/...`. **No network call** to the API, the ZIP or the
  recovery link.
- Before `openingAt` (device clock): sealed parchment, title ("To be opened in
  December 2027"), wax seal, local countdown, and **all** entries redacted (name,
  localized date + time zone, kind, decorative redaction variant) — no text, no
  caption, no URL/media node in the DOM. Depending on the kind, the variant is
  crossed-out text lines ("Sealed text"), a tilted photo frame with a wax stamp
  ("Sealed photo") or a barred audio wave ("Sealed audio"), 100% CSS/DOM.
- From `openingAt` on: automatic switch **without reload** (checked every second),
  full chronological reveal: author, localized date + time zone, text, relative
  photo + caption, audio (native controls, `preload="metadata"`) + duration +
  caption, `aria-live` announcement. Before opening, no media node exists:
  no `./media/...` request is emitted.
- Missing data / invalid `openingAt` → clear error message, no content shown
  (fail-closed).

## E2E tests (`npm run test:e2e`)

`scripts/e2e.mjs` starts the mock on port 8123, drives **Microsoft Edge** headless
via `playwright-core` (`channel: 'msedge'`, flags `--use-fake-device-for-media-stream`,
`--use-fake-ui-for-media-stream`) and a 390×844 @2x mobile context (locale `en-GB`,
`Europe/Paris` for Camille, `America/Mexico_City` for Mateo, microphone/clipboard
granted). It always stops the server and writes:

- `test-artifacts/report.json` (per-step results, durations, detail);
- `test-artifacts/screens/01…28-*.png|jpg` (mobile screenshots, 1280×900 desktop
  archive, 4 animation frames, evidence);
- `test-artifacts/capsule-december-2027.zip` (ZIP actually downloaded by the browser).

Scenarios covered (19 steps): sign-up + errors + time zones + recovery link,
capsule full + working recovery link in a fresh browser, offline draft then
auto sync, photo compressed to 2048 px, HEIC/HEIF photo with a dedicated
parchment preview card (no broken `<img>`, no alt text), POST sent as
`image/heic`, clean "Photo unavailable" timeline fallback (mock keeps the raw
HEIC bytes) then deleted, photo without caption (offline draft
synced, `text=""`, editable), audio without caption then with caption
(MediaRecorder + timer), strict redaction (DOM, network, API keys), edit +
confirmed delete, double validation, sealing animation (~3–4.5 s, overlay
removed), polling detection, sealed page (ZIP downloaded, identical SHA-256,
token/URL, clipboard copies, reminders, ZIP entries), sealed archive with no
network or media, opening without reload (order, authors, dates localized per
time zone, relative paths, media loaded only after the deadline), missing/invalid
data, service worker (scope, cache without `/api/`, `/d/`, `/recover/`, offline
shell), reduced motion. A layout audit (horizontal overflow, interactive
targets < 44 px) runs on every key screen.

Prerequisites: Windows with Microsoft Edge installed (standard path), `npm install`
done, `npm run build` done (the mock serves `web/dist`).

### Real integration (`npm run test:e2e:real`)

`scripts/e2e-real.mjs` uses no mock: it starts the Go binary itself
(`capsule.exe` at the repository root, rebuilt after `npm run build` to embed
`web/dist`), with a temporary `DATA_DIR` deleted at the end, free ports chosen
dynamically, `PUBLIC_URL`, `OPENING_PUBLIC_URL` (URL of `serve-archive`), `OPEN_AT`
and a test `BACKUP_PASSWORD` (never logged). It reads the URLs and the SHA-256
back from the server's contractual logs then runs `capsule.exe serve-archive <zip>`
on another port with the same `OPEN_AT`.

The deadline is set by default to +120 s (`E2E_OPEN_DELAY_MS` to adjust): the
harness runs 18 steps, and the full collect journey (sign-ups, offline drafts,
photos with and without caption, HEIC photo uploaded with `scripts/fixtures/synthetic.heic`
-> dedicated preview card without `<img>`/alt -> real conversion to JPEG by the
server (`mediaMime image/jpeg`, decoded photo, deleted afterwards), audio with
and without caption, redaction, edit/delete, double validation, animated sealing,
ZIP downloaded with a `data.js` where the captionless photo appears with
`text=""`, immutability checks) takes ~90 s, leaving ~30 s to verify the sealed
archive before the automatic reveal
without reload. Prerequisites:
up-to-date `capsule.exe`, portable Go if needed to rebuild it, `ffmpeg`/`ffprobe`
in PATH, Edge installed.
Artifacts: `test-artifacts/report-real.json`, `test-artifacts/screens-real/` and
`test-artifacts/capsule-december-2027-real.zip` (ZIP actually downloaded by Edge).
Cleanup (processes, `DATA_DIR`, temporary extraction folders) is recorded in
`report-real.json` (`cleanup`).

## Choices, deviations and known limitations

- **Vite `data.js` warning**: expected and harmless (see above).
- **`public/data.js`** is a demo sample for previewing the viewer; in production
  the backend overwrites it in `<openingToken>/`. The collect app never loads
  `data.js`.
- **Drafts**: a memory submitted online also goes through IndexedDB (reliability
  and counter consistency). If IndexedDB is unavailable, fallback to direct submission.
- **"Ready" locking**: the composer and the edit actions are locked in the UI as
  soon as `ready.me === true`; consent must be withdrawn to edit. The API remains
  the final authority (`409 sealed`).
- **Audio**: negotiated MIME `audio/mp4` if `MediaRecorder.isTypeSupported('audio/mp4')`,
  otherwise `audio/webm;codecs=opus` (the API also accepts `audio/ogg`, `audio/mpeg`,
  `audio/wav`). Tested under Edge/Chromium (→ `audio/mp4`, M4A container); real
  Safari iOS not tested (no Safari on the build machine) — the MIME negotiation
  covers its `audio/mp4`.
- **Clipboard copy**: `navigator.clipboard` (secure context required:
  `localhost` or HTTPS) with a "select the text" fallback + explanatory toast.
- **ZIP**: the frontend does not generate the archive; it displays the link and
  fingerprint provided by the API. The mock generates a valid ZIP (*stored*
  method, CRC32) for the tests.
- **Opening time**: the archive and the counters use the device clock (honour
  rule of the contract); collect polling uses the server time (`openAt` from
  `state`).
- **Accessibility**: touch targets ≥ 44 px and absence of horizontal overflow
  checked automatically; ARIA attributes, visible focus and `aria-live` in place,
  but no test with a real screen reader.
- **Browsers**: tested in E2E under Microsoft Edge (Chromium) in mobile emulation
  and desktop; not run under real Safari iOS, Firefox or Chrome Android.
- **Test artifacts**: `web/test-artifacts/` is generated by `npm run test:e2e` and
  `npm run test:e2e:real` (`report.json`/`screens/` for the mock, `report-real.json`/
  `screens-real/`/`capsule-december-2027-real.zip` for the real one) and ignored by
  the root `.gitignore` (like `web/node_modules/` and `web/dist/`).
- **Line endings**: Chromium normalises `\n` to `\r\n` in `multipart/form-data`
  text fields (HTML spec); the backend stores and returns these bytes as-is, the
  display (HTML `white-space: pre-wrap`) remains identical.
