# Native iPhone, iPad and Apple TV clients

`clients/apple/` holds native SwiftUI clients for iPhone, iPad and Apple TV, plus a shared, testable Swift core (`LanternCore`). They use Lantern's native device contracts — pairing, profiles, catalogue, feed, title presentation, playback, progress, ownership, live leases, catch-up and recording viewers — and play media with AVFoundation's `AVPlayer`. They are not a WebView wrapper.

> **Status.** The redesigned SwiftUI client (Home, Library, Search, Saved, title detail with seasons and versions, Live TV guide and recordings, player HUD, updates and profile/server management) is implemented in source through slice B6 and two rounds of review fixes. On the Linux host, Swift 6.4.3 ran **154 `LanternCore` tests with 0 failures** (`swift test -j 4 --package-path clients/apple --scratch-path <disk-backed>`), including all 148 contract vectors and the Apple release, artwork policy, catalogue, presentation, guide-clock, connect-link, server-registry, update-schedule, update-coordinator, visit-memory and security regression suites. Every Swift file in `App/Shared`, `Core/Sources/LanternCore` and `UITests` passes `swiftc -frontend -parse` for `arm64-apple-ios17.0` and `arm64-apple-tvos17.0` (UITests for their own platform), and `scripts/generate-xcodeproj.py` regenerates `Lantern.xcodeproj/project.pbxproj` byte-identically on repeat. **This is not an Apple build or device result. Apple SDK compilation, Xcode target linking, simulator/device acceptance and installs remain pending.** No SwiftUI file, Xcode target, simulator or device has been compiled or run with an Apple SDK here; AVPlayer timing, Keychain, signing, distribution and physical interaction remain unverified. [Required validation](#required-validation) lists what remains.

The web application remains the place for household administration, requests, DVR scheduling and advanced settings.

## Layout

| Path | Contents |
| --- | --- |
| `Package.swift` | SwiftPM package for `LanternCore` and its tests (`swift test` on macOS or Linux). |
| `Core/Sources/LanternCore/` | Strict JSON, origin parser, strict HTTP client, DTO readers, playback/session/capability/ownership/relay lifetimes, Keychain credential store, artwork policy, Apple release/update scheduling, connect links, catalogue and presentation readers, `GuideClock` and server registry. |
| `Core/Tests/LanternCoreTests/` | XCTest suites. `Fixtures/contract-vectors.json` holds the 148 reference vectors (SHA-256 `4ad61a95…a1a9`). `Fixtures/contract/` holds recorded production-handler replies. `Fixtures/apple/` holds valid and invalid Apple release fixtures. |
| `App/Shared/` | Shared SwiftUI app for iOS/iPadOS and tvOS: theme and motion tokens (`LanternTheme`), brand views (`BrandViews`), navigation shell (`ShellViews`), profiles and update card (`ProfileViews`), Home (`HomeViews`), Library/Search/Saved (`LibraryViews`), title/episode/version views and mutations (`TitleViews`), Live TV and recordings (`TvViews`), player and preparation/stopped screens (`PlayerViews`), controller (`PlayerController`), launcher (`PlaybackLauncher`), updates (`UpdateCoordinator`), credential-safe artwork loader (`Artwork.swift`), connection/profiles (`ConnectViews`), model/navigation (`AppModel`) and app entry (`LanternApp`). |
| `App/iOS/Info.plist`, `App/tvOS/Info.plist` | Per-platform app configuration, version macros, font registration, local-network wording and the iOS `lantern` connect scheme. |
| `UITests/iOS/`, `UITests/tvOS/` | XCUITest suites. iOS uses touch; tvOS uses `XCUIRemote` only. Fixture journeys skip only when `LANTERN_FIXTURE_ORIGIN` or `LANTERN_FIXTURE_PROFILE` is missing; configured fixture failures fail the test. |
| `Lantern.xcodeproj` | Generated, committed project with shared schemes `Lantern-iOS` and `Lantern-tvOS`. |
| `scripts/generate-xcodeproj.py` | Regenerates the project deterministically (Python 3 standard library). Normal builds do not need it. |
| `scripts/check.sh` | Mac build and test runner that writes logs, result bundles, toolchain versions and app hashes. |

Each platform has its own framework, app, unit-test and UI-test targets, all built from the same source files. `LanternCore` is also tested unhosted on Linux with Swift 6.4.3.

## Deployment targets

The targets are iOS/iPadOS 17.0 and tvOS 17.0, with Swift 5 language mode. The code uses Observation (`@Observable`), `onChange(of:){ old, new in }`, `MainActor.assumeIsolated`, `Duration`/`Task.sleep(for:)`, `URLSession.bytes(for:delegate:)` and loopback-bound `NWListener`. The macOS 14 package platform exists only so `swift test` can run the core on a Mac.

## Design system and shell

- **Tokens and motion.** `LanternTheme.swift` defines fixed sRGB tokens (canvas, navigation, panel, elevated, pressed, art placeholder, divider, outline, primary, secondary, muted, faint, amber, amberPressed, onAmber, success, danger), Manrope/DM Sans variable-font loading with Core Text `wght` axes and Dynamic Type scaling, system rounded/regular fallbacks, and responsive metrics for compact iOS, regular iPad and tvOS. Dark appearance and amber tint are set once at the root. Reduced Motion removes scale and hero crossfade animation.
- **Brand and primitives.** `BrandViews.swift` supplies the flame wordmark, diagonal-gradient profile avatar with fixed face geometry, and deterministic poster fallback. `Components.swift` supplies buttons, icon actions, hero scrim, progress line, rails, poster/continue cards, filter pills, empty states, inline failures and skeletons.
- **Navigation shell.** `ShellViews.swift` renders the four destinations — Home, Library, Live TV and Saved — as a compact iPhone bottom bar (48-point top bar with wordmark and profile, 56-point bottom bar plus safe inset), an iPad `NavigationSplitView` sidebar that collapses in narrow widths, and a tvOS top row with focus section, selected indicator and profile. Tabs carry `tab-home`, `tab-library`, `tab-tv`, `tab-saved`; profile controls carry `profile-menu`.
- **Session and visit identity.** `AppModel` remains the navigation authority: one mounted destination, history limit 40, transient routes excluded, generation-based view identity, profile-scoped per-visit catalogue criteria, selected seasons, Live TV guide filters, scroll anchors with the actionable focus ID for Home, Library, Saved, Recordings and the channel list (`VisitMemory` in `LanternCore`), and visit rotation on connection/profile invalidation. Reselecting the active root tab forgets that root’s saved position; returning from a detail page scrolls to the saved item and, on tvOS, binds focus to it once its row is loaded. On tvOS every non-root shell page maps Menu to Back. Per-title watch-later and watched mutations are serialized through the model. Selection/confirmation screens are owned by `ShellView` and `ProfileViews`.

## Home

- `HomeView` loads `GET feed` (`Feed.read`) and, when `bootstrap.recordingsConfigured`, `GET recordings?continue=true&limit=12` (`Recordings.read`) concurrently. Recording paging advances opaque cursors through at most three pages to fill the rail when filtering leaves empty pages; each request settles independently. A recording failure leaves the rest of Home intact, and a failed feed shows Retry, Browse Library and Live TV plus any independently loaded recordings.
- Spotlight chooses `featured`, then the first `continuing`, `nextUp` or available `recent`, and hides when empty. Wide layouts place art on the right 68% with focal crops and horizontal/bottom scrims; phones use full-width art with top and bottom scrims. On tvOS, focusing a Home card for 250 ms crossfades the hero to that card's metadata, guarded by the focus ID and cancelled on focus change; focus never autoplays or mutates. Reduce Motion crossfades as a simple state change.
- Rails appear in this order, hiding empty rows: Continue watching (16:9 backdrop, amber progress), Next episodes (joined by `playEpisodeId`), Recordings to finish, Watch later (`watchLater`, falling back to `GET list` only when the field is absent, with See all to Saved), Picked for {name} (`recommended` with `reason`), For the family, Newest available (See all sets Library sort newest) and Ready to watch (entries not already represented above). iOS supports pull-to-refresh; tvOS exposes an explicit Refresh. Views reload on return from playback or successful mutation.
- Spotlight Play/Resume goes through the shared `PlaybackSelection`, which re-reads the title and versions before opening playback.

## Library, Search and Saved

- `LibraryView` loads `GET catalogue/page?library=true&offset=0&limit=48&sort=newest` and `GET catalogue/facets` independently; basic search and filters remain usable if facets fail. The paging state uses `CataloguePager`, validates echoed offset/limit and item counts, deduplicates by ID, and ignores stale responses from an older query revision.
- The sticky heading shows the result count and a `filters` button with active count badge. Inline 48-point `library-search` has a clear control, no autocorrect, 300 ms debounce, immediate submit and stale cancellation. A nonempty trimmed search sends `q` and `library=any`; otherwise `library=true`. Segmented All/Films/Series plus horizontal active filter chips with remove controls and Reset drive queries.
- `CatalogueFiltersSheet` edits draft Available only, Watch status, Liked only, Genre, Year, Source library (including Offline/Unavailable status) and Sort (newest/oldest/name), with Apply, Clear and Cancel. iOS presents a sheet; tvOS presents a trailing side panel through the shared presenter also used by the episode and profile panels: the page and tab bar behind it are disabled, focus is reset into the panel on presentation, Menu dismisses it and focus returns to the control that opened it. Cancel preserves applied criteria.
- `CatalogueGrid` renders responsive 2:3 poster tiles (3 columns on phones, 2 at accessibility sizes, 3–6 on iPad, 6 on tvOS), loads the next page as the last six tiles approach visibility with an accessible **Load more** fallback, and keeps existing rows with inline Retry on append failure. It never initiates playback directly from a tile: every tile opens `.title(titleId:)`.
- `SavedView` loads `GET list` via `Title.readList`, uses the same grid with remove controls and a calm empty state (“Save something to watch later” + Browse Library). Removing verifies the echoed `saved:false`; uncertain outcomes re-read before another tap is offered, and success invalidates Home, Saved and title surfaces.

## Title, seasons and versions

- `TitleView` loads `GET titles/{id}` immediately and verifies the returned ID. Optional `GET titles/{id}/presentation` supplies tagline, overview, backdrop, runtime, genres, studios, networks, languages, certification, cast/crew and local-only related `titleId` entries; a presentation failure never blocks playback or changes rating restrictions. Cast images use the same policy-backed artwork loader with initials fallback.
- Layout uses a full-bleed backdrop occupying roughly the top half of the viewport with top and bottom scrims, a safe-inset Back button, and title/metadata at the transition into canvas. The compact action row has an amber Play/Resume/Next (or Details/Choose), circular `save-title` Watch later, circular `mark-watched` check and circular Versions control, with explicit **Play from the beginning** on resumed items.
- `SeriesBody` provides season pills ordered with Specials last, defaults to `playSeason` then the first ordinary season, saves the selection per title/visit, loads `GET titles/{id}/presentation/seasons/{n}` only for the active season, joins ready `episodes[]` by `episodeId`, and falls back to local episode labels for unmapped data. Unloaded seasons show their status and Retry. Tapping an episode opens `EpisodeView` in a sheet on iOS or a trailing panel on tvOS; direct `.episode(titleId:episodeId:)` routes remain standalone.
- `PlaybackSelection` re-reads detail if needed, fetches `GET media-versions/{id}` (or `?episode=...`), verifies title/episode/item binding, honors `list.preferred` and each version's `resumePoint`, routes to version choice when `selectionUnavailable` is set, and builds `.preparing(.vod(...))` exactly as the existing launcher expects. It never synthesizes file IDs, media URLs, modes or progress grants.
- `VersionsView` lists actual version summaries, selected check, per-version resume, reviewed-range and joined-episode notices, with an explicit empty state.
- `TitleActions` performs serialized per-title watch-later (`POST titles/{id}/watch-later`, requiring exact echoed `saved`) and watched mutations (`POST watched/{id}`, optional `episodeId`, requiring `{"ok":true}`). Whole-series watched changes require confirmation with distinct `reviewedEpisodeIds` (1–1000), all seasons loaded with complete counts, and reload for fresh review on 409; otherwise the action is disabled with a reason while episode edits remain available. Successful mutations refresh affected surfaces.

## Live TV, guide and recordings

- Live TV has a Channels / Recordings segment; Recordings is also directly reachable from Home. The guide supports search, All/Favorites/group chips and `GET tv?limit=100` (`q`, `group`, `favorite=true`). If `more` is returned, requests replace the page with successively larger limits up to 500 and then prompt for a filter. Not-configured, demo, no-results and temporary provider-warning states are distinguished.
- `GuideClock` computes server time from the server timestamp plus monotonic elapsed time; progress is shown only for valid positive intervals with an end, and omitted when the end is missing. The guide updates elapsed time every 5 seconds, refreshes every 30 seconds, refetches at programme/access boundaries and on foreground return, and respects `playbackAllowed` and `available` independently. Restricted programmes show generic wording without synopsis, art, timing-derived titles or play actions.
- `ChannelTile` presents channel number/name/group, Now title with thin progress and Next time/title; wide layouts align Now and Next columns.
- `ChannelView` loads `GET tv/channel/{id}`, shows Now/Next and upcoming programmes, toggles favorites with `POST tv/favorite/{id}` requiring `ok:true`, and loads Catch-up with `GET tv/catchup/{id}?cursor=...`. Catch-up pagination validates protocol 1, appends only advancing pages, keeps the provider-alignment notice and offers Refresh/retry; Watch live always goes through the fresh recheck in `PlaybackLauncher`.
- `RecordingsView` pages `GET recordings?limit=50` with escaped `nextCursor`, preserves server order, offers **Older recordings** and inline retry even for sparse pages, and hides restricted labels. `RecordingView` reloads `GET recordings/{id}` to revalidate availability, viewer mode and resume before `.preparing(.recording(...))`. Scheduling/admin actions are omitted.

## Player HUD and playback

- `PlaybackLauncher.open` remains the only playback launcher. Only `VideoSurface` binds `AVPlayer` to `AVPlayerLayer` (`.resizeAspect`); no view talks to `AVPlayer` directly.
- `PlayerScreen` composes `PlayerHUD`, `TransportControls`, `PlayerOptionsPanel` and `StoppedView` over the unchanged video surface. The top black-to-clear scrim holds `player-back`, title/episode heading and a compact LIVE/RECORDING/CATCH-UP badge. The center row has −10 s, prominent `play-pause` and +30 s (skips hidden for live). The bottom scrim has monospaced elapsed/remaining (`position`), a slim amber scrub track, context options and notices.
- On iOS, dragging the scrub track previews a local candidate and commits once on release only when the attempt is still verified, non-live and has a finite positive duration; previews never call the saver. On tvOS, discrete remote skip actions and an adjustable accessible scrub control are used instead of a touch slider. Seeking goes through `PlayerController.seek(toContent:)`, which uses the content clock, upper bound `max(0, duration − 1)`, `mediaClockOffset`, exact seek tolerance, rejects non-finite/closed/live attempts, and keeps relative skip for unknown durations. Save progress remains verified-only every 10 s, on pause and teardown.
- Options: Audio only for adaptive VOD; Captions using credentialed WebVTT `selectCaption` and `BurnIn.choices` for bitmap tracks (All/Forced only/reason, explicit reopen, adaptive-only); Quality caps `nil/2160/1080/720/480/360/240` only for non-direct VOD; Original/Auto only for direct-allowed non-range, non-parts, non-burned versions; Version via `switchVersion`. Preference mutations re-check the captured ticket, visit ID and `model.player === controller` after every await before reopening playback.
- More opens Playback Info with mode, version, selected tracks, known resolution, decoder evidence notice, range/parts details, live/recording/catch-up mode notes — never raw session tokens, relay URLs or credentials. Critical notices and player errors stay visible outside More.
- Captions lift above controls, safe areas and panels, and remain visible when the HUD fades. The HUD auto-hides after three seconds only while playing with no open panel, active scrub, error, completion, VoiceOver exploration or recent focus interaction.
- Preserved lifecycles: preparation/cancel/retry at the last verified position, completion actions, playable-only Next episode, Catch-up **Play again** and `return-live` **Return to live** as a fresh live attempt after closing catch-up, and plain live read-only programme bar. `StoppedView` preserves `stopped-message`, `retry` and `back`.

## Credentialed media transport

Apple identifies `AVURLAssetHTTPHeaderFieldsKey` as unsupported, cookie matching does not isolate credentials by port, and a resource-loader delegate cannot hand MPEG-TS HLS segment bodies to AVPlayer. The app uses none of them.

Each playback attempt creates its own loopback relay (`Relay/LoopbackRelay.swift`). AVPlayer only sees `http://127.0.0.1:<port>/c/<capability>/h/<handle>[.ext]` URLs; the relay fetches the real resource with a strict ephemeral `URLSession` using the exact Lantern origin, device authorization, selected profile and `X-Lantern-Request: 1`.

- Binding uses `NWListener` with `requiredLocalEndpoint` 127.0.0.1:any, `requiredInterfaceType = .loopback`, `acceptLocalOnly`, no peer-to-peer and a 127.0.0.1 peer check.
- Every attempt has a random 128-bit capability and random handles for admitted resources only. Admitted roots and playlist descendants must stay on the exact origin, under `/api/`, and under the attempt prefix (`/api/playback/<session>/`, `/api/recordings/<id>/`, `/api/tv/stream/`, `/api/tv/catchup/stream/<lease>`). Guessed handles, other capabilities and stopped relays return 404 or nothing.
- Requests are body-less `GET`/`HEAD`, exact `Host`, at most one `bytes=` range, 16 KiB head cap, 10-second deadline, at most 12 connections, and connection-close responses.
- The relay rewrites all AVPlayer-followable URIs (variants, segments, `EXT-X-MEDIA`, I-frame streams, rendition reports, maps, keys, parts and preload hints); unsupported playlists/keys/URIs are refused whole. Redirects are always refused and credential-bearing requests never leave the Lantern origin. Media streams with back-pressure (pause above 2 MiB queued, resume below 512 KiB). `stop()` cancels the listener, connections and upstream tasks.

This design uses supported APIs but **has not yet been proven with AVPlayer** on an Apple device or simulator. That remains in [Required validation](#required-validation).

## Connecting, credentials and profiles

- **Server address.** The viewer enters an exact origin; the parser refuses paths, queries, fragments, user info, backslashes, non-ASCII hosts, ambiguous IPv4 spellings and public cleartext. Plain `http://` requires the explicit local-network opt-in and is accepted only for loopback, RFC 1918, link-local, ULA, `localhost` or `.local` hosts.
- **ATS and local network.** The only ATS exception is `NSAllowsLocalNetworking` (127.0.0.1 relay and explicitly chosen local HTTP); there is no arbitrary-load exception.
- **HTTP session.** Ephemeral `URLSession` with no cookie/credential/URL cache, no waiting for connectivity, TLS 1.2 minimum, delegate refusing every redirect and non-trust auth challenge, 8 MiB reply cap, one GET retry only.
- **Pairing.** `POST tv-pairing` with the platform label, eight-character code display, polling `tv-pairing/status` with `LanternPair`; the token is never displayed or logged. Pairing code stays inside the screen task.
- **Remembered credential.** Optional Keychain generic password with `AfterFirstUnlockThisDeviceOnly` and non-synchronizable, bound to the canonical origin and grant expiry; migration from legacy v1 is verified before removal, and once the legacy slot is retired a durable marker keeps it from ever being read again, even when the newer copy is unreadable; an unreadable store fails closed instead of falling back or rolling back; no token in defaults. On failure the connection lasts only the visit and says so.
- **Restart and outages.** Saved credentials are validated with `bootstrap`, then `profiles/clear` opens the picker; no silent profile adoption. Outages keep the credential and offer Retry, Change server and explicit local-only removal.
- **Profiles and PINs.** Picker shows enabled profiles, lock badges, age limits and household; PIN entry clears after each attempt/background/profile transition, never stored or spoken; any 401/403/409 re-reads bootstrap under the originating identity; profile-scoped state is cleared before another profile appears.
- **Servers.** `ServerRegistry` remembers up to 12 canonical origins with per-origin Keychain vaults; switching outside playback cancels work, closes sheets, rotates visit state, releases the old connection and starts the chosen origin's bootstrap. Disconnect confirms, revokes via `tv-devices/disconnect`, then removes the local copy; failure offers Remove from this device only with an unrevoked-grant warning.

## Updates and distribution

The client-side update coordinator (`LanternCore/UpdateCoordinator.swift`, driven through the `DistributionTransport` boundary so its ownership, cancellation and stale-release rules run under the package tests; `App/Shared/UpdateCoordinator.swift` holds only the build context and system opener) and pure contract readers (`AppleRelease.swift`, `UpdateSchedule.swift`, `ConnectLink.swift`) implement the documented server OTA and AltStore/SideStore distribution protocol:

- A release JSON at `GET /api/apple-app/release` must validate schema 1, bundle identity, build/version/OS rules, SHA-256, size, HTTPS home origin and `distributionKind` (`adhoc`, `enterprise` or `sideload`). The authenticated IPA is downloaded from the server path; updates are offered only from the installed build's trusted HTTPS home (compiled `LANTERN_HOME_SERVER`), never from an arbitrary added server or inbound link.
- Checks run after paired bootstrap/launch and when six hours have elapsed on an eligible foreground state, with a manual Check for updates control, 12-second timeout, one in-flight request and 30-minute retry after transport failure. State pauses outside eligible pages/background/player/PIN/picker and never shows a modal over playback or steals focus.
- OTA actions request a short-lived profile-authenticated install ticket (`POST /api/apple-app/install-ticket`), rebuild the manifest URL from the trusted origin, hand it to iOS via `itms-services://`, and explain that success means only “Handed to iOS” until the next launch confirms the build. Release-change 409 refreshes metadata; expired links require a fresh POST.
- Sideload builds (AltStore Classic/SideStore) can enroll a private store source with explicit disclosure, list grants and revoke them; no silent enrollment and no native OTA cross-channel authorization. The store source URL is a revocable private link, never a device credential.

The server-side `/api/apple-app` handlers, signed IPA packaging tools and deployment procedures are part of the server release track described in the implementation plan; they are not present in this client checkout and have not been deployed or exercised by this Linux verification. Registering device UDIDs, provisioning profiles, signing identities, trusted TLS, AltStore/SideStore refresh and real system installs all require Mac/Xcode and physical Apple hardware validation.

## Supported journeys and explicit gaps

- **Supported in source:** four-destination shell; Home feed/rails/recordings/spotlight; Library paged catalogue, search/facets/filters, Saved and watch-later removal; title detail with presentation, seasons, episodes, versions, quick play, watched/save mutations; Live TV guide with clock/boundaries/favorites, channel detail, catch-up paging and recording detail; player HUD with scrub preview/commit, audio/captions/quality/version/More info, completion/Next/Play again/Return to live; profile/server/PIN/connect-link screens; iOS update card and AltStore grant controls.
- **Gated off on Apple:** live timeshift (`clock=1`) is never sent and no seekable live buffer is drawn. Plain live shows LIVE plus a read-only programme bar; pause/rewind remain unavailable until AVPlayer presentation timing is measured on real devices.
- **Not offered:** live and recording quality caps, live/recording audio or caption selection, admin/DVR scheduling, requests, activity and Watch next administration (use the web app); AVFoundation decoder evidence source; AirPlay, background audio, Picture in Picture, HDR, passthrough and DRM.
- **Still requiring Apple verification:** real SwiftUI compilation/linking, font rendering, AVPlayer relay playback, timing, Keychain/1Password/ATS behavior, VoiceOver/reduce-motion visuals, tvOS focus traversal, screenshots/videos, physical device acceptance and all distribution/install channels.

## Build and test

On Linux with Swift 6.4.3 (prepend the toolchain `usr/bin` to `PATH` and use a disk-backed scratch directory outside `/tmp` and `/dev/shm`):

```sh
swift test -j 4 --package-path clients/apple --scratch-path /path/to/scratch/spm
swiftc -frontend -parse -target arm64-apple-ios17.0 clients/apple/App/Shared/*.swift
swiftc -frontend -parse -target arm64-apple-tvos17.0 clients/apple/App/Shared/*.swift
python3 clients/apple/scripts/generate-xcodeproj.py
```

The SwiftPM manifest is `clients/apple/Package.swift`; `clients/apple/Core` is only the source tree. Apple SDK compilation, simulator UI tests on iPhone/iPad/Apple TV and physical-device acceptance remain pending.

`swiftc -frontend -parse` checks syntax only; it cannot establish Apple SDK type correctness. On a Mac with Xcode and iOS/tvOS simulators:

```sh
cd clients/apple
swift test
scripts/check.sh all
xcodebuild -project Lantern.xcodeproj -scheme Lantern-iOS  -destination 'platform=iOS Simulator,name=iPhone 16' test
xcodebuild -project Lantern.xcodeproj -scheme Lantern-tvOS -destination 'platform=tvOS Simulator,name=Apple TV' test
```

`scripts/check.sh` creates a unique `run.XXXXXXXX` directory under `LANTERN_APPLE_OUT` for every invocation, preserving logs, `.xcresult` bundles, toolchain/SDK versions and app hashes on failures and retries. `LANTERN_FIXTURE_ORIGIN` and `LANTERN_FIXTURE_PROFILE` must point at an isolated fixture (never a production household); both are forwarded to the test runner. Without the fixture variables fixture UI journeys are skipped, not reported as passed; once configured, a missing profile, unapproved code or missing PIN/playable fixture fails visibly. After adding or removing Swift files, run `python3 scripts/generate-xcodeproj.py` twice and commit only identical generated output.

## Required validation

Still open and required before any build or distribution claim:

1. Compile and link all eight targets in Xcode; fix SwiftUI/concurrency/API findings from the Apple SDK. Linux verified only Core tests and syntax parsing.
2. Run `swift test` on macOS and the unit suites on iPhone, iPad and Apple TV simulators, including the relay listener tests and all contract vectors.
3. **Prove the relay with AVPlayer** against an isolated production-handler fixture in simulators: record decoded frames and timestamps for movie Auto/Original/Remux, reviewed range, joined episode, bitmap captions, tracked recording (including AES-128 keys/EXT-X-MAP if present), live and catch-up. Show no request leaves the origin, credentials never appear in AVPlayer-visible URLs, and cancellation/back-pressure stop upstream transfers.
4. Lifecycle and playback journeys: pairing, PIN/locked profile, restart/outage, revoked profile, Disconnect/remove-local-only; Back during preparation, late grants closed, renewal while paused, injected renewal refusal clears picture with no later writes, hide/return Retry, slow final save, failed-save retry, Next episode, Catch-up Play again and Return to live; confirm every session/lease/viewer closes once.
5. UI and accessibility journeys on phone portrait/landscape, iPad regular/split view and TV 1080/4K with synchronized seeded clips: Home rails/focus crossfade, Library infinite paging/search cancellation, Saved remove uncertainty, Title seasons/versions/whole-series confirmation 409, guide clock/boundary refresh/restricted programmes, player HUD auto-hide/captions lift/scrub commit, VoiceOver ordering, Dynamic Type, Reduce Motion, scroll restoration and no prior-profile flash. Verify tvOS remote traversal without focus traps and record before/after clips externally.
6. Distribution on real hardware: trusted HTTPS home, Ad Hoc/enterprise OTA system install and re-open build confirmation, sideload re-signing with AltStore Classic/SideStore (including expiry/refresh, revoke, VPN coexistence), unregistered device/canceled prompt/offline/revoked grant/incompatible OS. Never represent a browser handoff as an installed build.
7. Live timeshift remains a separate gated change: measure AVPlayer presentation timing across clear TS, B-frames, fMP4, native copy/adaptive, seeks, pauses, continuations and expiry before adding `clock=1`.

Simulator results are not physical-device, firmware, distribution, AirPlay, background-audio or DRM acceptance.
