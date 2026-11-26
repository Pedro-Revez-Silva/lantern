# Container deployment and recovery

The repository includes a multi-stage Docker image and Compose definition. Building the image or validating Compose does not start a service. No home server, firewall, certificate, tunnel or external provider is configured by these files.

The build uses the [official Node image](https://github.com/nodejs/docker-node) and the [official Bun binary image](https://bun.com/docs/guides/ecosystem/docker). The lockfile is frozen. Node 24 runs the application; Bun is a build dependency. FFmpeg/FFprobe and CA certificates are installed in the runtime image. The application runs as the unprivileged `node` user under Tini. Container sources exclude local databases, media, credentials and Samsung signing material.

## Start deliberately

```sh
docker compose --env-file deploy/container.env.example config --quiet
docker compose --env-file deploy/container.env.example build
docker compose --env-file deploy/container.env.example up -d
```

The published port is **loopback only** by default: `127.0.0.1:4317`. A private TLS reverse proxy or deliberate network route is needed for other devices. Set `LANTERN_SECURE_COOKIES=true` in the private runtime environment for an HTTPS deployment; confirm proxy/origin behavior with the actual deployment before admitting users. No open public port is created by the Compose definition.

Demo accounts and signup are disabled. On a fresh, locally accessible instance, enable signup temporarily with the Compose substitution `LANTERN_ALLOW_SIGNUP=true`, create the first native administrator through the UI, then recreate the service with signup disabled. Keep that bootstrap interval limited to the deliberately reachable local instance.

All writable state lives in the `lantern-data` volume at `/data`: database, recording archive, derived caches and disk-backed scratch. The root filesystem is read-only and Linux capabilities are dropped. One server writer uses each database/archive. Container limits are starting bounds, not an encoding-capacity guarantee; assess simultaneous live encoders and recording loads on the actual host.

Media and download payloads are **not** mounted by default. Add deliberate read-only bind mounts in a private Compose override, for example `/your/media:/media:ro` and `/your/downloads:/downloads:ro`, and configure the corresponding Lantern roots in the private runtime environment. Verify those mounts before scanning. Native import keeps payload locations and downloader seeding policy intact. Device/server access to physical media remains governed by the configured Lantern roots.

## Runtime configuration

`LANTERN_RUNTIME_ENV_FILE` may point to an operator-owned private environment file. It is read at container creation, excluded from the build context and never copied into the image. Supply only service variables the instance needs, such as metadata/IPTV/downloader connections and media roots. Do not put credentials into build arguments, image labels, committed files or Compose command lines. Compose's `LANTERN_ALLOW_SIGNUP` substitution controls that switch even when the runtime file contains another value. Opt-in VAAPI encoding uses the separate `compose.vaapi.yaml` override; the default image and Compose file stay software-only ([hardware encoding](hardware-encoding.md)).

`docker compose ps` reports container health. `/api/health` checks process/service initialization; the native administrator's **Server status** panel adds database/queue/storage diagnostics. Use the operator status command for verified backup freshness and recording damage checks.

## Back up and restore

Optional [subtitle check evidence](subtitle-evidence.md) needs an explicitly mounted existing Subtitler state directory and `LANTERN_SUBTITLER_CATALOGUE` in the private runtime environment. Mount the directory read-only, including its live SQLite WAL/SHM files, alongside the existing read-only media roots. `LANTERN_SUBTITLER_PATH_MAP` maps exact owner/local prefixes when their namespaces differ. No state directory is mounted or created by default. Different device/inode identities, including mergerfs backing-branch fingerprints, fail closed; a path mapping does not override physical identity. Lantern does not run the owner or generate/replace captions.

Run the operator CLI with paths inside the container or another matching Node 24+ environment:

```sh
docker compose exec lantern node --experimental-strip-types scripts/operations.mts status --database /data/db/lantern.sqlite --recordings /data/recordings
```

For backup destinations, explicitly mount a private backup directory outside `/data`; do not use the read-only application directory. Follow [the backup and restore contract](operations.md). Preserve the old image and data volume during upgrades. Restore into a new isolated destination, then configure a stopped instance to use it. Restored device grants, automation, active captures and recording rules stay disabled until explicitly enabled. Unfinished trims are cancelled; completed trimmed copies and their independent progress survive. Source media, payloads and external service secrets require their separate existing backups/configuration.

Do not remove the data volume as routine upgrade/rollback cleanup. Check representative sign-in, library access, resume, requests, recordings and service connectivity before enabling background acquisition. Cross-host recovery, host-specific TLS/storage ownership and real network/device acceptance remain operational checks.

`LANTERN_IPTV_VIDEO_MODE` selects `adaptive` (default) or `copy` for raw TS channels. Pass it through the private runtime environment; invalid values visibly reject raw playback. Copy mode preserves compatible source H.264/AAC-LC packets and has no lower quality rung; MP2/AC-3, interlaced, HDR or other incompatible sources require explicit adaptive mode. Changing modes invalidates source bindings and needs DVR rule/source review. See [copy limits and cache needs](tv-remux.md).

[Recording trims](dvr-edits.md) use private disk-backed reconstruction space. The image and Compose set `LANTERN_RECORDING_EDITS_ROOT=/data/recording-edit-work`, separate from the retained archive and caches on the same data volume. Native runs default to `.data/recording-edit-work`; override it with a dedicated disk-backed directory. `LANTERN_RECORDING_EDITS_SOURCE_MB` defaults to 8192 per trim. Work directories are bound to the recording archive’s ownership identity; foreign or symlinked markers never authorize cleanup. Scratch is disposable and excluded from backups; completed copies are ordinary retained recordings included in the archive inventory.

`LANTERN_DOWNLOADER` explicitly selects qBittorrent (the default) or Transmission. For Transmission configure its RPC URL and optional username/password through runtime-only injection; [the adapter contract](transmission.md) documents supported RPC versions and torrent identities. Jobs remain bound to their original backend and endpoint. A configuration change freezes them until that configuration is restored; Lantern never switches downloader automatically or changes seeding rules.

## Provider channel budgets

Optional `LANTERN_IPTV_TUNER_GROUPS` is strict JSON describing 1–16 provider groups with `id`, `name`, exact original `origins` and integer `tuners` budgets. See [the complete contract and example](tuner-groups.md). Keep it in runtime configuration; it grants no network origin access. Live TV and DVR share group budgets as well as `LANTERN_IPTV_TUNERS`; unmatched sources use the global limit only. Origins and raw configuration are excluded from client status/errors. Changes take effect on restart. Numeric budget changes preserve recording source bindings; assignment changes require review. Logical channel slots do not cap HLS HTTP/TCP connections.
