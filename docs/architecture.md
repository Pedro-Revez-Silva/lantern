# Lantern PoC architecture

## Product boundary

Lantern replaces the user-facing watching and requesting experience of Jellyfin and Seerr. TanStack Start/React supplies the web application and HTTP transport. A separate server domain layer owns native SQLite state, so a later Go service or other clients can use the same explicit HTTP contract. This PoC does not make a backend-language migration necessary to test the interface.

Jellyfin is an optional first-login credential verifier, not the catalogue, user-state database, recommendation system or playback interface. Existing acquisition services can later attach through adapters, while Lantern continues to own request attribution and state.

## Accounts, profiles and devices

- An account is a household: credentials, content ceiling, request permissions and an aggregate request allowance.
- A profile is a person: independent media progress, interests, requests, list and language preferences. Profile limits are intersected with account permissions on every request.
- A device is an opaque, hashed server session associated with several authenticated accounts. Only the selected, unlocked profile can read/write personal media state. A fresh app visit returns to the picker and clears the old selection when multiple profiles exist or a PIN is configured.
- A default owner profile can administer its household; being a household member does not automatically grant library administration. Creating/protecting a profile requires its own household’s password.
- A profile PIN protects profile selection. Household authentication remains the authority for profile management. The current PoC shares one selection across tabs in a browser; stale requests explicitly tagged with a different profile are rejected.

## Catalogue and physical files

Titles and episodes have native, stable identities separate from files. Filename discovery uses conservative name/year and explicit SxxExx matching. Production matching must add provider IDs and retain scene/broadcast aliases; do not force broadcast numbering into provider searches.

Files and sidecars are separate records linked to their title/episode. The scanner reads only the configured folder and does not follow symlinks. A complete successful scan refreshes file presence without deleting catalogue entries or personal history. If a scan fails or reaches the 500-file PoC limit, it does not mark previously known files absent. The streamer checks both profile visibility and the file’s current physical path. Content URLs contain file IDs, never arbitrary paths.

The demo anthology deliberately reuses the same two trailer payloads as the movie entries. Playback-source counts are catalogue references, not a physical file count or a storage estimate. There is no reclaimable-space calculation in this PoC.

Real scanned media is unclassified by default. Unknown age ratings are not silently treated as child-safe. Administrator classification is native. Demonstration ages have no authority outside the sample library.

## Personal interests and requests

`interests` associates a title with a requesting profile; `acquisitions` deduplicates title-level acquisition intent. Withdrawal retains the interest record and does not remove anyone else’s interest. Limits count distinct household titles requested during the day, including withdrawn requests. More profiles do not multiply a household’s allowance.

Optional native Prowlarr/qBittorrent connectors now attach through the acquisition layer; they are disabled without server configuration. Availability follows actual present/readable files rather than an optimistic request status. The UI distinguishes available media, recorded requests and an unconfigured acquisition connection. Future adapters need explicit states for search, download, validation, language, subtitle readiness and failures.

Request confirmation queries the same rolling household allowance enforced on submission. Personal request activity records creation, withdrawal and re-requesting, retaining the interest ID. History/detail endpoints filter by the active profile and current content restrictions. Shared acquisition events omit other profiles’ personal activity; aggregate interest counts expose no names. Only known request timestamps are backfilled for older interests.

`acquisition_previews` stores demo stages separately from acquisitions and physical files. Only the demo household owner can simulate stages for sample titles with an active personal request. The preview schema/API cannot report ready or 100% completion. A present file takes precedence over simulated status; withdrawal takes precedence for that profile alone. Retry is an explicit demo operation restricted to failed requests. Configured native acquisition state takes precedence over preview stages. Production deployment and live-service validation remain outstanding. The request list polls every 15 seconds and tracking pages every 10 seconds while active; query keys and requests remain profile-scoped.

Recommendations use only that profile’s explicit requests, saved list and known viewing state. Missing history is unknown. Scores are heuristic and explained; they confer no authority to delete, restrict, or override explicit interests.

## Playback contract

The native session contract owns source identity, physical-root authorization, device/profile binding, audio/subtitle enumeration, duration and adaptive levels. Every resource rechecks the current profile and source fingerprint. Availability uses the same readable physical-path check as playback, so a moved or forbidden file cannot remain ready merely because its path exists.

Auto produces aligned, independently decodable eight-second H.264/AAC segments on demand, with software FFmpeg encoding, a bounded derived cache, worker concurrency and cancellation. HLS.js runs lazily with its worker, estimates actual delivery bandwidth and buffer, lowers quality after stalls/decoder pressure and permits cautious recovery. A persisted profile cap limits Auto; there is no LAN bandwidth override. Native HLS is a fallback. Remux preserves H.264 video while selecting/converting audio, with keyframe-aware seeks; Original keeps byte-range streaming. These modes do not change source files.

Exact-language and audio-role preferences are profile-owned and independently updated. Embedded text captions can be extracted as WebVTT; bitmap captions remain unavailable until burn-in/rendering support exists. Generic Portuguese is never promoted to pt-PT. Extraction/selection does not perform subtitle verification or repair; Subtitler remains separate and unchanged.

Progress/completion survives file loss and episode transitions retain preferences. Private playback metrics record actual first-frame delay, stalls, bandwidth, buffer, rendition and decoder drops separately from viewing completion. These measurements are evidence, not retention policy. See [playback](playback.md) for configuration, resource bounds and unverified platform cases.

## Requirements retained for later acquisition/retention work

- Families can share a library while keeping independent ranking and history. Request attribution is not a per-request access restriction.
- Children/family films below age 12 require Portugal Portuguese audio and explicit PT-PT release evidence, sourced only from the PT-PT indexer through Prowlarr. Missing certifications require classification/fallback, including the established exceptions. No connector may send such requests until those rules are represented and enforced.
- Older-audience films use original audio. Subtitler owns subtitle workflows, not audio tracks. Subtitle languages remain configurable, with pt-PT distinct from pt-BR and generic Portuguese.
- Preserve existing subtitle provenance, rejection history and feedback. Inspect/verify existing captions, repair synchronisation, search configured providers, verify candidates, then generate only as a last resort and verify again.
- No paid model integration is part of this PoC. The existing $2-per-UTC-day fallback authorisation belongs to the existing subtitle workflow, not a new unlimited app budget. Never copy maintenance credentials into this repository.
- Retention requires an administrator KEEP PERMANENTLY override, explicit interests and trustworthy activity. Unknown history must block assumptions of inactivity.
- Seed ratio/time and per-tracker obligations need explicit policy. Titles, editions, episodes, payloads, season packs and cross-seeds need mapping before removal can be considered.
- Unlinking a library hardlink may free zero bytes. Actual allocated/reclaimable bytes must account for every physical backing path/inode, downloader reference, shared payload and MergerFS placement.
- Future removal must coordinate acquisition monitoring and download clients to prevent immediate reacquisition. Catalogue and personal history survive removal. No automatic deletion policy is currently approved or enabled.

## Movie, series and IPTV parity increment

Native favourites and played controls are profile-owned. Series controls operate on known episodes; marking unwatched resets that profile’s resume positions. Next-up and automatic progression respect chronological gaps rather than skipping an unavailable episode. A separate request-scope availability value is shared by title, home feed and request DTOs, so partial series do not appear in the fully ready request shelf.

`request_decisions` retains each interest’s selected seasons (or null for all seasons including future additions), review state and reviewer note. `request_policies` controls approval of new/scope-changed requests by household. Existing records default to approved; policy changes do not rewrite them. Only the native administrator’s manager profile can inspect the cross-household queue, alter policies or review requests. Requester histories remain separate; decisions do not become playback access restrictions. Configured acquisition dispatch additionally requires current approval, policy and administrator authorization.

IPTV is native: channel metadata, guide entries and favourites belong to Lantern. Stream addresses/configuration are not returned in DTOs or persisted in the catalogue. The server resolves configured M3U/XMLTV sources, retains stream addresses in memory and checks explicit HTTP origins on redirects and HLS resources. Source credentials use runtime-only requests; relative resources preserve same-origin Basic authentication. Opaque AES-GCM resource tokens bind channel/profile/expiry, with an independently bounded cache keeping playlist resource addresses stable across refreshes. Every media request still authenticates the active profile and checks channel restrictions. Process restart requires a channel retry.

The guide loads bounded pages and now/next payloads; detailed schedules are separate. Import builds a guide-ID index rather than scanning the complete programme list for each channel. Failed refresh preserves the last successful data. HLS.js is dynamically loaded only for HLS playback and transmuxes in a separate worker; native HLS is a fallback. Codec support, transport-stream remuxing, DVR, provider connection limits, hardware and real-bandwidth adaptation remain distinct acceptance criteria in the parity tracker.

## Next evidence needed

Real Samsung model/year and device tests; HEVC and audio codec coverage; external subtitles and episode transition behaviour on the actual hardware; authentication migration against a disposable real Jellyfin instance; provider metadata and existing history mappings; live acquisition policy adapters; HDR, high-frame-rate and hardware-accelerated playback measurement. None of these are established by a Chromium demo.

## Provider metadata and native identities

TMDB is a metadata adapter, independent of Jellyfin. Search/detail calls use server-side bearer authentication with bounded responses, request timeouts, no credential-bearing redirects and a bounded five-minute shared promise cache. Provider errors never echo upstream response bodies. Client DTOs contain normalized metadata and fixed-CDN artwork addresses, not provider tokens.

`title_metadata` uniquely links a native title to a provider kind/ID; `title_seasons` records expected episode counts independently of loaded episode rows. Native episode IDs survive repeated season loads. Concurrent imports converge on one native identity; explicit links cannot steal another title's identity. Files already scanned retain their path/title/episode mapping when metadata renames a title. Ambiguous matches stop scanning instead of selecting an arbitrary catalogue entry.

Admin `title_overrides` preserve explicit age decisions across refresh. Only recognized certifications from the configured territory establish an automatic age classification. Unknown certifications remain unknown; children cannot import or discover unclassified titles. Existing locally numbered series require a future explicit scene/broadcast mapping, rather than silently replacing local numbering with provider numbering.

## Native activity and viewing evidence

`issues` and append-only `issue_comments` preserve reporter/episode scope, replies and state transitions. Reports are private to the reporting profile and native administrator managers, with current content visibility rechecked on reads and writes. Reporters cannot claim an administrator-only resolved/in-progress state. They can explicitly close/reopen their own reports. In-app notification events go to the reporter or administrator manager profiles, never unrelated household profiles.

`notifications` uses per-profile unique event keys and independent read timestamps. Inbox polling materializes native request review events and file-backed scope availability idempotently; simulated stages cannot produce ready notices. Availability notices are distinct from audio/subtitle verification. No external delivery provider, email/push sender or scheduler was configured. The personal inbox returns 100 recent entries with a full visible unread count; report lists return 100 threads and each thread is bounded to 500 replies.

`viewing_sessions` records profile/item-scoped playback correlation keys and explicit manual actions separately. Progress writes and session updates are transactional; a correlation key cannot move between media items. Playback heartbeats preserve one session and completion evidence, while a new player mount creates another. Legacy callers without a key use a bounded 30-minute grouping fallback. Session positions are user/client reports, not elapsed watched time or proof of every frame viewed. Old progress is not backfilled into fictitious history, and unknown upstream history remains unknown for retention purposes. File loss does not remove history. Full-series manual completion requires all expected episode metadata, rather than marking only an initially loaded season and implying whole-series completion.

## Acquisition policy, payloads and reviewed import

The acquisition adapter owns `acquisition_policies`, `download_jobs`, `download_files` and append-only `acquisition_audit`. It uses the official Prowlarr search/proxy contract and qBittorrent Web API login/add/info/files endpoints. Credentials and private proxy links live only in server configuration or bounded in-memory search/session caches. Browser DTOs contain opaque candidate IDs and normalized evidence; persisted snapshots exclude provider URLs and credentials. A source identity and current policy are rechecked before dispatch, along with approved personal interest and selected native season scope after network waits. Native account administration is enforced independently of shared library visibility.

Title identity requires a matching provider ID or a complete title/year token match. Identity words are excluded from audio-label evidence. Known children’s titles and missing-certification family/animation fallbacks retain the PT-PT route; all other unknown ratings block acquisition. PT-PT indexer definition and configured ID plus explicit PT-PT release evidence are conjunctive requirements. Quality policies have no invented default resolution floor/cap and no tracker seeding thresholds.

Torrent info hashes are calculated from raw bencoded info bytes or validated magnet BTIH values. Pending/unknown outcomes are idempotent and reconciled before further action. An existing payload is adopted through read-only client queries without mutation. Definitive rejection can be retried; missing imported files can be acquired again under the same native association. Previously mapped files are marked unavailable during replacement; the physical data and historical records are not deleted. File-independent interests and progress survive every stage. Shared-payload/cross-seed and edition migration still need richer mapping before any retention work.

The payload root has an explicit server/client path mapping. Completed file paths are confined by realpath, and each series file maps to a known native episode within the selected scope. No scene-number parsing silently rewrites broadcast/native identities. FFprobe validates streams, nominal resolution (including wide cropped frames/portrait orientation) against both policy and release claims, and language evidence. Ambiguous language/variant cases require recorded administrator verification. Import writes native catalogue references only; it does not move payloads, create duplicates, alter audio, set seeding limits, cancel other people’s interests or dispatch a subtitle worker. Existing subtitle validation/provenance remains a separate pending integration.

Native status reconciliation is throttled and shared by concurrent page reads. It retains last-known state on service failure instead of inventing completion. The optional persistent worker now schedules release selection, downloader reconciliation and unambiguous movie import independently of page reads. Source-specific native/scene rules now support unambiguous numbered episodes and packs. Combined/absolute/date episodes, edition upgrades, existing-identity correction and subtitle verification remain required for full unattended parity. Implementation references: [Prowlarr API schema, pinned source](https://github.com/Prowlarr/Prowlarr/blob/71c5435cf81b957c748080433ba3e4e4057cd779/src/Prowlarr.Api.V1/openapi.json), [Prowlarr search/proxy mapping](https://github.com/Prowlarr/Prowlarr/blob/71c5435cf81b957c748080433ba3e4e4057cd779/src/Prowlarr.Api.V1/Search/SearchController.cs), [qBittorrent 5.x API](https://github.com/qbittorrent/qBittorrent/wiki/WebUI-API-%28qBittorrent-5.0%29).

## Durable background work

`background_jobs` stores native acquisition and periodic library/IPTV work with due times, durable payload IDs and exclusive leases. SQLite transactions claim a job; a heartbeat renews ownership. A worker that loses its lease cannot dispatch or write a replacement worker's result. Interrupted/uncertain submissions retain their downloader association and reconcile by hash after recovery. Claims are bounded to one executing job per process, with one live claim per job across connections. Input fingerprints wake completed/review jobs when policy, approved scope, native episodes or physical availability changes; a rolling 200-title scan avoids a permanent catalogue cutoff.

Automation is off by default. Enabling it records the native administrator profile. Current household/profile permissions, approval and configuration are revalidated at execution and before acquisition effects; async execution context propagates cancellation/lease checks through connector calls and import commits. Public demo profiles cannot configure real automation. Shutdown aborts scoped network requests and stops workers. Production startup initializes the worker without a browser visit. Development initializes it on the first server request, with old workers stopped on hot reload.

Transient failures retain last-known state and back off from 30 seconds to one hour; successful work resets that failure streak. Missing language/classification/mapping evidence waits for explicit review. Periodic IPTV failures preserve previous channels/guide data and report retry. Library refresh updates catalogue presence, never source files. Job history and payload history remain independent of personal request attribution. This worker does not manage subtitle/audio files, seeding rules, retention or deployment.

## Source numbering and file provenance

`series_sources` binds a native series to a library or Prowlarr indexer namespace, optionally restricted to a literal release-group suffix. More specific suffixes override broader rules, including explicit review-only exceptions. Native mode uses known native coordinates; alias-only mode uses `episode_aliases` without an identity fallback. Aliases are one-to-one within a source and may explicitly block a coordinate. `series_source_seasons` records reviewed pack coverage; a single known alias does not certify the rest of a season. Rule, alias and coverage changes append versioned `series_matching_audit` evidence and invalidate acquisition snapshots.

Planning maps source releases into the approved native scope and queries source season numbers derived from missing native episodes. It does not substitute native/broadcast numbers into a scene lookup. Every selected downloaded video must map uniquely inside the reviewed release scope before automatic import starts. Source coordinates, native episode identity, rule revision and evidence persist in `file_episode_sources`; rule changes do not rewrite existing bindings or viewing history. Provider-linked scanner matches require an explicit source rule, and a failed scan retains prior presence. Newly discovered unlinked local series still establish their own local numbering; merging those identities with provider catalogues remains a separate explicit migration.

Request playback links now carry a native episode inside the request's seasons. Catalogue/home selection and resume anchors for non-first seasons remain a personal-media follow-up; this increment does not claim those aggregated flows are complete.
