#!/usr/bin/env bash
# =============================================================================
# Temporal Capsule — Docker smoke test (image packaging)
# =============================================================================
# Builds the image (unless SKIP_BUILD=1), checks its configuration (entrypoint,
# environment, volume, healthcheck, user), starts collection mode with a
# temporary volume, checks /healthz, the "Capsule ready: …" log line, the
# embedded tooling (ffmpeg, CA certificates, tzdata), restarts and checks that
# the capsule link is unchanged. Cleans up the container and temporary volume
# at the end.
#
# Usage:
#   scripts/smoke-docker.sh                     # from WSL Ubuntu or Git Bash (relaunches in WSL)
#   IMAGE=temporal-capsule:test SKIP_BUILD=1 scripts/smoke-docker.sh
#   E2E_KEEP=1 scripts/smoke-docker.sh          # keeps logs and temporary volume
#
# The full functional walkthrough (API, ZIP, archive) is covered by scripts/e2e-api.sh.
# =============================================================================
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
IMAGE="${IMAGE:-temporal-capsule:test}"
SKIP_BUILD="${SKIP_BUILD:-0}"
E2E_KEEP="${E2E_KEEP:-0}"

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
if [ -z "${SMOKE_IN_LINUX:-}" ] && [ "$(uname -s 2>/dev/null || echo unknown)" != "Linux" ] && command -v wsl.exe >/dev/null 2>&1; then
  self_wsl="$(win_to_wsl "$(cd "$SCRIPT_DIR" && pwd)/$(basename "${BASH_SOURCE[0]}")")"
  echo "Windows host detected: relaunching the smoke test inside WSL Ubuntu…"
  # Prevents Git Bash (MSYS) from rewriting /mnt/c/... paths passed to wsl.exe.
  export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
  exec wsl.exe -d Ubuntu -u root -- env SMOKE_IN_LINUX=1 IMAGE="$IMAGE" SKIP_BUILD="$SKIP_BUILD" E2E_KEEP="$E2E_KEEP" bash "$self_wsl" "$@"
fi

for tool in curl python3 docker; do
  command -v "$tool" >/dev/null 2>&1 || { echo "Missing required tool: $tool" >&2; exit 2; }
done
docker info >/dev/null 2>&1 || { echo "dockerd unreachable (see README: starting dockerd in WSL)." >&2; exit 2; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/smoke-capsule.XXXXXX")"
NAME="capsule-smoke-$$"
PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
BASE="http://127.0.0.1:$PORT"
cleanup() {
  local rc=$?
  trap - EXIT INT TERM
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  if [ "$E2E_KEEP" = "1" ]; then echo "Debug: files kept in $WORK"; else rm -rf "$WORK"; fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

fail() { printf '\nFAIL: %s\n' "$*" >&2; exit 1; }
ok() { printf '  ok - %s\n' "$1"; }
section() { printf '\n== %s\n' "$*"; }

wait_url() {
  local url="$1" tries="${2:-160}" i=0 code=""
  while [ "$i" -lt "$tries" ]; do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$url" 2>/dev/null || true)"
    [ "$code" = "200" ] && return 0
    i=$((i + 1)); sleep 0.5
  done
  return 1
}

echo "Temporal Capsule — Docker smoke test (image=$IMAGE, host port=$PORT)"

# -----------------------------------------------------------------------------
section "1. Image build"
if [ "$SKIP_BUILD" = "1" ]; then
  docker image inspect "$IMAGE" >/dev/null 2>&1 || fail "image $IMAGE not found (SKIP_BUILD=1)"
  ok "build skipped (SKIP_BUILD=1), image $IMAGE present"
else
  START_TS="$(date +%s)"
  if ! (cd "$ROOT_DIR" && docker build -t "$IMAGE" .) >"$WORK/build.log" 2>&1; then
    tail -n 40 "$WORK/build.log" >&2
    fail "docker build failed (log above; rerun with E2E_KEEP=1 to keep build.log)"
  fi
  DUR=$(( $(date +%s) - START_TS ))
  ok "docker build -t $IMAGE . succeeded in ${DUR}s"
fi

# -----------------------------------------------------------------------------
section "2. Image size and configuration"
SIZE_BYTES="$(docker image inspect "$IMAGE" --format '{{.Size}}')"
SIZE_HUMAN="$(docker images --format '{{.Size}}' "$IMAGE" | head -n 1)"
printf '  size: %s (%s compressed bytes)\n' "$SIZE_HUMAN" "$SIZE_BYTES"
docker image inspect "$IMAGE" > "$WORK/image.json"
python3 - "$WORK/image.json" <<'PY' || fail "image configuration does not match the contract"
import json, sys
img = json.load(open(sys.argv[1], encoding="utf-8"))[0]
cfg = img.get("Config", {})
hc = cfg.get("Healthcheck") or {}
tests = []
def check(cond, msg):
    tests.append((bool(cond), msg))
check(cfg.get("Entrypoint") == ["/usr/local/bin/capsule"], f"Entrypoint = {cfg.get('Entrypoint')!r}")
check(not cfg.get("Cmd"), f"Default Cmd must be empty (collection mode): {cfg.get('Cmd')!r}")
env = dict(kv.split("=", 1) for kv in cfg.get("Env", []) if "=" in kv)
check(env.get("DATA_DIR") == "/data", f"DATA_DIR = {env.get('DATA_DIR')!r}")
check(env.get("PORT") == "8090", f"PORT = {env.get('PORT')!r}")
check("8090/tcp" in (cfg.get("ExposedPorts") or {}), f"ExposedPorts = {cfg.get('ExposedPorts')!r}")
check("/data" in (cfg.get("Volumes") or {}), f"Volumes = {cfg.get('Volumes')!r}")
check(not cfg.get("User"), f"User = {cfg.get('User')!r} (root expected, documented)")
check(hc.get("Test") and "healthz" in " ".join(hc.get("Test", [])), f"Healthcheck = {hc.get('Test')!r}")
check(img.get("Architecture") == "amd64" and img.get("Os") == "linux", f"platform = {img.get('Os')}/{img.get('Architecture')}")
for cond, msg in tests:
    print(("  ok - " if cond else "  FAIL - ") + msg)
sys.exit(0 if all(c for c, _ in tests) else 1)
PY

# -----------------------------------------------------------------------------
section "3. Start in collection mode with a temporary volume"
mkdir -p "$WORK/data"
docker run -d --name "$NAME" \
  -p "127.0.0.1:${PORT}:8090" \
  -v "$WORK/data:/data" \
  -e "PUBLIC_URL=$BASE" \
  "$IMAGE" >/dev/null || fail "docker run (collection)"
if ! wait_url "$BASE/healthz" 160; then docker logs "$NAME" 2>&1 | tail -n 30 >&2; fail "GET /healthz unavailable"; fi
ok "container started, GET $BASE/healthz → 200"
curl -sS -D "$WORK/health.h" -o "$WORK/health.json" "$BASE/healthz"
python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if d.get("status")=="ok" else 1)' "$WORK/health.json" || fail "/healthz: status != ok"
grep -qi '^X-Robots-Tag:.*noindex' "$WORK/health.h" || fail "/healthz: X-Robots-Tag missing"
ok "/healthz → {\"status\":\"ok\"} + X-Robots-Tag"

LOG1="$(docker logs "$NAME" 2>&1)"
LINK1="$(printf '%s\n' "$LOG1" | grep -F 'Capsule ready: ' | head -n 1 | sed 's/.*Capsule ready: //' | tr -d '\r' | sed 's/[[:space:]]*$//')"
[ -n "$LINK1" ] || { printf '%s\n' "$LOG1" | tail -n 20 >&2; fail "log line \"Capsule ready: …\" missing"; }
case "$LINK1" in "$BASE/c/"*/) ;; *) fail "unexpected capsule link in logs: $LINK1" ;; esac
ok "log line: \"Capsule ready: $LINK1\""

# Tooling and user inside the container
[ "$(docker exec "$NAME" id -u | tr -d '\r')" = "0" ] || fail "the container does not run as UID 0 (root) as documented"
ok "runtime user: UID 0 (root), compatible with TrueNAS bind mounts"
docker exec "$NAME" sh -c 'ffmpeg -version >/dev/null 2>&1' || fail "ffmpeg missing from the image"
docker exec "$NAME" sh -c 'ffprobe -version >/dev/null 2>&1' || fail "ffprobe missing from the image"
docker exec "$NAME" sh -c 'test -f /etc/ssl/certs/ca-certificates.crt' || fail "ca-certificates missing"
docker exec "$NAME" sh -c 'test -f /usr/share/zoneinfo/Europe/Paris && test -f /usr/share/zoneinfo/America/Mexico_City' || fail "tzdata missing"
docker exec "$NAME" sh -c 'ffmpeg -version | head -n 1' | tr -d '\r' | sed 's/^/  info - /'
ok "embedded tooling present: ffmpeg/ffprobe, ca-certificates, tzdata (Europe/Paris, America/Mexico_City)"
docker exec "$NAME" sh -c 'wget -q -O /dev/null "http://127.0.0.1:${PORT:-8090}/healthz"' || fail "HEALTHCHECK command failed"
ok "HEALTHCHECK command (wget … /healthz) works inside the container"
DATA_LIST="$(ls -1 "$WORK/data" | tr '\n' ' ')"
[ -n "${DATA_LIST// /}" ] || fail "/data volume empty after startup"
ok "/data volume mounted and populated: $DATA_LIST"

# -----------------------------------------------------------------------------
section "4. Restart: same capsule link"
docker restart "$NAME" >/dev/null || fail "docker restart"
if ! wait_url "$BASE/healthz" 160; then docker logs "$NAME" 2>&1 | tail -n 30 >&2; fail "GET /healthz unavailable after restart"; fi
LOG2="$(docker logs "$NAME" 2>&1)"
COUNT="$(printf '%s\n' "$LOG2" | grep -Fc "Capsule ready: $LINK1" || true)"
[ "${COUNT:-0}" -ge 2 ] || { printf '%s\n' "$LOG2" | tail -n 20 >&2; fail "the capsule link changed after restart (expected 2 occurrences of $LINK1, saw $COUNT)"; }
ok "after restart: same capsule link ($COUNT occurrences of \"Capsule ready: $LINK1\")"

docker rm -f "$NAME" >/dev/null 2>&1 || true

printf '\n============================================================\n'
printf 'DOCKER SMOKE TEST: SUCCESS — image %s (%s), collection + /healthz + logs + restart compliant.\n' "$IMAGE" "$SIZE_HUMAN"
printf '============================================================\n'
