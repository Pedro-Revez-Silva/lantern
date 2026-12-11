# Architecture

Lantern is one server, one SQLite database and several clients. It replaces the watching and requesting side of a Jellyfin and Seerr setup: the catalogue, accounts, viewing state, requests, live TV and recordings all belong to Lantern.

## Components

| Component                          | Where                                     | What it does                                                                                                                    |
| ---------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `lanternd`                         | `cmd/lanternd`, `internal/`               | Go server. The front door for every request, and a native implementation of the API, media processing, DVR and background work. |
| Web client                         | `src/routes`, `src/components`, `src/lib` | React and TanStack, built with Vite. Served as static files by `lanternd`, or by Node in the default image.                     |
| Node server                        | `src/server`, `scripts/serve.mjs`         | The original TypeScript implementation of the same HTTP API and database schema.                                                |
| Media helper                       | `src/native/media-fs.c`                   | `lantern-media-fs`, a small C program for file moves and locks that Node and Go cannot express directly. Linux only.            |
| Android, Samsung and Apple clients | `clients/`                                | Native clients that use the same HTTP API.                                                                                      |
| FFmpeg and FFprobe                 | external                                  | Run as separate programs for probing, conversion, live TV and captions.                                                         |
| SQLite                             | one file                                  | Durable state. WAL mode, one host, one set of owners.                                                                           |

Jellyfin, Seerr, Prowlarr, Radarr, Sonarr, a download client, TMDB, an IPTV provider and an OpenID Connect provider are all optional.

## Two server implementations

Lantern is moving from Node to Go. Both implement the same API and share one database schema, so they can run together during the move.

| Mode          | How to select it                                | Who answers                                                                                                                               |
| ------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Default image | `LANTERN_NATIVE_ROUTES=none`                    | `lanternd` listens on 4317 and enforces connection, header and proxy rules. It passes application requests to Node on container loopback. |
| Staged        | `LANTERN_NATIVE_ROUTES=all` or a list of groups | `lanternd` answers the selected route groups itself and passes the rest to Node.                                                          |
| Standalone    | `LANTERN_NATIVE_ROUTES=standalone`              | `lanternd` alone. No Node process. This is the direction of travel, and still the newer path.                                             |

Each piece of durable work has one owner, either Node or `lanternd`: the schema, file records, background jobs, notifications and TV tuners. Ownership is explicit configuration, and a lock beside the database stops two owners from starting. See [deployment](deployment.md) for both images.

## Accounts, profiles and devices

- An account is a household: credentials, content ceiling, request permissions and an aggregate request allowance.
- A profile is a person: independent media progress, interests, requests, list and language preferences. Profile limits are intersected with account permissions on every request.
- A device is an opaque, hashed server session associated with several authenticated accounts. Only the selected, unlocked profile can read/write personal media state. A fresh app visit returns to the picker and clears the old selection when multiple profiles exist or a PIN is configured.
- A default owner profile can administer its household; being a household member does not automatically grant library administration. Creating/protecting a profile requires its own household’s password.
- A profile PIN protects profile selection. Household authentication remains the authority for profile management. One selection is shared across tabs in a browser; stale requests explicitly tagged with a different profile are rejected.

## Catalogue and physical files

Titles and episodes have native, stable identities separate from files. Filename discovery uses conservative name/year and explicit SxxExx matching. [Provider metadata](metadata-sources.md) adds stable identities, and [source rules](series-matching.md) keep scene and broadcast numbering apart instead of forcing one into the other.

Files and sidecars are separate records linked to their title/episode. The scanner reads only the configured folder and does not follow symlinks. A complete successful scan refreshes file presence without deleting catalogue entries or personal history. If a scan fails or reaches its [file budget](library-scan-budget.md), it does not mark previously known files absent. The streamer checks both profile visibility and the file’s current physical path. Content URLs contain file IDs, never arbitrary paths.

Real scanned media is unclassified by default. Unknown age ratings are not silently treated as child-safe. Administrator classification is native. Demonstration ages have no authority outside the sample library.

## Requests

`interests` associates a title with a requesting profile; `acquisitions` deduplicates title-level acquisition intent. Withdrawal retains the interest record and does not remove anyone else’s interest. Limits count distinct household titles requested during the day, including withdrawn requests. More profiles do not multiply a household’s allowance.

Prowlarr, Radarr, Sonarr and download clients attach through the acquisition layer and are off without server configuration. Availability follows files that are actually present and readable, never an optimistic request status.

Request confirmation queries the same rolling household allowance enforced on submission. Personal request activity records creation, withdrawal and re-requesting, retaining the interest ID. History/detail endpoints filter by the active profile and current content restrictions. Shared acquisition events omit other profiles’ personal activity; aggregate interest counts expose no names. Only known request timestamps are backfilled for older interests.

`acquisition_previews` stores demo stages separately from acquisitions and physical files. Only the demo household owner can simulate stages for sample titles with an active personal request. The preview schema/API cannot report ready or 100% completion. A present file takes precedence over simulated status; withdrawal takes precedence for that profile alone. Retry is an explicit demo operation restricted to failed requests. Configured native acquisition state takes precedence over preview stages. The request list polls every 15 seconds and tracking pages every 10 seconds while active; query keys and requests remain profile-scoped.

Recommendations use only that profile’s explicit requests, saved list and known viewing state. Missing history is unknown. Scores are heuristic and explained and never delete, restrict or override anything.

## Playback contract

The native session contract owns source identity, physical-root authorization, device/profile binding, audio/subtitle enumeration, duration and adaptive levels. Every resource rechecks the current profile and source fingerprint. Availability uses the same readable physical-path check as playback, so a moved or forbidden file cannot remain ready merely because its path exists.

Auto produces aligned, independently decodable eight-second H.264/AAC segments on demand, with software or [VAAPI](hardware-encoding.md) FFmpeg encoding, a bounded derived cache, worker concurrency and cancellation. HLS.js runs lazily with its worker, estimates actual delivery bandwidth and buffer, lowers quality after stalls/decoder pressure and permits cautious recovery. A persisted profile cap limits Auto; there is no LAN bandwidth override. Native HLS is a fallback. Remux preserves H.264 video while selecting/converting audio, with keyframe-aware seeks; Original keeps byte-range streaming. These modes do not change source files.

Exact-language and audio-role preferences are profile-owned and independently updated. Embedded text captions can be extracted as WebVTT. [PGS](pgs-captions.md), [DVD](dvd-bitmap-captions.md) and [DVB](dvb-bitmap-captions.md) bitmap captions are drawn into Auto video. A generic language tag is never promoted to a regional variant. Selecting captions does not verify or repair them.

Progress/completion survives file loss and episode transitions retain preferences. Private playback metrics record actual first-frame delay, stalls, bandwidth, buffer, rendition and decoder drops separately from viewing completion. These measurements are evidence, not retention policy. See [playback](playback.md) for configuration, resource bounds and unverified platform cases.

## Principles for removing media

- Unknown viewing history never counts as evidence that nobody is watching.
- Every removal policy is off by default, asks an administrator to review exact files, and respects [permanent protections](media-protections.md).
- Unlinking a hardlink may free no space. Claims about reclaimable bytes must account for every physical path, shared payload and download-client reference.
- Catalogue entries, requests and personal history survive removal.

## Series, approvals and live TV

Native favourites and played controls are profile-owned. Series controls operate on known episodes; marking unwatched resets that profile’s resume positions. Next-up and automatic progression respect chronological gaps rather than skipping an unavailable episode. A separate request-scope availability value is shared by title, home feed and request DTOs, so partial series do not appear in the fully ready request shelf.

`request_decisions` retains each interest’s selected seasons (or null for all seasons including future additions), review state and reviewer note. `request_policies` controls approval of new/scope-changed requests by household. Existing records default to approved; policy changes do not rewrite them. Only the native administrator’s manager profile can inspect the cross-household queue, alter policies or review requests. Requester histories remain separate; decisions do not become playback access restrictions. Configured acquisition dispatch additionally requires current approval, policy and administrator authorization.

IPTV is native: channel metadata, guide entries and favourites belong to Lantern. Stream addresses/configuration are not returned in DTOs or persisted in the catalogue. The server resolves configured M3U/XMLTV sources, retains stream addresses in memory and checks explicit HTTP origins on redirects and HLS resources. Source credentials use runtime-only requests; relative resources preserve same-origin Basic authentication. Opaque AES-GCM resource tokens bind channel/profile/expiry, with an independently bounded cache keeping playlist resource addresses stable across refreshes. Every media request still authenticates the active profile and checks channel restrictions. Process restart requires a channel retry.

The guide loads bounded pages and now/next payloads; detailed schedules are separate. Import builds a guide-ID index rather than scanning the complete programme list for each channel. Failed refresh preserves the last successful data. HLS.js is dynamically loaded only for HLS playback and transmuxes in a separate worker; native HLS is a fallback.

## Provider metadata and native identities

TMDB is a metadata adapter, independent of Jellyfin. Search/detail calls use server-side bearer authentication with bounded responses, request timeouts, no credential-bearing redirects and a bounded five-minute shared promise cache. Provider errors never echo upstream response bodies. Client DTOs contain normalized metadata and fixed-CDN artwork addresses, not provider tokens.

`title_metadata` uniquely links a native title to a provider kind/ID; `title_seasons` records expected episode counts independently of loaded episode rows. Native episode IDs survive repeated season loads. Concurrent imports converge on one native identity; explicit links cannot steal another title's identity. Files already scanned retain their path/title/episode mapping when metadata renames a title. Ambiguous matches stop scanning instead of selecting an arbitrary catalogue entry.

Admin `title_overrides` preserve explicit age decisions across refresh. Only recognized certifications from the configured territory establish an automatic age classification. Unknown certifications remain unknown; children cannot import or discover unclassified titles. Locally numbered series need an explicit [reviewed attachment](metadata-attachment.md); provider numbering never silently replaces local numbering.

## Native activity and viewing evidence

`issues` and append-only `issue_comments` preserve reporter/episode scope, replies and state transitions. Reports are private to the reporting profile and native administrator managers, with current content visibility rechecked on reads and writes. Reporters cannot claim an administrator-only resolved/in-progress state. They can explicitly close/reopen their own reports. In-app notification events go to the reporter or administrator manager profiles, never unrelated household profiles.

`notifications` uses per-profile unique event keys and independent read timestamps. Inbox polling materializes native request review events and file-backed scope availability idempotently; simulated stages cannot produce ready notices. Availability notices are distinct from audio/subtitle verification. External [webhook](notification-delivery.md) and [ntfy](notification-ntfy.md) alerts are optional. The personal inbox returns 100 recent entries with a full visible unread count; report lists return 100 threads and each thread is bounded to 500 replies.

`viewing_sessions` records profile/item-scoped playback correlation keys and explicit manual actions separately. Progress writes and session updates are transactional; a correlation key cannot move between media items. Playback heartbeats preserve one session and completion evidence, while a new player mount creates another. Legacy callers without a key use a bounded 30-minute grouping fallback. Session positions are user/client reports, not elapsed watched time or proof of every frame viewed. Old progress is not backfilled into fictitious history, and unknown upstream history remains unknown for retention purposes. File loss does not remove history. Full-series manual completion requires all expected episode metadata, rather than marking only an initially loaded season and implying whole-series completion.

## Acquisition and import

The acquisition adapter owns `acquisition_policies`, `download_jobs`, `download_files` and append-only `acquisition_audit`. It uses the official Prowlarr search/proxy contract and qBittorrent Web API login/add/info/files endpoints. Credentials and private proxy links live only in server configuration or bounded in-memory search/session caches. Browser DTOs contain opaque candidate IDs and normalized evidence; persisted snapshots exclude provider URLs and credentials. A source identity and current policy are rechecked before dispatch, along with approved personal interest and selected native season scope after network waits. Native account administration is enforced independently of shared library visibility.

Title identity requires a matching provider ID or a complete title/year token match. Identity words are excluded from audio-label evidence. Each title has an audio rule: the original language by default, or a regional dub that needs explicit release evidence from a configured indexer. Titles with no age classification wait for an administrator. The only regional dub supported is [Portugal Portuguese](#portugal-portuguese-pt-pt-films). Quality policies have no invented default resolution floor/cap and no tracker seeding thresholds.

Torrent info hashes are calculated from raw bencoded info bytes or validated magnet BTIH values. Pending/unknown outcomes are idempotent and reconciled before further action. An existing payload is adopted through read-only client queries without mutation. Definitive rejection can be retried; missing imported files can be acquired again under the same native association. Previously mapped files are marked unavailable during replacement; the physical data and historical records are not deleted. File-independent interests and progress survive every stage.

The payload root has an explicit server/client path mapping. Completed file paths are confined by realpath, and each series file maps to a known native episode within the selected scope. No scene-number parsing silently rewrites broadcast/native identities. FFprobe validates streams, nominal resolution (including wide cropped frames/portrait orientation) against both policy and release claims, and language evidence. Ambiguous language/variant cases require recorded administrator verification. Import writes native catalogue references only; it does not move payloads, create duplicates, alter audio, set seeding limits or cancel other people’s interests.

Native status reconciliation is throttled and shared by concurrent page reads. It retains last-known state on service failure instead of inventing completion. The optional [background worker](background-jobs.md) schedules release selection, downloader reconciliation and unambiguous imports independently of page reads. References: [Prowlarr API schema, pinned source](https://github.com/Prowlarr/Prowlarr/blob/71c5435cf81b957c748080433ba3e4e4057cd779/src/Prowlarr.Api.V1/openapi.json), [Prowlarr search/proxy mapping](https://github.com/Prowlarr/Prowlarr/blob/71c5435cf81b957c748080433ba3e4e4057cd779/src/Prowlarr.Api.V1/Search/SearchController.cs), [qBittorrent 5.x API](https://github.com/qbittorrent/qBittorrent/wiki/WebUI-API-%28qBittorrent-5.0%29).

### Portugal Portuguese (PT-PT) films

Lantern asks for a Portugal Portuguese dub for:

- films rated below age 12;
- unrated films whose genre is family or animation;
- films named in `LANTERN_PT_PT_TITLE_EXCEPTIONS`;
- any title an administrator sets to PT-PT.

A release qualifies only if its name says PT-PT and it comes from the indexer you configure:

| Variable                         | Meaning                                                                                                                                                                                                                           |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LANTERN_PT_PT_INDEXER_ID`       | The numeric Prowlarr ID of that indexer. Without it, PT-PT searches are refused                                                                                                                                                   |
| `LANTERN_PT_PT_INDEXER_NAME`     | Optional. The indexer's `definitionName` in Prowlarr, or its name if it has none. When set, both the ID and the name must match, so an ID that Prowlarr reuses for another indexer is refused. Without it, only the ID is checked |
| `LANTERN_PT_PT_TITLE_EXCEPTIONS` | Optional. Film names separated by commas, compared with the name and original name. Empty by default                                                                                                                              |

Names ignore case, accents, spaces and punctuation. When Go and Node run together, give both the same values. Changing the indexer ID or name pauses reviewed upgrades and unfinished PT-PT downloads until they are reviewed again.

## Durable background work

`background_jobs` stores native acquisition and periodic library/IPTV work with due times, durable payload IDs and exclusive leases. SQLite transactions claim a job; a heartbeat renews ownership. A worker that loses its lease cannot dispatch or write a replacement worker's result. Interrupted/uncertain submissions retain their downloader association and reconcile by hash after recovery. Claims are bounded to one executing job per process, with one live claim per job across connections. Input fingerprints wake completed/review jobs when policy, approved scope, native episodes or physical availability changes; a rolling 200-title scan avoids a permanent catalogue cutoff.

Automation is off by default. Enabling it records the native administrator profile. Current household/profile permissions, approval and configuration are revalidated at execution and before acquisition effects; async execution context propagates cancellation/lease checks through connector calls and import commits. Public demo profiles cannot configure real automation. Shutdown aborts scoped network requests and stops workers. Startup initializes the worker without a browser visit.

Transient failures retain last-known state and back off from 30 seconds to one hour; successful work resets that failure streak. Missing language/classification/mapping evidence waits for explicit review. Periodic IPTV failures preserve previous channels/guide data and report retry. Library refresh updates catalogue presence, never source files. Job history and payload history remain independent of personal request attribution. This worker does not manage subtitle or audio files, seeding rules or retention.

## Source numbering and file provenance

`series_sources` binds a native series to a library or Prowlarr indexer namespace, optionally restricted to a literal release-group suffix. More specific suffixes override broader rules, including explicit review-only exceptions. Native mode uses known native coordinates; alias-only mode uses `episode_aliases` without an identity fallback. Aliases are one-to-one within a source and may explicitly block a coordinate. `series_source_seasons` records reviewed pack coverage; a single known alias does not certify the rest of a season. Rule, alias and coverage changes append versioned `series_matching_audit` evidence and invalidate acquisition snapshots.

Planning maps source releases into the approved native scope and queries source season numbers derived from missing native episodes. It does not substitute native/broadcast numbers into a scene lookup. Every selected downloaded video must map uniquely inside the reviewed release scope before automatic import starts. Source coordinates, native episode identity, rule revision and evidence persist in `file_episode_sources`; rule changes do not rewrite existing bindings or viewing history. Provider-linked scanner matches require an explicit source rule, and a failed scan retains prior presence. Newly discovered unlinked local series still establish their own local numbering; merging them with a provider catalogue is a separate, explicit step.
