# syntax=docker/dockerfile:1
ARG BUN_VERSION=1.4.4
ARG LANTERN_IMAGE_VARIANT=runtime
FROM oven/bun:${BUN_VERSION} AS bun
FROM node:24.22.3-bookworm-slim AS toolchain
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app

FROM toolchain AS dependencies
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM toolchain AS build
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build

FROM toolchain AS static-build
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build:static

FROM golang:1.26.6-trixie AS go-build
ENV CGO_ENABLED=0 GOTOOLCHAIN=local
WORKDIR /build
COPY go.mod go.sum ./
RUN go mod download
COPY cmd/lanternd ./cmd/lanternd
COPY internal ./internal
COPY scripts/lantern-deploy-check ./scripts/lantern-deploy-check
RUN go build -mod=readonly -trimpath -buildvcs=false -ldflags='-buildid=' \
    -o /out/ ./cmd/lanternd ./scripts/lantern-deploy-check

FROM node:24.22.3-bookworm-slim AS media-filesystem
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev linux-libc-dev \
    && rm -rf /var/lib/apt/lists/*
COPY src/native/media-fs.c /build/media-fs.c
RUN cc -std=gnu11 -O2 -Wall -Wextra -Werror -fstack-protector-strong -D_FORTIFY_SOURCE=2 \
    /build/media-fs.c -o /build/lantern-media-fs \
    && /build/lantern-media-fs --version

FROM node:24.22.3-trixie-slim AS runtime-base
# Opt-in VAAPI userspace drivers (docs/hardware-encoding.md). Empty by default, so the
# default image keeps exactly the software package set. LANTERN_VAAPI_NONFREE=true also
# enables Debian's non-free component, needed by intel-media-va-driver-non-free.
ARG LANTERN_VAAPI_PACKAGES=""
ARG LANTERN_VAAPI_NONFREE=false
RUN if [ "$LANTERN_VAAPI_NONFREE" = true ]; then \
      sed -i 's/^Components: main$/Components: main non-free/' /etc/apt/sources.list.d/debian.sources \
      && grep -q '^Components: main non-free$' /etc/apt/sources.list.d/debian.sources; \
    fi \
    && apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates tini util-linux $LANTERN_VAAPI_PACKAGES \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data/db /data/recordings /data/recording-edit-work /data/cache/vod /data/cache/vod-lanternd /data/cache/live /data/tmp /media /downloads \
    && chown -R node:node /data /media /downloads \
    && chmod 700 /data /data/db /data/recordings /data/recording-edit-work /data/cache /data/cache/vod /data/cache/vod-lanternd /data/cache/live /data/tmp

FROM runtime-base AS runtime
WORKDIR /app
COPY --from=go-build --chmod=755 /out/ /usr/local/bin/
COPY --from=media-filesystem --chmod=755 /build/lantern-media-fs /usr/local/libexec/lantern-media-fs
COPY --from=dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chown=node:node scripts/container-entrypoint.mjs scripts/serve.mjs scripts/operations.mts ./scripts/
COPY --chown=node:node src/server/operations.ts src/server/recording-media.ts src/server/recording-archive-lock.ts src/server/recording-orphan-inventory.ts ./src/server/
ENV NODE_ENV=production HOST=127.0.0.1 PORT=4318 TMPDIR=/data/tmp \
    LANTERN_LISTEN=0.0.0.0:4317 LANTERN_UPSTREAM=http://127.0.0.1:4318 LANTERN_NATIVE_ROUTES=none \
    LANTERN_DEMO=false LANTERN_ALLOW_SIGNUP=false LANTERN_DB=/data/db/lantern.sqlite \
    LANTERN_RECORDINGS_ROOT=/data/recordings \
    LANTERN_RECORDING_EDITS_ROOT=/data/recording-edit-work \
    LANTERN_PLAYBACK_CACHE_ROOT=/data/cache/vod LANTERN_IPTV_CACHE_ROOT=/data/cache/live \
    LANTERN_NATIVE_PLAYBACK_CACHE_ROOT=/data/cache/vod-lanternd LANTERN_NOTIFICATION_DELIVERY_OWNER=node
USER node
EXPOSE 4317
HEALTHCHECK --interval=30s --timeout=5s --start-period=70s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:4317/lanternd/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["tini", "--"]
CMD ["node", "scripts/container-entrypoint.mjs"]

FROM runtime-base AS standalone-filesystem
RUN sed -i 's/^Components: main$/Components: main non-free/' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends mesa-va-drivers intel-media-va-driver-non-free \
    && rm -rf /var/lib/apt/lists/* /usr/local /opt \
    && ! command -v node && ! command -v nodejs && ! command -v npm && ! command -v bun

FROM scratch AS standalone
COPY --from=standalone-filesystem / /
WORKDIR /app
COPY --from=go-build --chmod=755 /out/lanternd /usr/local/bin/lanternd
COPY --from=media-filesystem --chmod=755 /build/lantern-media-fs /usr/local/libexec/lantern-media-fs
COPY --from=static-build --chown=1000:1000 /app/dist/static/client ./client
ENV PATH=/usr/local/bin:/usr/bin:/bin TMPDIR=/data/tmp \
    LANTERN_LISTEN=0.0.0.0:4317 LANTERN_UPSTREAM=none LANTERN_NATIVE_ROUTES=all \
    LANTERN_SCHEMA_OWNER=lanternd LANTERN_STATIC_CLIENT_DIR=/app/client \
    LANTERN_DEMO=false LANTERN_ALLOW_SIGNUP=false LANTERN_DB=/data/db/lantern.sqlite \
    LANTERN_RECORDINGS_ROOT=/data/recordings LANTERN_RECORDING_EDITS_ROOT=/data/recording-edit-work \
    LANTERN_PLAYBACK_CACHE_ROOT=/data/cache/vod LANTERN_IPTV_CACHE_ROOT=/data/cache/live \
    LANTERN_NATIVE_PLAYBACK_CACHE_ROOT=/data/cache/vod-lanternd LANTERN_NOTIFICATION_DELIVERY_OWNER=lanternd
USER 1000:1000
EXPOSE 4317
HEALTHCHECK --interval=30s --timeout=5s --start-period=70s --retries=3 \
    CMD ["/bin/bash", "-ec", "port=${LANTERN_LISTEN##*:}; exec 3<>/dev/tcp/127.0.0.1/$port; printf 'GET /lanternd/health HTTP/1.1\r\nHost: 127.0.0.1:%s\r\nConnection: close\r\n\r\n' \"$port\" >&3; read -r status <&3; [[ $status == 'HTTP/1.1 200 '* ]]"]
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/local/bin/lanternd"]

FROM standalone AS standalone-android
ARG LANTERN_RELEASE_REVISION
LABEL org.opencontainers.image.revision=$LANTERN_RELEASE_REVISION
COPY --from=lantern-android-release --chmod=a=rX /release.json /lantern.apk /app/android-release/
ENV LANTERN_NATIVE_ROUTES=standalone LANTERN_ANDROID_RELEASE_DIR=/app/android-release

FROM ${LANTERN_IMAGE_VARIANT} AS lantern
