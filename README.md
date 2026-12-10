# Lantern

A web-first media home for watching and requesting, with household accounts and personal profiles. This is a working, local proof of concept. Its catalogue, requests, recommendations, users and viewing state belong to Lantern.

## Try it

Requires Node.js 24 or newer, Bun, and FFmpeg/ffprobe for sample setup and media probing. Native Linux live playback also uses util-linux's `flock` for [crash-safe cache ownership](docs/cache-recovery.md); the Docker image includes it.

Persistent database ownership uses Linux file locks. The Docker image includes the Lantern media filesystem helper. For a source checkout, build the helper with a C compiler and make it available to Node:

```sh
export LANTERN_MEDIA_FILESYSTEM_HELPER="$(bun run --silent media-fs:build)"
```

Remaining movie/series/IPTV work is tracked in the [implementation goals](docs/implementation-goals.md).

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
- Private named collections in **My list**, with title membership and reversible archive/restore. Like, less-like-this and hidden-recommendation feedback remain separate from played state and viewing history.
- A dedicated library with personal favourites, viewing/year/genre/type filters and sorting. Movies and episodes can be marked watched/unwatched; series have season browsing and next-up. Missing episodes are not silently skipped by automatic playback.
- Whole-series or selected-season requests, partial availability, native administrator approval/decline with requester notes, a management queue and per-household approval policies. Existing library access is independent of request decisions.
- Live TV with server-configured M3U/XMLTV import, gzip guides, channel groups/search/favourites, now/next and schedule browsing, age classification and authenticated HLS playback. [Upcoming programme search](docs/programme-search.md) on web and Samsung finds exact future airings across channels and rechecks them before recording confirmation. HLS.js and its worker load on demand; native HLS is a fallback when MSE playback is unavailable.
- Native movie/series playback: on-demand adaptive H.264/AAC, persistent quality caps, source audio selection, embedded text/external captions and explicit [PGS burn-in](docs/pgs-captions.md) in Auto, including cropped caption objects, explicit [Forced captions only](docs/pgs-forced-captions.md) and [captions on reviewed ranges](docs/range-pgs-captions.md), plus [DVD subpictures](docs/dvd-bitmap-captions.md) and [DVB bitmap captions](docs/dvb-bitmap-captions.md) in their supported layouts, H.264 video-copy remux and original byte-range playback; personal resume, completion and next episode. [Reviewed 2–8-episode library files](docs/combined-episode-segments.md) play as separate bounded Auto ranges with independent episode resume/history on web and Samsung.
- Responsive layouts, reduced-motion support, visible focus states and directional keyboard navigation outside native video controls.

## Try the request journey

Choose Pedro, open an unavailable title, then **Request to watch**. The confirmation identifies the profile and household, checks the shared allowance and explains whether the title uses an additional request. **Track request** opens its status, activity and availability. **My requests** includes active, ready, in-progress, attention and withdrawn-history filters, search and sorting.

On an unavailable request’s tracking page, the demo household owner can expand **PoC controls · simulate acquisition** and select searching, downloading with a percentage, checking files, or a failure. A failed demo request can be retried. These explicit controls update persistent demo state shared by interested profiles; they do not download or validate media. A request becomes ready only when a file is present. Existing Sintel requests demonstrate the ready-to-play path with the official trailer.

Withdraw a request to move it into **History**, then open it and **Request again**. The same personal request identity and activity are retained. Withdrawing does not refund the rolling allowance or remove another profile’s interest. Existing requests receive an initial activity entry using their saved request timestamp; earlier unrecorded transitions are not reconstructed.

## Activity, reports and viewing history

The header bell opens **Activity**. Each profile has its own inbox for request approvals/declines, file availability and replies to media reports. Unread state is personal; opening the inbox does not mark it read. Availability updates require actual file presence, and explicitly do not claim audio/subtitle verification. Demo acquisition progress cannot generate an availability notice. This is an in-app inbox refreshed on use/while open, not email or push delivery.

Choose **Report a problem** on a title for playback, audio, subtitle, video quality or missing-media reports. A series report may identify a known episode. Only that profile and native administrators can read its thread. Administrators enable **All profiles** in Activity to review reports, reply and set open/in-progress/resolved/closed status. Reporters may reply, close or reopen their own report. Conversations and state transitions stay recorded; reports cannot start downloads or change media files.

**Recent viewing** distinguishes browser playback sessions from explicit manual played/unplayed changes. Progress heartbeats coalesce into a session; a fresh player visit has a separate session. This is reported playback position/completion, not measured watch duration. Older progress and imported Jellyfin state never become invented historical sessions. Current profile age restrictions apply to old activity too. [Activity paging](docs/activity-paging.md) provides Load older controls for inbox messages, personal viewing sessions and reports, including direct access to older report threads. [Viewing-history export](docs/history-export.md) downloads your profile’s complete permitted native sessions, manual watched-state changes and imported records as separately labelled JSON; positions are not measured watch time.

## Native acquisition

Lantern can search configured Prowlarr indexers, submit a reviewed torrent to qBittorrent or explicitly selected [Transmission](docs/transmission.md) or [Deluge](docs/deluge.md), reconcile real progress and import the completed media. This path uses native requests/catalogue identities and has been verified against isolated local API fixtures, plus an isolated real Deluge 2.2.0 daemon without peers or trackers. Public demo profiles cannot access configured services; use a native administrator household. The fixture-only demo override is not exposed through environment variables or HTTP.

Configure the `LANTERN_PROWLARR_*`, selected downloader (`LANTERN_QBITTORRENT_*`, or `LANTERN_DOWNLOADER=transmission|deluge` with the corresponding `LANTERN_TRANSMISSION_*` or `LANTERN_DELUGE_*`) and download-root options documented in `deploy/runtime.env.example`, using runtime-only secret injection. Select one literal downloader value; qBittorrent remains the default. Use a dedicated download root with the same payload files visible to Lantern. When the downloader sees a different container path, set `LANTERN_DOWNLOAD_CLIENT_PATH` to that exact save path. The adapter does not move files or change downloader categories, existing payload paths, ratio limits or seeding times. Downloader roots are excluded from filename scans; review/import establishes availability so partially downloaded files cannot bypass checks.

On a title screen, a native administrator can set original language/resolution policy, search releases and inspect every rejection/evidence result. Dispatch requires active approved interest. Family films below 12 and explicit exceptions use Portugal Portuguese audio: the configured enabled **PT-PT indexer** definition/ID in Prowlarr **and** explicit PT-PT release-label evidence are mandatory. Missing certifications use family/animation metadata or the established named exceptions as a conservative acquisition fallback; other unclassified titles stay blocked. This does not classify the title as safe for child profiles. An explicit PT-PT override handles a title-specific exception without weakening family rules. Older-audience titles require their original language; ambiguous release labels require recorded release-page evidence.

After **Send to downloader**, request tracking reports real stages separately from demo progress. Requests/management views refresh status on use. The optional native background worker also searches approved requests, reconciles downloads and imports unambiguous movies or series with reviewed source numbering without browser polling. Enable it from Manage requests; it is off by default. A timeout after submission leaves the outcome unknown and is reconciled by the torrent hash, rather than blindly resubmitted. Existing hashes can be tracked without changing the existing torrent. Missing imported payloads can be acquired again while preserving request and file identities; partial replacements stay unavailable until re-import.

Ambiguous audio, unreviewed series numbering and multi-file film editions require **Review downloaded files**. Automatic movie/series import uses the same validation with no invented manual evidence. Every series file must resolve to a native episode, retaining scene/broadcast numbering differences. Administrators can register source-specific native numbering or reviewed aliases, with complete source-season coverage for alias-based packs. FFprobe checks readable video/audio streams, actual quality versus the release label, and current resolution limits. Explicit stream language can verify original audio. Generic `por`/`pt` tags do not prove the Portugal variant; a PT-PT release with ambiguous audio tags requires a recorded manual variant verification. No audio track is removed or modified. Changed policies require a fresh release-policy review and another file check. Dispatch, policy review and import evidence are retained in an append-only native audit trail.

Imported files stream directly from the permitted payload root. Optional [read-only Subtitler evidence](docs/subtitle-evidence.md) shows recorded sampled or timing checks for existing captions only when the exact media identity, language, caption path and bytes match. Web and Samsung explain the limits, including unchecked translated words and regional vocabulary. Scoped [subtitle-owner requests](docs/subtitle-owner.md) pass the final independent review of consent, lifetime, receipt, publication and reload repairs, plus source-container checks. An [opt-in container recipe](docs/subtitle-owner-container.md) now bundles the local owner and passes packaged Python, CLI and compiled-API checks; standard image/Compose defaults stay unchanged. Real-provider/model/paid-call, browser and device acceptance remain open; movie/series availability still means a present imported file, not proof of complete subtitle readiness. [Reviewed single-file corrections](docs/file-bindings.md) let an administrator rebind an existing file to the correct film or exact known episode while retaining media bytes, original import evidence and viewing history. [Reviewed absolute-number and date aliases](docs/source-coordinate-aliases.md) map one source coordinate to one existing native episode through scans and acquisition. Previously uncatalogued, unplayed 2–8-episode library files can use [explicit range registration](docs/combined-episode-segments.md). Eligible ordinarily scanned whole-episode files can use [reviewed range conversion](docs/existing-file-range-conversion.md), preserving their catalogue record, bytes and provenance; any relevant history in any profile refuses conversion. [Reviewed joined episodes](docs/episode-parts.md) now combine 2–8 ordinarily scanned files in an explicit order, with per-file audio/caption mappings, into one Auto-only episode on web, Samsung and Android. One grant and clock cover the total, and member files cannot be opened separately. Independent review is complete and its three findings are repaired with lock-wait and Android regressions. A selected compiled scan/review/playback flow verifies all 96 pictures and the exact join; other layouts, browser and device acceptance remain open. [Per-file combined-download boundary review](docs/combined-download-review.md) passes focused checks, independent media comparison and selected production-image checks after its review repairs. Browser and device acceptance remain open. Provider-identity migration and other download protocols remain in the parity backlog. The connector supports [BitTorrent v1, v2 and hybrid metadata](docs/bittorrent-v2.md), tracks full identifiers through downloader re-keying, and refuses untracked or ambiguous artifacts. Prowlarr HTTP downloads must use its configured proxy; external HTTP redirects are rejected, and credentials/download URLs never appear in client DTOs or native audit records.

## Background work

Native administrators can enable approved-request acquisition, library refresh and IPTV/guide refresh in **Library and settings → Manage requests**. These are separate switches with configurable intervals. Jobs, payload associations, retry times and audit events persist in SQLite. The production server resumes work at startup; no browser needs to remain open. A disabled worker leaves media and downloader payloads intact. Uncertain submission outcomes reconcile the existing torrent hash before any new dispatch.

Only an enabled native administrator can authorize work. Jobs recheck that authority, request approval, source/audio/quality policy and their current lease after network waits. Releases with unresolved language or season warnings wait for review. Original-language single-file movies may import automatically when FFprobe proves the required audio and quality; generic Portuguese never proves pt-PT. See [background job contracts and limits](docs/background-jobs.md).

## Series source numbering

Open **Episode numbering and source aliases** on a series acquisition panel to review a library or Prowlarr source. Rules can be restricted to a release-group suffix. Native numbering uses known catalogue episodes; alias-only numbering requires explicit source → native mappings. For example, source S06E13 can target native S05E13 while native S06E13 remains a different episode. The worker searches the source coordinate, not a guessed broadcast number.

Absolute-number and air-date sources need a separate [reviewed alias](docs/source-coordinate-aliases.md) for each existing native episode, including sources using native numbering. Preview and confirmation preserve existing file bindings and viewing history. Season packs need complete episode coverage. Unmapped, combined or conflicting files wait for review; known episode batches import through the normal audio/quality checks. File provenance retains original source coordinates and the rule revision independently of catalogue IDs. Existing files and viewing history are not silently renumbered. Request Watch links choose an available episode inside that person's requested seasons. See [series matching contracts and limits](docs/series-matching.md).

Home and playback follow each profile’s actual episode, including later-season resumes and replays. Ready requests track watched requested seasons independently of the rest of a series. Missing episodes and unloaded metadata stop automatic advancement. See [personal series playback](docs/series-progress.md).

## Use a local media folder

For a source checkout, create `.env` and set:

```dotenv
LANTERN_MEDIA_ROOT=/absolute/path/to/a/test/media/folder
```

Restart Lantern, choose the owner profile, open **Library and settings**, then **Scan library**. The PoC scans at most 500 media files per folder tree. Scanning never moves, modifies or deletes media files. Symlinks are skipped, and streams revalidate their physical paths against configured roots.

Examples: `Sintel.2010.mp4`, `Our.Show.S01E01.mp4`. Sidecars use the same base name, followed by `.en.srt`, `.en.vtt`, `.pt-PT.srt` or `.pt-PT.vtt`. Generic Portuguese and Brazilian Portuguese do not silently satisfy Portugal Portuguese. Only explicit recognised sidecars are exposed in this PoC.

Unknown scanned titles have no age classification and stay hidden from restricted profiles until an administrator classifies them. Filename matching is a limited PoC mechanism, not a replacement for provider identities, editions, or scene/broadcast episode mappings.

## Movie and series discovery

Optional TMDB integration expands **Discover** beyond the native catalogue with paged movie/series search and trending titles. Configure `LANTERN_TMDB_TOKEN` using runtime-only secret injection (TMDB API Read Access Token), then restart Lantern. Do not put a real token in tracked files. `LANTERN_METADATA_LANGUAGE` defaults to `en`; `LANTERN_METADATA_COUNTRY` defaults to `PT` for certifications.

Opening a provider result imports a native title, its stable provider identity, cast, official trailer link and season summaries. The first regular season's episode metadata loads initially; other seasons have a **Load episode details** action. Requests can select every known season even before individual episode details load. Whole-series readiness uses the expected season counts; a downloaded first season does not make the entire series ready.

On a title screen, an administrator can explicitly link a TMDB identifier or refresh an established match. Native IDs, files, requests and viewing progress stay intact. Explicit age classifications, including an explicit unclassified state, survive refresh. For a local series with existing episodes, [reviewed provider attachment](docs/metadata-attachment.md) requires an explicit decision for each provider episode and preserves native IDs, numbering, media and viewing state. Provider coordinates never fall back to matching native numbers. Offline history for attached series needs a separate source-item episode review because provider order can change. Provider season loading stays paused. [Reviewed additive extensions](docs/metadata-attachment-extensions.md) link newly listed provider episodes to existing native episodes without changing earlier decisions; legacy attachments require an explicit provider-ID baseline recheck. Replacing established identities remains separate work.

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

Lantern stores channel/programme metadata and personal favourites. Provider stream URLs stay in server memory; HLS child playlists, segments, encryption keys and initialization files use opaque, authenticated, profile-bound addresses. Those addresses are cached within a bounded process-local map, expire after six hours and reset on server restart; retrying the channel obtains fresh addresses. Live sessions have a configurable channel/tuner budget. Viewers of a raw transport channel share one upstream connection and one set of derived HLS outputs; provider HLS keeps its supplied streams. **Stop channel** releases a viewer, and abandoned leases expire after 45 seconds. Set the tuner budget to your provider’s allowance; Lantern does not discover contractual limits. Optional [provider tuner groups](docs/tuner-groups.md) partition that logical-channel budget by each channel’s original source origin, shared by live TV and DVR while retaining the global cap. They do not limit HTTP connections. [Provider HLS read sharing](docs/provider-hls-pooling.md) lets overlapping identical playlist, segment and key reads share one upstream request, with separate per-viewer access checks and URL rewriting. Completed reads are never reused; later reads fetch fresh data. The bounded in-memory pool falls back to ordinary direct reads for ineligible or saturated requests.

Channels match guide programmes by exact `tvg-id` by default. Native administrators can use **Live TV → Guide settings** to choose a different guide channel, explicitly disable guide matching, or review provider-specific age labels with evidence. These decisions and their audit history persist in SQLite. Channel classifications are a minimum and a fallback for programmes without a rating. Restricted profiles cannot see or stream unclassified channels; unmatched guides, schedule gaps, unknown ends and unknown/excessive programme ratings block playback. The player rechecks at programme boundaries and clears buffered media while access is denied. Failed source refreshes retain the last snapshot; a changed source cannot silently reuse its previous authorisation. See [guide mapping and programme access](docs/tv-guide.md) for exact rules, limits and validation.

M3U import is limited to 5,000 channels/8 MB; XMLTV to 100,000 programmes/10,000 channels/40 MB decompressed, 5,000 distinct rating labels and 250,000 mapped programme rows. Gzip guide/playlist files are supported. Channel lists return 60 items initially, support filtering and load-more, and include only now/next payloads; detailed schedules load on the channel screen. Raw MPEG-TS is converted natively to a rolling H.264/AAC HLS ladder, including alternate audio tracks. Provider HLS quality caps apply to its supplied variants; native TS caps use Lantern’s generated variants. FFmpeg and FFprobe must be on PATH. See [native live processing](docs/tv-playback.md) for cache, tuner and codec boundaries. Movie/series adaptive encoding is separate from IPTV.

Native DVR supports manual and guide-programme schedules, shared-tuner background capture, growing/archive playback and private profile progress. Configure a dedicated private `LANTERN_RECORDINGS_ROOT` to enable scheduling; `LANTERN_RECORDINGS_MB` defaults to 20480. **Live TV → Recordings** includes shared/own filters, paged browsing, editable titles/descriptions, capture history, Stop and retry of the remaining window. Recording has its own household/profile permission, independent of download requests. Programme schedules accept up to 30 minutes of pre-roll and 60 minutes of post-roll within the eight-hour capture limit. Stopped/partial media is retained. Archives remain playable without the provider. Exact-title recurring rules, web/Samsung rule controls, recording priorities and non-preemptive tuner-conflict forecasts are implemented. [Guide episode evidence and new-broadcast rules](docs/dvr-guide-evidence.md) add provider-labelled episode facts and an opt-in policy that requires explicit new labels. Unknown, repeat and conflicting airings are skipped; existing rules keep recording all matching airings. The target broadcast is checked again at capture start, including during padding. [Reviewed frame-accurate trims](docs/dvr-edits.md) create independent copies through web/Samsung controls, retaining original media and progress. [Live pause and rewind](docs/live-timeshift.md) is opt-in for native transport channels and [supported provider HLS](docs/provider-hls-timeshift.md) and [aligned video variants](docs/provider-hls-ladder.md), including [AES-128 identity-key segments](docs/provider-hls-aes.md) and [fMP4 maps and media](docs/provider-fmp4-timeshift.md), on web and Samsung, with a bounded temporary window for unrestricted profiles. Ordinary live and DVR stay at the live head. An explicit [source-bound MPEG-TS programme selection](docs/tv-program-selection.md) can choose one service from a multiplex for adaptive/copy playback, DVR and the pause buffer, with programme-specific guide/classification review. [Finite provider catch-up](docs/provider-catchup.md) is implemented off by default for reviewed TS archives on web, Samsung and Android, with separate past-programme access checks. Independent review findings are repaired, and packaged server checks decode exact live/archive media and verify historical access and restore. Real-provider, browser and physical-device acceptance, other archive formats and modes, historical-guide retention and broader provider playback remain outstanding. [Reviewed tuner policy](docs/dvr-tuner-policy.md) optionally reserves headroom or lets due recordings stop live-only channels, with current-head capture, protected running recordings and explicit viewer Retry; sharing remains the default. See [DVR configuration and contracts](docs/dvr.md).

[Opt-in VAAPI encoding](docs/hardware-encoding.md) accelerates whole-file SDR Auto playback on a configured render node after a real availability encode. Software remains the default; HDR, burned-in captions and reviewed episode ranges retain their software path. The separate Compose override passes through one render node. [Device capability checks](docs/playback-capabilities.md) can narrow Auto on the web and Samsung while preserving unknown results; actual client-decoder acceptance and further backends remain in the [implementation queue](docs/implementation-goals.md).

External alerts can use the original signed webhook or an explicitly selected [ntfy destination](docs/notification-ntfy.md). The durable queue sends generic nudges only after operator enablement and profile opt-in; destinations and runtime credentials stay private.

[Reviewed guide episode links](docs/dvr-episode-identity.md) let native recording rules select exact Lantern episodes across chosen channels, with per-profile episode claims to avoid duplicate captures. The administrator links episode-scoped guide evidence explicitly; titles and numbering never establish identity. Existing exact-title rules remain separate. [Tuner reservation and recording-first policy](docs/dvr-tuner-policy.md) is implemented on web and Samsung; independent review is complete with its archive-configuration finding fixed; current image/device acceptance remains pending.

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

This remains a PoC: Internet exposure, live-service and device acceptance, idle-lock policy and a production security review need further work. Native recovery, device revocation and metadata adapters are implemented. Two tabs on the same browser share the device’s selected profile; changing it invalidates stale profile writes, and a fresh app visit clears a previous selection when the picker is required.

## Samsung TV client

The packaged Tizen client uses Samsung AVPlay for movies, series, live channels and recording archives. It includes remote navigation/media keys, profile PINs, discovery, requests, saved titles, resume and per-profile playback settings. [Library filters and sort](docs/tizen-library.md) add remote search across titles and descriptions, type/genre/year, availability, favourites, viewing state and named media-library choices. [Watch next](docs/tizen-watch-next.md) brings Continue watching, Next episodes and Ready requests to the TV, preserving the server’s order and exact episode choices. [Private collections](docs/tizen-collections.md) support remote create/edit, title membership and reversible archive/restore. [Recommendations and feedback](docs/tizen-recommendations.md) show this profile’s suggestions and reasons, with separate Like, Less like this, Hide and Reset controls. [Watched status](docs/tizen-watched.md) provides confirmed manual film/episode/complete-series changes and resume resets, with exact reviewed bulk scope and labelled manual history. Its [Activity](docs/tizen-activity.md) screens add a paged personal inbox, private viewing history and report conversations with reply/close/reopen. [Report a problem](docs/tizen-reporting.md) on a film or series detail page, including an exact known episode or missing media. Audio/subtitle choices persist across live channels and recordings with exact language matching. Separate film/live/recording quality caps limit known HLS resolutions; uncappable sources require an explicit source-quality choice. Recording metadata edits include review and a concurrent-edit check. Build against the server origin your TV can actually reach:

```sh
bun run tv:build --server https://your-lantern-server.example
```

This produces `dist/tizen/` and `dist/lantern-tv-unsigned.wgt`. A Samsung certificate and the TV SDK are required to sign/install it. The build targets Tizen 6.5 or newer; actual model/firmware acceptance is still required. On launch, approve its connection code from **Library and settings → Connect a device** in an existing household-manager session. Passwords stay off the TV. With **Remember this TV securely** enabled, its device credential is kept in the app’s Samsung KeyManager entry and checked with Lantern after restart; profile selection and PINs still apply. Unavailable secure storage falls back to a connection for that visit only. Signed-in TVs can be revoked through household device management. See [Samsung client setup and acceptance](docs/tizen.md).

The [native Android and Android TV client](docs/android.md) uses Kotlin and Media3 with touch or remote navigation in one APK. It supports pairing, profile PINs, catalogue search, versions/ranges, captions, VOD ownership, recording viewers, live pause/rewind and finite provider catch-up. Phone/TV software-emulator checks pass with the clock, continuation and coverage gaps documented in the client contract. Device capability negotiation still reports decoding as unchecked; release signing and physical-device acceptance remain pending.

The [native iPhone, iPad and Apple TV clients](docs/apple.md) are an unvalidated source checkpoint: SwiftUI/AVPlayer applications, a shared contract core and a per-attempt loopback media relay. No Swift build, simulator test or AVPlayer playback has run. Those checks require a linked Mac; live pause/rewind remains off until AVPlayer timing is measured.

## Backups and recording storage

```sh
bun run ops backup --database /path/to/lantern.sqlite --recordings /path/to/archive --destination /path/to/new-backup
bun run ops verify --source /path/to/new-backup
bun run ops restore --source /path/to/new-backup --destination /path/to/new-restored-instance
```

Backups include a consistent SQLite snapshot and every referenced recording asset with checksums. Restore creates a separate instance, invalidates sign-ins, disables automation and leaves in-flight/scheduled captures stopped for explicit review. Source media and downloader payloads remain external. Archive inspection can report missing, damaged and unused fragments; repair can restore missing fragments from a verified matching backup without overwriting damaged media. The read-only [orphan evidence command](docs/recording-orphans.md) assesses exact selected unused hashes against current ownership, references, age and content; it never removes bytes. See [operations and recovery](docs/operations.md).

## Checks

```sh
bun run typecheck
bun run test
bun run build
bun run format:check
```

See [architecture and retained requirements](docs/architecture.md), [verification](docs/verification.md) and [third-party credits](docs/attribution.md).

## Deliberate boundaries

Native acquisition adapters are optional and fixture-tested; no real service credentials have been configured here. The separately authorized scoped Subtitler source changes are under validation against its original commands and manager tests.

Movie/series Auto now generates real adaptive variants through FFmpeg, with a bounded disk cache and encoder queue. See [playback configuration and limits](docs/playback.md). Original playback still depends on device codecs; Auto can convert HEVC. A packaged Samsung AVPlay client is implemented and contract-tested. Embedded PGS, DVD and DVB bitmap captions can be rendered into Auto video through the web, Samsung and Android caption controls, within each format’s documented bounds. DVB Forced-only is explicitly refused because it has no per-caption forced mark. Independent DVD/DVB reviews are complete and their timing/allocation findings are repaired; current browser, packaged-image and physical-player acceptance remain pending; unsupported bitmap formats and source geometries remain explicit limitations. Further GPU backends and a physical-device codec/HDR matrix remain outstanding. Chromium and simulated-AVPlay tests are not evidence of Samsung firmware compatibility.

[Native Android and Android TV](docs/android.md) use an installable Kotlin/Media3 debug client with touch and remote navigation, pairing, movie/episode/live/recording playback, reviewed ranges and captions. The current artifact includes paused VOD ownership renewal and passes phone/TV emulator acceptance. Release distribution and physical-device acceptance remain open.

[VOD source ownership](docs/playback-ownership.md) and [recording viewer lifetimes](docs/recording-viewers.md) keep pending, playing and paused media protected through actual reads and processing. Current web, Samsung and Android players confirm before media opens and renew while paused; unknown older-client lifetimes remain protective for future maintenance.

[Recording availability and backup formats](docs/recording-media-backups.md) retain hidden/shared archive references and bind unavailable recording history in v2 bundles. The reviewed lifecycle actions below remain off by default.

[Reviewed recording retention](docs/recording-retention.md) is off by default: an administrator confirms a policy that proposes recordings by completion or age, or explicitly hides completed ones through the existing metadata-only workflow. It never deletes bytes. Its independent-review pause and recovery findings are repaired. [Recording hide/recovery](docs/recording-lifecycle.md) and [library quarantine/recovery](docs/library-quarantine.md) preserve media history; separate [library](docs/library-purge.md) and [recording permanent-removal](docs/recording-purge.md) policies require their own reviews. Recording purge and its staged-byte return have repaired restore/continuation findings; current integrated image, browser and device acceptance remains open.

[Recording-orphan staging and recovery](docs/recording-orphan-workflow.md) are mounted with their review fixes. [Permanent removal of staged orphans](docs/recording-orphan-purge.md) is implemented off by default; its independent consent-pause and receipt-validation findings are repaired with focused source and packaged-tool regressions. These are generated-fixture checks, not permission to act on a real archive. Broader native lifecycle administration and other orphan classes remain open. [Permanent media protections](docs/media-protections.md) and their [web/Samsung controls](docs/media-protections-ui.md) cover title, episode, file and recording keeps; releasing a keep never authorizes deletion.

[Library retention](docs/library-retention.md) proposes exact files only after every enabled profile that can see them has completed that source. An administrator separately reviews each quarantine batch. Its production JSON-configuration fix passes focused regressions and a compiled proposal/move/recovery/restart flow with intact history and source inodes. [Progress ordering](docs/playback-progress.md) now sequences web and Samsung saves and bounds final-save draining before close; known ownership loss sends no final save. Source checks and an unsigned TV package pass, with current browser/AVPlay and physical-device acceptance separate.

Administrators can separately review [job-event retention](docs/job-retention.md), which preserves jobs, media and viewing history, and download a [private structured event timeline](docs/job-event-export.md). [Runtime metrics](docs/operational-metrics.md) expose bounded worker outcomes, tuner usage and encoder/cache pressure without personal/provider identifiers. No real paid AI API was called during verification.

Native profiles can import their own Jellyfin viewing-state export in **Library and settings → Imported viewing history**. Review and confirm the preview before progress, watched state or favourites change. Existing native state is preserved by default. Imports match stable provider identities and never invent past viewing sessions. See [the upload formats and limits](docs/history-import.md).

External alerts are optional: the operator configures and enables a signed webhook at runtime, then each native profile opts in through Settings. Alerts contain a generic message and stable delivery ID, with no household, title or report text. Delivery retries are at-least-once; recipients deduplicate. It stays off by default. See [notification delivery](docs/notification-delivery.md).

[Reviewed native-episode DVR rules](docs/dvr-episode-identity.md) use explicit guide-to-native links to deduplicate an episode across an owner’s rules and selected channels. They never infer identity from titles or numbering. Guide/source/link changes are checked again at capture start; this does not verify broadcast content.
