#!/usr/bin/env bash
# =============================================================================
# Temporal Capsule — API + archive E2E harness (integration contract v1)
# =============================================================================
# End-to-end walkthrough, no browser:
#   collection startup → /healthz → "Capsule ready" log line → robots/headers →
#   registration of two profiles (cookies) → recovery link → texts/photos/audio
#   (ffmpeg) → strict redaction → PUT/DELETE/limits (including the optional caption
#   for photo and audio: photo without caption accepted, PUT adding then clearing
#   the caption accepted; only the text of a text entry is required; HEIC/HEIF
#   converted to JPEG via libheif + ffmpeg, incl. a tiled 2x2 iPhone-style grid
#   1024x768 on POST/PUT and a corrupted HEIC refused 422 photo_conversion_failed) →
#   encrypted backup →
#   double ready → seal → ZIP download (SHA-256) → ZIP and data.js
#   structure → restart (same link, same session, sealed log lines) →
#   serve-archive without /data (URL, headers, Range, data.js, 404s) → cleanup.
#
# Usage:
#   scripts/e2e-api.sh                          # tests the Docker image temporal-capsule:test
#   IMAGE=my-image:tag scripts/e2e-api.sh
#   BINARY=./capsule scripts/e2e-api.sh          # tests a local binary (Linux/WSL host)
#   E2E_KEEP=1 scripts/e2e-api.sh                # keeps the temporary folder (debugging)
#
# Running:
#   - from WSL Ubuntu:      bash scripts/e2e-api.sh
#   - from Git Bash:        ./scripts/e2e-api.sh   (automatically relaunches in WSL Ubuntu)
#   - WSL prerequisites: curl, python3, docker (dockerd running); ffmpeg and heif-dec
#     (libheif-tools) only in BINARY mode (otherwise both come from the Docker image;
#     heif-dec is needed by the backend to decode HEIC/HEIF uploads).
#   - in image mode, the image must exist:   docker build -t temporal-capsule:test .
#
# No container, process or temporary folder is left behind (unless E2E_KEEP=1).
# =============================================================================
set -uo pipefail
export PYTHONDONTWRITEBYTECODE=1   # no __pycache__ in scripts/e2e/

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE="${IMAGE:-temporal-capsule:test}"
BINARY="${BINARY:-}"
E2E_KEEP="${E2E_KEEP:-0}"
OPEN_AT="${OPEN_AT:-2027-12-25T18:00:00Z}"
OPENING_BASE="${OPENING_BASE:-https://ouverture.example.test}"
BACKUP_PASSWORD="${BACKUP_PASSWORD:-e2e-backup-password}"
# Image used for ffmpeg/ffprobe when ffmpeg is not installed locally (default: $IMAGE).
FFMPEG_IMAGE="${FFMPEG_IMAGE:-$IMAGE}"
# E2E_ALLOW_PLACEHOLDER=1: tolerates a dummy web/dist (without assets) to test the backend alone.
E2E_ALLOW_PLACEHOLDER="${E2E_ALLOW_PLACEHOLDER:-0}"

# --- Automatic relaunch in WSL Ubuntu when running under Git Bash / MSYS (Windows) ---
win_to_wsl() {
  local p="$1" w drive rest
  w="$(cygpath -w "$p" 2>/dev/null || printf '%s' "$p")"
  case "$w" in
    [A-Za-z]:\\*|[A-Za-z]:/*)
      drive="$(printf '%s' "${w:0:1}" | tr 'A-Z' 'a-z')"
      rest="${w:2}"
      rest="${rest//\\//}"
      printf '/mnt/%s%s' "$drive" "$rest" ;;
    *) printf '%s' "$w" ;;
  esac
}
if [ -z "${E2E_IN_LINUX:-}" ] && [ "$(uname -s 2>/dev/null || echo unknown)" != "Linux" ] && command -v wsl.exe >/dev/null 2>&1; then
  self_wsl="$(win_to_wsl "$(cd "$SCRIPT_DIR" && pwd)/$(basename "${BASH_SOURCE[0]}")")"
  bin_wsl=""
  [ -n "$BINARY" ] && bin_wsl="$(win_to_wsl "$BINARY")"
  echo "Windows host detected: relaunching the harness inside WSL Ubuntu ($self_wsl)…"
  # Prevents Git Bash (MSYS) from rewriting /mnt/c/... paths passed to wsl.exe.
  export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
  exec wsl.exe -d Ubuntu -u root -- env \
    E2E_IN_LINUX=1 IMAGE="$IMAGE" BINARY="$bin_wsl" E2E_KEEP="$E2E_KEEP" \
    OPEN_AT="$OPEN_AT" OPENING_BASE="$OPENING_BASE" BACKUP_PASSWORD="$BACKUP_PASSWORD" \
    FFMPEG_IMAGE="$FFMPEG_IMAGE" E2E_ALLOW_PLACEHOLDER="$E2E_ALLOW_PLACEHOLDER" \
    bash "$self_wsl" "$@"
fi

# -----------------------------------------------------------------------------
# Prerequisites
# -----------------------------------------------------------------------------
for tool in curl python3; do
  command -v "$tool" >/dev/null 2>&1 || { echo "Missing required tool: $tool" >&2; exit 2; }
done

DOCKER=()
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  DOCKER=(docker)
fi

if [ -n "$BINARY" ]; then MODE=binary; else MODE=image; fi

if [ "$MODE" = image ]; then
  if [ "${#DOCKER[@]}" -eq 0 ]; then
    echo "Docker unavailable. Start dockerd in WSL:" >&2
    echo "  wsl.exe -d Ubuntu -u root -- sh -lc \"nohup dockerd >/tmp/dockerd.log 2>&1 & sleep 4; docker info\"" >&2
    exit 2
  fi
  "${DOCKER[@]}" image inspect "$IMAGE" >/dev/null 2>&1 || {
    echo "Image $IMAGE not found: build it first with \"docker build -t $IMAGE .\"" >&2; exit 2; }
else
  [ -x "$BINARY" ] || { echo "Binary not executable: $BINARY" >&2; exit 2; }
  BINARY="$(cd "$(dirname "$BINARY")" && pwd)/$(basename "$BINARY")"
fi

# Port the process actually listens on in its own namespace: in image mode the container
# uses the port configured in the image (ENV PORT, 8090 by default), published to $PORT
# on the host; in binary mode the process binds $PORT directly on the host.
CONTAINER_PORT=8090
if [ "$MODE" = image ]; then
  IMG_PORT="$("${DOCKER[@]}" image inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$IMAGE" 2>/dev/null | sed -n 's/^PORT=//p' | head -n 1 | tr -d '\r')"
  case "$IMG_PORT" in ''|*[!0-9]*) ;; *) CONTAINER_PORT="$IMG_PORT" ;; esac
fi

# -----------------------------------------------------------------------------
# Working folder, cleanup, helpers
# -----------------------------------------------------------------------------
WORK="$(mktemp -d "${TMPDIR:-/tmp}/e2e-capsule.XXXXXX")"
OKLOG="$WORK/ok.log"
: > "$OKLOG"
WARN=0
ERRORS=0
SUFFIX="$(basename "$WORK" | tr -cd 'a-z0-9')"
COLLECT_NAME="capsule-e2e-collect-$SUFFIX"
ARCHIVE_NAME="capsule-e2e-archive-$SUFFIX"
COLLECT_PID=""
ARCHIVE_PID=""
HDRS="$WORK/headers"
BODY="$WORK/body"
STATUS=""

cleanup() {
  local rc=$?
  trap - EXIT INT TERM
  if [ -n "$COLLECT_PID" ]; then kill "$COLLECT_PID" 2>/dev/null || true; wait "$COLLECT_PID" 2>/dev/null || true; fi
  if [ -n "$ARCHIVE_PID" ]; then kill "$ARCHIVE_PID" 2>/dev/null || true; wait "$ARCHIVE_PID" 2>/dev/null || true; fi
  if [ "${#DOCKER[@]}" -gt 0 ]; then
    "${DOCKER[@]}" rm -f "$COLLECT_NAME" "$ARCHIVE_NAME" >/dev/null 2>&1 || true
  fi
  if [ "$E2E_KEEP" = "1" ]; then
    echo "Debug: files and logs kept in $WORK"
  else
    rm -rf "$WORK"
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

ok() { printf '  ok - %s\n' "$1"; printf '%s\n' "$1" >> "$OKLOG"; }
warn() { WARN=$((WARN + 1)); printf '  warn - %s\n' "$1"; }
section() { printf '\n== %s\n' "$*"; }
fail() {
  printf '\nFAIL: %s\n' "$*" >&2
  if [ -s "$BODY" ]; then printf '  last response body: %s\n' "$(head -c 400 "$BODY" | tr '\n' ' ')" >&2; fi
  exit 1
}
assert_eq() { [ "$1" = "$2" ] || fail "$3 (expected: \"$2\", got: \"$1\")"; }
save() { cp "$BODY" "$WORK/$1"; }
jget() { python3 "$SCRIPT_DIR/e2e/jget.py" "$@"; }
expect_status() {
  [ "$STATUS" = "$1" ] || fail "$2: HTTP status $STATUS instead of $1"
}
expect_error() { # expect_error <label> <status> <code|any>
  expect_status "$2" "$1"
  local code; code="$(jget "$BODY" 'd.get("error","")' 2>/dev/null || true)"
  if [ "$3" != "any" ]; then assert_eq "$code" "$3" "$1: error code"; else [ -n "$code" ] || fail "$1: error field missing"; fi
  ok "$1 (HTTP $2, error=$code)"
}
expect_refused() { # expect_refused <label> <allowed codes...>
  local label="$1"; shift
  local c
  for c in "$@"; do
    if [ "$STATUS" = "$c" ]; then
      ok "$label (refused HTTP $STATUS)"
      return 0
    fi
  done
  fail "$label: HTTP status $STATUS, refusal expected among [$*]"
}
same_instant() {
  python3 -c 'import sys, os
sys.path.insert(0, os.path.join(sys.argv[3], "e2e"))
from timeutil import parse_rfc3339
try:
    ok = parse_rfc3339(sys.argv[1]) == parse_rfc3339(sys.argv[2])
except ValueError as exc:
    print(exc, file=sys.stderr); ok = False
sys.exit(0 if ok else 1)' "$1" "$2" "$SCRIPT_DIR"
}
free_port() {
  python3 -c 'import socket
s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'
}
request() { # request <jar|-> <method> <url> [curl options…]
  local jar="$1" method="$2" url="$3"; shift 3
  local -a ck=()
  if [ "$jar" != "-" ]; then ck=(-b "$jar" -c "$jar"); fi
  STATUS="$(curl -sS --max-time 60 -o "$BODY" -D "$HDRS" -w '%{http_code}' -X "$method" "${ck[@]}" "$@" "$url")" || STATUS="000"
}
wait_url() { # wait_url <url> [attempts]
  local url="$1" tries="${2:-120}" i=0 code=""
  while [ "$i" -lt "$tries" ]; do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$url" 2>/dev/null || true)"
    [ "$code" = "200" ] && return 0
    i=$((i + 1))
    sleep 0.5
  done
  return 1
}
has_hdr_in() { grep -i "^$2:" "$1" 2>/dev/null | tr -d '\r' | grep -qi -- "$3"; }
has_hdr() { has_hdr_in "$HDRS" "$1" "$2"; }
hdr_value_in() { grep -i "^$2:" "$1" 2>/dev/null | tr -d '\r' | tail -n 1 | sed 's/^[^:]*:[[:space:]]*//'; }
assert_robots_in() { # assert_robots_in <headers file> <label>
  if ! { has_hdr_in "$1" "X-Robots-Tag" "noindex" && has_hdr_in "$1" "X-Robots-Tag" "nofollow" && has_hdr_in "$1" "X-Robots-Tag" "noarchive"; }; then
    fail "$2: header X-Robots-Tag: noindex, nofollow, noarchive missing or incomplete"
  fi
}
assert_robots() { assert_robots_in "$HDRS" "$1"; }
list_refs() { python3 "$SCRIPT_DIR/e2e/refs.py" "$1"; }
jpeg_dims() { python3 "$SCRIPT_DIR/e2e/jpegdims.py" "$1"; }
token_len_ok() { [ "${#1}" -ge 32 ]; }

# -----------------------------------------------------------------------------
# Ports, URLs, test data
# -----------------------------------------------------------------------------
PORT="$(free_port)"
PORT_ARCH="$(free_port)"
while [ "$PORT_ARCH" = "$PORT" ]; do PORT_ARCH="$(free_port)"; done
BASE="http://127.0.0.1:$PORT"
ARCHIVE_BASE="http://127.0.0.1:$PORT_ARCH"
WORK_DATA="$WORK/data"
mkdir -p "$WORK_DATA" "$WORK/media"

# ASCII secrets (markers) used to detect any leak in responses and in the archive.
SECRET_A_TEXT="SECRET_ALICE_TEXT_7f3a — Hello, this is my first memory."
SECRET_A_PHOTO_CAP="SECRET_ALICE_PHOTO_2b1c — Alice's photo caption."
SECRET_A_AUDIO_CAP="SECRET_ALICE_AUDIO_5d0e — Alice's audio caption."
SECRET_B_TEXT="SECRET_BOB_TEXT_9c1e — Hi, this is my secret memory."
SECRET_B_PHOTO_CAP="SECRET_BOB_PHOTO_4a7d — Bob's photo caption."
SECRET_B_AUDIO_CAP="SECRET_BOB_AUDIO_8e2f — Bob's audio caption."
SECRETS_A=("$SECRET_A_TEXT" "$SECRET_A_PHOTO_CAP" "$SECRET_A_AUDIO_CAP")
SECRETS_B=("$SECRET_B_TEXT" "$SECRET_B_PHOTO_CAP" "$SECRET_B_AUDIO_CAP")

# -----------------------------------------------------------------------------
# ffmpeg: local in binary mode, otherwise inside the image (which contains ffmpeg)
# -----------------------------------------------------------------------------
FFMPEG_VIA_DOCKER=0
if [ "$MODE" = binary ] && command -v ffmpeg >/dev/null 2>&1; then
  FFMPEG_VIA_DOCKER=0
elif [ "${#DOCKER[@]}" -gt 0 ] && "${DOCKER[@]}" image inspect "$FFMPEG_IMAGE" >/dev/null 2>&1; then
  FFMPEG_VIA_DOCKER=1
else
  echo "ffmpeg not found and image $FFMPEG_IMAGE unavailable: install ffmpeg, build the image or set FFMPEG_IMAGE." >&2
  exit 2
fi
ff() { # paths /media/... refer to $WORK/media (mounted on /media in the ffmpeg container)
  if [ "$FFMPEG_VIA_DOCKER" = 1 ]; then
    "${DOCKER[@]}" run --rm --entrypoint ffmpeg -v "$WORK/media:/media" -w /media "$FFMPEG_IMAGE" -hide_banner -loglevel error -y "$@"
  else
    # Binary mode (local ffmpeg): no /media mount, rewrite each /media/... argument
    # to $WORK/media/... so files are really written into the working folder.
    local -a args=()
    local a
    for a in "$@"; do args+=("${a//\/media\//$WORK/media/}"); done
    ffmpeg -hide_banner -loglevel error -y "${args[@]}"
  fi
}

# -----------------------------------------------------------------------------
# Start / stop collection and archive
# -----------------------------------------------------------------------------
start_collect() {
  if [ "$MODE" = image ]; then
    "${DOCKER[@]}" run -d --name "$COLLECT_NAME" \
      --security-opt no-new-privileges:true \
      -p "127.0.0.1:${PORT}:${CONTAINER_PORT}" \
      -v "$WORK_DATA:/data" \
      -e "PUBLIC_URL=$BASE" -e "OPENING_PUBLIC_URL=$OPENING_BASE" -e "OPEN_AT=$OPEN_AT" \
      -e "BACKUP_PASSWORD=$BACKUP_PASSWORD" -e "TZ=Europe/Paris" \
      "$IMAGE" >/dev/null || fail "collection container failed to start"
  else
    env DATA_DIR="$WORK_DATA" PORT="$PORT" PUBLIC_URL="$BASE" OPENING_PUBLIC_URL="$OPENING_BASE" \
      OPEN_AT="$OPEN_AT" BACKUP_PASSWORD="$BACKUP_PASSWORD" "$BINARY" >>"$WORK/collect.log" 2>&1 &
    COLLECT_PID=$!
  fi
  if ! wait_url "$BASE/healthz" 160; then
    printf '%s\n' '--- collection logs ---' >&2
    collect_logs | tail -n 40 >&2 || true
    fail "GET $BASE/healthz does not return 200"
  fi
}
stop_collect() {
  if [ "$MODE" = image ]; then
    "${DOCKER[@]}" rm -f "$COLLECT_NAME" >/dev/null 2>&1 || true
  else
    if [ -n "$COLLECT_PID" ]; then kill "$COLLECT_PID" 2>/dev/null || true; wait "$COLLECT_PID" 2>/dev/null || true; fi
    COLLECT_PID=""
  fi
}
collect_logs() {
  if [ "$MODE" = image ]; then "${DOCKER[@]}" logs "$COLLECT_NAME" 2>&1; else cat "$WORK/collect.log" 2>/dev/null; fi
}
start_archive() {
  if [ "$MODE" = image ]; then
    # Same constraints as docker-compose.archive.yml: no /data volume, read-only root,
    # only /tmp is writable (tmpfs) for extracting the ZIP.
    "${DOCKER[@]}" run -d --name "$ARCHIVE_NAME" \
      --read-only --tmpfs /tmp:rw,size=128m \
      --security-opt no-new-privileges:true --cap-drop ALL \
      -p "127.0.0.1:${PORT_ARCH}:${CONTAINER_PORT}" \
      -v "$ZIP_PATH:/archive/capsule-december-2027.zip:ro" \
      -e "PUBLIC_URL=$ARCHIVE_BASE" -e "TZ=Europe/Paris" \
      "$IMAGE" serve-archive /archive/capsule-december-2027.zip >/dev/null || fail "archive container failed to start"
  else
    env PORT="$PORT_ARCH" PUBLIC_URL="$ARCHIVE_BASE" "$BINARY" serve-archive "$ZIP_PATH" >"$WORK/archive.log" 2>&1 &
    ARCHIVE_PID=$!
  fi
  if ! wait_url "$ARCHIVE_BASE/healthz" 160; then
    printf '%s\n' '--- archive logs ---' >&2
    archive_logs | tail -n 40 >&2 || true
    fail "GET $ARCHIVE_BASE/healthz (archive) does not return 200"
  fi
}
stop_archive() {
  if [ "$MODE" = image ]; then
    "${DOCKER[@]}" rm -f "$ARCHIVE_NAME" >/dev/null 2>&1 || true
  else
    if [ -n "$ARCHIVE_PID" ]; then kill "$ARCHIVE_PID" 2>/dev/null || true; wait "$ARCHIVE_PID" 2>/dev/null || true; fi
    ARCHIVE_PID=""
  fi
}
archive_logs() {
  if [ "$MODE" = image ]; then "${DOCKER[@]}" logs "$ARCHIVE_NAME" 2>&1; else cat "$WORK/archive.log" 2>/dev/null; fi
}

# =============================================================================
echo "Temporal Capsule — E2E API (mode=$MODE, image=$IMAGE, collection port=$PORT archive port=$PORT_ARCH)"
echo "Working folder: $WORK"

section "Generating test media (ffmpeg $([ "$FFMPEG_VIA_DOCKER" = 1 ] && echo "from the image" || echo "local"))"
ff -f lavfi -i "testsrc=size=320x240:rate=1" -frames:v 1 /media/photo-alice.jpg || fail "generating photo-alice.jpg"
ff -f lavfi -i "testsrc2=size=200x150:rate=1" -frames:v 1 /media/photo-alice-2.png || fail "generating photo-alice-2.png"
ff -f lavfi -i "sine=frequency=440:duration=1.5" -ar 16000 -ac 1 /media/audio-alice.wav || fail "generating audio-alice.wav"
ff -f lavfi -i "sine=frequency=660:duration=2" -ar 16000 -ac 1 /media/audio-bob.wav || fail "generating audio-bob.wav"
printf 'not a media file\n' > "$WORK/media/note.txt"
SAVE_ME="$(ff -f lavfi -i "testsrc=size=260x180:rate=1" -frames:v 1 /media/photo-bob.png && echo ok || true)"
[ "$SAVE_ME" = ok ] || fail "generating photo-bob.png"
# Synthetic HEIC/HEIF fixtures (240x180, no user content) and the tiled HEIC regression fixture
# (photo-grid.heic: 1024x768, 2x2 grid of 512x512 tiles like iPhone HEICs) copied into the
# working folder, plus a corrupted HEIC: valid ftyp "heic" header followed by garbage, so the
# MIME/magic checks pass but the HEIC decoding must fail (422 photo_conversion_failed).
cp "$SCRIPT_DIR/e2e/fixtures/photo.heic" "$WORK/media/photo.heic" || fail "copying the HEIC fixture (scripts/e2e/fixtures/photo.heic)"
cp "$SCRIPT_DIR/e2e/fixtures/photo.heif" "$WORK/media/photo.heif" || fail "copying the HEIF fixture (scripts/e2e/fixtures/photo.heif)"
cp "$SCRIPT_DIR/e2e/fixtures/photo-grid.heic" "$WORK/media/photo-grid.heic" || fail "copying the tiled HEIC fixture (scripts/e2e/fixtures/photo-grid.heic)"
python3 - "$WORK/media/corrupt.heic" <<'PY' || fail "generating corrupt.heic"
import struct, sys
brands = b"heic" + b"\x00\x00\x00\x00" + b"mif1heic"
ftyp = struct.pack(">I", 8 + len(brands)) + b"ftyp" + brands
garbage = bytes((i * 37 + 11) & 0xFF for i in range(96))
with open(sys.argv[1], "wb") as fh:
    fh.write(ftyp + garbage)
PY
for f in photo-alice.jpg photo-alice-2.png photo-bob.png audio-alice.wav audio-bob.wav photo.heic photo.heif photo-grid.heic corrupt.heic; do
  [ -s "$WORK/media/$f" ] || fail "missing test media: $f"
done
ok "media generated: 3 images (JPEG/PNG), 2 WAV audio files, 1 invalid text file, HEIC/HEIF fixtures (+ tiled grid HEIC), 1 corrupted HEIC"

# =============================================================================
section "1. Collection startup, /healthz, \"Capsule ready\" log line"
start_collect
request - GET "$BASE/healthz"
expect_status 200 "GET /healthz"
assert_eq "$(jget "$BODY" 'd.get("status")')" "ok" "GET /healthz: status"
assert_robots "GET /healthz"
ok "GET /healthz → 200 {\"status\":\"ok\"} + X-Robots-Tag"

LOG1="$(collect_logs)"
if [ "$MODE" = image ]; then DATADIR_LOG=/data; PORT_LOG="$CONTAINER_PORT"; else DATADIR_LOG="$WORK_DATA"; PORT_LOG="$PORT"; fi
if ! printf '%s\n' "$LOG1" | grep -qF -- "HTTP listening on :$PORT_LOG (data: $DATADIR_LOG, opening: $OPEN_AT)"; then
  printf '%s\n' "$LOG1" | grep -F 'HTTP listening' >&2 || true
  fail "startup log line \"HTTP listening on :$PORT_LOG (data: $DATADIR_LOG, opening: $OPEN_AT)\" missing"
fi
ok "startup log line: \"HTTP listening on :$PORT_LOG (data: $DATADIR_LOG, opening: $OPEN_AT)\""

LINK="$(printf '%s\n' "$LOG1" | grep -F 'Capsule ready: ' | head -n 1 | sed 's/.*Capsule ready: //' | tr -d '\r' | sed 's/[[:space:]]*$//')"
[ -n "$LINK" ] || { printf '%s\n' "$LOG1" | tail -n 20 >&2; fail "startup log line \"Capsule ready: …\" missing"; }
TOKEN="$(python3 -c 'import re,sys; m=re.search(r"/c/([^/]+)/?$", sys.argv[1].strip()); print(m.group(1) if m else "")' "$LINK")"
[ -n "$TOKEN" ] || fail "unreadable token in the logged link: $LINK"
assert_eq "$LINK" "$BASE/c/$TOKEN/" "logged capsule link (PUBLIC_URL/c/<token>/)"
token_len_ok "$TOKEN" || fail "capsule token too short (${#TOKEN} characters, ≥ 32 expected)"
ok "log line \"Capsule ready: $LINK\" (${#TOKEN}-character token)"

# =============================================================================
section "2. Basic routes, robots and embedded frontend (collection mode)"
request - GET "$BASE/robots.txt"
expect_status 200 "GET /robots.txt"
has_hdr "Content-Type" "text/plain" || fail "robots.txt: Content-Type text/plain expected"
grep -q 'User-agent: \*' "$BODY" && grep -q 'Disallow: /' "$BODY" || fail "robots.txt: unexpected content: $(cat "$BODY")"
assert_robots "GET /robots.txt"
ok "GET /robots.txt → 200 text/plain, User-agent: * / Disallow: / + X-Robots-Tag"

request - GET "$BASE/"
expect_status 404 "GET / (neutral)"
assert_robots "GET /"
ok "GET / → neutral 404 + X-Robots-Tag"

request - GET "$BASE/c/$TOKEN"
expect_status 308 "GET /c/<token> (without slash)"
LOC="$(hdr_value_in "$HDRS" Location)"
case "$LOC" in *"/c/$TOKEN/") ;; *) fail "308 redirect: Location \"$LOC\" does not point to /c/$TOKEN/" ;; esac
assert_robots "GET /c/<token>"
ok "GET /c/<token> → 308 to /c/<token>/"

request - GET "$BASE/c/$TOKEN/"
expect_status 200 "GET /c/<token>/"
has_hdr "Content-Type" "text/html" || fail "GET /c/<token>/: Content-Type text/html expected"
assert_robots "GET /c/<token>/"
grep -qi 'noindex' "$BODY" || fail "embedded index.html: robots noindex tag missing"
cp "$BODY" "$WORK/index-collect.html"
mapfile -t COLLECT_REFS < <(list_refs "$WORK/index-collect.html")
if [ "${#COLLECT_REFS[@]}" -lt 1 ]; then
  if [ "$E2E_ALLOW_PLACEHOLDER" = "1" ]; then
    warn "index.html without local reference (placeholder accepted via E2E_ALLOW_PLACEHOLDER=1)"
  else
    fail "index.html: no local reference (assets, manifest…)"
  fi
fi
for ref in "${COLLECT_REFS[@]}"; do
  case "$ref" in /*) fail "index.html: absolute reference forbidden for a service under /c/<token>/: $ref" ;; esac
  rel="${ref#./}"; rel="${rel%%#*}"; rel="${rel%%\?*}"
  request - GET "$BASE/c/$TOKEN/$rel"
  expect_status 200 "GET /c/<token>/$rel (reference from index.html)"
  assert_robots "GET /c/<token>/$rel"
done
ok "GET /c/<token>/ → 200 embedded HTML + ${#COLLECT_REFS[@]} relative resource(s) served (200, X-Robots-Tag)"

request - GET "$BASE/c/invalid-token-xyz/"
expect_status 404 "GET /c/<invalid token>/"
assert_robots "GET /c/<invalid token>/"
ok "GET /c/<invalid token>/ → 404 + X-Robots-Tag"

# =============================================================================
section "3. Registration of both profiles, sessions, recovery link"
request - GET "$BASE/api/capsule/$TOKEN/state"
expect_status 200 "initial anonymous state"
save state0.json
assert_eq "$(jget "$WORK/state0.json" 'd.get("sealed")')" "false" "state0.sealed"
assert_eq "$(jget "$WORK/state0.json" 'd.get("profileCount")')" "0" "state0.profileCount"
assert_eq "$(jget "$WORK/state0.json" 'd.get("canRegister")')" "true" "state0.canRegister"
same_instant "$(jget "$WORK/state0.json" 'd.get("openAt")')" "$OPEN_AT" || fail "state0.openAt != $OPEN_AT"
ok "initial anonymous state: sealed=false, profileCount=0, canRegister=true, openAt=$OPEN_AT"

: > "$WORK/jarA"; : > "$WORK/jarB"; : > "$WORK/jarC"
request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/register" -H 'Content-Type: application/json' --data '{"name":"Alice","timezone":"Europe/Paris"}'
expect_status 201 "register Alice"
save regA.json
assert_eq "$(jget "$WORK/regA.json" 'd["profile"]["name"]')" "Alice" "regA.profile.name"
assert_eq "$(jget "$WORK/regA.json" 'd["profile"]["timezone"]')" "Europe/Paris" "regA.profile.timezone"
RECOVERY_A="$(jget "$WORK/regA.json" 'd.get("recoveryUrl","")')"
case "$RECOVERY_A" in "$BASE/recover/"*) ;; *) fail "unexpected recoveryUrl: $RECOVERY_A" ;; esac
SC="$(grep -i '^Set-Cookie:' "$HDRS" | tr -d '\r')"
printf '%s' "$SC" | grep -qi 'capsule_session=' || fail "capsule_session cookie missing on registration"
printf '%s' "$SC" | grep -qi 'httponly' || fail "cookie: HttpOnly missing"
printf '%s' "$SC" | grep -qi 'samesite=lax' || fail "cookie: SameSite=Lax missing"
printf '%s' "$SC" | grep -qi 'path=/' || fail "cookie: Path=/ missing"
printf '%s' "$SC" | grep -qi 'max-age=31536000' || fail "cookie: Max-Age 1 year missing ($SC)"
if printf '%s' "$SC" | grep -qi ';\s*secure'; then fail "cookie: Secure must not be set on http PUBLIC_URL"; fi
ok "register Alice → 201, capsule_session cookie HttpOnly/SameSite=Lax/Path=/Max-Age=1 year (no Secure on http), recoveryUrl"

request "$WORK/jarB" POST "$BASE/api/capsule/$TOKEN/register" -H 'Content-Type: application/json' --data '{"name":"Bob","timezone":"America/Mexico_City"}'
expect_status 201 "register Bob"
save regB.json
assert_eq "$(jget "$WORK/regB.json" 'd["profile"]["name"]')" "Bob" "regB.profile.name"
assert_eq "$(jget "$WORK/regB.json" 'd["profile"]["timezone"]')" "America/Mexico_City" "regB.profile.timezone"
RECOVERY_B="$(jget "$WORK/regB.json" 'd.get("recoveryUrl","")')"
ok "register Bob → 201 (America/Mexico_City), session cookie set"

request "$WORK/jarC" POST "$BASE/api/capsule/$TOKEN/register" -H 'Content-Type: application/json' --data '{"name":"Carol","timezone":"UTC"}'
expect_error "registering a 3rd profile" 409 "capsule_full"

request - GET "$BASE/api/capsule/$TOKEN/state"
expect_status 200 "anonymous state after 2 registrations"
save state_full.json
assert_eq "$(jget "$WORK/state_full.json" 'd.get("profileCount")')" "2" "state_full.profileCount"
assert_eq "$(jget "$WORK/state_full.json" 'd.get("canRegister")')" "false" "state_full.canRegister"
if grep -qE 'Alice|Bob' "$BODY"; then fail "anonymous state: profile names leak"; fi
ok "anonymous state after 2 registrations: profileCount=2, canRegister=false, no name exposed"

request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/state"
expect_status 200 "Alice state"
save stateA.json
assert_eq "$(jget "$WORK/stateA.json" 'd["profile"]["name"]')" "Alice" "stateA.profile.name"
assert_eq "$(jget "$WORK/stateA.json" 'd["partner"]["name"]')" "Bob" "stateA.partner.name"
assert_eq "$(jget "$WORK/stateA.json" 'd["ready"]["me"]')" "false" "stateA.ready.me"
assert_eq "$(jget "$WORK/stateA.json" 'd["ready"]["partner"]')" "false" "stateA.ready.partner"
assert_eq "$(jget "$WORK/stateA.json" 'd["ready"]["both"]')" "false" "stateA.ready.both"
ok "authenticated Alice state: profile, partner Bob, ready {me:false, partner:false, both:false}"

request - GET "$BASE/api/capsule/$TOKEN/timeline"
expect_status 401 "timeline without session"
request - GET "$BASE/api/capsule/$TOKEN/timeline" -H 'Cookie: capsule_session=invalid-token'
expect_status 401 "timeline with invalid cookie"
ok "timeline without session / invalid cookie → 401"

RECOVERY_A_PATH="$(python3 -c 'import sys,urllib.parse as u; print(u.urlparse(sys.argv[1]).path)' "$RECOVERY_A")"
: > "$WORK/jarA4"
request "$WORK/jarA4" GET "$BASE$RECOVERY_A_PATH" -H 'X-Forwarded-Proto: https'
expect_status 303 "recover Alice (X-Forwarded-Proto: https)"
LOC="$(hdr_value_in "$HDRS" Location)"
case "$LOC" in *"/c/$TOKEN/") ;; *) fail "recover: unexpected Location \"$LOC\"" ;; esac
SC="$(grep -i '^Set-Cookie:' "$HDRS" | tr -d '\r')"
printf '%s' "$SC" | grep -qi 'capsule_session=' || fail "recover: session cookie not set again"
printf '%s' "$SC" | grep -qi 'secure' || fail "recover with X-Forwarded-Proto: https: Secure attribute missing"
printf '%s' "$SC" | grep -qi 'httponly' || fail "recover: HttpOnly missing"
ok "recover Alice with X-Forwarded-Proto: https → 303 + Secure HttpOnly cookie"

: > "$WORK/jarA3"
request "$WORK/jarA3" GET "$BASE$RECOVERY_A_PATH"
expect_status 303 "recover Alice (new session, http)"
LOC="$(hdr_value_in "$HDRS" Location)"
case "$LOC" in *"/c/$TOKEN/") ;; *) fail "recover: unexpected Location \"$LOC\"" ;; esac
request "$WORK/jarA3" GET "$BASE/api/capsule/$TOKEN/state"
expect_status 200 "state via recovery link"
save stateA3.json
assert_eq "$(jget "$WORK/stateA3.json" 'd["profile"]["name"]')" "Alice" "stateA3.profile.name"
request "$WORK/jarA3" GET "$BASE$RECOVERY_A_PATH"
expect_status 303 "recover Alice reused (2nd time)"
ok "Alice recovery link: 303 to /c/<token>/, new session valid, reusable"

request - GET "$BASE/recover/invalid-recovery-token"
expect_status 404 "recover with invalid token"
ok "recover with invalid token → neutral 404"

# =============================================================================
section "4. Entries: text + JPEG photo + audio (ffmpeg) creation"
created_ok() { # created_ok <file> <label> <kind> <author> <text> <tz> <createdAt> <mediaMime|-> <durationMs|->
  local f="$1" label="$2" kind="$3" author="$4" text="$5" tz="$6" ca="$7" mime="$8" dur="$9"
  assert_eq "$(jget "$f" 'd.get("kind")')" "$kind" "$label.kind"
  assert_eq "$(jget "$f" 'd.get("redacted")')" "false" "$label.redacted"
  assert_eq "$(jget "$f" 'd["author"]["name"]')" "$author" "$label.author.name"
  assert_eq "$(jget "$f" 'd.get("text")')" "$text" "$label.text"
  assert_eq "$(jget "$f" 'd.get("timezone")')" "$tz" "$label.timezone"
  same_instant "$(jget "$f" 'd.get("createdAt")')" "$ca" || fail "$label.createdAt != $ca"
  [ -n "$(jget "$f" 'd.get("updatedAt")')" ] || fail "$label.updatedAt missing"
  if [ "$mime" != "-" ]; then
    assert_eq "$(jget "$f" 'd.get("mediaMime")')" "$mime" "$label.mediaMime"
    assert_eq "$(jget "$f" 'd.get("mediaUrl")')" "/api/capsule/$TOKEN/media/$(jget "$f" 'd["id"]')" "$label.mediaUrl"
  else
    [ -z "$(jget "$f" 'd.get("mediaUrl")')" ] || fail "$label: mediaUrl should not be present for a text entry"
    [ -z "$(jget "$f" 'd.get("mediaMime")')" ] || fail "$label: mediaMime should not be present for a text entry"
  fi
  if [ "$dur" != "-" ]; then assert_eq "$(jget "$f" 'd.get("durationMs")')" "$dur" "$label.durationMs"; fi
}

request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=text" --form-string "text=$SECRET_A_TEXT" --form-string "timezone=Europe/Paris" --form-string "createdAt=2026-12-01T12:00:00Z"
expect_status 201 "POST Alice text"
save eA_text.json; E_AT="$(jget "$WORK/eA_text.json" 'd["id"]')"
created_ok "$WORK/eA_text.json" "Alice text" "text" "Alice" "$SECRET_A_TEXT" "Europe/Paris" "2026-12-01T12:00:00Z" "-" "-"

request "$WORK/jarB" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=text" --form-string "text=$SECRET_B_TEXT" --form-string "timezone=America/Mexico_City" --form-string "createdAt=2026-12-01T18:00:00Z"
expect_status 201 "POST Bob text"
save eB_text.json; E_BT="$(jget "$WORK/eB_text.json" 'd["id"]')"
created_ok "$WORK/eB_text.json" "Bob text" "text" "Bob" "$SECRET_B_TEXT" "America/Mexico_City" "2026-12-01T18:00:00Z" "-" "-"

request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=photo" -F "media=@$WORK/media/photo-alice.jpg;type=image/jpeg" --form-string "text=$SECRET_A_PHOTO_CAP" --form-string "timezone=Europe/Paris" --form-string "createdAt=2026-12-02T09:30:00Z"
expect_status 201 "POST Alice JPEG photo"
save eA_photo.json; E_AP="$(jget "$WORK/eA_photo.json" 'd["id"]')"
created_ok "$WORK/eA_photo.json" "Alice photo" "photo" "Alice" "$SECRET_A_PHOTO_CAP" "Europe/Paris" "2026-12-02T09:30:00Z" "image/jpeg" "-"

request "$WORK/jarB" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=photo" -F "media=@$WORK/media/photo-bob.png;type=image/png" --form-string "text=$SECRET_B_PHOTO_CAP" --form-string "timezone=America/Mexico_City" --form-string "createdAt=2026-12-02T10:00:00Z"
expect_status 201 "POST Bob PNG photo"
save eB_photo.json; E_BP="$(jget "$WORK/eB_photo.json" 'd["id"]')"
created_ok "$WORK/eB_photo.json" "Bob photo" "photo" "Bob" "$SECRET_B_PHOTO_CAP" "America/Mexico_City" "2026-12-02T10:00:00Z" "image/png" "-"

request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=audio" -F "media=@$WORK/media/audio-alice.wav;type=audio/wav" --form-string "text=$SECRET_A_AUDIO_CAP" --form-string "timezone=Europe/Paris" --form-string "createdAt=2026-12-03T20:15:00Z" --form-string "durationMs=1500"
expect_status 201 "POST Alice WAV audio"
save eA_audio.json; E_AA="$(jget "$WORK/eA_audio.json" 'd["id"]')"
created_ok "$WORK/eA_audio.json" "Alice audio" "audio" "Alice" "$SECRET_A_AUDIO_CAP" "Europe/Paris" "2026-12-03T20:15:00Z" "audio/wav" "1500"

request "$WORK/jarB" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=audio" -F "media=@$WORK/media/audio-bob.wav;type=audio/wav" --form-string "text=$SECRET_B_AUDIO_CAP" --form-string "timezone=America/Mexico_City" --form-string "createdAt=2026-12-03T21:00:00Z" --form-string "durationMs=2000"
expect_status 201 "POST Bob WAV audio"
save eB_audio.json; E_BA="$(jget "$WORK/eB_audio.json" 'd["id"]')"
created_ok "$WORK/eB_audio.json" "Bob audio" "audio" "Bob" "$SECRET_B_AUDIO_CAP" "America/Mexico_City" "2026-12-03T21:00:00Z" "audio/wav" "2000"
ok "6 entries created (2 texts, 2 JPEG/PNG photos, 2 WAV audio files): 201, full personal entries, createdAt preserved, timezones honoured"

# --- Expected specifications for strict checks (timeline + ZIP) ---
export E_AT E_BT E_AP E_BP E_AA E_BA
export S_A_TXT="$SECRET_A_TEXT" S_B_TXT="$SECRET_B_TEXT"
export S_A_PC="$SECRET_A_PHOTO_CAP" S_B_PC="$SECRET_B_PHOTO_CAP"
export S_A_AC="$SECRET_A_AUDIO_CAP" S_B_AC="$SECRET_B_AUDIO_CAP"
python3 - "$WORK/specA.json" "$WORK/specB.json" "$TOKEN" "$OPEN_AT" "$OPENING_BASE" "$WORK/meta_zip.json" <<'PY'
import json, os, sys
specA_path, specB_path, token, open_at, opening_base, meta_path = sys.argv[1:7]
e = os.environ

def own(kind, text, tz, created, mime=None, dur=None):
    return {"kind": kind, "text": text, "timezone": tz, "createdAt": created, "mediaMime": mime, "durationMs": dur}

alice = {
    e["E_AT"]: own("text", e["S_A_TXT"], "Europe/Paris", "2026-12-01T12:00:00Z"),
    e["E_AP"]: own("photo", e["S_A_PC"], "Europe/Paris", "2026-12-02T09:30:00Z", "image/jpeg"),
    e["E_AA"]: own("audio", e["S_A_AC"], "Europe/Paris", "2026-12-03T20:15:00Z", "audio/wav", 1500),
}
bob = {
    e["E_BT"]: own("text", e["S_B_TXT"], "America/Mexico_City", "2026-12-01T18:00:00Z"),
    e["E_BP"]: own("photo", e["S_B_PC"], "America/Mexico_City", "2026-12-02T10:00:00Z", "image/png"),
    e["E_BA"]: own("audio", e["S_B_AC"], "America/Mexico_City", "2026-12-03T21:00:00Z", "audio/wav", 2000),
}
order = [e["E_AT"], e["E_BT"], e["E_AP"], e["E_BP"], e["E_AA"], e["E_BA"]]

def redacted_spec(d, author):
    return {k: {"kind": v["kind"], "timezone": v["timezone"], "createdAt": v["createdAt"], "authorName": author, "hasMedia": bool(v["mediaMime"])} for k, v in d.items()}

def forbidden(d):
    out = [v["text"] for v in d.values()]
    for k, v in d.items():
        if v["mediaMime"]:
            out.append(f"/api/capsule/{token}/media/{k}")
            out.append(f"media/{k}")
    return out

json.dump({"myName": "Alice", "partnerName": "Bob", "order": order, "own": alice, "partner": redacted_spec(bob, "Bob"), "forbidden": forbidden(bob)}, open(specA_path, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
json.dump({"myName": "Bob", "partnerName": "Alice", "order": order, "own": bob, "partner": redacted_spec(alice, "Alice"), "forbidden": forbidden(alice)}, open(specB_path, "w", encoding="utf-8"), ensure_ascii=False, indent=1)

entries = []
for eid in order:
    if eid in alice:
        v, author = alice[eid], "Alice"
    else:
        v, author = bob[eid], "Bob"
    entries.append({"id": eid, "kind": v["kind"], "text": v["text"], "authorName": author, "timezone": v["timezone"], "createdAt": v["createdAt"], "mediaMime": v["mediaMime"], "durationMs": v["durationMs"]})
json.dump({"entries": entries, "openAt": open_at, "openingBase": opening_base.rstrip("/")}, open(meta_path, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
PY
[ -s "$WORK/specA.json" ] && [ -s "$WORK/specB.json" ] && [ -s "$WORK/meta_zip.json" ] || fail "generating the test specifications"

# --- Strict redaction in both directions ---
for view in A B; do
  jar="$WORK/jar$view"
  request "$jar" GET "$BASE/api/capsule/$TOKEN/timeline"
  expect_status 200 "timeline $view"
  save "timeline$view.json"
  python3 "$SCRIPT_DIR/e2e/check_timeline.py" "$WORK/timeline$view.json" "$WORK/spec$view.json" "$TOKEN" > "$WORK/tl$view.out" 2> "$WORK/tl$view.err" \
    || { cat "$WORK/tl$view.out" "$WORK/tl$view.err" >&2; fail "strict timeline check $view"; }
  cat "$WORK/tl$view.out"
  cat "$WORK/tl$view.out" >> "$OKLOG"
done

# --- Media access ---
MEDIA_AP="$(jget "$WORK/eA_photo.json" 'd["mediaUrl"]')"
MEDIA_BP="$(jget "$WORK/eB_photo.json" 'd["mediaUrl"]')"

request - GET "$BASE$MEDIA_AP"
expect_status 401 "media without session"
request "$WORK/jarA" GET "$BASE$MEDIA_BP"
expect_status 404 "Alice requests Bob's photo"
request "$WORK/jarB" GET "$BASE$MEDIA_BP"
expect_status 200 "Bob requests his own photo"
grep -i '^Content-Type:' "$HDRS" | grep -qi 'image/png' || fail "Bob's media: Content-Type image/png expected"
has_hdr "Cache-Control" "private" && has_hdr "Cache-Control" "no-store" || fail "media: Cache-Control private, no-store expected"
assert_robots "GET Bob's media"
curl -sS -o "$WORK/dl-bp.bin" -b "$WORK/jarB" "$BASE$MEDIA_BP" || fail "downloading Bob's photo"
cmp -s "$WORK/dl-bp.bin" "$WORK/media/photo-bob.png" || fail "Bob's photo: served bytes differ from the uploaded file"
request "$WORK/jarA" GET "$BASE$MEDIA_AP"
expect_status 200 "Alice requests her own photo"
grep -i '^Content-Type:' "$HDRS" | grep -qi 'image/jpeg' || fail "Alice's media: Content-Type image/jpeg expected"
has_hdr "Cache-Control" "private" && has_hdr "Cache-Control" "no-store" || fail "Alice's media: Cache-Control private, no-store expected"
curl -sS -o "$WORK/dl-ap.bin" -b "$WORK/jarA" "$BASE$MEDIA_AP" || fail "downloading Alice's photo"
cmp -s "$WORK/dl-ap.bin" "$WORK/media/photo-alice.jpg" || fail "Alice's photo: served bytes differ from the uploaded file"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/media/does-not-exist"
expect_status 404 "missing media"
ok "media: 401 without session, 404 for someone else's media, 200 + Content-Type + Cache-Control private,no-store + identical bytes for the owner"

# =============================================================================
section "5. Editing, deletion, validation limits"
# Temporary text entry: PUT then DELETE
request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=text" --form-string "text=Temporary text to edit" --form-string "createdAt=2026-12-04T08:00:00Z"
expect_status 201 "POST Alice temporary text"
save tmp_text.json; TMP_TEXT="$(jget "$WORK/tmp_text.json" 'd["id"]')"; TMP_TEXT_UPD="$(jget "$WORK/tmp_text.json" 'd["updatedAt"]')"
request "$WORK/jarA" PUT "$BASE/api/capsule/$TOKEN/entries/$TMP_TEXT" --form-string "text=Temporary text edited" --form-string "timezone=America/Mexico_City"
expect_status 200 "PUT Alice temporary text"
save tmp_text_put.json
assert_eq "$(jget "$WORK/tmp_text_put.json" 'd.get("text")')" "Temporary text edited" "PUT text: text updated"
assert_eq "$(jget "$WORK/tmp_text_put.json" 'd.get("timezone")')" "America/Mexico_City" "PUT text: timezone updated"
same_instant "$(jget "$WORK/tmp_text_put.json" 'd.get("createdAt")')" "2026-12-04T08:00:00Z" || fail "PUT text: createdAt not preserved"
[ "$(jget "$WORK/tmp_text_put.json" 'd.get("updatedAt")')" != "$TMP_TEXT_UPD" ] || fail "PUT text: updatedAt not updated"
ok "PUT text: text/timezone updated, createdAt preserved, updatedAt changed"

# Temporary photo entry: PUT replacing the media, then DELETE
request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=photo" -F "media=@$WORK/media/photo-alice.jpg;type=image/jpeg" --form-string "text=Temporary photo" --form-string "createdAt=2026-12-04T09:00:00Z"
expect_status 201 "POST Alice temporary photo"
save tmp_photo.json; TMP_PHOTO="$(jget "$WORK/tmp_photo.json" 'd["id"]')"
request "$WORK/jarA" PUT "$BASE/api/capsule/$TOKEN/entries/$TMP_PHOTO" -F "media=@$WORK/media/photo-alice-2.png;type=image/png" --form-string "text=Temporary photo replaced"
expect_status 200 "PUT temporary photo (media replaced)"
save tmp_photo_put.json
assert_eq "$(jget "$WORK/tmp_photo_put.json" 'd.get("mediaMime")')" "image/png" "PUT photo: mediaMime replaced"
assert_eq "$(jget "$WORK/tmp_photo_put.json" 'd.get("text")')" "Temporary photo replaced" "PUT photo: caption updated"
same_instant "$(jget "$WORK/tmp_photo_put.json" 'd.get("createdAt")')" "2026-12-04T09:00:00Z" || fail "PUT photo: createdAt not preserved"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/media/$TMP_PHOTO"
expect_status 200 "GET replaced media"
grep -i '^Content-Type:' "$HDRS" | grep -qi 'image/png' || fail "PUT photo: the new PNG media is not served"
curl -sS -o "$WORK/dl-tmp.bin" -b "$WORK/jarA" "$BASE/api/capsule/$TOKEN/media/$TMP_PHOTO" || fail "downloading replaced media"
cmp -s "$WORK/dl-tmp.bin" "$WORK/media/photo-alice-2.png" || fail "PUT photo: wrong bytes for the new media"
ok "PUT photo: media replaced (PNG served), caption updated, createdAt preserved"

request "$WORK/jarA" DELETE "$BASE/api/capsule/$TOKEN/entries/$TMP_TEXT"
expect_status 204 "DELETE Alice temporary text"
[ ! -s "$BODY" ] || fail "DELETE: non-empty body (204 expected without body)"
request "$WORK/jarA" DELETE "$BASE/api/capsule/$TOKEN/entries/$TMP_PHOTO"
expect_status 204 "DELETE Alice temporary photo"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/media/$TMP_PHOTO"
expect_status 404 "media deleted with the entry"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/timeline"
expect_status 200 "timeline after deletions"
if grep -qE "$TMP_TEXT|$TMP_PHOTO" "$BODY"; then fail "deleted entries still present in the timeline"; fi
ok "DELETE (204, no body): entries removed from the timeline and media deleted"

# The other profile's entry is not writable
request "$WORK/jarA" PUT "$BASE/api/capsule/$TOKEN/entries/$E_BT" --form-string "text=Attempted edit by Alice"
expect_status 404 "Alice PUT Bob's entry"
request "$WORK/jarA" DELETE "$BASE/api/capsule/$TOKEN/entries/$E_BT"
expect_status 404 "Alice DELETE Bob's entry"
request - PUT "$BASE/api/capsule/$TOKEN/entries/$E_AT" --form-string "text=Without session"
expect_status 401 "PUT without session"
request - DELETE "$BASE/api/capsule/$TOKEN/entries/$E_AT"
expect_status 401 "DELETE without session"
request "$WORK/jarA" PUT "$BASE/api/capsule/$TOKEN/entries/missing-entry-id" --form-string "text=xyz"
expect_status 404 "PUT missing entry"
ok "writing to the other profile's entry → 404; without session → 401; missing entry → 404"

# Limits (contract §3.4)
LONG5001="$(python3 -c 'print("x" * 5001)')"
request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=text" --form-string "text=$LONG5001"
expect_refused "5001-character text" 413 422
LONG1001="$(python3 -c 'print("y" * 1001)')"
request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=photo" -F "media=@$WORK/media/photo-alice.jpg;type=image/jpeg" --form-string "text=$LONG1001"
expect_refused "1001-character caption (photo)" 413 422
# A PHOTO caption is optional (empty string accepted, ≤ 1000 characters, contract §3.4):
# POST without text field → 201 (text=""), PUT with a caption → 200, PUT with empty text → 200
# (caption cleared), then delete the temporary entry so the 6 sealed entries are not disturbed.
request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=photo" -F "media=@$WORK/media/photo-alice.jpg;type=image/jpeg" --form-string "createdAt=2026-12-04T11:00:00Z"
expect_status 201 "POST photo without caption (text field absent)"
save tmp_photo_no_caption.json
TMP_PHOTO_NC="$(jget "$WORK/tmp_photo_no_caption.json" 'd["id"]')"
assert_eq "$(jget "$WORK/tmp_photo_no_caption.json" 'd.get("kind")')" "photo" "photo without caption: kind"
assert_eq "$(jget "$WORK/tmp_photo_no_caption.json" 'd.get("text")')" "" "photo without caption: text empty"
assert_eq "$(jget "$WORK/tmp_photo_no_caption.json" 'd.get("mediaMime")')" "image/jpeg" "photo without caption: mediaMime image/jpeg"
ok "POST photo without caption → 201 (empty text, mediaMime image/jpeg)"
request "$WORK/jarA" PUT "$BASE/api/capsule/$TOKEN/entries/$TMP_PHOTO_NC" --form-string "text=Caption added on PUT"
expect_status 200 "PUT photo without caption, adding a caption"
save tmp_photo_nc_put.json
assert_eq "$(jget "$WORK/tmp_photo_nc_put.json" 'd.get("text")')" "Caption added on PUT" "PUT photo: caption added"
assert_eq "$(jget "$WORK/tmp_photo_nc_put.json" 'd.get("mediaMime")')" "image/jpeg" "PUT photo: media preserved"
request "$WORK/jarA" PUT "$BASE/api/capsule/$TOKEN/entries/$TMP_PHOTO_NC" --form-string "text="
expect_status 200 "PUT photo with caption cleared"
save tmp_photo_nc_put_empty.json
assert_eq "$(jget "$WORK/tmp_photo_nc_put_empty.json" 'd.get("text")')" "" "PUT photo: caption cleared"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/timeline"
expect_status 200 "timeline after PUT photo with caption cleared"
assert_eq "$(jget "$BODY" "len([e for e in d['entries'] if e['id']=='$TMP_PHOTO_NC'])")" "1" "PUT photo caption cleared: entry present once in the timeline"
assert_eq "$(jget "$BODY" "[e for e in d['entries'] if e['id']=='$TMP_PHOTO_NC'][0]['text']")" "" "PUT photo caption cleared: empty text read back from the timeline"
request "$WORK/jarA" DELETE "$BASE/api/capsule/$TOKEN/entries/$TMP_PHOTO_NC"
expect_status 204 "DELETE photo without caption (test entry)"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/timeline"
expect_status 200 "timeline after deleting the photo without caption"
if grep -qF "$TMP_PHOTO_NC" "$BODY"; then fail "photo without caption: test entry still present after deletion"; fi
ok "PUT photo: caption added then cleared (text=\"\", 200, read back from the timeline), test entry deleted (204)"

# HEIC/HEIF photos are accepted at upload but converted server-side to JPEG (max side 2048 px):
# the POST/PUT response (mediaMime=image/jpeg), the timeline and GET /media/<id>
# (Content-Type image/jpeg, magic bytes FF D8 FF) expose the converted JPEG, never the raw HEIC/HEIF.
# Temporary entries are deleted so the 6 sealed entries are not disturbed.
request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=photo" -F "media=@$WORK/media/photo.heic;type=image/heic" --form-string "text=HEIC photo converted" --form-string "createdAt=2026-12-04T12:00:00Z"
expect_status 201 "POST HEIC photo"
save tmp_heic.json
TMP_HEIC="$(jget "$WORK/tmp_heic.json" 'd["id"]')"
assert_eq "$(jget "$WORK/tmp_heic.json" 'd.get("kind")')" "photo" "HEIC photo: kind"
assert_eq "$(jget "$WORK/tmp_heic.json" 'd.get("mediaMime")')" "image/jpeg" "HEIC photo: response mediaMime image/jpeg"
assert_eq "$(jget "$WORK/tmp_heic.json" 'd.get("mediaUrl")')" "/api/capsule/$TOKEN/media/$TMP_HEIC" "HEIC photo: mediaUrl"
assert_eq "$(jget "$WORK/tmp_heic.json" 'd.get("text")')" "HEIC photo converted" "HEIC photo: caption preserved"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/timeline"
expect_status 200 "timeline after HEIC photo"
assert_eq "$(jget "$BODY" "len([e for e in d['entries'] if e['id']=='$TMP_HEIC'])")" "1" "HEIC photo: present once in the timeline"
assert_eq "$(jget "$BODY" "[e for e in d['entries'] if e['id']=='$TMP_HEIC'][0]['mediaMime']")" "image/jpeg" "HEIC photo: timeline mediaMime image/jpeg"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/media/$TMP_HEIC"
expect_status 200 "GET HEIC photo media (converted)"
grep -i '^Content-Type:' "$HDRS" | grep -qi '^Content-Type: image/jpeg' || fail "HEIC photo: GET media Content-Type image/jpeg expected (got: $(grep -i '^Content-Type:' "$HDRS" | tr -d '\r'))"
has_hdr "Cache-Control" "private" && has_hdr "Cache-Control" "no-store" || fail "HEIC photo: GET media Cache-Control private, no-store expected"
assert_robots "GET converted HEIC photo media"
curl -sS -o "$WORK/dl-heic.jpg" -b "$WORK/jarA" "$BASE/api/capsule/$TOKEN/media/$TMP_HEIC" || fail "downloading converted HEIC photo"
[ "$(head -c 3 "$WORK/dl-heic.jpg" | od -An -tx1 | tr -d ' \n')" = "ffd8ff" ] || fail "HEIC photo: served media does not start with JPEG magic FF D8 FF"
if cmp -s "$WORK/dl-heic.jpg" "$WORK/media/photo.heic"; then fail "HEIC photo: served media is still the original HEIC file"; fi
request "$WORK/jarA" DELETE "$BASE/api/capsule/$TOKEN/entries/$TMP_HEIC"
expect_status 204 "DELETE HEIC photo (test entry)"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/media/$TMP_HEIC"
expect_status 404 "HEIC photo: media deleted with the entry"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/timeline"
expect_status 200 "timeline after deleting the HEIC photo"
if grep -qF "$TMP_HEIC" "$BODY"; then fail "HEIC photo: test entry still present after deletion"; fi
ok "POST HEIC photo → 201 (mediaMime=image/jpeg), timeline and GET media expose the JPEG (Content-Type image/jpeg, FF D8 FF), test entry deleted (204)"

request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=photo" -F "media=@$WORK/media/photo.heif;type=image/heif" --form-string "text=HEIF photo converted" --form-string "createdAt=2026-12-04T12:05:00Z"
expect_status 201 "POST HEIF photo"
save tmp_heif.json
TMP_HEIF="$(jget "$WORK/tmp_heif.json" 'd["id"]')"
assert_eq "$(jget "$WORK/tmp_heif.json" 'd.get("mediaMime")')" "image/jpeg" "HEIF photo: response mediaMime image/jpeg"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/media/$TMP_HEIF"
expect_status 200 "GET HEIF photo media (converted)"
grep -i '^Content-Type:' "$HDRS" | grep -qi '^Content-Type: image/jpeg' || fail "HEIF photo: GET media Content-Type image/jpeg expected (got: $(grep -i '^Content-Type:' "$HDRS" | tr -d '\r'))"
curl -sS -o "$WORK/dl-heif.jpg" -b "$WORK/jarA" "$BASE/api/capsule/$TOKEN/media/$TMP_HEIF" || fail "downloading converted HEIF photo"
[ "$(head -c 3 "$WORK/dl-heif.jpg" | od -An -tx1 | tr -d ' \n')" = "ffd8ff" ] || fail "HEIF photo: served media does not start with JPEG magic FF D8 FF"
request "$WORK/jarA" DELETE "$BASE/api/capsule/$TOKEN/entries/$TMP_HEIF"
expect_status 204 "DELETE HEIF photo (test entry)"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/timeline"
expect_status 200 "timeline after deleting the HEIF photo"
if grep -qF "$TMP_HEIF" "$BODY"; then fail "HEIF photo: test entry still present after deletion"; fi
ok "POST HEIF photo → 201 (mediaMime=image/jpeg), GET media served as JPEG (Content-Type image/jpeg, FF D8 FF), test entry deleted (204)"

# Tiled iPhone-style HEIC regression: photo-grid.heic is a 1024x768 image stored as a 2x2 grid of
# 512x512 tiles. Decoding it with ffmpeg alone only yields the first tile (512x512, often white or
# corrupted); the backend must decode with libheif (heif-dec) then let ffmpeg resize/re-encode to
# JPEG, so the served image must be the full 1024x768 JPEG, not 512x512.
request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=photo" -F "media=@$WORK/media/photo-grid.heic;type=image/heic" --form-string "text=Tiled HEIC photo" --form-string "createdAt=2026-12-04T12:08:00Z"
expect_status 201 "POST tiled (grid) HEIC photo"
save tmp_heic_grid.json
TMP_HEIC_GRID="$(jget "$WORK/tmp_heic_grid.json" 'd["id"]')"
assert_eq "$(jget "$WORK/tmp_heic_grid.json" 'd.get("kind")')" "photo" "tiled HEIC: kind"
assert_eq "$(jget "$WORK/tmp_heic_grid.json" 'd.get("mediaMime")')" "image/jpeg" "tiled HEIC: response mediaMime image/jpeg"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/media/$TMP_HEIC_GRID"
expect_status 200 "GET tiled HEIC media (converted)"
grep -i '^Content-Type:' "$HDRS" | grep -qi '^Content-Type: image/jpeg' || fail "tiled HEIC: GET media Content-Type image/jpeg expected (got: $(grep -i '^Content-Type:' "$HDRS" | tr -d '\r'))"
assert_robots "GET converted tiled HEIC media"
curl -sS -o "$WORK/dl-heic-grid.jpg" -b "$WORK/jarA" "$BASE/api/capsule/$TOKEN/media/$TMP_HEIC_GRID" || fail "downloading converted tiled HEIC photo"
[ "$(head -c 3 "$WORK/dl-heic-grid.jpg" | od -An -tx1 | tr -d ' \n')" = "ffd8ff" ] || fail "tiled HEIC: served media does not start with JPEG magic FF D8 FF"
GRID_DIMS="$(jpeg_dims "$WORK/dl-heic-grid.jpg")" || fail "tiled HEIC: unable to read JPEG dimensions from the served media"
assert_eq "$GRID_DIMS" "1024 768" "tiled HEIC: JPEG dimensions (full grid 1024x768 expected, not the first tile 512x512)"
request "$WORK/jarA" DELETE "$BASE/api/capsule/$TOKEN/entries/$TMP_HEIC_GRID"
expect_status 204 "DELETE tiled HEIC photo (test entry)"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/media/$TMP_HEIC_GRID"
expect_status 404 "tiled HEIC: media deleted with the entry"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/timeline"
expect_status 200 "timeline after deleting the tiled HEIC photo"
if grep -qF "$TMP_HEIC_GRID" "$BODY"; then fail "tiled HEIC: test entry still present after deletion"; fi
ok "POST tiled HEIC photo (2x2 grid, 1024x768) → 201 (mediaMime=image/jpeg), GET media JPEG (Content-Type image/jpeg, FF D8 FF) with full dimensions 1024x768 (not 512x512), test entry deleted (204)"

# PUT replacement: a JPEG photo replaced by a HEIC photo is converted again; a corrupted HEIC
# replacement is refused with 422 photo_conversion_failed and leaves the existing entry/media intact.
request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=photo" -F "media=@$WORK/media/photo-alice.jpg;type=image/jpeg" --form-string "text=Photo to replace by HEIC" --form-string "createdAt=2026-12-04T12:10:00Z"
expect_status 201 "POST JPEG photo to replace by HEIC"
save tmp_heic_replace.json
TMP_HEIC_PUT="$(jget "$WORK/tmp_heic_replace.json" 'd["id"]')"
request "$WORK/jarA" PUT "$BASE/api/capsule/$TOKEN/entries/$TMP_HEIC_PUT" -F "media=@$WORK/media/photo.heic;type=image/heic" --form-string "text=Replaced by HEIC"
expect_status 200 "PUT photo: JPEG replaced by HEIC"
save tmp_heic_put.json
assert_eq "$(jget "$WORK/tmp_heic_put.json" 'd.get("mediaMime")')" "image/jpeg" "PUT HEIC: mediaMime image/jpeg"
assert_eq "$(jget "$WORK/tmp_heic_put.json" 'd.get("text")')" "Replaced by HEIC" "PUT HEIC: caption updated"
same_instant "$(jget "$WORK/tmp_heic_put.json" 'd.get("createdAt")')" "2026-12-04T12:10:00Z" || fail "PUT HEIC: createdAt not preserved"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/media/$TMP_HEIC_PUT"
expect_status 200 "GET media after HEIC replacement"
grep -i '^Content-Type:' "$HDRS" | grep -qi '^Content-Type: image/jpeg' || fail "PUT HEIC: GET media Content-Type image/jpeg expected (got: $(grep -i '^Content-Type:' "$HDRS" | tr -d '\r'))"
curl -sS -o "$WORK/dl-heic-put.jpg" -b "$WORK/jarA" "$BASE/api/capsule/$TOKEN/media/$TMP_HEIC_PUT" || fail "downloading media after HEIC replacement"
[ "$(head -c 3 "$WORK/dl-heic-put.jpg" | od -An -tx1 | tr -d ' \n')" = "ffd8ff" ] || fail "PUT HEIC: served media does not start with JPEG magic FF D8 FF"
if cmp -s "$WORK/dl-heic-put.jpg" "$WORK/media/photo-alice.jpg"; then fail "PUT HEIC: served media is still the previous JPEG"; fi
if cmp -s "$WORK/dl-heic-put.jpg" "$WORK/media/photo.heic"; then fail "PUT HEIC: served media is the raw HEIC file"; fi
HEIC_PUT_SHA="$(sha256sum "$WORK/dl-heic-put.jpg" | awk '{print $1}')"
request "$WORK/jarA" PUT "$BASE/api/capsule/$TOKEN/entries/$TMP_HEIC_PUT" -F "media=@$WORK/media/corrupt.heic;type=image/heic" --form-string "text=Should not be applied"
expect_error "corrupted HEIC photo (PUT replacement)" 422 "photo_conversion_failed"
assert_eq "$(jget "$BODY" 'd.get("message","")')" "The HEIC/HEIF photo could not be converted to JPEG." "corrupted HEIC (PUT): error message"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/media/$TMP_HEIC_PUT"
expect_status 200 "media still served after failed HEIC replacement"
grep -i '^Content-Type:' "$HDRS" | grep -qi '^Content-Type: image/jpeg' || fail "failed HEIC replacement: media no longer served as image/jpeg"
curl -sS -o "$WORK/dl-heic-put-2.jpg" -b "$WORK/jarA" "$BASE/api/capsule/$TOKEN/media/$TMP_HEIC_PUT" || fail "downloading media after failed HEIC replacement"
assert_eq "$(sha256sum "$WORK/dl-heic-put-2.jpg" | awk '{print $1}')" "$HEIC_PUT_SHA" "failed HEIC replacement: media bytes changed"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/timeline"
expect_status 200 "timeline after failed HEIC replacement"
assert_eq "$(jget "$BODY" "[e for e in d['entries'] if e['id']=='$TMP_HEIC_PUT'][0]['text']")" "Replaced by HEIC" "failed HEIC replacement: caption unchanged"
ok "PUT photo: JPEG replaced by HEIC → 200 (mediaMime=image/jpeg), media re-served as JPEG (FF D8 FF), createdAt preserved; corrupted HEIC replacement refused 422 and existing media/caption left intact"
request "$WORK/jarA" DELETE "$BASE/api/capsule/$TOKEN/entries/$TMP_HEIC_PUT"
expect_status 204 "DELETE photo after HEIC replacement (test entry)"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/timeline"
expect_status 200 "timeline after deleting the HEIC replacement entry"
if grep -qF "$TMP_HEIC_PUT" "$BODY"; then fail "HEIC replacement: test entry still present after deletion"; fi

# Corrupted HEIC on POST: valid ftyp "heic" header + garbage → 422 photo_conversion_failed,
# exact message, no entry created (the timeline still holds the 6 expected entries).
request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=photo" -F "media=@$WORK/media/corrupt.heic;type=image/heic" --form-string "text=Corrupted HEIC photo" --form-string "createdAt=2026-12-04T12:20:00Z"
expect_error "corrupted HEIC photo (POST)" 422 "photo_conversion_failed"
assert_eq "$(jget "$BODY" 'd.get("message","")')" "The HEIC/HEIF photo could not be converted to JPEG." "corrupted HEIC (POST): error message"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/timeline"
expect_status 200 "timeline after refused corrupted HEIC POST"
assert_eq "$(jget "$BODY" "len(d['entries'])")" "6" "corrupted HEIC (POST): no entry created (still 6 entries)"

request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=text" -F "media=@$WORK/media/photo-alice.jpg;type=image/jpeg" --form-string "text=Text with forbidden media"
expect_refused "kind=text with a media file" 400 422
request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=photo" --form-string "text=Photo without file"
expect_refused "kind=photo without media" 400 422
request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=audio" -F "media=@$WORK/media/audio-alice.wav;type=audio/wav" --form-string "durationMs=300001"
expect_refused "audio with duration 300001 ms" 413 422
request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=photo" -F "media=@$WORK/media/note.txt;type=text/plain" --form-string "text=Forbidden MIME"
expect_refused "photo with MIME text/plain" 400 415 422
request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=video" --form-string "text=Unknown type"
expect_refused "unknown kind=video" 400 422
request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=text" --form-string "text=Invalid timezone" --form-string "timezone=Mars/Olympus"
expect_refused "invalid timezone" 400 422

# An AUDIO caption is optional (like for photos): audio without a text field is accepted (201).
# Test entry created then deleted immediately so the sealed timeline is not disturbed.
# durationMs matches the real duration of audio-alice.wav (1.5 s): the backend keeps the ffprobe
# measurement when it succeeds (1500 ms) and falls back to the declared value otherwise.
request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=audio" -F "media=@$WORK/media/audio-alice.wav;type=audio/wav" --form-string "durationMs=1500" --form-string "createdAt=2026-12-04T10:00:00Z"
expect_status 201 "POST audio without caption (text field absent)"
save tmp_audio_no_caption.json
TMP_AUDIO="$(jget "$WORK/tmp_audio_no_caption.json" 'd["id"]')"
assert_eq "$(jget "$WORK/tmp_audio_no_caption.json" 'd.get("kind")')" "audio" "audio without caption: kind"
assert_eq "$(jget "$WORK/tmp_audio_no_caption.json" 'd.get("text")')" "" "audio without caption: text empty"
assert_eq "$(jget "$WORK/tmp_audio_no_caption.json" 'd.get("mediaMime")')" "audio/wav" "audio without caption: mediaMime"
assert_eq "$(jget "$WORK/tmp_audio_no_caption.json" 'd.get("durationMs")')" "1500" "audio without caption: durationMs"
request "$WORK/jarA" DELETE "$BASE/api/capsule/$TOKEN/entries/$TMP_AUDIO"
expect_status 204 "DELETE audio without caption (test entry)"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/timeline"
expect_status 200 "timeline after deleting the audio without caption"
if grep -qF "$TMP_AUDIO" "$BODY"; then fail "audio without caption: test entry still present after deletion"; fi
ok "POST audio without caption → 201 (empty text, mediaMime audio/wav, durationMs=1500), test entry deleted (204)"

# =============================================================================
section "6. Encrypted backup (optional: BACKUP_PASSWORD set)"
request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/backups" -H 'Content-Type: application/json' --data '{}'
if [ "$STATUS" = "200" ]; then
  save backup.json
  BK_NAME="$(jget "$WORK/backup.json" 'd.get("filename","")')"
  BK_SIZE="$(jget "$WORK/backup.json" 'd.get("sizeBytes",0)')"
  case "$BK_NAME" in backup-*.zip) ;; *) fail "backup: unexpected file name: $BK_NAME" ;; esac
  [ "${BK_SIZE:-0}" -gt 0 ] 2>/dev/null || fail "backup: invalid sizeBytes"
  [ -n "$(jget "$WORK/backup.json" 'd.get("createdAt","")')" ] || fail "backup: createdAt missing"
  ok "POST backups → 200 ($BK_NAME, $BK_SIZE bytes)"
  LOG_BK="$(collect_logs)"
  if printf '%s\n' "$LOG_BK" | grep -qF -- "Encrypted backup created: backups/$BK_NAME ($BK_SIZE bytes)"; then
    ok "backup log line: \"Encrypted backup created: backups/$BK_NAME ($BK_SIZE bytes)\""
  else
    printf '%s\n' "$LOG_BK" | grep -F 'Encrypted backup' >&2 || true
    fail "backup log line \"Encrypted backup created: backups/$BK_NAME ($BK_SIZE bytes)\" missing"
  fi
  request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/backups/latest"
  expect_status 200 "GET backups/latest"
  cp "$BODY" "$WORK/backup.zip"
  [ "$(head -c 2 "$WORK/backup.zip")" = "PK" ] || fail "downloaded backup: not a ZIP"
  ok "GET backups/latest → 200, ZIP ($(wc -c < "$WORK/backup.zip" | tr -d ' ') bytes, starts with PK)"
  request - GET "$BASE/api/capsule/$TOKEN/backups/latest"
  expect_status 401 "backups/latest without session"
  if [ -f "$WORK_DATA/backups/$BK_NAME" ] && [ -s "$WORK_DATA/backups/$BK_NAME" ]; then
    ok "backup present in DATA_DIR/backups/$BK_NAME"
  else
    warn "backup $BK_NAME not found in DATA_DIR/backups/ (contract §3.6)"
  fi
  if grep -q "$BACKUP_PASSWORD" "$WORK/backup.json"; then fail "the backup password appears in the response"; fi
else
  warn "POST backups → HTTP $STATUS: encrypted backup not tested (optional, 503 backup_not_configured expected when disabled)"
fi

# =============================================================================
section "7. Two-step confirmation (ready) and sealing (seal)"
request - POST "$BASE/api/capsule/$TOKEN/ready" -H 'Content-Type: application/json' --data '{"ready":true}'
expect_status 401 "ready without session"
request - POST "$BASE/api/capsule/$TOKEN/seal" -H 'Content-Type: application/json' --data '{}'
expect_status 401 "seal without session"

request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/ready" -H 'Content-Type: application/json' --data '{"ready":true}'
expect_status 200 "Alice ready=true"
save ready1.json
assert_eq "$(jget "$WORK/ready1.json" 'd.get("me")')" "true" "ready1.me"
assert_eq "$(jget "$WORK/ready1.json" 'd.get("partner")')" "false" "ready1.partner"
assert_eq "$(jget "$WORK/ready1.json" 'd.get("both")')" "false" "ready1.both"
ok "Alice ready=true → {me:true, partner:false, both:false}"

request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/seal" -H 'Content-Type: application/json' --data '{}'
expect_error "seal with only one profile ready" 409 "not_ready"

request "$WORK/jarB" POST "$BASE/api/capsule/$TOKEN/ready" -H 'Content-Type: application/json' --data '{"ready":true}'
expect_status 200 "Bob ready=true"
save ready2.json
assert_eq "$(jget "$WORK/ready2.json" 'd.get("me")')" "true" "ready2.me"
assert_eq "$(jget "$WORK/ready2.json" 'd.get("partner")')" "true" "ready2.partner"
assert_eq "$(jget "$WORK/ready2.json" 'd.get("both")')" "true" "ready2.both"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/state"
expect_status 200 "Alice state (both ready)"
save stateA_both.json
assert_eq "$(jget "$WORK/stateA_both.json" 'd["ready"]["both"]')" "true" "stateA.ready.both"
ok "Bob ready=true → {me:true, partner:true, both:true}; Alice state shows both=true"

request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/ready" -H 'Content-Type: application/json' --data '{"ready":false}'
expect_status 200 "Alice ready=false"
assert_eq "$(jget "$BODY" 'd.get("both")')" "false" "ready=false: both"
request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/seal" -H 'Content-Type: application/json' --data '{}'
expect_error "seal after Alice withdrew her ready" 409 "not_ready"
request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/ready" -H 'Content-Type: application/json' --data '{"ready":true}'
expect_status 200 "Alice ready=true (again)"
assert_eq "$(jget "$BODY" 'd.get("both")')" "true" "ready=true: both"
ok "ready toggle: withdrawal → both=false and seal refused (409 not_ready); re-confirmation → both=true"

request "$WORK/jarB" POST "$BASE/api/capsule/$TOKEN/seal" -H 'Content-Type: application/json' --data '{}'
expect_status 200 "Bob seals the capsule"
save seal1.json
assert_eq "$(jget "$WORK/seal1.json" 'd.get("sealed")')" "true" "seal1.sealed"
SEALED_AT="$(jget "$WORK/seal1.json" 'd.get("sealedAt","")')"
[ -n "$SEALED_AT" ] || fail "seal: sealedAt missing"
DL_URL="$(jget "$WORK/seal1.json" 'd["download"]["url"]')"
DL_FILE="$(jget "$WORK/seal1.json" 'd["download"]["filename"]')"
SIZE1="$(jget "$WORK/seal1.json" 'd["download"]["sizeBytes"]')"
SHA1="$(jget "$WORK/seal1.json" 'd["download"]["sha256"]')"
OPEN_TOKEN="$(jget "$WORK/seal1.json" 'd["opening"]["token"]')"
OPEN_URL="$(jget "$WORK/seal1.json" 'd["opening"]["url"]')"
assert_eq "$DL_FILE" "capsule-december-2027.zip" "download.filename"
case "$DL_URL" in "$BASE/d/"*"/capsule-december-2027.zip") ;; *) fail "unexpected download.url: $DL_URL" ;; esac
DL_TOKEN="$(python3 -c 'import sys,urllib.parse as u; p=u.urlparse(sys.argv[1]).path.split("/"); print(p[2] if len(p)>2 else "")' "$DL_URL")"
[ -n "$DL_TOKEN" ] || fail "unreadable download token in $DL_URL"
token_len_ok "$DL_TOKEN" || fail "download token too short (${#DL_TOKEN})"
token_len_ok "$OPEN_TOKEN" || fail "opening token too short (${#OPEN_TOKEN})"
[ "$OPEN_TOKEN" != "$TOKEN" ] || fail "the opening token must not be the capsule token"
python3 -c 'import re,sys; sys.exit(0 if re.fullmatch(r"[0-9a-f]{64}", sys.argv[1]) else 1)' "$SHA1" || fail "invalid download.sha256: $SHA1"
[ "${SIZE1:-0}" -gt 0 ] 2>/dev/null || fail "invalid download.sizeBytes: $SIZE1"
assert_eq "$OPEN_URL" "$OPENING_BASE/$OPEN_TOKEN/" "opening.url (OPENING_PUBLIC_URL/<token>/)"
ok "seal (Bob) → 200: sealedAt=$SEALED_AT, ZIP $SIZE1 bytes, SHA-256 $SHA1, download=${DL_URL%/*}/…, opening=$OPEN_URL"

request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/seal" -H 'Content-Type: application/json' --data '{}'
expect_status 200 "idempotent seal (Alice)"
save seal2.json
python3 - "$WORK/seal1.json" "$WORK/seal2.json" <<'PY' || fail "idempotent seal: payload differs from the first sealing"
import json, sys
a = json.load(open(sys.argv[1], encoding="utf-8")); b = json.load(open(sys.argv[2], encoding="utf-8"))
sys.exit(0 if a == b else 1)
PY
ok "idempotent seal: the second call returns exactly the same payload (download, opening, sealedAt)"

# --- Lock after sealing ---
request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/entries" -F "kind=text" --form-string "text=After sealing"
expect_error "POST entry after sealing" 409 "sealed"
request "$WORK/jarA" PUT "$BASE/api/capsule/$TOKEN/entries/$E_AT" --form-string "text=Edit after sealing"
expect_error "PUT entry after sealing" 409 "sealed"
request "$WORK/jarA" DELETE "$BASE/api/capsule/$TOKEN/entries/$E_AT"
expect_error "DELETE entry after sealing" 409 "sealed"
request "$WORK/jarA" POST "$BASE/api/capsule/$TOKEN/ready" -H 'Content-Type: application/json' --data '{"ready":false}'
expect_error "ready after sealing" 409 "sealed"
request "$WORK/jarC" POST "$BASE/api/capsule/$TOKEN/register" -H 'Content-Type: application/json' --data '{"name":"Carol","timezone":"UTC"}'
expect_status 409 "register after sealing"
ERR="$(jget "$BODY" 'd.get("error","")')"
case "$ERR" in sealed|capsule_full) ok "register after sealing → 409 ($ERR)" ;; *) fail "register after sealing: error=$ERR" ;; esac

request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/state"
expect_status 200 "Alice state after sealing"
save stateA_sealed.json
assert_eq "$(jget "$WORK/stateA_sealed.json" 'd.get("sealed")')" "true" "stateA_sealed.sealed"
assert_eq "$(jget "$WORK/stateA_sealed.json" 'd["download"]["sha256"]')" "$SHA1" "stateA_sealed.download.sha256"
assert_eq "$(jget "$WORK/stateA_sealed.json" 'd["opening"]["token"]')" "$OPEN_TOKEN" "stateA_sealed.opening.token"
for s in "${SECRETS_B[@]}"; do
  if grep -qF "$s" "$BODY"; then fail "sealed state: leak of Bob's secret ($s)"; fi
done
ok "sealed Alice state: download (sha256, sizeBytes, url, filename) + opening (token, url), no Bob secret"

request - GET "$BASE/api/capsule/$TOKEN/state"
expect_status 200 "anonymous state after sealing"
save state_anon_sealed.json
assert_eq "$(jget "$WORK/state_anon_sealed.json" 'd.get("sealed")')" "true" "state_anon_sealed.sealed"
python3 - "$WORK/state_anon_sealed.json" <<'PY' || fail "sealed anonymous state: download/opening/profile must not be exposed"
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
sys.exit(0 if not ({"download", "opening", "profile"} & set(d.keys())) else 1)
PY
if grep -qE 'Alice|Bob' "$BODY"; then fail "sealed anonymous state: names leak"; fi
ok "sealed anonymous state: sealed=true, no download, no opening, no profile, no name"

request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/timeline"
expect_status 200 "Alice timeline after sealing (read-only)"
save timelineA_sealed.json
python3 "$SCRIPT_DIR/e2e/check_timeline.py" "$WORK/timelineA_sealed.json" "$WORK/specA.json" "$TOKEN" > "$WORK/tlAS.out" 2> "$WORK/tlAS.err" \
  || { cat "$WORK/tlAS.out" "$WORK/tlAS.err" >&2; fail "Alice timeline after sealing"; }
ok "timeline readable after sealing: Alice's entries complete, Bob's entries still strictly redacted"

request "$WORK/jarB" GET "$BASE$MEDIA_BP"
expect_status 200 "Bob's photo still served to Bob after sealing"
request "$WORK/jarA" GET "$BASE$MEDIA_BP"
expect_status 404 "Bob's photo still refused to Alice after sealing"
ok "media after sealing: owner 200, other profile 404"

: > "$WORK/jarA5"
request "$WORK/jarA5" GET "$BASE$RECOVERY_A_PATH"
expect_status 303 "Alice recovery link after sealing"
request "$WORK/jarA5" GET "$BASE/api/capsule/$TOKEN/state"
expect_status 200 "state via recovery link after sealing"
assert_eq "$(jget "$BODY" 'd["profile"]["name"]')" "Alice" "recover after sealing: profile"
assert_eq "$(jget "$BODY" 'd.get("sealed")')" "true" "recover after sealing: sealed"
ok "recovery link still valid after sealing (303 + Alice's sealed state)"

# =============================================================================
section "8. Public ZIP download and SHA-256 verification"
ZIP_PATH="$WORK/capsule-december-2027.zip"
ZIP_STATUS="$(curl -sS --max-time 180 -D "$WORK/zip.h" -o "$ZIP_PATH" -w '%{http_code}' "$DL_URL")" || ZIP_STATUS="000"
[ "$ZIP_STATUS" = "200" ] || fail "ZIP download: HTTP status $ZIP_STATUS"
has_hdr_in "$WORK/zip.h" "Content-Disposition" "attachment" || fail "ZIP: Content-Disposition attachment missing"
has_hdr_in "$WORK/zip.h" "Content-Disposition" "capsule-december-2027.zip" || fail "ZIP: file name missing from Content-Disposition"
has_hdr_in "$WORK/zip.h" "Cache-Control" "no-store" || fail "ZIP: Cache-Control no-store missing"
assert_robots_in "$WORK/zip.h" "GET ZIP"
ZIP_SHA="$(sha256sum "$ZIP_PATH" | awk '{print $1}')"
ZIP_SIZE="$(wc -c < "$ZIP_PATH" | tr -d ' ')"
assert_eq "$ZIP_SHA" "$SHA1" "SHA-256 of the downloaded ZIP vs download.sha256"
assert_eq "$ZIP_SIZE" "$SIZE1" "size of the downloaded ZIP vs download.sizeBytes"
ok "GET /d/<token>/capsule-december-2027.zip (no cookie) → 200, attachment, Cache-Control no-store, X-Robots-Tag, $ZIP_SIZE bytes, matching SHA-256"

request - GET "$BASE/d/invalid-download-token/capsule-december-2027.zip"
expect_status 404 "download with invalid token"
assert_robots "GET /d/<invalid>"
ok "download with invalid token → 404 + X-Robots-Tag"

# =============================================================================
section "9. Sealed ZIP structure and data.js"
python3 - "$WORK/meta_zip.json" "$OPEN_TOKEN" "$TOKEN" "$DL_TOKEN" "$SHA1" "$SEALED_AT" <<'PY'
import json, sys
meta_path, opening_token, capsule_token, dl_token, zip_sha, sealed_at = sys.argv[1:7]
meta = json.load(open(meta_path, encoding="utf-8"))
meta.update({"openingToken": opening_token, "capsuleToken": capsule_token, "downloadToken": dl_token, "zipSha256": zip_sha, "sealedAt": sealed_at})
json.dump(meta, open(meta_path, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
PY
python3 "$SCRIPT_DIR/e2e/check_zip.py" "$ZIP_PATH" "$WORK/meta_zip.json" > "$WORK/zip.out" 2> "$WORK/zip.err" \
  || { cat "$WORK/zip.out" "$WORK/zip.err" >&2; fail "checking the sealed ZIP structure"; }
cat "$WORK/zip.out"
cat "$WORK/zip.out" >> "$OKLOG"

# =============================================================================
section "10. Collection restart: same link, same data, sealed log lines"
if [ "$MODE" = image ]; then collect_logs > "$WORK/collect.run1.log" || true; else cp "$WORK/collect.log" "$WORK/collect.run1.log" 2>/dev/null || true; : > "$WORK/collect.log"; fi
stop_collect
sleep 1
start_collect
LOG2="$(collect_logs)"
require_log() { # require_log <content> <label>
  if ! printf '%s\n' "$LOG2" | grep -qF -- "$1"; then
    printf '%s\n' "$LOG2" | tail -n 30 >&2
    fail "restart log: line \"$2\" missing (expected: $1)"
  fi
}
require_log "HTTP listening on :$PORT_LOG (data: $DATADIR_LOG, opening: $OPEN_AT)" "HTTP listening"
require_log "Capsule ready: $BASE/c/$TOKEN/" "Capsule ready (same token)"
require_log "Capsule sealed: $SEALED_AT" "Capsule sealed"
require_log "Download: $DL_URL" "Download"
require_log "Opening folder: $OPEN_TOKEN" "Opening folder"
require_log "Opening URL: $OPENING_BASE/$OPEN_TOKEN/" "Opening URL"
require_log "SHA-256: $SHA1" "SHA-256"
ok "restart: \"Capsule ready: $BASE/c/$TOKEN/\" (same link) + complete sealed log lines (sealedAt, download, folder, opening URL, SHA-256)"

request - GET "$BASE/api/capsule/$TOKEN/state"
expect_status 200 "anonymous state after restart"
assert_eq "$(jget "$BODY" 'd.get("sealed")')" "true" "after restart: sealed"
assert_eq "$(jget "$BODY" 'd.get("profileCount")')" "2" "after restart: profileCount"
request "$WORK/jarA" GET "$BASE/api/capsule/$TOKEN/state"
expect_status 200 "Alice state after restart (persisted session)"
assert_eq "$(jget "$BODY" 'd["profile"]["name"]')" "Alice" "after restart: Alice session"
assert_eq "$(jget "$BODY" 'd["download"]["sha256"]')" "$SHA1" "after restart: download.sha256"
ok "restart: capsule still sealed, sessions and profiles persisted"

ZIP2_STATUS="$(curl -sS --max-time 180 -o "$WORK/zip2.bin" -w '%{http_code}' "$DL_URL")" || ZIP2_STATUS="000"
[ "$ZIP2_STATUS" = "200" ] || fail "re-downloading ZIP after restart: HTTP $ZIP2_STATUS"
assert_eq "$(sha256sum "$WORK/zip2.bin" | awk '{print $1}')" "$SHA1" "SHA-256 after restart"
ok "ZIP downloadable again after restart with the same SHA-256"

stop_collect
sleep 1

# =============================================================================
section "11. Archive mode (serve-archive, no /data volume)"
start_archive
ALOG="$(archive_logs)"
printf '%s\n' "$ALOG" | grep -qF "Archive served: $ARCHIVE_BASE/$OPEN_TOKEN/" \
  || { printf '%s\n' "$ALOG" | tail -n 20 >&2; fail "archive log: \"Archive served: $ARCHIVE_BASE/$OPEN_TOKEN/\" missing"; }
ok "archive log: \"Archive served: $ARCHIVE_BASE/$OPEN_TOKEN/\""

request - GET "$ARCHIVE_BASE/healthz"
expect_status 200 "archive GET /healthz"
assert_eq "$(jget "$BODY" 'd.get("status")')" "ok" "archive /healthz: status"
assert_robots "archive GET /healthz"
ok "archive: GET /healthz → 200 {\"status\":\"ok\"} + X-Robots-Tag"

request - GET "$ARCHIVE_BASE/robots.txt"
expect_status 200 "archive GET /robots.txt"
has_hdr "Content-Type" "text/plain" || fail "archive robots.txt: Content-Type text/plain expected"
grep -q 'Disallow: /' "$BODY" || fail "archive robots.txt: Disallow: / missing"
assert_robots "archive GET /robots.txt"
ok "archive: GET /robots.txt → 200, Disallow: / + X-Robots-Tag"

request - GET "$ARCHIVE_BASE/$OPEN_TOKEN"
expect_status 308 "archive GET /<token>"
LOC="$(hdr_value_in "$HDRS" Location)"
case "$LOC" in *"/$OPEN_TOKEN/") ;; *) fail "archive: unexpected 308 Location \"$LOC\"" ;; esac
assert_robots "archive GET /<token>"
ok "archive: GET /$OPEN_TOKEN → 308 to /$OPEN_TOKEN/"

request - GET "$ARCHIVE_BASE/$OPEN_TOKEN/"
expect_status 200 "archive GET /<token>/"
has_hdr "Content-Type" "text/html" || fail "archive index: Content-Type text/html expected"
assert_robots "archive GET /<token>/"
grep -qi 'noindex' "$BODY" || fail "archive index.html: noindex tag missing"
grep -q 'data.js' "$BODY" || fail "archive index.html: does not load data.js"
cp "$BODY" "$WORK/index-archive.html"
mapfile -t ARCH_REFS < <(list_refs "$WORK/index-archive.html")
[ "${#ARCH_REFS[@]}" -ge 2 ] || fail "archive index.html: not enough local references (data.js + assets expected)"
for ref in "${ARCH_REFS[@]}"; do
  case "$ref" in /*) fail "archive index.html: absolute reference forbidden: $ref" ;; esac
  rel="${ref#./}"; rel="${rel%%#*}"; rel="${rel%%\?*}"
  request - GET "$ARCHIVE_BASE/$OPEN_TOKEN/$rel"
  expect_status 200 "archive GET /<token>/$rel (reference from index.html)"
  assert_robots "archive GET /<token>/$rel"
done
ok "archive: GET /$OPEN_TOKEN/ → 200 HTML (noindex, data.js, relative paths) + ${#ARCH_REFS[@]} local resource(s) served with 200"

request - GET "$ARCHIVE_BASE/$OPEN_TOKEN/data.js"
expect_status 200 "archive GET data.js"
grep -q '__CAPSULE_ARCHIVE__' "$BODY" || fail "archive data.js: window.__CAPSULE_ARCHIVE__ missing"
save archive-data.js
python3 - "$WORK/archive-data.js" "$WORK/meta_zip.json" <<'PY' || fail "archive data.js: content differs from the expected archive"
import json, re, sys
txt = open(sys.argv[1], encoding="utf-8").read()
m = re.match(r"^\s*window\.__CAPSULE_ARCHIVE__\s*=\s*(\{.*\})\s*;?\s*$", txt, re.S)
d = json.loads(m.group(1)) if m else None
meta = json.load(open(sys.argv[2], encoding="utf-8"))
ok = bool(d) and d.get("version") == 1 and [e["id"] for e in d.get("entries", [])] == [e["id"] for e in meta["entries"]]
sys.exit(0 if ok else 1)
PY
assert_robots "archive GET data.js"
ok "archive: GET /<token>/data.js → 200, window.__CAPSULE_ARCHIVE__ parseable with the 6 expected entries"

# Media served by the archive + Range support
ARCH_AUDIO="$(python3 - "$WORK/archive-data.js" <<'PY'
import json, re, sys
txt = open(sys.argv[1], encoding="utf-8").read()
d = json.loads(re.match(r"^\s*window\.__CAPSULE_ARCHIVE__\s*=\s*(\{.*\})\s*;?\s*$", txt, re.S).group(1))
print(next(e["media"] for e in d["entries"] if e["kind"] == "audio"))
PY
)"
ARCH_PHOTO="$(python3 - "$WORK/archive-data.js" <<'PY'
import json, re, sys
txt = open(sys.argv[1], encoding="utf-8").read()
d = json.loads(re.match(r"^\s*window\.__CAPSULE_ARCHIVE__\s*=\s*(\{.*\})\s*;?\s*$", txt, re.S).group(1))
print(next(e["media"] for e in d["entries"] if e["kind"] == "photo"))
PY
)"
[ -n "$ARCH_AUDIO" ] && [ -n "$ARCH_PHOTO" ] || fail "archive data.js: media paths not found"

RANGE_STATUS="$(curl -sS --max-time 60 -r 0-99 -D "$HDRS" -o "$BODY" -w '%{http_code}' "$ARCHIVE_BASE/$OPEN_TOKEN/$ARCH_AUDIO")" || RANGE_STATUS="000"
[ "$RANGE_STATUS" = "206" ] || fail "archive audio Range 0-99: HTTP $RANGE_STATUS (206 expected)"
has_hdr "Content-Range" "bytes 0-99/" || fail "archive audio Range: Content-Range bytes 0-99/… missing"
assert_robots "archive GET audio (Range)"
[ "$(wc -c < "$BODY" | tr -d ' ')" = "100" ] || fail "archive audio Range: 100 bytes expected"
grep -i '^Content-Type:' "$HDRS" | grep -qi '^Content-Type: audio/' || fail "archive audio: Content-Type audio/* expected"
curl -sS --max-time 60 -D "$WORK/arch-media.h" -o "$WORK/arch-audio.bin" -w '%{http_code}' "$ARCHIVE_BASE/$OPEN_TOKEN/$ARCH_AUDIO" > "$WORK/arch-media.code" || true
[ "$(cat "$WORK/arch-media.code")" = "200" ] || fail "archive audio full GET: $(cat "$WORK/arch-media.code")"
assert_robots_in "$WORK/arch-media.h" "archive GET full audio"
request - GET "$ARCHIVE_BASE/$OPEN_TOKEN/$ARCH_PHOTO"
expect_status 200 "archive GET photo"
grep -i '^Content-Type:' "$HDRS" | grep -qi '^Content-Type: image/' || fail "archive photo: Content-Type image/* expected"
assert_robots "archive GET photo"
ok "archive: audio served with Range (206, Content-Range, 100 bytes) and in full (200), photo 200 image/*, X-Robots-Tag everywhere"

request - GET "$ARCHIVE_BASE/unknown-route"
expect_status 404 "archive unknown route"
assert_robots "archive unknown route"
request - GET "$ARCHIVE_BASE/c/$TOKEN/"
expect_status 404 "archive: collection route /c/<token>/"
request - GET "$ARCHIVE_BASE/api/capsule/$TOKEN/state"
expect_status 404 "archive: API absent"
request - GET "$ARCHIVE_BASE/d/$DL_TOKEN/capsule-december-2027.zip"
expect_status 404 "archive: download route absent"
request - GET "$ARCHIVE_BASE/unknown-folder/"
expect_status 404 "archive: other folder"
ok "archive: unknown routes, /c/<token>/, API and /d/<token> → neutral 404s + X-Robots-Tag"

stop_archive

# =============================================================================
printf '\n============================================================\n'
PASS_TOTAL="$(wc -l < "$OKLOG" | tr -d ' ')"
printf 'E2E API: SUCCESS — %s checks passed, %s warning(s).\n' "$PASS_TOTAL" "$WARN"
printf '============================================================\n'
