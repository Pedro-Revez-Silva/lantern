# Lantern

A web-first media home for watching and requesting, with household accounts and personal profiles. This is a working, local proof of concept. Its catalogue, requests, recommendations, users and viewing state belong to Lantern.

## Try it

Requires Node.js 24 or newer, Bun, and FFmpeg/ffprobe for sample setup and media probing.

```sh
bun install
bun run demo:media
bun run dev
```

Open **http://localhost:4317**, choose **Explore the demo**, then choose a profile. The demo has Pedro, Sofia and an age-restricted Kids profile. The publicly documented fixture account is `demo` / `lantern-demo`; use that password when adding demo profiles or trying profile PIN protection. Never reuse it for real accounts. Server administration uses a native account; public demo credentials have no administrator access.

The sample library includes **official Sintel and Big Buck Bunny trailers**, not the complete films. Blender Film Club arranges those trailers as two demo episodes to exercise automatic episode transitions. Other sample titles are discoverable and requestable, but have no playable file. Demo captions are explicitly labelled sample captions and are not a subtitle-quality benchmark. Sample ages illustrate profile filtering; they are not official certifications.

Artwork, fonts and trailers are served locally after setup; the app does not need third-party image or font requests. The two trailers use about 12 MB of disk. Media downloads and the SQLite database live in ignored `.data/`.

## What works

- Native password authentication and first-login migration from Jellyfin when configured. Upstream passwords and access tokens are never stored; the supplied password is hashed for subsequent native sign-ins.
- Several household accounts on one device, each with its own profiles. The picker appears on a fresh visit when multiple profiles exist; a single unlocked profile is selected automatically.
- Household-password checks for profile creation and optional profile PIN protection. The server enforces household permission ceilings and profile restrictions, including on direct media and subtitle URLs.
- Native household/profile administration, independently revocable device sign-ins, password changes, administrator resets and local operator recovery. Disabled users retain their catalogue and personal history. See [household access and recovery](docs/access.md).
- Independent catalogue, read-only folder scanning, conservative filename matching, series/episode identification and administrator age classification. Missing files do not remove catalogue or personal history.
- Profile-owned requests and watchlists; one acquisition intent can have several interested profiles. Daily request allowances are shared across the household, and withdrawing a request preserves its history.
- Request confirmation with the household’s rolling 24-hour allowance, personal tracking pages and activity history, search/sort/status filters, withdrawal confirmation and re-requesting. Demo acquisition stages exercise progress, failures and retry without contacting a downloader.
- A personal home feed using requests, saved interests and viewing history, with explainable genre-based recommendations.
- A dedicated library with personal favourites, viewing/year/genre/type filters and sorting. Movies and episodes can be marked watched/unwatched; series have season browsing and next-up. Missing episodes are not silently skipped by automatic playback.
- Whole-series or selected-season requests, partial availability, native administrator approval/decline with requester notes, a management queue and per-household approval policies. Existing library access is independent of request decisions.
- Live TV with server-configured M3U/XMLTV import, gzip guides, channel groups/search/favourites, now/next and schedule browsing, age classification and authenticated HLS playback. HLS.js and its worker load on demand; native HLS is a fallback when MSE playback is unavailable.
- Native movie/series playback: on-demand adaptive H.264/AAC, persistent quality caps, source audio selection, embedded text/external captions, H.264 video-copy remux and original byte-range playback; personal resume, completion and next episode.
- Responsive layouts, reduced-motion support, visible focus states and directional keyboard navigation outside native video controls.

## Try the request journey

Choose Pedro, open an unavailable title, then **Request to watch**. The confirmation identifies the profile and household, checks the shared allowance and explains whether the title uses an additional request. **Track request** opens its status, activity and availability. **My requests** includes active, ready, in-progress, attention and withdrawn-history filters, search and sorting.

On an unavailable request’s tracking page, the demo household owner can expand **PoC controls · simulate acquisition** and select searching, downloading with a percentage, checking files, or a failure. A failed demo request can be retried. These explicit controls update persistent demo state shared by interested profiles; they do not download or validate media. A request becomes ready only when a file is present. Existing Sintel requests demonstrate the ready-to-play path with the official trailer.

Withdraw a request to move it into **History**, then open it and **Request again**. The same personal request identity and activity are retained. Withdrawing does not refund the rolling allowance or remove another profile’s interest. Existing requests receive an initial activity entry using their saved request timestamp; earlier unrecorded transitions are not reconstructed.

## Activity, reports and viewing history

The header bell opens **Activity**. Each profile has its own inbox for request approvals/declines, file availability and replies to media reports. Unread state is personal; opening the inbox does not mark it read. Availability updates require actual file presence, and explicitly do not claim audio/subtitle verification. Demo acquisition progress cannot generate an availability notice. This is an in-app inbox refreshed on use/while open, not email or push delivery.

Choose **Report a problem** on a title for playback, audio, subtitle, video quality or missing-media reports. A series report may identify a known episode. Only that profile and native administrators can read its thread. Administrators enable **All profiles** in Activity to review reports, reply and set open/in-progress/resolved/closed status. Reporters may reply, close or reopen their own report. Conversations and state transitions stay recorded; reports cannot start downloads or change media files.

**Recent viewing** distinguishes browser playback sessions from explicit manual played/unplayed changes. Progress heartbeats coalesce into a session; a fresh player visit has a separate session. This is reported playback position/completion, not measured watch duration. Older progress does not become invented historical sessions, and prior Jellyfin history remains unimported. Current profile age restrictions apply to old activity too. The page shows the latest 100 sessions/changes and 100 inbox entries; full-history pagination/export remains future work.

## Native acquisition

Lantern can search configured Prowlarr indexers, submit a reviewed torrent to qBittorrent, reconcile real progress and import the completed media. This path uses native requests/catalogue identities and has been verified against isolated local API fixtures. Public demo profiles cannot access configured services; use a native administrator household. The fixture-only demo override is not exposed through environment variables or HTTP.

Configure the `LANTERN_PROWLARR_*`, `LANTERN_QBITTORRENT_*` and download-root options documented in `.env.example`, using runtime-only secret injection. Use a dedicated download root with the same payload files visible to Lantern. When qBittorrent sees a different container path, set `LANTERN_DOWNLOAD_CLIENT_PATH` to that exact save path. The adapter does not move files or change downloader categories, existing payload paths, ratio limits or seeding times. Downloader roots are excluded from filename scans; review/import establishes availability so partially downloaded files cannot bypass checks.

On a title screen, a native administrator can set original language/resolution policy, search releases and inspect every rejection/evidence result. Dispatch requires active approved interest. Family films below 12 and explicit exceptions use Portugal Portuguese audio: the configured enabled **PT-PT indexer** definition/ID in Prowlarr **and** explicit PT-PT release-label evidence are mandatory. Missing certifications use family/animation metadata or the established named exceptions as a conservative acquisition fallback; other unclassified titles stay blocked. This does not classify the title as safe for child profiles. An explicit PT-PT override handles a title-specific exception without weakening family rules. Older-audience titles require their original language; ambiguous release labels require recorded release-page evidence.

After **Send to downloader**, request tracking reports real stages separately from demo progress. Requests/management views refresh status on use. The optional native background worker also searches approved requests, reconciles downloads and imports unambiguous movies or series with reviewed source numbering without browser polling. Enable it from Manage requests; it is off by default. A timeout after submission leaves the outcome unknown and is reconciled by the torrent hash, rather than blindly resubmitted. Existing hashes can be tracked without changing the existing torrent. Missing imported payloads can be acquired again while preserving request and file identities; partial replacements stay unavailable until re-import.

Ambiguous audio, unreviewed series numbering and multi-file film editions require **Review downloaded files**. Automatic movie/series import uses the same validation with no invented manual evidence. Every series file must resolve to a native episode, retaining scene/broadcast numbering differences. Administrators can register source-specific native numbering or reviewed aliases, with complete source-season coverage for alias-based packs. FFprobe checks readable video/audio streams, actual quality versus the release label, and current resolution limits. Explicit stream language can verify original audio. Generic `por`/`pt` tags do not prove the Portugal variant; a PT-PT release with ambiguous audio tags requires a recorded manual variant verification. No audio track is removed or modified. Changed policies require a fresh release-policy review and another file check. Dispatch, policy review and import evidence are retained in an append-only native audit trail.

Imported files stream directly from the permitted payload root. Subtitle search, generation, repair and verification are **not** performed by this adapter; their state remains pending for the future Subtitler worker integration. Movie/series availability still means a present imported file, not proof of complete subtitle readiness. Combined/absolute/date episode mapping, edition upgrades, existing-file/identity corrections, other download protocols and v2-only torrent handling remain in the parity backlog. The initial connector accepts BitTorrent v1/hybrid metadata and deliberately refuses untracked/ambiguous artifacts. Prowlarr HTTP downloads must use its configured proxy; external HTTP redirects are rejected, and credentials/download URLs never appear in client DTOs or native audit records.

## Background work

Native administrators can enable approved-request acquisition, library refresh and IPTV/guide refresh in **Library and settings → Manage requests**. These are separate switches with configurable intervals. Jobs, payload associations, retry times and audit events persist in SQLite. The production server resumes work at startup; no browser needs to remain open. A disabled worker leaves media and downloader payloads intact. Uncertain submission outcomes reconcile the existing torrent hash before any new dispatch.

Only an enabled native administrator can authorize work. Jobs recheck that authority, request approval, source/audio/quality policy and their current lease after network waits. Releases with unresolved language or season warnings wait for review. Original-language single-file movies may import automatically when FFprobe proves the required audio and quality; generic Portuguese never proves pt-PT. See [background job contracts and limits](docs/background-jobs.md).

## Series source numbering

Open **Episode numbering and source aliases** on a series acquisition panel to review a library or Prowlarr source. Rules can be restricted to a release-group suffix. Native numbering uses known catalogue episodes; alias-only numbering requires explicit source → native mappings. For example, source S06E13 can target native S05E13 while native S06E13 remains a different episode. The worker searches the source coordinate, not a guessed broadcast number.

Season packs need complete episode coverage. Unmapped, combined or conflicting files wait for review; known episode batches import through the normal audio/quality checks. File provenance retains original source coordinates and the rule revision independently of catalogue IDs. Existing files and viewing history are not silently renumbered. Request Watch links choose an available episode inside that person's requested seasons. See [series matching contracts and limits](docs/series-matching.md).

Home and playback follow each profile’s actual episode, including later-season resumes and replays. Ready requests track watched requested seasons independently of the rest of a series. Missing episodes and unloaded metadata stop automatic advancement. See [personal series playback](docs/series-progress.md).

## Use a local media folder

Copy `.env.example` to `.env` and set:

```dotenv
LANTERN_MEDIA_ROOT=/absolute/path/to/a/test/media/folder
```

Restart Lantern, choose the owner profile, open **Library and settings**, then **Scan library**. The PoC scans at most 500 media files per folder tree. It never moves, modifies or deletes media files. Symlinks are skipped, and streams revalidate their physical paths against configured roots.

Examples: `Sintel.2010.mp4`, `Our.Show.S01E01.mp4`. Sidecars use the same base name, followed by `.en.srt`, `.en.vtt`, `.pt-PT.srt` or `.pt-PT.vtt`. Generic Portuguese and Brazilian Portuguese do not silently satisfy Portugal Portuguese. Only explicit recognised sidecars are exposed in this PoC.

Unknown scanned titles have no age classification and stay hidden from restricted profiles until an administrator classifies them. Filename matching is a limited PoC mechanism, not a replacement for provider identities, editions, or scene/broadcast episode mappings.

## Movie and series discovery

Optional TMDB integration expands **Discover** beyond the native catalogue with paged movie/series search and trending titles. Configure `LANTERN_TMDB_TOKEN` using runtime-only secret injection (TMDB API Read Access Token), then restart Lantern. Do not put a real token in tracked files. `LANTERN_METADATA_LANGUAGE` defaults to `en`; `LANTERN_METADATA_COUNTRY` defaults to `PT` for certifications.

Opening a provider result imports a native title, its stable provider identity, cast, official trailer link and season summaries. The first regular season's episode metadata loads initially; other seasons have a **Load episode details** action. Requests can select every known season even before individual episode details load. Whole-series readiness uses the expected season counts; a downloaded first season does not make the entire series ready.

On a title screen, an administrator can explicitly link a TMDB identifier or refresh an established match. Native IDs, files, requests and viewing progress stay intact. Explicit age classifications, including an explicit unclassified state, survive refresh. Existing series with local episode numbering refuse provider linking until a scene/broadcast mapping is available; this PoC does not guess that mapping or change media files.

Missing local certifications remain unclassified. Restricted profiles can discover only provider results already imported and classified within their limit; they cannot use a provider's genre or `adult=false` flag as permission to access an unknown title. This conservative discovery limitation, live-token validation and richer metadata matching remain in the parity tracker.

API credentials stay on the server. Artwork loads from TMDB's fixed image CDN; official trailers open externally when selected. Integration checks use a local HTTP fixture; no real TMDB credentials are configured in the demo.

## IPTV and programme guides

**Live TV** includes two labelled demo channels that loop the existing official trailers. They are not third-party live broadcasts. Real IPTV uses server configuration:

```dotenv
LANTERN_IPTV_PLAYLIST=/absolute/path/outside/the/repository/channels.m3u
LANTERN_IPTV_GUIDE=/absolute/path/outside/the/repository/guide.xml
LANTERN_IPTV_ALLOWED_ORIGINS=https://streams.example,https://cdn.example
LANTERN_IPTV_TUNERS=2
LANTERN_IPTV_CACHE_ROOT=/absolute/disk-backed/path/lantern-live-cache
LANTERN_IPTV_CACHE_MB=512
```

Playlist and guide sources may also be HTTP(S) URLs. Keep real provider credentials in runtime secret injection or private source files outside the repository; do not copy credentials from maintenance conversations. The source origins are allowed automatically. Each additional stream/CDN origin must be listed explicitly, including its port when applicable. Origins are checked on redirects and nested playlists.

Lantern stores channel/programme metadata and personal favourites. Provider stream URLs stay in server memory; HLS child playlists, segments, encryption keys and initialization files use opaque, authenticated, profile-bound addresses. Those addresses are cached within a bounded process-local map, expire after six hours and reset on server restart; retrying the channel obtains fresh addresses. Live sessions have a configurable channel/tuner budget. Viewers of a raw transport channel share one upstream connection and one set of derived HLS outputs; provider HLS keeps its supplied streams. **Stop channel** releases a viewer, and abandoned leases expire after 45 seconds. Set the tuner budget to your provider’s allowance; Lantern does not discover contractual limits.

Channels match guide programmes by exact `tvg-id` by default. Native administrators can use **Live TV → Guide settings** to choose a different guide channel, explicitly disable guide matching, or review provider-specific age labels with evidence. These decisions and their audit history persist in SQLite. Channel classifications are a minimum and a fallback for programmes without a rating. Restricted profiles cannot see or stream unclassified channels; unmatched guides, schedule gaps, unknown ends and unknown/excessive programme ratings block playback. The player rechecks at programme boundaries and clears buffered media while access is denied. Failed source refreshes retain the last snapshot; a changed source cannot silently reuse its previous authorisation. See [guide mapping and programme access](docs/tv-guide.md) for exact rules, limits and validation.

M3U import is limited to 5,000 channels/8 MB; XMLTV to 100,000 programmes/10,000 channels/40 MB decompressed, 5,000 distinct rating labels and 250,000 mapped programme rows. Gzip guide/playlist files are supported. Channel lists return 60 items initially, support filtering and load-more, and include only now/next payloads; detailed schedules load on the channel screen. Raw MPEG-TS is converted natively to a rolling H.264/AAC HLS ladder, including alternate audio tracks. Provider HLS quality caps apply to its supplied variants; native TS caps use Lantern’s generated variants. FFmpeg and FFprobe must be on PATH. See [native live processing](docs/tv-playback.md) for cache, tuner and codec boundaries. Movie/series adaptive encoding is separate from IPTV.

Native DVR supports manual and guide-programme schedules, shared-tuner background capture, growing/archive playback and private profile progress. Configure a dedicated private `LANTERN_RECORDINGS_ROOT` to enable scheduling; `LANTERN_RECORDINGS_MB` defaults to 20480. **Live TV → Recordings** includes shared/own filters, capture history, Stop and retry of the remaining window. Stopped/partial media is retained. Archives remain playable without the provider. Series rules, padding, advance conflict management, dedicated live timeshift/catch-up and real-provider/device validation remain outstanding. See [DVR configuration and contracts](docs/dvr.md).

See the [parity tracker](docs/parity.md) for the implemented scope and remaining replacement criteria.

## Migrate a Jellyfin login

Set `JELLYFIN_URL` on the server and restart. A username not already held by Lantern can sign in using its existing Jellyfin password. Lantern verifies it upstream once, stores a native scrypt hash and a stable source/user link, and attempts to end the temporary upstream session. Later logins use Lantern alone. Failed local logins never fall back to another identity source. Existing server administration privileges are not imported.

This path has been tested against a mock Jellyfin API, **not a live Jellyfin server**. It does not import viewing history, requests, metadata or household policy. There is no bulk password-hash importer. Old histories cannot be assigned to new household profiles without an explicit mapping.

## Production-shaped build

```sh
bun run build
bun run start
```

Both servers bind to loopback by default. `PORT` selects a port for the built server. The server uses SQLite WAL and private session cookies; there is no browser password/token store.

For a non-demo evaluation, use a **separate database**, set `LANTERN_DEMO=false`, and temporarily set `LANTERN_ALLOW_SIGNUP=true` to create the first native owner account. Turn registration off afterwards. The first real native account is the local administrator. A migrated Jellyfin account is never promoted automatically. Disabling demo access also blocks existing demo sessions and its public native login; sample catalogue entries already present in an old demo database are intentionally not deleted.

This remains a PoC: Internet exposure, operational account recovery, device revocation, session expiry/idle-lock policy, metadata integration and a production security review need further work. Two tabs on the same browser share the device’s selected profile; changing it invalidates stale profile writes, and a fresh app visit clears a previous selection when the picker is required.

## Checks

```sh
bun run typecheck
bun run test
bun run build
bun run format:check
```

See [architecture and retained requirements](docs/architecture.md), [verification](docs/verification.md) and [third-party credits](docs/attribution.md).

## Deliberate boundaries

Native acquisition adapters are optional and fixture-tested; no real service credentials have been configured here.

Movie/series Auto now generates real adaptive variants through FFmpeg, with a bounded disk cache and encoder queue. See [playback configuration and limits](docs/playback.md). Original playback still depends on browser codecs; Auto can convert HEVC. Hardware acceleration, image-subtitle burn-in, Samsung AVPlay/Tizen packaging and a real-device codec/HDR matrix remain outstanding. Chromium tests are not evidence of Samsung compatibility.

Retention and automatic removal are **not implemented or enabled**. No OpenAI or other paid AI API is used.
