# Temporal Capsule

A private time capsule for two people: each of you drops memories (texts, photos, audio) until the capsule is sealed, without ever seeing the other person's — their entries appear **redacted according to their type** (text: struck-through lines; photo: photo frame with a masked image; audio: struck-through sound wave). On 25 December 2027 at 18:00 UTC (19:00 in Paris, 12:00 in Mexico City), the sealed archive opens and reveals everything, in chronological order.

A single Go binary (`capsule`), an embedded static frontend, a PocketBase (SQLite) database and ffmpeg: no CDN, no external fonts, no third-party services. The whole application — interface, API messages, logs, archive, documentation — is in English.

---

## Table of contents

1. [How it works: collection and archive](#1-how-it-works-collection-and-archive)
2. [Technical architecture](#2-technical-architecture)
3. [Docker image](#3-docker-image)
4. [Deployment on TrueNAS SCALE](#4-deployment-on-truenas-scale)
5. [Reverse proxy and HTTPS](#5-reverse-proxy-and-https)
6. [Usage](#6-usage)
7. [Encrypted backups and restore](#7-encrypted-backups-and-restore)
8. [Opening — December 2027](#8-opening--december-2027)
9. [Development and tests](#9-development-and-tests)
10. [Environment variables](#10-environment-variables)
11. [Security and limits](#11-security-and-limits)
12. [Repository files](#12-repository-files)

---

## 1. How it works: collection and archive

The same image `ghcr.io/luxifer/temporal-capsule:latest` (linux/amd64) serves two mutually exclusive modes:

| Mode | Command | Role | State / volumes |
|---|---|---|---|
| **Collection** | `capsule` (default) | PocketBase + API + embedded frontend: registration, memories, visual redaction distinct per type (struck-through text, masked photo frame, struck-through sound wave), two-step confirmation, sealing, ZIP download, backups | Read/write in `/data` (database, media, `archive/`, `backups/`) |
| **Archive** | `capsule serve-archive /archive/capsule-december-2027.zip` | Read-only: extracts the ZIP into `/tmp` and serves the viewer under `/<token>/` (audio Range, robots, neutral 404s) | No database, no `/data` volume, no write outside `/tmp` |

- **Collection**: `docker-compose.collect.yml`. The collection URL `https://temporal-capsule.luxifer.fr/c/<token>/` is logged at startup and stays **identical as long as `/data` exists**.
- **Archive**: `docker-compose.archive.yml`. From `OPEN_AT` on, the opening page reveals everything; before that, it shows a sealed parchment, a countdown and cards redacted **according to their type** (text: struck-through text lines; photo: photo frame with a masked image; audio: struck-through sound wave, no duration shown), with no content or medium loaded. The same ZIP can also be hosted on static hosting.

---

## 2. Technical architecture

- **Single binary** `capsule` (Go 1.27, `CGO_ENABLED=0`), Vite frontend embedded with `go:embed` (`web/dist/index.html` for collection, `web/dist/archive.html` for the viewer).
- **PocketBase** (SQLite) for profiles, sessions, entries, tokens and the sealing state; media stored on disk in `DATA_DIR`.
- **Data folder** (`DATA_DIR`, `/data` in Docker): `data.db` (PocketBase SQLite database), `media/` (stored media: photos in JPEG — HEIC/HEIF uploads are converted server-side to JPEG and legacy HEIC/HEIF entries are normalised at collection startup — and original audio), `archive/` (sealed ZIP), `backups/` (encrypted backups).
- **Tokens** (all generated with `crypto/rand`, ≥ 32 bytes, base64url without padding, i.e. ≥ 43 characters):
  - `capsuleToken`: collection path `/c/<token>/` and API prefix `/api/capsule/<token>/…`; logged at startup.
  - `recoveryToken`: personal recovery link `/recover/<token>` (shown only once, **hashed** in the database, reusable before and after sealing).
  - `downloadToken`: secret public download `/d/<token>/capsule-december-2027.zip` (no authentication).
  - `openingToken`: name of the opening folder inside the ZIP and URL `/<openingToken>/`.
  - Session: opaque cookie `capsule_session` (`HttpOnly`, `SameSite=Lax`, `Path=/`, 1 year, `Secure` if `PUBLIC_URL` is https or if `X-Forwarded-Proto: https`), hashed in the database.
- **Server-side redaction**: for the other profile's memories, the API only returns `id`, `kind`, `createdAt`, `timezone`, `author`, `redacted: true`. Never the text, the caption, the medium, the duration, the medium URL or `updatedAt`. Someone else's medium returns 404. The sealed archive, however, contains everything in clear text (see [Security and limits](#11-security-and-limits)).
- **Visual redaction distinct per type** (client-side, from the sole `kind` returned by the API, with no content or medium loaded): a memory from the other profile of kind **text** is displayed as struck-through text lines; a **photo** as a photo frame whose image is masked; an **audio** as a struck-through / masked sound wave, with no duration shown. Each redacted card keeps the author's name, the local date/time + timezone and the type. The same per-type rendering applies in the collection timeline (before and after sealing) and in the archive viewer before `OPEN_AT`.
- **Two-step confirmation**: each profile toggles `ready`; when both are ready, `POST …/seal` locks the capsule and generates the archive atomically (mutex, temporary file, `rename`). `seal` is idempotent. After sealing, any creation/modification/deletion/registration returns `409 sealed` (or `capsule_full`).
- **Anti-indexing**: `robots.txt` (`Disallow: /`), meta tag `noindex, nofollow, noarchive` and header `X-Robots-Tag: noindex, nofollow, noarchive` on **every** response in both modes.
- **Archive**: `robots.txt`, `_headers`, `README.txt` (in English), then `<openingToken>/index.html`, `assets/…`, `data.js` (`window.__CAPSULE_ARCHIVE__`) and `media/…` (photos in JPEG: HEIC/HEIF are already converted at upload and legacy entries at startup; at sealing, PNG/WebP photos are normalised to JPEG when ffmpeg succeeds, otherwise the stored JPEG/PNG/WebP is copied; audio converted to MP3 if ffmpeg succeeds, otherwise originals). 100% relative paths, no capsule/download/session token in the archive.
- **No WebSocket**: the collection page polls the API every ~4 s while visible.

---

## 3. Docker image

Multi-stage `Dockerfile` (BuildKit):

| Stage | Base | Role |
|---|---|---|
| `front` | `node:24-alpine` | `npm ci` then `npm run build` → `web/dist` (index.html, archive.html, assets, manifest, sw.js, icons) |
| `back` | `golang:1.27-alpine` | `go mod download`, `CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "-s -w"`, with `web/dist` copied from the `front` stage |
| `runtime` | `alpine:3.23` | `ffmpeg`, `libheif-tools` (`heif-dec`, `heif-info`), `ca-certificates`, `tzdata`, binary `/usr/local/bin/capsule` |

- **Image variables**: `DATA_DIR=/data`, `PORT=8090`. `VOLUME /data`, `EXPOSE 8090`.
- **Entrypoint**: `/usr/local/bin/capsule` (no `CMD`: collection mode by default; `command: ["serve-archive", "/archive/…zip"]` for archive mode).
- **Healthcheck**: `wget -q -O /dev/null http://127.0.0.1:${PORT:-8090}/healthz` every 30 s (busybox wget, already present in Alpine).
- **Runtime user: `root` (UID 0)**, on purpose:
  - it is the user that works without any adjustment with a **TrueNAS SCALE bind mount** (dataset owned by `root`, `apps` or another UID: root inside the container can write to it);
  - the binary only listens on the unprivileged port 8090 and needs no extra capability;
  - in collection mode, the service runs with `no-new-privileges` (no `cap_drop`, so root keeps the ability to write into a TrueNAS dataset owned by another UID); in archive mode, `read_only: true`, `tmpfs /tmp`, `cap_drop: ALL`, no `/data` volume;
  - for a volume owned by a specific UID, add `user: "<uid>:<gid>"` to the service and give that UID to the dataset.
- **`.dockerignore`** excludes `web/node_modules`, `web/dist` (rebuilt by the front stage), `data/`, `archives/`, `backups/`, `*.zip`, `.env`, secrets, logs, scripts. **`.gitignore`** excludes the same items on the repository side.
- **Measured size** (local build, `alpine:3.23` + ffmpeg 8.0.1 + libheif 1.23): **250 MB** reported by `docker images` (≈ 68.5 MB compressed: 68,499,070 bytes per `docker image inspect .Size`), build in ~90 s. The `capsule` binary weighs ~31 MB, ffmpeg ~137 MB; no toolchain and no `node_modules` in the final image. `libheif-tools` (libheif 1.23: `heif-dec`, `heif-info`, with libde265/tiff/zstd-libs; x265-libs, libjpeg-turbo and libwebp are already present for ffmpeg) adds ≈ 3.6 MB installed.

Build and test locally:

```bash
docker build -t temporal-capsule:test .
docker images temporal-capsule:test
```

Publish to GHCR (to be done by the lead with their PAT, never stored in the repository):

```bash
docker buildx build --platform linux/amd64 \
  -t ghcr.io/luxifer/temporal-capsule:latest --push .
```

---

## 4. Deployment on TrueNAS SCALE

Prerequisites: TrueNAS SCALE with Docker Compose, the application dataset (example: `/mnt/tank/apps/temporal-capsule`), a DNS name `temporal-capsule.luxifer.fr` pointing to the reverse proxy. If the GHCR image is private: `docker login ghcr.io -u <github-user> --password-stdin` on the host.

### 4.1 Collection

```bash
mkdir -p /mnt/tank/apps/temporal-capsule
cd /mnt/tank/apps/temporal-capsule
# Copy docker-compose.collect.yml into this folder, then:
printf 'BACKUP_PASSWORD=%s\n' "$(openssl rand -base64 36)" > .env
chmod 600 .env
docker compose -f docker-compose.collect.yml up -d
docker compose -f docker-compose.collect.yml logs | grep "Capsule ready"
```

- The `.env` file (not versioned, see `.env.example`) provides `BACKUP_PASSWORD`; without it, `docker compose` refuses to start with an explicit message. Never write a real secret into `docker-compose.collect.yml`.
- The `./data:/data` volume is relative to the compose project folder; on TrueNAS you can make it absolute: `- /mnt/tank/apps/temporal-capsule/data:/data`. The container (root) creates and owns the files.
- **TrueNAS SCALE (UI)**: *Apps → Discover → Custom App* (or *Install via YAML*) → paste the contents of `docker-compose.collect.yml`, add the `BACKUP_PASSWORD` environment variable in the *Environment Variables* tab, replace `./data:/data` with the dataset host path (*Host Path* type), publish on port `8090`.
- **Back up the `data` dataset** (ZFS snapshots + off-site backup): it holds the PocketBase database, the media and the encrypted backups.

### 4.2 Retrieve the capsule link

```bash
docker compose -f docker-compose.collect.yml logs | grep -F "Capsule ready"
# → Capsule ready: https://temporal-capsule.luxifer.fr/c/<token>/
```

At startup the logs also show `HTTP listening on :8090 (data: /data, opening: 2027-12-25T18:00:00Z)`.

This link does not change as long as `/data` is kept (even after a restart or an image update). It is the URL to hand to both profiles (each can open the same link on their device; the second profile is created by the second device).

### 4.3 Updates

```bash
docker compose -f docker-compose.collect.yml pull
docker compose -f docker-compose.collect.yml up -d
```

---

## 5. Reverse proxy and HTTPS

Point `https://temporal-capsule.luxifer.fr` to the TrueNAS host on port **8090** (internal HTTP). Requirements:

- **TLS/HTTPS** (required for the session cookie to be `Secure` and for the links to be protected in transit).
- Forward `X-Forwarded-Proto: https` (`Secure` cookie) and `Host`.
- **Maximum body size: ~30 MB** on the application side (audio ≤ 30 MB, photo ≤ 25 MB) → set the proxy limit to **35 MB** to absorb multipart headers (Nginx: `client_max_body_size 35m;`).
- **No WebSocket required** (HTTP polling every ~4 s). Allow a comfortable read timeout for uploads and sealing (e.g. 120 s).
- Let `Range` through and do not cache `/api/`, `/d/` and `/c/` responses.

**Caddy** example (automatic HTTPS, `X-Forwarded-Proto` set automatically):

```caddyfile
temporal-capsule.luxifer.fr {
    request_body {
        max_size 35MB
    }
    reverse_proxy 127.0.0.1:8090
}
```

**Nginx** example (or Nginx Proxy Manager: *Custom locations* with these directives):

```nginx
server {
    listen 443 ssl http2;
    server_name temporal-capsule.luxifer.fr;

    client_max_body_size 35m;
    proxy_read_timeout 120s;

    location / {
        proxy_pass http://127.0.0.1:8090;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_http_version 1.1;
    }
}
```

For the archive, same principle with `ouverture.temporal-capsule.luxifer.fr` → host:8090 and the default `client_max_body_size` (no uploads). In Nginx, do not intercept `/` with a cache; `proxy_pass` forwards `Range` natively.

---

## 6. Usage

1. **Registration**: open the capsule link. Registration screen: name (1 to 40 characters) and timezone (detected, editable — `Europe/Paris`, `America/Mexico_City`, `UTC`…). If the capsule is full (2 profiles) and there is no session, a screen explains how to use the recovery link.
2. **Recovery link**: shown **only once** after registration. Copy it and keep it safe (password manager) and tick the checkbox before continuing. It lets you regain access on another device or after clearing cookies: `/recover/<token>` → redirect to `/c/<token>/`.
3. **Timeline**: your own memories are complete (text, photo, audio, caption, author's local date/time + timezone) and can be edited/deleted before sealing. The other person's appear **redacted**, with a rendering **different according to their type**: **text** → struck-through text lines; **photo** → photo frame with a masked image; **audio** → struck-through / masked sound wave, with no duration shown. Each redacted card shows the name, the local date/time + timezone and the type, and **no content or medium is loaded** (the API only returns `id`, `kind`, `createdAt`, `timezone`, `author`, `redacted: true`).
4. **Compose a memory**: *Text* (body required, ≤ 5000 characters), *Photo* (compressed in the browser to JPEG ~0.82, max 2048 px; accepted formats JPEG/PNG/WebP/HEIC/HEIF, ≤ 25 MB — HEIC/HEIF uploads are decoded server-side by libheif (`heif-dec`) then converted to JPEG by ffmpeg, max 2048 px, including tiled iPhone grids: the API response, the timeline and `GET /media/<id>` always expose stored photos as `image/jpeg`; if decoding/conversion fails: 422 `photo_conversion_failed`; **caption optional** ≤ 1000 characters), *Audio* (recorded with `MediaRecorder`, 5 minutes maximum, ≤ 30 MB; **caption optional** ≤ 1000 characters). Offline, drafts are stored in IndexedDB ("pending sync") and sent automatically when the network returns or on focus. The "Ready to seal" button stays disabled while unsynchronised drafts remain.
5. **Two-step confirmation**: each profile turns on "Ready to seal" (toggle). The page shows "Waiting for <partner>" then "<partner> is ready". When both are ready, the final **"Seal the capsule"** button unlocks for both.
6. **Sealing**: the final click calls `POST /api/capsule/<token>/seal`. The letter → envelope → wax seal animation "to open in december 2027" is played (~3–4 s, `prefers-reduced-motion` respected), then the sealed page is displayed: ZIP download, link to copy, SHA-256, opening token and URL, countdown. The capsule is now locked: no more modifications or registration.
7. **After sealing**:
   - Download `capsule-december-2027.zip` (secret public link, no authentication) and **verify the SHA-256** displayed;
   - Store the ZIP on **Google Drive** (or equivalent) in a private folder, with the backup password in the password manager;
   - Keep the container logs in a safe place: they contain the secret links, written as `Capsule sealed: <sealedAt>`, `Download: <url>`, `Opening folder: <openingToken>`, `Opening URL: <url>` and `SHA-256: <sha256>`;
   - **Teardown**: once the ZIP is verified on Drive and the opening archive has been tested, stop and remove the collection container, then its volume:
     ```bash
     docker compose -f docker-compose.collect.yml down
     # after verifying the ZIP and backing up the dataset:
     # docker volume rm … (or delete the ./data dataset)
     ```
     The sealed archive is self-contained: it no longer depends on `/data` or PocketBase.

---

## 7. Encrypted backups and restore

If `BACKUP_PASSWORD` is set (non-empty):

- A backup is generated **at startup** then **every 24 h**, and on demand through the API. The **last 7** are kept. Each backup logs `Encrypted backup created: backups/backup-YYYYMMDD-HHMMSS.zip (<n> bytes)`.
- File: `DATA_DIR/backups/backup-YYYYMMDD-HHMMSS.zip`.
- Format: **AES-256 encrypted ZIP (WinZip AE-2)**, readable by **7-Zip** (`7zz`/`7z`). Contents: `manifest.json`, `data.db` (consistent snapshot of the SQLite database), `media/*` (stored media: photos in JPEG, original audio). Already sealed archives (`archive/`) and backups (`backups/`) are not included.
- The password is never logged. Without a password, `POST /backups` returns `503 backup_not_configured`. Losing the password makes the backups unrecoverable.
- API (authenticated by session cookie, any profile):
  - `POST /api/capsule/<token>/backups` (empty JSON `{}`) → `{"filename","sizeBytes","createdAt"}`; immediately generates a backup.
  - `GET /api/capsule/<token>/backups/latest` → downloads the latest encrypted ZIP (404 if there is none).

Download the latest backup from a workstation (replace `<token>` and sign in first in a browser or with `curl`):

```bash
# 1) Create a session: the cookie is kept in jar.txt
curl -sS -c jar.txt -X POST https://temporal-capsule.luxifer.fr/api/capsule/<token>/register \
  -H 'Content-Type: application/json' -d '{"name":"Backup","timezone":"Europe/Paris"}'
# (or open /recover/<recovery-link> with -c jar.txt -L)
# 2) Generate and download
curl -sS -b jar.txt -X POST https://temporal-capsule.luxifer.fr/api/capsule/<token>/backups \
  -H 'Content-Type: application/json' -d '{}'
curl -sS -b jar.txt -o backup.zip \
  https://temporal-capsule.luxifer.fr/api/capsule/<token>/backups/latest
```

> Since the backup is accessible to any signed-in profile, do not create an extra profile for this (two profiles maximum): use an existing session or the recovery link.

### Restore

1. Stop the collection service: `docker compose -f docker-compose.collect.yml down`.
2. Decrypt the backup with 7-Zip:
   ```bash
   mkdir -p restore
   7zz x backup.zip -p'BACKUP_PASSWORD' -orestore
   ls restore   # manifest.json  data.db  media/
   ```
3. Put the files back into the data dataset (`/mnt/tank/apps/temporal-capsule/data`, mounted on `/data`):
   ```bash
   # data.db is the PocketBase SQLite database, at the root of DATA_DIR
   cp restore/data.db /mnt/tank/apps/temporal-capsule/data/data.db
   # media/ holds the stored media (.bin files named after the entry id; photos in JPEG)
   rm -rf /mnt/tank/apps/temporal-capsule/data/media
   cp -a restore/media /mnt/tank/apps/temporal-capsule/data/media
   chown -R 0:0 /mnt/tank/apps/temporal-capsule/data   # optional (the container runs as root)
   ```
   Keep the existing `archive/` and `backups/`. The `DATA_DIR` folder therefore contains: `data.db`, `media/`, `archive/` (sealed ZIP), `backups/` (encrypted backups).
4. Restart the collection service and check:
   ```bash
   docker compose -f docker-compose.collect.yml up -d
   docker compose -f docker-compose.collect.yml logs | grep -F "Capsule ready"
   ```
   The capsule link, profiles, sessions and recovery links restored are those of the backup (at the backup date). If the capsule was already sealed at the time of the backup, it stays sealed.
5. Alternative: restore a ZFS snapshot of the `data` dataset (simpler and consistent, includes `archive/`).

---

## 8. Opening — December 2027

`OPEN_AT` defaults to `2027-12-25T18:00:00Z` (19:00 Paris, 12:00 Mexico City). The viewer compares the device clock with `openingAt` (present in `data.js`): before, sealed parchment, countdown and cards **all redacted**, with the same visual redaction distinct per type as in collection (text → struck-through lines; photo → photo frame with a masked image; audio → struck-through sound wave, no duration shown) and no content or medium displayed; from that instant on, full chronological reveal, with author, local time + timezone, photos and audio players. The switch happens without reloading (periodic re-check).

The opening URL is `https://ouverture.temporal-capsule.luxifer.fr/<openingToken>/` (or `/<openingToken>/` if `OPENING_PUBLIC_URL` is empty). The opening token appears in the sealing logs (`Opening folder: <openingToken>`, `Opening URL: https://ouverture.temporal-capsule.luxifer.fr/<openingToken>/`) and in the ZIP's `README.txt`.

### 8.1 Option A — Docker archive mode (recommended)

```bash
mkdir -p /mnt/tank/apps/temporal-capsule-archive/archives
cd /mnt/tank/apps/temporal-capsule-archive
cp /path/capsule-december-2027.zip archives/
cp /path/docker-compose.archive.yml .
sha256sum archives/capsule-december-2027.zip   # must match the SHA-256 shown at sealing
docker compose -f docker-compose.archive.yml up -d
docker compose -f docker-compose.archive.yml logs | grep -F "Archive served"
# → Archive served: https://ouverture.temporal-capsule.luxifer.fr/<openingToken>/
```

- The container can be started **before** 25 December 2027: the page stays sealed and shows the countdown; there is nothing to do on the day (remember to check the server and browser clocks). At startup it logs `Archive served: https://ouverture.temporal-capsule.luxifer.fr/<openingToken>/`.
- No `/data` volume, read-only root, `tmpfs /tmp`, `cap_drop: ALL`: the service only reads the ZIP.
- Reverse proxy: `ouverture.temporal-capsule.luxifer.fr` → host:8090, HTTPS. Check that the proxy lets `Range` requests through (audio playback on mobile, `206` response).
- To stop everything after the opening: `docker compose -f docker-compose.archive.yml down`.

Local test of the ZIP (without `/data`):

```bash
docker run --rm -p 8090:8090 --read-only --tmpfs /tmp:rw,size=128m \
  -v "$PWD/capsule-december-2027.zip:/archive/capsule-december-2027.zip:ro" \
  -e PUBLIC_URL=http://localhost:8090 \
  ghcr.io/luxifer/temporal-capsule:latest serve-archive /archive/capsule-december-2027.zip
# then http://localhost:8090/<openingToken>/
```

### 8.2 Option B — static hosting

The ZIP is a static site ready to deploy:

```text
robots.txt              # Disallow: /
_headers                # X-Robots-Tag: noindex, nofollow, noarchive + X-Content-Type-Options: nosniff
README.txt              # opening URL, token, date, SHA-256, instructions
<openingToken>/
  index.html            # viewer (copy of archive.html)
  assets/…              # hashed JS/CSS
  data.js               # window.__CAPSULE_ARCHIVE__ = { … } (all content in clear text)
  media/…               # photos (JPEG) and audio
```

1. Unzip the ZIP into a working folder: `mkdir opening && cd opening && unzip ../capsule-december-2027.zip`.
2. Publish **all the contents** (including `robots.txt` and `_headers`) at the root of the site `ouverture.temporal-capsule.luxifer.fr`, without renaming the `<openingToken>/` folder. The URL becomes `https://ouverture.temporal-capsule.luxifer.fr/<openingToken>/`.
3. `_headers` is honoured by Netlify, Cloudflare Pages and similar. On a classic Nginx, add the headers (and do not enable autoindex or public caching on `data.js`):
   ```nginx
   add_header X-Robots-Tag "noindex, nofollow, noarchive" always;
   add_header X-Content-Type-Options "nosniff" always;
   ```
4. Guarantees: the URL contains a random 256-bit token (not guessable), `robots.txt` + meta `noindex, nofollow, noarchive` + headers ask search engines not to index it. **These measures do not prevent anyone holding the link from opening the page or reading `data.js`.**

### 8.3 Honour rule

The full content is **in clear text in the archive** (ZIP, `data.js`; `README.txt` contains the token). The countdown and the redaction of the opening page (the visual redaction distinct per type: struck-through text, masked photo frame, struck-through sound wave) are purely **client-side** (device clock). Anyone holding the ZIP or the opening link before the time can read the memories: only share these elements at the right moment, and rely on the honour rule.

---

## 9. Development and tests

Prerequisites: Go 1.27.5, Node 24 + npm, Docker (under WSL Ubuntu on Windows: `wsl.exe -d Ubuntu -u root -- docker …`), `ffmpeg`/`ffprobe` optional and `heif-dec` (libheif-tools) optional for HEIC/HEIF conversion tests — both are present in the Docker image; for a local binary, put `heif-dec` in `PATH` in addition to `ffmpeg`/`ffprobe` to test HEIC/HEIF uploads.

```bash
# Frontend
cd web && npm ci && npm run build && cd ..
# Backend (web/dist is embedded: build the frontend first)
go build -trimpath -ldflags "-s -w" -o capsule .
go test ./...
# Local run (collection mode)
DATA_DIR=./data-dev PUBLIC_URL=http://localhost:8090 ./capsule
# Frontend in development (proxy /api → http://localhost:8090, see web/vite.config.ts)
cd web && npm run dev
```

### Packaging tests (Docker)

```bash
# 1) Build the local image
docker build -t temporal-capsule:test .

# 2) Docker smoke test: image config, size, collection, /healthz, logs, tooling, restart = same link
bash scripts/smoke-docker.sh
#    (or from Git Bash: scripts/smoke-docker.sh — automatically relaunches in WSL)

# 3) Full API + archive E2E harness (no browser)
bash scripts/e2e-api.sh
#    … or against a local binary (WSL/Linux):
BINARY=./capsule bash scripts/e2e-api.sh
```

- `scripts/e2e-api.sh`: starts collection mode (Docker image or binary) on a temporary folder, uses test media generated with ffmpeg (JPEG, PNG, WAV) plus synthetic HEIC/HEIF fixtures (`scripts/e2e/fixtures/photo.heic`, `photo.heif`, 240x180) and the tiled iPhone-style regression fixture (`scripts/e2e/fixtures/photo-grid.heic`, 1024x768, 2x2 grid of 512x512 tiles — no user content in any fixture) and a corrupted HEIC, then checks: `/healthz`, the `Capsule ready` log line, robots and headers, redirects and embedded frontend, registration of two profiles with cookies, third profile refused, recovery link (reusable, `Secure` behind `X-Forwarded-Proto: https`), text/photo/audio creation, **strict redaction** (exact keys, no secret or medium of the other profile), media access, PUT/DELETE, limits (5001 characters, caption 1001, **optional caption** for photo and audio: photo without caption accepted 201, PUT adding then clearing the caption accepted, audio without caption accepted 201 then deleted, **HEIC/HEIF converted to JPEG** on POST and on PUT replacement — `mediaMime=image/jpeg`, timeline and `GET media` served as `image/jpeg` starting with `FF D8 FF`, test entries deleted 204 — **tiled iPhone grid HEIC** decoded to the full 1024x768 JPEG (dimensions parsed from the SOF0/SOF2 markers by `scripts/e2e/jpegdims.py`, not the first 512x512 tile), corrupted HEIC refused 422 `photo_conversion_failed` with its exact message, invalid MIME/duration/type/timezone), encrypted backup (warning if not configured), double `ready` + idempotent `seal`, lock after sealing, ZIP download (headers, size, SHA-256), ZIP and `data.js` structure (sort order, authors, relative media, no session token), restart (same link, sessions and sealed logs), then `serve-archive` without `/data` (`Archive served` log line, URL, 404s, headers, `data.js`, Range 206 on audio). It cleans up containers, processes and the temporary folder (`E2E_KEEP=1` to keep them).
- `scripts/smoke-docker.sh`: builds the image (unless `SKIP_BUILD=1`), checks the image configuration (entrypoint, `DATA_DIR`, `PORT`, volume, healthcheck, platform, user), starts collection mode with a temporary volume, checks `/healthz`, the logs, ffmpeg/ffprobe/ca-certificates/tzdata, the healthcheck command, the contents of `/data`, restarts and checks that the logs show the same link again.
- On Windows, Docker is not in the PATH: both scripts detect Git Bash and relaunch themselves in WSL Ubuntu. dockerd must be running:
  ```bash
  wsl.exe -d Ubuntu -u root -- sh -lc "nohup dockerd >/tmp/dockerd.log 2>&1 & sleep 4; docker info"
  ```
- The browser tests of the frontend are described in `web/` (Playwright harness of the frontend workstream).

---

## 10. Environment variables

| Variable | Default | Role |
|---|---|---|
| `PUBLIC_URL` | `http://localhost:<PORT>` | Public base without trailing slash. Collection: `https://temporal-capsule.luxifer.fr`. Archive: `https://ouverture.temporal-capsule.luxifer.fr`. Used to build every logged/returned link. |
| `OPENING_PUBLIC_URL` | empty | Public base of the static opening copy (without trailing slash). If empty, the opening log line only shows `/<token>/`. |
| `OPEN_AT` | `2027-12-25T18:00:00Z` | Opening instant (RFC3339). |
| `DATA_DIR` | `./data` locally, `/data` in the image | PocketBase database, media, `archive/`, `backups/`. Ignored in archive mode. |
| `PORT` | `8090` | Internal HTTP port (both modes). |
| `BACKUP_PASSWORD` | empty | If non-empty: AES-256 encrypted backup at startup then every 24 h in `DATA_DIR/backups/` (7 kept) + `/backups` endpoints. |
| `ARCHIVE_PATH` | empty | Archive mode: path to the ZIP if the `serve-archive` argument is missing. |
| `TZ` | unset (UTC) | Timezone of the container log timestamps (`Europe/Paris` in the compose files). |

The image sets `DATA_DIR=/data` and `PORT=8090`; no other setting is required.

---

## 11. Security and limits

- **Honour rule**: the archive contains everything in clear text and the opening page decides client-side (device clock). Do not treat the countdown as a lock: anyone holding the ZIP or the opening link before the time can read everything.
- **Unencrypted secret URLs**: `/d/<downloadToken>/capsule-december-2027.zip` and the opening URL `/<openingToken>/` are public, with no password. Anyone holding the link can access the ZIP or the page. The ZIP and sealed backups are **not encrypted at rest** (only the intermediate `backups/` are, in AES-256). Protect the storage (private Drive, 2FA, restricted sharing).
- **Logs = secrets**: the container logs contain the collection link, the download link, the opening token and the SHA-256. Do not publish them or paste them into a ticket.
- **Recovery link**: equivalent to a permanent session (before/after sealing); it is shown only once and only its hash is stored in the database. Losing it without a backup = loss of access to the profile (the capsule can still be sealed by the other profile and an already sealed archive can still be downloaded by other sessions/links).
- **Redaction**: guaranteed server-side during collection (the API and media reveal nothing of the other profile). After sealing, the timeline remains viewable and still redacted for the other profile in the application. Redaction is visually distinct per type (text: struck-through lines; photo: photo frame with a masked image; audio: struck-through sound wave, no duration), but it remains purely visual: only the absence of data and media on the API side is authoritative. The archive itself is complete (redaction of the opening page before `OPEN_AT` is client-side only).
- **Anti-indexing**: `robots.txt`, meta `noindex, nofollow, noarchive`, header `X-Robots-Tag` on every response; `_headers` provided for static hosts. This deters search engines but does not protect a leaked link.
- **Cookies and sessions**: `capsule_session` opaque, `HttpOnly`, `SameSite=Lax`, `Path=/`, 1 year, `Secure` behind HTTPS (depends on an https `PUBLIC_URL` or on `X-Forwarded-Proto: https`). Sessions and recovery tokens hashed in the database; constant-time comparisons.
- **Two-step confirmation**: `seal` requires two profiles and both `ready`; mutex lock + atomic write (temp + rename). If the export fails: 500 `seal_failed`, capsule not sealed. After success, any write returns 409.
- **Input limits**: text ≤ 5000 characters (required and non-empty after trim for `text` only); caption ≤ 1000 characters, **optional and possibly empty for `photo` as well as for `audio`** (only the text of a `text` memory is required); photo ≤ 25 MB (JPEG/PNG/WebP/HEIC/HEIF — stored and served as JPEG, see next bullet), audio ≤ 30 MB and ≤ 300,000 ms (WebM/OGG/MP4/MPEG/WAV/M4A). The reverse proxy must allow ~35 MB bodies. Media are served only to their owner (`Cache-Control: private, no-store`).
- **HEIC/HEIF photos**: always accepted at upload (`image/heic`, `image/heif`, POST and PUT replacement with a new media) but converted server-side to JPEG (max side 2048 px) before storage: decoded by **libheif** (`heif-dec`, package `libheif-tools`, included in the image) then resized/re-encoded to JPEG by **ffmpeg**. Tiled iPhone HEICs (grids of 512x512 tiles) are supported. **ffmpeg alone is never used to decode a HEIC/HEIF** (it only reads the first tile → white/corrupted image). The POST/PUT response `mediaMime`, the timeline and `GET /api/capsule/<token>/media/<id>` (`Content-Type: image/jpeg`) expose the converted JPEG; the sealed archive contains that JPEG. If `heif-dec` is missing, HEIC/HEIF decoding fails (unreadable file, even with a valid `ftyp heic` header) or the JPEG encoding fails: 422 `photo_conversion_failed` — `The HEIC/HEIF photo could not be converted to JPEG.`; no entry is created on POST and the existing entry/media stays intact on PUT. **Legacy entries** stored as HEIC/HEIF by older versions are normalised to JPEG at collection startup via libheif + ffmpeg (file replaced, `media_mime` → `image/jpeg`, `updated_at` unchanged, also when the capsule is sealed); the logs show `Converted legacy HEIC photo <id> to JPEG (<n> bytes)` on success or `Legacy HEIC photo <id> conversion failed: <err>` on failure (entry left intact). For a local binary (outside Docker), `heif-dec` must be in `PATH` in addition to `ffmpeg`/`ffprobe`.
- **Containers**: collection runs as root with `no-new-privileges` (TrueNAS bind mount compatibility); archive is read-only, `tmpfs` for `/tmp`, `cap_drop: ALL`, no `/data`. `/healthz` healthcheck. No privileged port.
- **At most two profiles**, one profile per browser/session (concurrent registrations serialised, never more than 2 profiles).
- **Availability**: sealing, backups and HEIC/HEIF → JPEG conversion require ffmpeg/ffprobe and `heif-dec` (libheif-tools), all included in the image; without them, media are archived as-is and HEIC/HEIF uploads are refused with 422 `photo_conversion_failed`. The service depends on no CDN and no WebSocket; the service worker never caches API responses.

---

## 12. Repository files

```text
Dockerfile                  single multi-stage image (front → back → Alpine runtime + ffmpeg)
.dockerignore               build context exclusions (node_modules, web/dist, data, secrets…)
.gitignore                  repository exclusions (same sensitive data, builds)
docker-compose.collect.yml  TrueNAS SCALE collection deployment (port 8090, ./data:/data, BACKUP_PASSWORD)
docker-compose.archive.yml  archive deployment (ZIP mounted :ro, no /data, read-only, tmpfs /tmp)
.env.example                .env file template (BACKUP_PASSWORD)
scripts/smoke-docker.sh     image smoke test (build, config, collection, /healthz, logs, restart)
scripts/e2e-api.sh          API + archive E2E harness (collection → sealing → ZIP → serve-archive)
scripts/e2e/*.py            Python helpers for the harness (JSON extraction, strict redaction, ZIP structure, HTML refs, JPEG dimensions)
scripts/e2e/fixtures/       HEIC/HEIF fixtures for the harness (240x180; photo-grid.heic 1024x768 2x2 tile grid; no user content)
CONTRACT.md                 integration contract v1 (backend/frontend reference)
main.go, go.mod, go.sum     Go backend (capsule binary)
internal/**                 backend: API, PocketBase, archive, backups, media, configuration
web/**                      TypeScript/Vite frontend (collection + archive viewer)
```
