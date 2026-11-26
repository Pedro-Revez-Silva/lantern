# Jellyfin client acceptance (G11)

This records which official Jellyfin clients were run against Lantern's opt-in Jellyfin-compatible
API (`docs/jellyfin-compatibility.md`), how they were set up, what was exercised through their real
user interfaces and what was not: jellyfin-web 10.10.7 below, and Android TV 0.19.10 and 0.20.0 in
[Android TV](#android-tv). It is a tested matrix for these clients and versions, not a claim that
every Jellyfin app works.

## Client under test

- **jellyfin-web 10.10.7** (build `f4b8aa0ed`), the official web client, from the Jellyfin Debian
  repository: `jellyfin-web_10.10.7+deb12_all.deb`, SHA-256
  `303bf4bf0892a422b75627c158f6177464ab216d0a431225277ce3fbffbbb08d`. The hash matches the
  `Packages` index whose hash is listed in the repository's `InRelease`, signed by the Jellyfin Team
  key `4918 AABC 486C A052 358D 778D 4902 3CD0 1DE2 1A7B`. 10.10.7 was the Jellyfin API level the
  adapter declared at the time of this run; it now declares 10.11.11 (see the Android TV section).
- The unmodified client files are served from a separate origin. Its `config.json` is changed in two
  documented settings only: `multiserver: true` (the client offers manual server entry instead of
  assuming its own origin is the server) and the Chromecast plugin removed (it loads Google's Cast
  SDK from the internet). No JavaScript or HTML is changed.
- Browser: desktop Chromium 157 (Linux). This is a browser client; it says nothing about Android TV,
  iOS, Kodi or other apps, and a TV-sized viewport is not TV-app acceptance.

## Server under test

A production build of Lantern (`scripts/serve.mjs`) with `LANTERN_JELLYFIN_COMPAT=on`, a disposable
on-disk database, generated media (H.264/AAC MP4, H.264/AAC MKV, MPEG-2 video with two MP2 audio
tracks and an embedded SubRip track in MKV, sidecar SubRip) and a reviewed G10 migration from a
local fake, read-only Jellyfin source, so that migrated titles keep their legacy ids, artwork and
user state. `LANTERN_JELLYFIN_COMPAT_SERVER_ID` and `LANTERN_JELLYFIN_COMPAT_LEGACY_SERVER_ID` are the
source server's id. Seerr and OIDC configuration are off.

## Journeys through the client UI

| Journey                                                                                                                                                 | Base URL `/jellyfin`                                                                 | Root URL (same address as the server)                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| Manual server entry, server name and id                                                                                                                 | passed                                                                               | passed (every request on root paths, none below `/jellyfin`)  |
| Sign in with `account` / `account/Profile` and password                                                                                                 | passed                                                                               | passed                                                        |
| Home: My Media, Continue Watching with progress bars, Next Up, Recently Added                                                                           | passed                                                                               | passed                                                        |
| Posters and backdrops (signed tags, another origin)                                                                                                     | passed                                                                               | passed                                                        |
| Library browsing; paging with page size 3 (1-3, 4-6, 7 of 7)                                                                                            | passed                                                                               | browsing passed; paging not repeated                          |
| Movie, series, season and episode details                                                                                                               | passed                                                                               | movie details passed                                          |
| Bitrate probe (`Playback/BitrateTest` 500 kB, 1 MB, 3 MB)                                                                                               | passed                                                                               | passed                                                        |
| Direct play: MP4 H.264/AAC and MKV H.264/AAC, frames and time advancing                                                                                 | passed                                                                               | MP4 passed                                                    |
| HLS transcode: MPEG-2/MP2 MKV to H.264/AAC TS ladder                                                                                                    | passed                                                                               | passed                                                        |
| Audio track switch (second track decoded at 880 Hz from the new HLS output; old encoding stopped)                                                       | passed                                                                               | not repeated                                                  |
| Captions: embedded SubRip in HLS and sidecar SubRip in direct play, shown on frames                                                                     | passed                                                                               | not repeated                                                  |
| Seek back, pause (time frozen), resume, back to details (stop)                                                                                          | passed                                                                               | not repeated                                                  |
| Native progress from Progress/Stopped, shown as Continue Watching                                                                                       | passed                                                                               | passed                                                        |
| Natural end of a direct play: `Stopped` at 30.0 s of 30 s marks the title played                                                                        | not repeated                                                                         | passed                                                        |
| Profile age ceiling: child profile lists only the allowed film; a direct legacy id of an adult film is 404                                              | passed                                                                               | not repeated                                                  |
| Native device revocation: the client's next requests are refused with 401                                                                               | passed (client keeps showing a cached page; it does not return to sign-in by itself) | not repeated                                                  |
| Migrated user activates by signing in through the client while the source Jellyfin answers                                                              | passed                                                                               | not repeated                                                  |
| After the source Jellyfin stops: sign-in again, legacy series/episode ids, migrated favourite, direct play                                              | passed                                                                               | not repeated                                                  |
| Quick Connect: code shown in the client, looked up and approved for a profile in Lantern's **Connect a Jellyfin app**, client signed in as that profile | not repeated                                                                         | passed                                                        |
| Native `/library` page in the same browser                                                                                                              | native page                                                                          | native page (sign-in, then the Lantern library settings page) |

Existing Jellyfin device tokens are not carried over: a migrated user signs in again in the client.

## Failures found and fixed

The first runs against the initial adapter failed in the client in these ways; each was fixed in
`src/server/jellyfin-compat/` with a regression in `tests/jellyfin-client-web*.test.ts`:

1. `System/Info` `LocalAddress` omitted the base path, so after sign-in the client sent every request
   to root paths.
2. `MediaTypes` was ignored: video titles appeared under Continue Listening and Continue Reading.
3. A migrated item id that Jellyfin also used for the item's own media source was refused as
   ambiguous (409): blank details pages and missing posters.
4. A media source id differed from its item id; the client fetches `Items/{MediaSource.Id}` before
   playing and showed "Unable to find a valid media source to play".
5. Artwork carried `Cross-Origin-Resource-Policy: same-origin`, so a client on another origin could
   not show posters.
6. Progress reports with an empty `PlaySessionId` were refused, so no progress was written and
   superseded HLS encodings were not stopped.
7. Captions requested as `Stream.js` (JSON track events) were refused.
8. The bitrate probe's preflight was refused (`Cache-Control` header) and the route was missing, so
   the client fell back to 1.5 Mbit/s.

## Not exercised or not supported

- Swiftfin, Findroid, Kodi, Infuse and other jellyfin-web versions: not run. Android TV: see below.
- Remote control, SyncPlay, Live TV, music, photos, books, similar items, theme media: not provided
  (honest 404/501; the client tolerates them). Collections and playlists were added later as
  read-only views; see the 10.11.11 run below and the Android TV section.
- HLS end of stream: the transcoded MPEG-2 title stalled in the client at 31.95 s of 40 s, twice.
  The native HLS output has a 0.15 s buffered gap at 32.02-32.17 s (its fourth segment's audio runs
  21 ms long and overlaps the fifth). The client never reached `ended`, so leaving the player reported
  `Stopped` at 31.95 s and the title stayed unplayed at 80 %. That is correct for what the client
  reported. The gap comes from Lantern's native adaptive transcoder, not the Jellyfin adapter, and is
  recorded for the native playback owner. Direct play reaches its natural end and is marked played.
- Bitmap subtitle burn-in, HDR and other codecs: not exercised by this client run.

## Final bytes

After an independent review (three findings fixed: linear-time caption tokenizing, ended plays no
longer make an empty `PlaySessionId` ambiguous, and stream/subtitle URLs accept the file media-source
id that `PlaybackInfo` accepts), the final build was run again through the client at `/jellyfin`:
sign-in, direct play with sidecar captions as JSON track events, progress and stop with an empty
`PlaySessionId`, HLS with an audio switch and stop. Native progress matched the client's reports and
no media claims remained.

**Resolved since:** natural completion of HLS-transcoded titles depended on the native VOD-HLS
segment fix described above; with it, the 10.11.11 run below reached the natural end.

## jellyfin-web at API 10.11.11

The same official package (`jellyfin-web_10.10.7+deb12_all.deb`, SHA-256
`303bf4bf0892a422b75627c158f6177464ab216d0a431225277ce3fbffbbb08d`, downloaded again and checked)
was run against the packaged build after the declared level became 10.11.11.

- **Server:** the Android TV fixture A, with the migrated household.
- **Client:** served unmodified from a separate origin with the same two `config.json` settings.

| Address     | Result                                                                                                                                                                                                                                                                                                                                       |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Root        | No version error. Owner sign-in, posters and home rows. HLS with an audio switch, the embedded English caption, and the natural end marked played. Direct play with the sidecar caption, and a mid-way stop stored. The playlist kept its order and repeats, and an entry played. The Kid profile sees only its title; adult ids return 404. |
| `/jellyfin` | Sign-in; direct resume, episode and HLS stops stored.                                                                                                                                                                                                                                                                                        |
| Adapter off | Every Jellyfin path is a plain 404; Lantern's own pages are unchanged.                                                                                                                                                                                                                                                                       |

The HLS end-of-stream stall described above did not occur in this run: the 40 s MPEG-2 title
reached its natural end over HLS and was marked played.

## Android TV

### Clients and device

- **Android TV 0.19.10** (`jellyfin-sdk-kotlin` 1.7.1, minimum server 10.10.0): official release
  asset `jellyfin-androidtv-v0.19.10-release.apk`, SHA-256
  `8510a517c99927076082917f41bf306dd7a2546c59d492dd11bde18d6e2e4628`.
- **Android TV 0.20.0** (SDK 1.8.12, minimum server 10.11.0), the current stable release: asset
  `jellyfin-androidtv-v0.20.0-release.apk`, SHA-256
  `dfcc665195bed4ea087dca63df6f77497acc1185c4b15776b336d80eeaeb7fa6`, installed over 0.19.10 as an
  in-place update so it kept 0.19.10's saved servers and accounts.
- Both APKs come from the GitHub releases of `jellyfin/jellyfin-androidtv`. Both are signed by the
  Jellyfin Team certificate, SHA-256
  `D8:81:79:6E:D2:A6:7F:F6:EF:9F:67:68:28:72:3C:6B:1F:A1:8E:09:38:89:62:CB:A4:AB:C4:A5:94:A6:91:31`.
- Device: a disposable Android TV 14 (API 34, x86) emulator without a window and with 1.5 GiB of
  guest memory, driven only through its remote-control keys and touch input, with screen recordings.
  It is not a physical TV.

### Servers

Both servers ran the packaged production build (`scripts/serve.mjs`) with
`LANTERN_JELLYFIN_COMPAT=on` and a disposable database.

- **A, at the root URL.** A reviewed migration from a local fake Jellyfin source, so legacy ids,
  migrated users, a pending activation and private playlists and collections are present.
  - Profiles: the owner, an age-limited Kid profile and Sofia.
  - Media: sidecar and embedded SubRip, and an MPEG-2 title with English and Portuguese audio.
- **B, at `/jellyfin`.** Native layouts with no migration:
  - a movie with two versions;
  - a joined episode made of two parts;
  - a series whose episodes are reviewed ranges of one file.

### Journeys and results

| Journey                  | 0.19.10                                                                                                    | 0.20.0                                                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Discovery and sign-in    | Quick Connect (A) and password (B)                                                                         | Opened B with the session kept from 0.19.10; Quick Connect at A; no unsupported-server state at API 10.11.11                   |
| Details                  | Rating, director and cast                                                                                  | Cast and crew row                                                                                                              |
| Direct play and captions | Sidecar caption on screen; natural end marked played                                                       | Embedded English caption on screen                                                                                             |
| Audio switch             | Portuguese, reopened through `PlaybackInfo`                                                                | Portuguese, switched inside the player                                                                                         |
| Stop and progress        | Arrival stop at 24.128 s stored                                                                            | Arrival stop at 31.072 s of 40.011 s stored                                                                                    |
| Chosen version (B)       | Version 2 played; its own progress row at 14.859 s                                                         | Resume offered from 0:14 on Version 2; stop at 20.632 s on Version 2's row                                                     |
| Joined parts (B)         | HLS; stop at 23.617 s of 40 s                                                                              | Resumed at 23.617 s; stop at 39.601 s, completed (within 3 s of the end)                                                       |
| Reviewed range (B)       | HLS; stop at 11.877 s of 13.25 s, not completed                                                            | Resumed at 11.877 s; ran to the range end and completed; the client went on to the next range episode, stored on its own clock |
| Playlist entry Play      | No crash while an audio language was remembered                                                            | Played without a crash; Arrival resumed from its stored 31.072 s                                                               |
| Collection               | Favourites detail opens                                                                                    | Favourites detail lists its movies and series                                                                                  |
| Episode queue            | Episode 2 from Next up played item `…0172`                                                                 | Same item `…0172`                                                                                                              |
| Profile privacy          | Kid sees only Kids Film                                                                                    | Kid sees only Kids Film, including inside its playlist and collection                                                          |
| Migrated user            | Sofia activated by password                                                                                | Activation went from pending to claimed                                                                                        |
| Source stopped           | Both fake sources refused connections; Sofia signed in and played legacy item `d5`                         | Same                                                                                                                           |
| Revocation               | Native revoke returned 200; the client required sign-in; password sign-in worked with the source still off | Same                                                                                                                           |

### Defects found by the TV and fixed

Each fix has a regression test, and a mutant that removes the fix makes that test fail.

1. A Quick Connect exchange from the client's own device id was refused (401), because the client
   starts Quick Connect under a random per-request device id.
2. `+` in authorization header values was not read as a space.
3. Media streams were missing fields the SDK requires, as were `TranscodingSubProtocol` and studio
   ids, so detail pages failed to load.
4. Direct play returned 401: the client builds its own stream URL with only the `ETag` tag.
5. `startItemId` was ignored, so choosing episode N played episode 1.
6. Playlist and collection entries had no `UserData`, which crashed the client.
7. `BlockUnratedItems` contained `Episode`, which is not a valid value of that enum.
8. A chosen version fell back to the default, because the client plays it as `Items/{versionId}`.
9. Movie entries in playlist and collection lists had no `MediaSources`, which crashed Play when an
   audio language was remembered (seen on an earlier candidate).

### Limits

- The fixture's migrated runtimes and resume points come from Jellyfin metadata. They are longer
  than the short generated media.
  - 0.20.0 resumed a playlist entry at its migrated 120 s on a 30 s file, so playback ended at once
    and the title was marked played. The adapter stored exactly what the client reported.
- 0.20.0 does not log the remembered audio language that 0.19.10 logs. Its playlist Play was checked
  after an audio choice in the same session, but whether it runs the same code path is not shown.
- Not exercised with Android TV: Live TV, music, photos, SyncPlay, remote control, bitmap subtitle
  burn-in and HDR.
