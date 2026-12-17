# Lantern

**A good night in.** Lantern is a self-hosted home for your films, series and live TV. Everyone in the household gets their own profile, and can ask for what is missing.

![Lantern's home page, with a featured film, a Continue watching row and a Watch later row](docs/screenshots/home.png)

> [!IMPORTANT]
> **Lantern is at an early stage.** There are no releases yet, and settings and APIs can change without notice. Keep your media and database backed up. Do not expose it directly to the Internet: read the [security policy](SECURITY.md) first.

## Features

- **Profiles for everyone.** Several households on one server. Each person has their own progress, lists and recommendations, with optional PINs and age limits that the server enforces.
- **Your library.** Scans your folders read-only. Films, series, editions, collections and playlists, with optional artwork and details from TMDB.
- **Playback that adapts.** Plays the original file when the device can, and converts it when it cannot. Software or VAAPI encoding, audio selection, and text or picture-based captions.
- **Requests.** People ask for a film, a series or single seasons. You approve them or set an allowance. Optional connections to Radarr, Sonarr, or Prowlarr and a download client.
- **Live TV.** Bring an M3U playlist and an XMLTV guide. Programme guide, search, favourites, and optional pause and rewind.
- **Recordings.** Record a programme or a whole series, with tuner limits, priorities, conflict warnings and trimmed copies.
- **Moving in.** Import accounts, history and collections from Jellyfin, and requests from Seerr.
- **Single sign-on and notifications.** OpenID Connect, signed webhooks and ntfy.

Every policy that removes media is off until an administrator turns it on.

## Screenshots

|                                                                                                                  |                                                                                      |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| ![Film page for Sintel, with a Resume button](docs/screenshots/title.png) **Film page**                          | ![Library grid with five film posters](docs/screenshots/library.png) **Library**     |
| ![Programme guide with four channels, showing what is on now and next](docs/screenshots/live-tv.png) **Live TV** | ![Profile picker asking who is watching](docs/screenshots/profiles.png) **Profiles** |

The screenshots show Blender's open movies, under Creative Commons Attribution ([credits](docs/attribution.md)). The TV channels are invented.

## Quick start

You need Docker with Compose. From a clone of this repository:

```sh
cp .env.example .env
cp deploy/runtime.env.example deploy/runtime.env
docker compose up -d --build --wait
docker compose exec lantern lanternd create-admin --username your-name
```

`--wait` returns once Lantern is ready. The last command asks for a password and creates the first administrator. Open <http://localhost:4317> and sign in.

To add your media, uncomment these two lines in `.env`, set your folder, and run `docker compose up -d` again. The second file, `compose.media.yaml`, mounts the folder read-only.

```dotenv
COMPOSE_FILE=compose.yaml:compose.media.yaml
LANTERN_MEDIA_PATH=/srv/media
```

Lantern runs as uid 1000, which needs read access to that folder. Then choose **Library and settings → Scan library**.

The [deployment guide](docs/deployment.md) covers HTTPS, upgrades and the Go-only image. [Operations](docs/operations.md) covers backups.

## Configuration

Everything has a working default. These are the settings most people change:

| Setting                                       | File                 | What it does                                                                |
| --------------------------------------------- | -------------------- | --------------------------------------------------------------------------- |
| `LANTERN_HOST_BIND`                           | `.env`               | Address to listen on. Default `127.0.0.1`, so only this machine can connect |
| `LANTERN_HOST_PORT`                           | `.env`               | Port. Default `4317`                                                        |
| `LANTERN_MEDIA_PATH`                          | `.env`               | Your media folder. Needs the `COMPOSE_FILE` line above                      |
| `LANTERN_PUBLIC_URL`                          | `.env`               | The HTTPS address people open, when behind a proxy                          |
| `LANTERN_TRUSTED_PROXIES`                     | `.env`               | The proxy's address. Set it together with `LANTERN_PUBLIC_URL`              |
| `LANTERN_TMDB_TOKEN`                          | `deploy/runtime.env` | TMDB token for posters and descriptions                                     |
| `LANTERN_METADATA_COUNTRY`                    | `deploy/runtime.env` | Two-letter country whose age ratings apply (defaults to `PT` when unset)    |
| `LANTERN_SCAN_MAX_FILES`                      | `deploy/runtime.env` | Most files in one scan. Default `500`, up to `50000`                        |
| `LANTERN_IPTV_PLAYLIST`, `LANTERN_IPTV_GUIDE` | `deploy/runtime.env` | M3U playlist and XMLTV guide for live TV                                    |
| `LANTERN_ARR_TARGETS`                         | `deploy/runtime.env` | Radarr and Sonarr servers for requests ([format](docs/arr-acquisition.md))  |
| `LANTERN_OIDC`                                | `deploy/runtime.env` | Single sign-on ([setup](docs/identity-providers.md))                        |
| `LANTERN_JELLYFIN_COMPAT`                     | `deploy/runtime.env` | `on` lets Jellyfin apps connect                                             |

See [`.env.example`](.env.example) and [`deploy/runtime.env.example`](deploy/runtime.env.example) for the full lists.

## Clients

| Client                        | Status                                                                                                                                        |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| **Web**                       | The main client, and the only one with administration                                                                                         |
| **Android and Android TV**    | Tested in emulators only. [Build and sign your own APK](docs/android.md)                                                                      |
| **Samsung TV**                | Tested in a simulated TV only, never on a real one. [Builds an unsigned package](docs/tizen.md)                                               |
| **iPhone, iPad and Apple TV** | Source only. It has [never been compiled](docs/apple.md)                                                                                      |
| **Jellyfin apps**             | Off by default. An [opt-in compatibility layer](docs/jellyfin-compatibility.md), tested with [a few apps](docs/jellyfin-client-acceptance.md) |

If you have a Mac or a Samsung TV, [your help testing](CONTRIBUTING.md#where-help-is-wanted) would be very welcome.

## How it works

```mermaid
flowchart LR
  C["Web, Android, Samsung and Jellyfin apps"] -->|HTTP :4317| L["lanternd (Go)"]
  L --> N["Node server"]
  L --> D[("SQLite")]
  N --> D
  L --> F["FFmpeg"]
  N --> F
  F --> M["Your media and live TV"]
```

- **`lanternd`**, written in Go, is the front door for every request. It is taking over the whole API from the original Node server.
- **The Node server** still answers the API in the default image. Both run in one container. A Go-only image works too, and is newer.
- **The web client** is React, built with Vite.
- **SQLite** holds everything except the media. One file, on one machine.
- **FFmpeg** reads, converts and records video as a separate program.

[Architecture](docs/architecture.md) has the details.

## Development

You need Linux, Go 1.26, Bun 1.4.4, Node 24.22.3+ (24 LTS), 26.15.1+ (26 LTS) or 28+, FFmpeg 7.1 to 9.1 and a C compiler.

```sh
bun install --frozen-lockfile
sudo install -m 755 "$(bun run --silent media-fs:build)" /usr/local/bin/lantern-media-fs
bun run demo:media
bun run dev
```

Open <http://localhost:4317> and choose **Explore the demo**. It comes with sample profiles and two short trailers. The demo password is public, so never use demo mode for a real household.

```sh
go vet ./... && go test -race -timeout 40m ./...
bun run typecheck
bun run test
bun run test:web
```

The full suites convert real video and take a while. [Contributing](CONTRIBUTING.md) shows how to run one test, and where to take extra care.

## Documentation

- [All documentation](docs/README.md)
- [Contributing](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md)
- [Security policy](SECURITY.md), and how to report a vulnerability privately
- [Third-party notices](THIRD_PARTY_NOTICES.md)

## What you use it with

Lantern comes with no films, channels, playlists or indexers. You choose what to connect. You are responsible for having the right to watch, record and download it where you live, and for following the terms of the services you use.

Lantern is an independent project. It is not affiliated with or endorsed by Jellyfin, Seerr, TMDB, Samsung or Lantern VPN. This product uses the TMDB API but is not endorsed or certified by TMDB.

## License

Lantern is released under the MIT License. See [LICENSE](LICENSE). Third-party code, fonts and artwork keep their own licenses, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
