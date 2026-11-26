# syntax=docker/dockerfile:1
ARG BUN_VERSION=1.4.4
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

FROM node:24.22.3-bookworm-slim AS media-filesystem
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev linux-libc-dev \
    && rm -rf /var/lib/apt/lists/*
COPY src/native/media-fs.c /build/media-fs.c
RUN cc -std=gnu11 -O2 -Wall -Wextra -Werror -fstack-protector-strong -D_FORTIFY_SOURCE=2 \
    /build/media-fs.c -o /build/lantern-media-fs \
    && /build/lantern-media-fs --version

FROM node:24.22.3-bookworm-slim AS runtime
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
    && mkdir -p /data/db /data/recordings /data/recording-edit-work /data/cache/vod /data/cache/live /data/tmp /media /downloads \
    && chown -R node:node /data /media /downloads \
    && chmod 700 /data /data/db /data/recordings /data/recording-edit-work /data/cache /data/cache/vod /data/cache/live /data/tmp
WORKDIR /app
COPY --from=media-filesystem --chmod=755 /build/lantern-media-fs /usr/local/libexec/lantern-media-fs
COPY --from=dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chown=node:node scripts/serve.mjs scripts/operations.mts ./scripts/
COPY --chown=node:node src/server/operations.ts src/server/recording-media.ts src/server/recording-archive-lock.ts src/server/recording-orphan-inventory.ts ./src/server/
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4317 TMPDIR=/data/tmp \
    LANTERN_DEMO=false LANTERN_ALLOW_SIGNUP=false LANTERN_DB=/data/db/lantern.sqlite \
    LANTERN_RECORDINGS_ROOT=/data/recordings \
    LANTERN_RECORDING_EDITS_ROOT=/data/recording-edit-work \
    LANTERN_PLAYBACK_CACHE_ROOT=/data/cache/vod LANTERN_IPTV_CACHE_ROOT=/data/cache/live
USER node
EXPOSE 4317
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:4317/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["tini", "--"]
CMD ["node", "scripts/serve.mjs"]
