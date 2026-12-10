# Container deployment and recovery

## Quick start

You need Docker with Compose. From a clone of the repository:

```sh
cp .env.example .env
docker compose up -d --build --wait
docker compose exec lantern lanternd create-admin --username your-name
```

`--wait` returns once Lantern is healthy, which means that its database exists. `create-admin` prompts for a password and creates the first administrator. It refuses to run once a household exists, so sign-up can stay off. Open <http://localhost:4317> and sign in.

Lantern listens on loopback only until you change `LANTERN_HOST_BIND`. Do not publish it directly to the Internet: put it behind [an HTTPS reverse proxy](#https-reverse-proxy) or a VPN. See the [security policy](../SECURITY.md).

### Configuration files

| File                                                              | Purpose                                                                                                                                         |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| [`.env.example`](../.env.example)                                 | Copy to `.env`. Compose settings: address, port, media folder, public URL, trusted proxies.                                                     |
| [`deploy/runtime.env.example`](../deploy/runtime.env.example)     | Copy to `deploy/runtime.env`. Everything else: TMDB, live TV, requests, single sign-on, notifications. Holds credentials and is ignored by Git. |
| [`compose.media.yaml`](../compose.media.yaml)                     | Mounts one media folder read-only at `/media`.                                                                                                  |
| [`compose.vaapi.yaml`](../compose.vaapi.yaml)                     | Passes one GPU render node through for [hardware encoding](hardware-encoding.md).                                                               |
| [`deploy/container.env.example`](../deploy/container.env.example) | Every Compose substitution, for a staged or multi-host deployment.                                                                              |

Compose's own settings win over `deploy/runtime.env`. Run `docker compose up -d` again after changing either file.

### Add your media

Uncomment both media lines in `.env` and start Lantern again:

```dotenv
COMPOSE_FILE=compose.yaml:compose.media.yaml
LANTERN_MEDIA_PATH=/srv/media
```

The container runs as uid 1000, which needs read access to the folder. Then choose **Library and settings → Scan library**. For several folders, see [media libraries](libraries.md).

### HTTPS reverse proxy

Lantern serves plain HTTP and never terminates TLS. Behind a proxy that does, set both of these in `.env`, or every sign-in is refused with "Cross-origin requests are not allowed."

```dotenv
LANTERN_PUBLIC_URL=https://lantern.example.com
LANTERN_TRUSTED_PROXIES=172.18.0.1/32
```

- `LANTERN_PUBLIC_URL` is the address people open, with no path.
- `LANTERN_TRUSTED_PROXIES` is the proxy's address as the container sees it, in CIDR form. For a proxy on the same host, that is the Docker bridge gateway:

  ```sh
  docker network inspect lantern_default --format '{{(index .IPAM.Config 0).Gateway}}'
  ```

A complete Caddyfile for that host:

```caddyfile
lantern.example.com {
	request_body {
		max_size 8MB
	}
	reverse_proxy 127.0.0.1:4317
}
```

Caddy obtains the certificate, keeps the `Host` header, and sets `X-Forwarded-Proto` itself. Any other proxy must do the same, and must not pass on forwarding headers sent by clients. Session cookies are then marked `Secure` automatically. Check that a sign-in succeeds and its cookie is `Secure` before telling anyone the address.

Anyone who can reach the proxy can reach the sign-in page. Add request-rate limits there, because Lantern does not yet limit attempts by client address.

## What the image runs

Lantern supports FFmpeg and ffprobe from 7.1 through 9.1. Use both tools from the same package and put them on `PATH` when running outside the container.

The image builds lanternd with Go 1.26.12 and the web application with Bun and Node 24.22.3. Tini runs as PID 1. The supervisor starts Node on container loopback at `127.0.0.1:4318` and waits for `/api/health` before starting lanternd on `0.0.0.0:4317`. Both processes run as `node` with one environment and one set of mounts. Either process exiting unexpectedly makes the container exit with an error so Compose can restart both.

Node owns the SQLite schema. Both processes use `/data/db/lantern.sqlite` and the same recording archive. Node uses `/data/cache/vod` for VOD and `/data/cache/live` for live TV. Native VOD uses `/data/cache/vod-lanternd` on the same volume. Keep the three directories separate and allow disk space for both playback caches during the port. Go uses durable SQLite commits by default. Only designated transient playback and grant state can lose its most recent updates after a power loss.

## Deployment profiles

The profiles below suit a private network, a public relay and a staged move to the Go server. Choose one and save its environment block to `/srv/lantern/container.env`. Compose supplies the defaults in [the example environment](../deploy/container.env.example) for omitted values. The optional private runtime file supplies application settings such as `LANTERN_MEDIA_ROOT`, credentials and `LANTERN_SECURE_COOKIES`. Keep it outside the build context, or copy [its template](../deploy/runtime.env.example) to the ignored `deploy/runtime.env` path. Set the front-door options in the Compose environment file. Compose's explicit service settings take precedence over the private runtime file.

The `lantern-data` volume holds the database, recordings, caches and disk-backed scratch. The root filesystem is read-only and Linux capabilities are dropped. Run one container per database and archive. One container already includes both processes.

The base configuration has no media mounts. For one folder mounted read-only at `/media`, set `LANTERN_MEDIA_PATH` and add [`compose.media.yaml`](../compose.media.yaml), as [the root `.env.example`](../.env.example) shows. For an existing library, preserve its in-container paths. For a new library, put `LANTERN_MEDIA_ROOT=/media` and, if applicable, `LANTERN_DOWNLOAD_ROOT=/downloads` in the private runtime file. The override below maps existing directories read-only. Give the `node` user read access and adjust the mount modes only for workflows that require writes.

```yaml
services:
  lantern:
    volumes:
      - type: bind
        source: /srv/media
        target: /media
        read_only: true
        bind:
          create_host_path: false
      - type: bind
        source: /srv/downloads
        target: /downloads
        read_only: true
        bind:
          create_host_path: false
```

When using the override, append `-f compose.yaml -f /srv/lantern/compose.media.yaml` after `docker compose` in the commands below. Preserve any existing additional mounts and project name when upgrading. Opt-in VAAPI remains available in [the hardware encoding override](hardware-encoding.md).

For a new household, use the conservative loopback profile first. Once it is healthy, create the first administrator with `docker compose exec lantern lanternd create-admin --username <name>`, which prompts for a password. Sign-up can stay disabled. The startup commands for each profile are:

```sh
docker compose --env-file /srv/lantern/container.env config --quiet
docker compose --env-file /srv/lantern/container.env build
docker compose --env-file /srv/lantern/container.env up -d --no-build --wait
```

On Snap Docker, the AppArmor profile can reject container startup when Compose sets `no-new-privileges`. If you encounter this error, use a Docker installation with a compatible AppArmor profile or omit the option from a local Compose copy for that host.

### Tailnet only

Replace `100.64.0.10` with the server's Tailscale IPv4 address. Bind Docker's published port to that address and grant tailnet access to the household devices on TCP 4317. Keep router port forwarding and Tailscale Funnel disabled. Open `http://100.64.0.10:4317` on a tailnet device. For this HTTP profile, leave `LANTERN_SECURE_COOKIES` unset in the runtime file.

```dotenv
LANTERN_IMAGE=lantern:local
LANTERN_HOST_BIND=100.64.0.10
LANTERN_HOST_PORT=4317
LANTERN_PUBLIC_URL=http://100.64.0.10:4317
LANTERN_TRUSTED_PROXIES=
LANTERN_NATIVE_ROUTES=none
LANTERN_ALLOW_SIGNUP=false
LANTERN_RUNTIME_ENV_FILE=/srv/lantern/runtime.env
```

For private HTTPS, use the host's full MagicDNS name and enable HTTPS certificates in the tailnet. Start from the configuration below. Run Caddy on the home host with access to the local Tailscale daemon and permission to obtain its HTTPS certificates. Replace `172.20.0.1` with the Docker bridge gateway address that lanternd sees when local Caddy dials the published loopback port. `docker network inspect <project>_default` lists the bridge gateway. Restrict access to that local listener and ensure other containers cannot reach it through the trusted gateway. In the private runtime file set `LANTERN_SECURE_COOKIES=true`.

```dotenv
LANTERN_IMAGE=lantern:local
LANTERN_HOST_BIND=127.0.0.1
LANTERN_HOST_PORT=4317
LANTERN_PUBLIC_URL=https://lantern.example-tailnet.ts.net
LANTERN_TRUSTED_PROXIES=172.20.0.1/32
LANTERN_NATIVE_ROUTES=none
LANTERN_ALLOW_SIGNUP=false
LANTERN_RUNTIME_ENV_FILE=/srv/lantern/runtime.env
```

```sh
LANTERN_EDGE_SITE=lantern.example-tailnet.ts.net \
LANTERN_EDGE_BIND=100.64.0.10 \
LANTERN_EDGE_UPSTREAM=127.0.0.1:4317 \
caddy run --config deploy/Caddyfile.relay.example --adapter caddyfile
```

Caddy obtains a Tailscale-issued certificate for the `.ts.net` name and listens on the tailnet IP. Grant the household devices TCP 443 and use the HTTPS URL. To start Caddy as a service, configure the same environment and grant its service user certificate access through tailscaled's `TS_PERMIT_CERT_UID` setting.

### Public HTTPS through a tailnet relay

Use a public VPS running Caddy and Tailscale. Replace `lantern.example.org` with the public DNS name, `100.64.0.10` with the server's tailnet IP, and `100.64.0.20` with the VPS's tailnet IP. On the tailnet, allow only the VPS to connect to the home listener on TCP 4317. Keep that listener bound to the home tailnet address and do not forward it on the router. Use Docker bridge publishing that preserves the remote source IP. If lanternd sees a NAT or proxy address in place of the VPS, fix the network path before exposing the service.

On the home host, set `LANTERN_SECURE_COOKIES=true` in the private runtime file and use this Compose environment:

```dotenv
LANTERN_IMAGE=lantern:local
LANTERN_HOST_BIND=100.64.0.10
LANTERN_HOST_PORT=4317
LANTERN_PUBLIC_URL=https://lantern.example.org
LANTERN_TRUSTED_PROXIES=100.64.0.20/32
LANTERN_NATIVE_ROUTES=none
LANTERN_ALLOW_SIGNUP=false
LANTERN_RUNTIME_ENV_FILE=/srv/lantern/runtime.env
```

Point public DNS to the VPS and permit TCP 443 and ACME validation on the VPS. Copy [the relay Caddyfile](../deploy/Caddyfile.relay.example) to `/etc/caddy/Caddyfile` on the VPS and supply these values in the Caddy service environment. For a foreground run:

```sh
LANTERN_EDGE_SITE=lantern.example.org \
LANTERN_EDGE_UPSTREAM=100.64.0.10:4317 \
caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
```

The template listens on IPv4 by default. Configure the matching IPv6 bind before publishing an AAAA record. It serves the configured TLS name, sets forwarding headers, caps request bodies at 8 MB and streams responses. Use the HTTPS URL directly. The built-in front door limits connections and concurrent requests. Add request-rate limits and idle-connection controls at the public edge before admitting outside traffic. Verify an HTTPS sign-in returns a `Secure` session cookie and a same-origin write succeeds. Confirm that only the relay can reach the home listener and that the Node port is unpublished.

To opt in to Go account setup links and OpenID Connect, use `LANTERN_NATIVE_ROUTES=all,account-setup,oidc`. Give lanternd and Node the same OIDC settings and use the origin of `LANTERN_PUBLIC_URL` for `LANTERN_OIDC_REDIRECT_URI`. With `oidc` selected and configured, Node initializes the OIDC tables at startup and lanternd handles single sign-on and the shared household-management rate limit. Verify the provider callback and secure session cookie through the HTTPS relay. The first sign-in with legacy Jellyfin credentials remains on Node when `JELLYFIN_URL` is configured.

### Conservative loopback or staged route rollout

This configuration publishes only to the home host. It also supplies the route baseline for both network profiles above. Leave `LANTERN_SECURE_COOKIES` unset for loopback HTTP.

```dotenv
LANTERN_IMAGE=lantern:local
LANTERN_HOST_BIND=127.0.0.1
LANTERN_HOST_PORT=4317
LANTERN_PUBLIC_URL=
LANTERN_TRUSTED_PROXIES=
LANTERN_NATIVE_ROUTES=none
LANTERN_ALLOW_SIGNUP=false
LANTERN_RUNTIME_ENV_FILE=/srv/lantern/runtime.env
```

`none` sends application routes to Node through lanternd. To roll out one group, set `LANTERN_NATIVE_ROUTES=preferences`, then add more by name, for example `preferences,catalogue`. To hand back `catalogue`, remove it from the list. `all` enables every ready group. To hand back a group after using `all`, switch to an explicit list of the groups you want to keep. Explicitly naming an unfinished group opts into its incomplete implementation. Keep `LANTERN_NOTIFICATION_DELIVERY_OWNER=node` unless opting into `notification-delivery` and its Go worker together. Restore owner `node` before or at the same time as handing that group back.

```sh
docker compose --env-file /srv/lantern/container.env up -d --no-build --force-recreate
```

For Jellyfin apps, set `LANTERN_JELLYFIN_COMPAT=on` in the private runtime file and recreate the service. Give the app Lantern's base URL with `/jellyfin` appended. Preserve any existing compatibility server IDs and signing state on upgrade. The compatibility API stays on Node for this release. Its server info can report internal HTTP address and port values behind TLS, so configure clients with the public HTTPS address explicitly.

### Pre-deployment and first-run checks

Make a standalone SQLite copy with [the backup command](operations.md) and make it readable by the container's `node` user. Build the new image, then run this command using the intended environment and filesystem mounts:

```sh
docker compose --env-file /srv/lantern/container.env run --rm --no-deps \
  --volume /srv/lantern/backup/lantern.sqlite:/check/lantern.sqlite:ro \
  lantern lantern-deploy-check /check/lantern.sqlite
```

The checker reads the backup without creating or writing sidecars. It reports relative catalogue and subtitle paths that become unavailable, cache path problems, SSO and Jellyfin sign-in handback, and settings that lanternd would reject. A nonzero exit needs investigation. The checker does not start a listener or verify runtime access to external services.

- `docker compose ps` should show `healthy`. `/lanternd/health` reports HTTP 200 only while Node answers its own health check successfully.
- `docker compose logs lantern` should show Node starting before `lanternd listening`. With `none`, look for `native routes are off`. Otherwise, look for `native routes` with `groups`, `waiting` and `available`. Waiting groups proxy until Node creates the required state. Separate lines explain withheld groups, such as sign-in with SSO configured or notification delivery owned by Node, and unfinished groups excluded from `all`.
- From an allowed client, sign in, open a catalogue page, play media and make a small write. Check the URL, HTTPS cookie and Jellyfin app separately if applicable. The administrator's **Server status** panel shows database, queue and storage diagnostics.

### Upgrade from the Node-only image and roll back

Before replacing the container, save the old Compose files and environment and tag the running image. Back up SQLite and the recording archive. For a deployment using the base Compose file:

```sh
docker image tag "$(docker inspect -f '{{.Image}}' "$(docker compose --env-file /srv/lantern/container.env ps -q lantern)")" lantern:node-only-backup
cp compose.yaml compose.node-only.yaml
cp /srv/lantern/container.env /srv/lantern/node-only.env
```

Use the same Compose project, `lantern-data` volume, media mounts, database path and private runtime settings. Remove any custom `HOST` and `PORT` overrides. The new Compose fixes Node on loopback and keeps the original container port for lanternd. Preserve the existing host port if consumers depend on it. Start with `LANTERN_NATIVE_ROUTES=none` and `LANTERN_NOTIFICATION_DELIVERY_OWNER=node`. Current images keep the schema with Node. Before upgrading from an older release, check whether Node-side migrations in the target release allow image-only rollback.

To roll back, stop the new service before using the saved Compose files and image. If the previous deployment used overrides or different runtime settings, restore those too and return the proxy to its previous configuration. If the old image cannot read the upgraded schema, restore the verified pre-upgrade backup into a separate volume and use that volume. A backup restore omits writes made since the backup.

```sh
docker compose --env-file /srv/lantern/container.env stop lantern
LANTERN_IMAGE=lantern:node-only-backup \
  docker compose --env-file /srv/lantern/node-only.env -f compose.node-only.yaml up -d --no-build --force-recreate lantern
```

### Standalone evaluation image

Build with `docker build --build-arg LANTERN_IMAGE_VARIANT=standalone -t lantern:standalone .`.
Run the image with a separate volume for `/data` and reach it through the published port. It serves
the web client and native routes on container port 4317. The image uses the numeric UID and GID
1000 for the database and mounted media.

The opt-in image runs Lantern without Node. It is newer and less used than the default image. It
defaults to `LANTERN_SCHEMA_OWNER=lanternd`, `LANTERN_UPSTREAM=none`, and
`LANTERN_STATIC_CLIENT_DIR=/app/client`. The existing Compose service uses the two-process
image and supplies a Node upstream. For a direct run outside the image, build the web client with
`bun run build:static` and set `LANTERN_STATIC_CLIENT_DIR` to `dist/static/client`.

Go creates the complete non-demo schema on a fresh database. For a cutover, keep a verified
pre-upgrade backup, stop all services using the SQLite file, then start the Go owner with the
same database path. Go adds missing feature schema and applies supported legacy migrations on
startup. It keeps existing feature data and identifiers. The schema ownership lock is stored
beside the SQLite file.

**Upgrading a standalone server that uses VAAPI.** The standalone image no longer includes a VAAPI
driver by default. If the server sets `LANTERN_VOD_ENCODER=vaapi`, add these build arguments to every
rebuild. Without them, Lantern refuses Auto playback of whole-file SDR films and episodes:

```sh
docker build --build-arg LANTERN_IMAGE_VARIANT=standalone \
  --build-arg LANTERN_VAAPI_PACKAGES="mesa-va-drivers intel-media-va-driver-non-free" \
  --build-arg LANTERN_VAAPI_NONFREE=true -t lantern:standalone .
```

These are the Intel and AMD drivers that earlier standalone images contained. To install only the one
your GPU needs, see [hardware encoding](hardware-encoding.md#standalone-image). The Android release
builder takes `--vaapi-packages` and `--vaapi-nonfree`.

Set `LANTERN_NATIVE_ROUTES=standalone` to enable the full standalone profile. It selects
the Go route groups including API fallback and the native TV guide. It implies
`LANTERN_UPSTREAM=none` and Go ownership of the SQLite schema,
file records, notification delivery, background work, TV tuners and subtitle requests.
Keep `LANTERN_NATIVE_ROUTES=all` for the existing ready-groups selection.

For a standalone server that distributes the Android app, build the image and signed APK together
using [the Android release builder](android.md#build-a-signed-apk-with-the-standalone-image).
That image sets `LANTERN_NATIVE_ROUTES=standalone` and `LANTERN_ANDROID_RELEASE_DIR=/app/android-release`.
If the server uses VAAPI, build with the [driver flags](android.md#build-a-signed-apk-with-the-standalone-image).
Recreate the service with the new image to make the new release available to household members and
paired Android devices.

A standalone binary or ordinary standalone image can also serve a read-only release directory
produced by the same builder with `--apk-only`. Set `LANTERN_ANDROID_RELEASE_DIR` to the directory
as seen by lanternd, with `release.json` and `lantern.apk` readable by its service user. Restart
lanternd after switching that directory. If no valid bundle is configured, the server runs and the
web app hides the Android download offer.

Demo mode is off unless `LANTERN_DEMO` is exactly `true`. Demo mode adds the sample household and catalogue and
registers trailers and captions from `.data/demo-media` when present. Turning demo
mode off disables demo sign-in, channels, and access through the demo media root.
The stored data stays in place.

Run this profile with the standalone image or binary after stopping Node. Keep the database
and media mounts from the previous deployment. To record, supply a writable
`LANTERN_RECORDINGS_ROOT` for the native DVR. Configure the static client path when
running the binary directly.
Prowlarr search, download dispatch and import, Radarr and Sonarr hand-off and setup, and reviewed
quality and edition upgrades run in this profile. Existing upgrade policies and pending jobs
carry over from the Node database.
Permanent media protection, library and recording lifecycle, Jellyfin and Seerr migrations, and
viewing history import also run in this profile.
Lantern reports what is available to the client through bootstrap and server status.

Go can create a fresh non-demo database or adopt one already on the current boot schema. If
adoption reports an older layout, start the same release's Node deployment with
`LANTERN_SCHEMA_OWNER=node` to apply its upgrades. Stop that deployment before starting the Go
owner with the same volume. The schema ownership lock is stored beside the SQLite file.

To run the Go background worker, explicitly include `background-work` in
`LANTERN_NATIVE_ROUTES` and set `LANTERN_BACKGROUND_WORK_OWNER=lanternd` on both processes
when deploying with a Node upstream. For native downloading, also include
`acquisition,library-scanning,request-review` and set `LANTERN_FILE_RECORD_OWNER=lanternd`
on both processes. Include `metadata` when TMDB is configured.
Include `arr` on both processes to hand off Radarr and Sonarr management and pending work.
Include `acquisition-upgrades` on both processes to run reviewed upgrades in Go.
Library and IPTV scheduling require their corresponding native owners. Include `operator-status,job-event-export` to enable the overview and export.

## Back up and restore

Optional [subtitle check evidence](subtitle-evidence.md) needs an explicitly mounted existing Subtitler state directory and `LANTERN_SUBTITLER_CATALOGUE` in the private runtime environment. Mount the directory read-only, including its live SQLite WAL/SHM files, alongside the existing read-only media roots. `LANTERN_SUBTITLER_PATH_MAP` maps exact owner/local prefixes when their namespaces differ. No state directory is mounted or created by default. Different device/inode identities, including mergerfs backing-branch fingerprints, fail closed; a path mapping does not override physical identity. Lantern does not run the owner or generate/replace captions.

Run the operator commands in either container image. Use paths visible inside the container.

```sh
docker compose exec lantern lanternd ops status
docker compose exec lantern lanternd ops inspect --recordings /data/recordings
docker compose exec lantern lanternd ops backup --destination /backups/lantern-2026-01-31
docker compose exec lantern lanternd ops verify --source /backups/lantern-2026-01-31
docker compose exec lantern lanternd ops restore --source /backups/lantern-2026-01-31 --destination /backups/lantern-restored
docker compose exec lantern lanternd reset-password --username household-username
```

The commands use `LANTERN_DB` and `LANTERN_RECORDINGS_ROOT` from the environment or a local
`.env` file. The operations commands also accept `--database` and `--recordings`. Backups use the
same format as the Node operator CLI. For monitoring, add `--source BACKUP --max-age-hours 48`
to `ops status`. Status exits 2 when a completed check finds an unhealthy runtime and 1 on error.
Password recovery reads two matching lines from standard input, with echo disabled at a terminal.
It revokes the household's existing sign-ins and preserves its profiles and history.

For backup destinations, explicitly mount a private backup directory outside `/data`; do not use the read-only application directory. Follow [the backup and restore contract](operations.md). Preserve the old image and data volume during upgrades. Restore into a new isolated destination, then configure a stopped instance to use it. Restored device grants, automation, active captures and recording rules stay disabled until explicitly enabled. Unfinished trims are cancelled; completed trimmed copies and their independent progress survive. Source media, payloads and external service secrets require their separate existing backups/configuration.

Do not remove the data volume as routine upgrade/rollback cleanup. Check representative sign-in, library access, resume, requests, recordings and service connectivity before enabling background acquisition. Cross-host recovery, host-specific TLS/storage ownership and real network/device acceptance remain operational checks.

`LANTERN_IPTV_VIDEO_MODE` selects `adaptive` (default) or `copy` for raw TS channels. Pass it through the private runtime environment; invalid values visibly reject raw playback. Copy mode preserves compatible source H.264/AAC-LC packets and has no lower quality rung; MP2/AC-3, interlaced, HDR or other incompatible sources require explicit adaptive mode. Changing modes invalidates source bindings and needs DVR rule/source review. See [copy limits and cache needs](tv-remux.md).

[Recording trims](dvr-edits.md) use private disk-backed reconstruction space. The image and Compose set `LANTERN_RECORDING_EDITS_ROOT=/data/recording-edit-work`, separate from the retained archive and caches on the same data volume. Native runs default to `.data/recording-edit-work`; override it with a dedicated disk-backed directory. `LANTERN_RECORDING_EDITS_SOURCE_MB` defaults to 8192 per trim. Work directories are bound to the recording archive’s ownership identity; foreign or symlinked markers never authorize cleanup. Scratch is disposable and excluded from backups; completed copies are ordinary retained recordings included in the archive inventory.

`LANTERN_DOWNLOADER` explicitly selects qBittorrent (the default) or Transmission. For Transmission configure its RPC URL and optional username/password through runtime-only injection; [the adapter contract](transmission.md) documents supported RPC versions and torrent identities. Jobs remain bound to their original backend and endpoint. A configuration change freezes them until that configuration is restored; Lantern never switches downloader automatically or changes seeding rules.

## Provider channel budgets

Optional `LANTERN_IPTV_TUNER_GROUPS` is strict JSON describing 1–16 provider groups with `id`, `name`, exact original `origins` and integer `tuners` budgets. See [the complete contract and example](tuner-groups.md). Keep it in runtime configuration; it grants no network origin access. Live TV and DVR share group budgets as well as `LANTERN_IPTV_TUNERS`; unmatched sources use the global limit only. Origins and raw configuration are excluded from client status/errors. Changes take effect on restart. Numeric budget changes preserve recording source bindings; assignment changes require review. Logical channel slots do not cap HLS HTTP/TCP connections.
