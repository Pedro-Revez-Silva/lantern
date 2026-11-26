# Native iPhone, iPad and Apple TV clients

`clients/apple/` holds native SwiftUI clients for iPhone, iPad and Apple TV, plus a shared, testable Swift core (`LanternCore`). They use Lantern's existing native device contracts — the same pairing, profile, playback, progress, ownership, live-lease, catch-up and recording-viewer routes as the [Android](android.md) and [Samsung](tizen.md) clients — and play media with AVFoundation's `AVPlayer`. They are not a WebView wrapper.

> **Status: source checkpoint, not yet built.** This code has not been compiled, linked, unit-tested, UI-tested or played on any Apple toolchain, simulator or device. It was written on a Linux host that has no Swift compiler, with no Mac attached. Nothing here claims compilation, playback, transport, timing or client acceptance. [Required validation](#required-validation) lists exactly what remains.

The web application remains the place for household administration, requests, DVR scheduling and advanced settings.

## Layout

| Path                                        | Contents                                                                                                                                                                                                                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Package.swift`                             | SwiftPM package for `LanternCore` and its tests (`swift test` on macOS).                                                                                                                                                                                                 |
| `Core/Sources/LanternCore/`                 | Strict JSON, origin parser, strict HTTP client, DTO readers, contract checks, lifetimes, Keychain credential store, captions and the loopback media relay (`Relay/`).                                                                                                    |
| `Core/Tests/LanternCoreTests/`              | XCTest suites. `Fixtures/contract-vectors.json` holds the 148 root-prepared reference vectors (SHA-256 `4ad61a95…a1a9`). `Fixtures/contract/` holds 25 recorded production-handler replies copied byte-for-byte from `clients/android/app/src/test/resources/contract/`. |
| `App/Shared/`                               | SwiftUI app shared by iOS/iPadOS and tvOS: model and navigation, screens, player controller, playback launcher and uncredentialed artwork loader.                                                                                                                        |
| `App/iOS/Info.plist`, `App/tvOS/Info.plist` | Per-platform app configuration.                                                                                                                                                                                                                                          |
| `UITests/iOS/`, `UITests/tvOS/`             | XCUITest suites. iOS uses touch; tvOS uses `XCUIRemote` only.                                                                                                                                                                                                            |
| `Lantern.xcodeproj`                         | Generated, committed project with shared schemes `Lantern-iOS` and `Lantern-tvOS`.                                                                                                                                                                                       |
| `scripts/generate-xcodeproj.py`             | Regenerates the project deterministically (Python 3 standard library). Normal builds do not need it.                                                                                                                                                                     |
| `scripts/check.sh`                          | Mac build and test runner that writes logs, result bundles, toolchain versions and app hashes.                                                                                                                                                                           |

Each platform has its own framework, app, unit-test and UI-test targets, all built from the same source files. That way every scheme builds for exactly one platform.

## Deployment targets

The targets are iOS/iPadOS 17.0 and tvOS 17.0, with Swift 5 language mode. The code uses:

- the Observation framework (`@Observable`), `onChange(of:){ old, new in }` and `MainActor.assumeIsolated`: iOS/tvOS 17;
- `Duration`/`Task.sleep(for:)` and `URLSession.bytes(for:delegate:)`: iOS/tvOS 15–16;
- `NWParameters.requiredLocalEndpoint`, `requiredInterfaceType` and `acceptLocalOnly`: iOS/tvOS 12–13.

Lowering the targets would require replacing Observation. The macOS 14 package platform exists only so that `swift test` can run the core on a Mac.

## Credentialed media transport

Apple identifies `AVURLAssetHTTPHeaderFieldsKey` as unsupported ([Apple developer forums](https://developer.apple.com/forums/thread/671139)). Cookie matching does not isolate credentials by port ([RFC 6265 §8.5](https://www.rfc-editor.org/rfc/rfc6265.html#section-8.5)). A resource-loader delegate cannot hand MPEG-TS HLS segment bodies to AVPlayer ([Apple developer forums](https://developer.apple.com/forums/thread/113063)). The app uses none of them.

Instead, each playback attempt creates its own **loopback relay** (`Relay/LoopbackRelay.swift`). AVPlayer only ever sees URLs of the form `http://127.0.0.1:<port>/c/<capability>/h/<handle>[.ext]`. The relay then fetches the real resource with a strict ephemeral `URLSession`, which talks to the exact Lantern origin with `Authorization: LanternDevice …`, `X-Lantern-Profile` and `X-Lantern-Request: 1`.

- **Binding.** The relay uses an `NWListener` with `requiredLocalEndpoint` 127.0.0.1:any ([Apple docs](https://developer.apple.com/documentation/network/nwparameters/requiredlocalendpoint)), `requiredInterfaceType = .loopback` ([Apple docs](https://developer.apple.com/documentation/network/nwinterface/interfacetype/loopback)), `acceptLocalOnly` and no peer-to-peer. It also checks that each connecting peer is 127.0.0.1.
- **Capabilities.** Each attempt gets a random 128-bit capability, and each admitted resource gets a random 128-bit handle. Handles map only to resources this attempt admitted: the verified root URL, plus URIs found in playlists the relay itself fetched. Every such URI is resolved under RFC 3986 and must stay on the exact origin. It must also pass `/api/` path admission and remain under the attempt's prefix:
  - movies and episodes: `/api/playback/<session>/`
  - recordings: `/api/recordings/<id>/`
  - live: `/api/tv/stream/`
  - catch-up: `/api/tv/catchup/stream/<lease>`

  Guessed or stale handles, other capabilities and stopped relays get 404 or nothing at all. The device credential never appears in a URL, a response or a log.

- **Request limits.** The relay accepts only body-less `GET`/`HEAD` requests with one exact `Host: 127.0.0.1:<port>` and at most one single `bytes=` range. Request heads are capped at 16 KiB with a 10-second deadline, there are at most 12 connections, and every response closes its connection.
- **Rewriting.** The relay rewrites every URI that AVPlayer can follow: variant lines, media segments, `EXT-X-MEDIA`, `EXT-X-I-FRAME-STREAM-INF`, `EXT-X-RENDITION-REPORT`, `EXT-X-MAP`, `EXT-X-KEY` (`NONE`/`AES-128` only), `EXT-X-SESSION-KEY`, `EXT-X-PART` and `EXT-X-PRELOAD-HINT`. If a playlist uses variables (`EXT-X-DEFINE`), content steering, session data, any other `*-URI` attribute, SAMPLE-AES/FairPlay keys or a URI outside the attempt, the whole playlist is refused (502). Nothing is half-rewritten. Playlists are capped at 4 MiB.
- **Upstream.** Redirects are refused for every credentialed request, including same-origin ones ([URLSession redirect delegate](<https://developer.apple.com/documentation/foundation/urlsessiontaskdelegate/urlsession(_:task:willperformhttpredirection:newrequest:completionhandler:)>)). An upstream 3xx becomes a body-less 502. Only background sessions follow redirects automatically, and the app uses none. System TLS validation is unchanged, and the relay copies only `Content-Type`, `Content-Length`, `Content-Range` and `Accept-Ranges` from upstream.
- **Streaming.** Media is streamed with back-pressure: the upstream task is suspended while more than 2 MiB is waiting to be written to AVPlayer, and resumed below 512 KiB. A peer that hangs up cancels its upstream transfer.
- **Teardown.** `stop()` cancels the listener, every connection and every upstream task, and clears the handle table. Each player releases its relay during its own teardown.

This design rests on supported APIs, but **it has not yet been shown to work with AVPlayer**. That proof is part of the Mac validation below.

## Connecting, credentials and profiles

- **Server address.** The viewer enters an exact origin. The parser refuses:
  - paths, queries, fragments, user information and backslashes;
  - non-ASCII host names (use the `xn--` form);
  - ambiguous IPv4 spellings: octal, hex, leading zeros, short or integer forms.

  Plain `http://` needs the explicit **Allow unencrypted local network connection** switch. It is then accepted only for loopback, RFC 1918, link-local, unique-local IPv6, `localhost` or `.local` hosts. Every credentialed request must target exactly that scheme, host and effective port, on an admitted `/api/` path. Dot segments, encoded dots/slashes/backslashes, empty segments and scheme-relative or mixed-origin forms are refused before sending.

- **App Transport Security and local network.** The only ATS exception is `NSAllowsLocalNetworking`, which covers the 127.0.0.1 relay and an explicitly chosen local `http://` server. There is no arbitrary-load exception. `NSLocalNetworkUsageDescription` states truthfully that the app contacts only the server you enter.
- **HTTP session.** The app uses an ephemeral `URLSession` with:
  - no cookie storage, credential storage or URL cache;
  - no waiting for connectivity and TLS 1.2 minimum;
  - a delegate on both the session and each task that refuses every redirect and answers no authentication challenge except normal server-trust evaluation;
  - replies capped at 8 MiB.

  Only `GET` is retried, and only once after a connection failure; writes are never replayed. Errors show Lantern's own bounded `error` text or fixed app wording.

- **Pairing and approval.** The app requests a code with `POST tv-pairing`, labelled "Lantern for iPhone", "Lantern for iPad" or "Lantern for Apple TV", and polls `tv-pairing/status` with `LanternPair`. The pairing token stays inside the screen's task. A household manager approves the code under **Library and settings → Connect a device**.
- **Remembered credential.** With **Remember this device securely**, the device credential is stored in a Keychain generic password item:
  - `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, which Apple says never migrates to another device;
  - `kSecAttrSynchronizable` false;
  - never written to preferences.

  The record is bound to the exact origin and the server's grant expiry. A different origin, an expired grant or an unreadable record removes it and the device pairs again. If secure storage fails, the connection lasts for that visit only, and the app says so.

- **Restart and outages.** After a restart the app validates the saved credential with `bootstrap`, calls `profiles/clear` and opens the profile picker. It never adopts a profile silently. A timeout or outage keeps the credential and offers **Retry connection**, **Change server** and an explicit **Remove the saved sign-in from this device**.
- **Profiles and PINs.** The picker shows the household's enabled profiles. PINs are entered in a secure field that is cleared after each attempt and never stored. Any 401/403/409 re-reads `bootstrap`: a revoked or expired grant returns to pairing, and a different active profile returns to the picker. All profile-scoped state (preferences, library criteria, unsaved-progress offer) is cleared before another profile is shown.
- **Disconnect.** Disconnecting asks for confirmation, then revokes the grant (`tv-devices/disconnect`) while the original credential is still available, and then removes the local copy. If the server cannot be reached, the app says the grant was not revoked and offers **Remove from this device only**.

## Lifetimes, navigation and hiding

- **Captured identity.** Every navigation creates a new generation, and every screen, action and playback attempt captures its own `Ticket` (generation plus profile). A late reply for an older ticket is discarded. The root view is re-identified on every generation, so an old screen cannot repaint.
- **One player at a time.** Only one player can be on screen. Leaving it releases the player before the next screen appears. A player can be adopted only from the `preparing` screen that asked for it, and only if that request is still current. An attempt that becomes current too late is closed: a session is stopped, a viewer or lease closed, a relay stopped. It is never attached.
- **Teardown order.** Each attempt owns its teardown, in this order:
  1. stop renewal;
  2. release the `AVPlayer` item and relay;
  3. save the verified position, bounded to 10 s;
  4. always close the original session, lease or viewer for the original profile, bounded to 5 s, even if the save failed or timed out.

  These writes run in unstructured tasks, so cancelling the screen does not cancel them. A final save that failed is offered once on the next screen as an exact **Retry saving position** for the same profile.

- **Hiding.** When the app moves to the background, every tracked player and lease is closed inside a bounded background task. On return the app shows **Playback stopped when Lantern was hidden** with **Retry at …**. Nothing resumes by itself.

## Supported journeys

- **Library:**
  - server-side search (`catalogue?q=`), **Films**/**Series** filters and **Available only**;
  - film details, full seasons and episodes (including unavailable episodes and Specials, and seasons whose episode list has not loaded);
  - **Play**/**Resume at …**/**Play from the beginning**, and **Choose version** with each version's own resume point.
- **Movie and episode playback.** Before any media is used, the app runs the shared checks:
  - the request is refused locally when it is impossible (Original for ranges, joined episodes or burned-in captions);
  - the echo must match exactly: file, version or range, mode, audio, burned-in track and mode, cap, start point, media URL, range clock/offset/grant and joined-episode identity;
  - the device check sends `not-checked`/`no-api` evidence, verifies the answer with the `negotiatedProblem` port and shows "Device decoding was not checked…";
  - source ownership protocol 1: only an omitted field is the older path; `null`, unknown, fractional or overflowing values and mismatched offers are refused without fallback; the identical session must be confirmed and is renewed every 15 s while playing or paused; the first failure clears the picture and offers **Retry at …** with the same options.

  The controls are **Back**, **Play/Pause**, **−10 s**, **+30 s**, **Audio**, **Captions**, **Quality**, **Use Original**/**Use Auto** (not offered for ranges, joined episodes or burned-in captions) and **Version**. Text captions are fetched by the credentialed client and drawn on the item's own clock; the saved language matches only on an exact tag. Bitmap (PGS, DVD, DVB) entries come exactly from the server's per-session capability, offered as All, Forced only or unavailable with the server's reason.

  Progress is saved only after this player's own item reached its requested point: every 10 s while playing, on pause and at teardown. Ranges and joined episodes save only with their own grant. At the end the item is marked complete and **Next episode** is offered only when that episode is playable.

- **Live TV:**
  - channel search with now/next;
  - **Watch live** re-reads the channel, then takes a strict lease (`tv/playback/:id`, renewed every 10 s, released with `DELETE`);
  - an unverifiable grant is released immediately;
  - a tuner pre-emption stops playback and waits for an explicit **Retry**;
  - a programme access boundary stops playback just before it (both instants come from the server's clock).

  Pause and rewind are **not offered**. The app never sends `clock=1`, because the snapshot clock contract needs measured AVPlayer presentation timing, which has not been taken.

- **Catch-up:** the channel's past programmes (protocol 1, strict pages), an exact lease echo before media, renewal every 15 s while playing or paused, one close, **Play again**, and the provider-alignment notice. No progress or history is written.
- **Recordings:** newest-first pages with **Older recordings** and restricted-recording wording. The viewer protocol is handled strictly (omitted means legacy; `null`/unknown means unsupported). The exact receipt and master URL are checked before media, the viewer is renewed every 15 s, late or invalid grants are closed, and private resume uses `recordings/:id/progress`.
- **tvOS:** Siri Remote focus with the first safe control focused. Play/Pause works with the media key. Left and right skip once the controls are hidden, and the first press reveals the controls. Menu goes back inside the app, except on root screens, where the system handles it.
- **iPhone/iPad:** touch, rotation on both, and a readable-width layout on iPad.

## Not yet supported

These remain explicit gaps, not hidden behaviour:

- Live pause and rewind (timeshift snapshots), pending AVPlayer timing measurements.
- Live and recording quality caps; live and recording audio/caption selection; watched-status editing, Watch next, recommendations, collections, requests, activity, DVR scheduling and administration (use the web app).
- Artwork beyond list posters, app icons and Top Shelf images (the asset catalogue is not yet created; simulator builds do not need it).
- An AVFoundation decoder evidence source for the capability contract (needs a server contract change).
- Release signing, distribution, AirPlay, background audio, Picture in Picture, HDR, passthrough and DRM; physical iPhone, iPad and Apple TV acceptance.

## Build and test (on a Mac)

Requirements: Xcode with the iOS 17+ and tvOS 17+ simulator runtimes. No dependencies, package resolution or project generator are needed.

```sh
cd clients/apple
swift test                                  # LanternCore on macOS
scripts/check.sh all                        # swift test, then build + test Lantern-iOS (iPhone, iPad) and Lantern-tvOS
xcodebuild -project Lantern.xcodeproj -scheme Lantern-iOS  -destination 'platform=iOS Simulator,name=iPhone 16' test
xcodebuild -project Lantern.xcodeproj -scheme Lantern-tvOS -destination 'platform=tvOS Simulator,name=Apple TV' test
```

`scripts/check.sh` creates a separate `run.XXXXXXXX` directory under `LANTERN_APPLE_OUT` (default `.build/apple-check`) for every invocation. Logs, `.xcresult` bundles, toolchain/SDK versions, requested mode, per-step results and app file hashes stay with that run, including failures; a retry preserves earlier evidence. `status.txt` reports whether the requested commands completed. It is not a declaration of client acceptance. Unknown modes or extra arguments refuse before touching a toolchain. Required tool/SDK failures stop the run, and every simulator build/test disables signing.

Set `IOS_DESTINATION`, `IPAD_DESTINATION` and `TVOS_DESTINATION` to match the installed simulators. UI journeys that need a server read `LANTERN_FIXTURE_ORIGIN`; this must be an isolated fixture (the production handler with generated media, like `clients/android/fixtures/fixture-server.mts`). Without a nonempty value, the runner leaves the test variable unset so those journeys are **skipped**, not passed. `fixture-scope.txt` records whether a fixture was supplied, without storing its address.

The runner has thirteen Linux checks using command spies for suite selection, failure propagation, fixture-variable handling, signing flags and retained evidence. They execute no Swift compiler, Xcode build, XCTest suite, AVPlayer or simulator. Every Apple validation item below remains open.

After adding or removing Swift files, run `python3 scripts/generate-xcodeproj.py` and commit the regenerated `Lantern.xcodeproj`.

## Required validation

All of these are still open:

1. Compile `swift test` and both schemes; fix any compiler findings. No Swift compiler has seen this code.
2. Run the unit suites on macOS, an iPhone simulator, an iPad simulator and an Apple TV simulator. They cover all 148 contract vectors, recorded-reply contract checks, lifetimes (no overlap, one report, late grants closed, bounded closes that survive cancellation), relay rewriting and request limits. Against the real loopback listener they cover guessed or stale handles, a wrong `Host`, `POST`, redirects, other-origin references, range pass-through and a non-loopback address getting no connection.
3. **Prove the relay with AVPlayer.** In simulators against an isolated production-handler fixture, record decoded frames and timestamps for:
   - movie Auto (HLS TS), Original/Remux (MP4 ranges), a reviewed range, a joined episode and bitmap captions;
   - a protocol-1 recording (including AES-128 keys and `EXT-X-MAP` if the fixture has them);
   - live and catch-up.

   Show that no request leaves the origin, that the credential never appears in AVPlayer-visible URLs, and that cancellation and back-pressure stop upstream transfers.

4. Lifecycle journeys:
   - pairing, PIN, restart, revoked/expired/demoted/age-limited profiles, Disconnect and remove-local-only;
   - Back during preparation, late confirmations, renewal while paused, injected renewal refusal (picture cleared, no later writes), hide/return with Retry;
   - slow final save then stop (no orphaned session), failed-save copy, next episode;
   - confirm every session, lease and viewer is closed and protected source files are unchanged.
5. tvOS journeys with remote actions only. iPhone touch and iPad rotation in real simulators. Screenshots for each.
6. Live snapshot clock: measure AVPlayer presentation timing for clear TS, B-frames, fMP4, native copy and adaptive, seeks, pauses, continuations and expiry, before any `clock=1` work.

Simulator results are not physical-device, firmware, distribution, AirPlay, background-audio or DRM acceptance.
