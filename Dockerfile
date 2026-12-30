# syntax=docker/dockerfile:1
#
# Temporal Capsule — single image (collection + archive)
#   ghcr.io/luxifer/temporal-capsule:latest   (linux/amd64)
#
# Build:
#   docker build -t temporal-capsule:test .
#   docker buildx build --platform linux/amd64 -t ghcr.io/luxifer/temporal-capsule:latest --push .
#
# Stage 1 (front)   : Vite build (web/dist: index.html, archive.html, assets, sw.js, manifest…)
# Stage 2 (back)    : static Go binary, web/dist embedded via go:embed
# Stage 3 (runtime) : Alpine + ffmpeg + ca-certificates + tzdata, binary only

ARG NODE_IMAGE=node:24-alpine
ARG GO_IMAGE=golang:1.27-alpine
ARG RUNTIME_IMAGE=alpine:3.23

# ---------------------------------------------------------------------------
# 1. Front — build the embedded dist
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS front
WORKDIR /src/web

# Dependencies first (layer cache). package-lock.json is present in web/.
COPY web/package*.json ./
RUN if [ -f package-lock.json ]; then \
      npm ci --no-audit --no-fund; \
    else \
      npm install --no-audit --no-fund; \
    fi

# Frontend sources (web/node_modules and web/dist are excluded by .dockerignore)
COPY web/ ./
RUN npm run build \
    && test -f dist/index.html \
    && test -f dist/archive.html

# ---------------------------------------------------------------------------
# 2. Back — static build with the frontend dist embedded
# ---------------------------------------------------------------------------
FROM ${GO_IMAGE} AS back
WORKDIR /src

# Go dependencies first (layer cache). go.su[m] tolerates a missing go.sum.
COPY go.mod go.su[m] ./
RUN go mod download

# Backend code (root + internal/**), then the freshly built dist.
# .dockerignore excludes web/dist from the context: only the front stage dist arrives here.
COPY . .
COPY --from=front /src/web/dist ./web/dist

# Static linux/amd64 binary (CGO disabled), without debug symbols or local paths.
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
    go build -trimpath -ldflags="-s -w" -o /out/capsule . \
    && test -x /out/capsule

# ---------------------------------------------------------------------------
# 3. Runtime — slim final image
# ---------------------------------------------------------------------------
FROM ${RUNTIME_IMAGE} AS runtime

# ffmpeg: audio conversion (MP3), JPEG re-encoding/resizing (max 2048 px) of photos and photo
#   normalisation when sealing. ffmpeg alone is NOT used to decode HEIC/HEIF: it only decodes the
#   first tile of tiled iPhone HEICs (white/corrupted image).
# libheif-tools: heif-dec (libheif) decodes HEIC/HEIF, including tiled iPhone grid images, before
#   ffmpeg resizes/re-encodes them to JPEG; heif-info is used for diagnostics.
# ca-certificates: possible HTTPS calls. tzdata: IANA timezones (Europe/Paris, America/Mexico_City…).
# wget (busybox) is already present in Alpine for the HEALTHCHECK.
RUN apk add --no-cache ffmpeg libheif-tools ca-certificates tzdata \
    && mkdir -p /data /archive

COPY --from=back /out/capsule /usr/local/bin/capsule

# The image runs as root (UID 0) inside the container:
#   - direct writes into /data mounted from the host (TrueNAS SCALE bind mount without chown/ACL);
#   - no privileged port (8090), no capability needed other than writing into /data;
#   - the container stays isolated (see docker-compose.*.yml: no-new-privileges, cap_drop, read_only in archive mode).
# For a host volume owned by another UID, add `user: "<uid>:<gid>"` to the compose service
# after giving that UID to the dataset (see README, TrueNAS section).

ENV DATA_DIR=/data \
    PORT=8090

WORKDIR /app
VOLUME ["/data"]
EXPOSE 8090

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD wget -q -O /dev/null "http://127.0.0.1:${PORT:-8090}/healthz" || exit 1

# Without arguments: collection mode (PocketBase + API + embedded frontend).
# Archive: `docker run … image serve-archive /archive/capsule-december-2027.zip`
ENTRYPOINT ["/usr/local/bin/capsule"]
