# Native Android and Android TV client

`clients/android/` is a native Kotlin client for Android phones, tablets and Android TV. It uses Lantern's existing native device contracts (the same pairing, profile, playback, progress, live-lease and recording routes as the [Samsung client](tizen.md)) and plays media with [AndroidX Media3](https://developer.android.com/media/media3/exoplayer) ExoPlayer. It is not a WebView wrapper. One APK serves touch and remote-control devices: it declares neither touch nor leanback as required, appears in both the phone launcher and the Android TV launcher, and detects TV mode at run time with `FEATURE_LEANBACK` ([Android TV hardware guide](https://developer.android.com/training/tv/get-started/hardware)), never from build properties.

The web application remains the place for household administration, requests, DVR scheduling and advanced settings.

## Current verification queue · 2026-11-11

The retained emulator results below belong to their recorded APKs. Fresh offline
builds now pass from both pinned sources: the 155-input before-repair archive
passes101 JVM tests, and the repaired157-input archive passes114, including13
save-ordering cases. Lint, assembly, signature and manifest checks pass for both.
The repaired APK SHA256 is
`9c569ed7d68a69209718b437a8667b8333d8bf00a397781bc97bbb16efd2bb74`.
All157 inputs match the live client and build project after two isolated guard
controls. Restoring an unbounded join fails the true cancellation-ignoring
sender test; removing the completion fence sends a body after the stop and
fails its test.

The production-handler before phone run reproduces the race: the completion
was acknowledged first, then an eight-second held partial reset the row to
incomplete at1.371 seconds while the app still claimed it was saved. The
repaired phone and TV runs each pass8/8: writes are sequential, the row stays
completed at6 seconds, success follows the completion acknowledgement, and
Back closes the session. The original harness used a stale JSON log snapshot
in its final assertion; that failed result and the corrected evidence are both
preserved. The same repaired APK now passes all45 phone and45 TV checks in the
broader playback/ownership journeys, with zero crashes and complete owned
cleanup. Both stale-reopen controls also pass8/8, including a14-second held save:
only the intended A/B sessions start, B stays active, and Back leaves no session.
The first full-TV attempt failed during adb installation before any app check;
its log remains separate from the passing setup-only retry.
An independent Sol-high source review finds no scoped issue and verifies all157
pins; it runs no builds or tests.
Each attempt captures its original profile, source and body; the ordering
promise does not cover already-issued requests after timeout or other clients.

Current-APK counters locate the live-snapshot loss before the decoder: 550
contiguous pictures are served, 549 queued and 549 rendered, with no drops or
skips. The exact Media3 1.11.1 extractor reproduces that loss outside playback.
Its HLS EOF guard reparses scratch already reused for timestamps and fails to
flush the held final H264 sample. A snapshot-only factory correction preserves
the source bytes and restores all 550 samples with exact timestamps. Twelve
actual production-factory checks on an owned emulator also preserve incomplete
bounded PES and unchanged audio/caption samples.

The subsequent 159-input APK passes the same 114 JVM tests, lint, assembly and
signature checks; its SHA256 is
`781c2f5f331fa29b04831d8ee0eec15b823b403c82d964a7f0be7089bca964c2`.
Phone plain and B-frame natural ends each queue all 525 served pictures and reach
the final source point. They report two and one early renderer drops respectively,
so these are not clean all-frame display runs. TV plain queues all 550 pictures
and reaches the last timestamp, with one reported startup drop. Its transient
cleanup-holder failure and successful follow-up cleanup are preserved separately.
Further continuation checks remain open. The earlier 45/45 journeys belong to APK
`9c569ed7…`, before this EOF correction. Native adaptive video timestamps have a measured 80 ms offset from the
playlist clock; the correct picture-clock mapping remains under verification. No physical-device acceptance is claimed.

A paired plain-phone follow-up renders all 550 served pictures with no drops on
APK `781c2f5f…`; the earlier APK still omits one of its 525 served pictures before
the decoder. The same harness, encode cache and SDK image run serially, with
fresh admissions and potentially different snapshot lengths. The earlier startup
drops remain preserved. This establishes a clean plain-phone run, while the
the native clock correction is still pending.

The completed format matrix on that APK renders all 450 native-adaptive pictures,
all 500 native-copy pictures and all 525 provider-fMP4 pictures on the phone,
with no reported drops or skips. Native adaptive records 452 queued inputs for
450 outputs; this surplus is retained without assigning it to a flush. Its
source-frame sequence matches an uninterrupted conversion using the production
FFmpeg graph, including the producer's duplicated initial picture. The TV
B-frame case queues all 500 pictures and reaches the final picture, with one
reported startup drop. Every case leaves no session or viewing state; TV's
transient cleanup exit and confirmed supplemental cleanup remain separate.
See `android-snapshot-eof-repair/matrix-results-v2.json` and
`native-first-picture-check/` in that report folder. These runs use software
emulator decoders. The native video-to-playlist offset is 80 ms; picture-clock mapping remains
under verification in this APK.

A later playlist-coordinate correction passes all 115 JVM tests on a frozen
copy. The two regressions fail on the earlier source: 60.00 s becomes 60.08 s,
and a target at 39.95 s crosses the 40 s segment boundary. Opens and seeks now
select playlist time without adding the presentation delay. This source check
does not change APK `781c2f5f…` or validate the ongoing renderer-clock repair.

Retained paused screenshots distinguish the video timestamp from the player
clock: one picture maps to 46.800 s while its video timestamp is 46.880 s and
`getCurrentPosition()` is 46.834 s. Subtracting 80 ms from the latter worsens
the picture error beyond one frame. Another pause differs by 55 ms. The clock
repair must map the verified frame timestamp for paused position and expiry;
a constant correction to the player clock is insufficient. The matched retained
evidence is in `android-clock-integration-20261111/video-time-versus-player-position.json`.

The recording-preemption gap is exercised on APK `781c2f5f…` in four
phone/TV emulator scenarios. The fixture enables the reviewed policy through
admin HTTP. A competing recording removes buffered playback and offers Retry
without retuning; a same-channel capture preserves the exact viewer and shares
one tuner. All four 450-picture captures match the production reference and
decode with audio. Source pins, progress/history preservation and cleanup pass.
The two corrected export/session-count harness failures remain retained. See
`android-live-preemption-20261111/handoff.md` in the report directory.

A newer exact-renderer-clock source checkpoint passes 158 JVM tests, lint,
assembly and signature checks. Its paused-picture runtime verification is
underway; the older four scenarios do not accept the newer clock behavior.

The independent source review requests three changes to that clock checkpoint:
unrequested mid-segment resets can seek backward, valid multi-keyframe copy
inputs are refused, and pending targets can drive picture labels/expiry after
a seek timeout. All five initial phone picture-clock checks pass against actual
served video, but they do not cover those findings. Root now reproduces four
failing assertions in the frozen Kotlin classes, with two passing controls.
A real phone pair also reproduces the all-I regression: APK `781c2f5f…` plays,
while clock APK `7afcd1d1…` refuses the identical served bytes with
“3 keyframes in the window”. Both runs preserve viewing state and clean up.

The first source-provenance repair passes 182 JVM tests, lint, assembly and
signature checks. Its real all-I phone and TV runs play and pause with sourced
clock proofs; both paused pictures match the served frame within 1 µs, and
viewing-state, source-pin and cleanup checks pass. One initial failure was an
invalid 30-second fixture for a 70-second test point; its correction and failing
log are retained. A further source check proves Media3 keeps an ended primary
playlist fixed. The all-parsed-rendition integration received an independent source review.
Its two further findings now have executed before-failure controls and root
repairs: rejecting a new load cannot reuse the old epoch's lead, and an early
retry keeps the original segment origin. The current 167-input source passes
195 JVM tests, lint, assembly and signature checks. That exact APK now passes
all-I and five normal-format picture checks on both phone and TV. Both also
show a primary-rendition picture after the sourced OPEN, then a non-primary
picture after Resume, with exact picture clocks and no player replacement or
extra seek. Native-copy backward/forward seeks pass on both; the TV trace proves
a fetched backward target and a buffered forward target, including a measured
21.331 ms re-anchor. The same adaptive seek checks now pass on both form
factors. Actual delayed-video checks also pass: a five-second control completes,
a fourteen-second hold abandons at 8.003 s and removes the picture, and Back
followed by a new visit ignores the old read. The TV overlap uses a separate
sixty-second hold; its original shorter overlap was not exercised. Audio selection,
real one-minute paused expiry and explicit Oldest recovery pass on both form
factors, with Portuguese preserved and exact recovered picture clocks. Neither
audio choice triggers an implicit video reset, so that runtime path remains
unexercised. All ten phone/TV ending diagnostics queue every served video unit
and reach the final picture time. Phone B-frame/fMP4 runs report two/one early
output drops; TV fMP4 reports one. This verifies EOF input delivery, with those
display qualifications retained. Native-copy automatic continuation also passes
on both: picture 449 at 17.960 s is followed by picture 450 at 18.000 s, using
each view's own lead and the original lease. All-I snapshots held for an
automatic changed-audio prompt prove the first picture, stay paused beyond
eight seconds and resume only after an explicit choice on both form factors.
That control changes only snapshot audio names in the test fixture; media bytes
stay unchanged. The same APK also passes the unchanged broader 45-check journey
on both phone and TV, with zero crashes, all owners closed, preserved rows/media
and complete owned cleanup. These are software-emulator checks. See `android-snapshot-clock-sol-source-review.md`,
`android-clock-short-gop-20261111/handoff.md` and
`android-clock-source-before-probes/before-jvm/summary.json` in the report directory.

## Build

Requirements: JDK 17 or newer (verified with Temurin 25.0.2), the Android SDK with platform `android-36` and build tools `36.0.0`. The project pins Gradle 9.6.0 in its wrapper (`gradle/wrapper/gradle-wrapper.properties`, with the distribution SHA-256) and uses Android Gradle Plugin 9.5.0 with its built-in Kotlin support.

```sh
cd clients/android
export ANDROID_HOME=/path/to/android-sdk
./gradlew :app:testDebugUnitTest :app:lintDebug :app:assembleDebug
```

The output is `app/build/outputs/apk/debug/app-debug.apk`. `minSdk` is 26 (Android 8.0), `compileSdk`/`targetSdk` 36. Dependencies (versions chosen from the official Maven metadata on 2026-11-09): Media3 1.11.1 (`exoplayer`, `exoplayer-hls`, `ui`, `datasource-okhttp`), OkHttp 4.12.0 and kotlinx-coroutines 1.10.2. `gradle.properties` limits builds to two workers and 2 GiB heaps.

### Debug signing and installation

A debug build is signed with the SDK's debug keystore in `$ANDROID_USER_HOME` (by default
`~/.android/debug.keystore`). Use it for evaluation with `adb install app-debug.apk` on a device you
control. Use the same release certificate for every installed release. Switching an evaluation install
to a release requires removing the debug install, which erases that install's local app data.

## Install from your Lantern server

1. Sign in to Lantern in your browser and open **Library and settings → Get Lantern for Android**.
   Select **Download Android app**. The offer appears when this server has a release.
2. Open the APK and confirm installation in Android. On the first install, Android may ask you to
   allow installs from this browser or file manager. On Android TV, open the same APK on the TV
   using a file manager or transfer it from another device.
3. Open Lantern. If the APK includes a home server, Lantern connects to it and shows the pairing
   code. Select **Use another address** to choose a different server. For an APK without a home
   server, enter the address or use **Open Lantern** from the HTTPS download page.

Use **Servers** in the profile picker or library to switch, **Add server** to enter another
address, and **Remove** to forget a server on this device. Each server keeps its own sign-in,
profiles and playback history. Lantern opens the last server you used and asks you to choose a
profile. To revoke the device’s sign-in on the server, use **Disconnect this device** before
removing the server.

On a paired release install, the profile picker or library shows **Update available** when any
paired server offers a newer build. Lantern identifies the source when it differs from the active
server or when there are several offers. The app checks at launch after pairing and every six
hours while you stay on those screens. It retries an unreachable server after 30 minutes on a
supported screen. An APK must use the installed app’s package and signer, which means a friend’s
independently signed build cannot replace yours. Choose **Download update**, then **Install update**
after verification. If Android asks,
allow installs from Lantern, return to Lantern, select **Install update** again and confirm in the
Android installer. Updates preserve the server connection and app data. A failed transfer can be
downloaded again. Update checks and prompts are paused while you view recordings or play media.

## Build a signed APK with the standalone image

Use the SDK and JDK listed above, Git, Python 3.12 or newer, and Docker Buildx. Keep the release
key and its password file outside the repository. For example, keep the release key at
`/path/to/lantern-android/lantern-release.p12`. Back up that key, its credentials and
`version-code` securely. A different signing certificate requires users to uninstall before they
can install a build signed with it. Keep application ID `local.lantern.client` for direct upgrades.

For a new signing identity, create a PKCS12 key once with `keytool -genkeypair`. Write a private
`release-signing.properties` file with `storeFile` (the absolute keystore path), `storePassword`
and `keyAlias`. The optional `keyPassword` defaults to the store password. Use mode 600 for
the keystore and properties. In the same directory, put the certificate's lowercase SHA-256
fingerprint in `signer-sha256` and initialize `version-code` to `1` for the first release.
You can derive the fingerprint from the DER certificate produced by
`keytool -exportcert -keystore /path/to/lantern-release.p12 -alias lantern`.

```sh
export ANDROID_HOME=/path/to/android-sdk
export LANTERN_ANDROID_SIGNING_FILE="$HOME/.config/lantern-android/release-signing.properties"
scripts/build-android-release.py --home-server https://lantern.example.net \
  "$HOME/lantern-releases/$(git rev-parse --short=8 HEAD)"
```

The builder archives the current commit, reserves the next integer version code under a lock,
and names the release `YEAR.MONTH.VERSIONCODE` using UTC. Each reserved code is used once.
The builder verifies the signed APK and creates `lantern.apk` and `release.json` in the output
directory. It tags the image `lantern:standalone-tryout-<8 hex>`, with the APK and description
under `/app/android-release`. Use a new output directory for a second release from the same commit.
`--home-server` takes the public HTTPS origin and records it as `homeServer` in the release
description and release endpoint. The equivalent Gradle property is `-PlanternHomeServer=…`.
Omit it to build an APK that asks for an address on first launch. Existing installs keep their
chosen server and pairing when they update.
`--gradle-offline` uses cached Android dependencies. `--apk-only` builds the same verified bundle
for a read-only mount. See [container deployment](deployment.md#standalone-evaluation-image) for
that configuration.

## Connecting

1. **Server address.** Enter the exact origin, for example `https://lantern.example.net`. HTTPS uses the system certificate store with normal validation. A path, query, fragment or embedded user name/password is refused, not stripped. Plain `http://` is accepted only after turning on **Allow unencrypted local network connection**, and only for loopback, private (`10.x`, `172.16–31.x`, `192.168.x`), link-local or `.local` hosts. The app never follows a redirect: every credentialed request and media load must target that origin's `/api/` paths.
2. **Pairing.** The device requests a pairing challenge (`POST /api/tv-pairing`, label "Lantern for Android" or "Lantern for Android TV") and shows its eight-character code. Approve it from a household-manager web session (**Library and settings → Connect a device**). Only approve a code visible on your own screen. The pairing token stays in memory; after approval the issued device credential is used as `Authorization: LanternDevice …`.
3. **Remember this device securely** (on by default) seals the credential with an AES-256-GCM key held in Android Keystore and stores only the ciphertext, bound to the origin and grant expiry, in `noBackupFilesDir`. Backup is disabled (`allowBackup=false`, full-backup exclusions, and Android 12+ data-extraction rules excluding cloud backup and device-to-device transfer). A copied, restored or tampered record, a different origin, an expired grant or a lost/invalidated key all fail closed: the record (and key) are removed and the device pairs again. If sealing is impossible the connection lasts for that visit only, and the app says so.
4. **Profiles.** The picker shows the approving household's enabled profiles. PIN-protected profiles ask for the PIN (numeric password field, cleared after each attempt; never stored). After a restart the app validates the saved credential, calls `profiles/clear` and returns to the picker; it never re-selects a profile silently. A server outage keeps the saved credential and offers **Retry connection**; a timeout is never treated as revocation.
5. **Revocation and disconnect.** Any private request answered 401/403/409 re-reads `bootstrap`. A revoked or expired grant removes the saved credential and returns to pairing; another active profile returns to the picker without adopting its data. **Disconnect this device** revokes the server grant (`tv-devices/disconnect`) and removes the local credential. If the server cannot be reached, the app says the grant was not revoked and offers **Remove from this device only**.

All private requests carry `X-Lantern-Request: 1` and the captured `X-Lantern-Profile`. Each screen owns a coroutine scope and a generation number: leaving a screen cancels its requests, and a late reply is discarded rather than painted onto another screen or profile. No cookies, HTTP cache, analytics, crash reporting or broad storage permission are used; the app requests `INTERNET`; Media3's library manifest adds the normal, no-prompt `ACCESS_NETWORK_STATE` and `WAKE_LOCK` permissions. Logs contain only exception class names, progress-save outcomes and a two-second player diagnostic (`LanternPlayback`: position, rendered-frame count, decoder name, picture size) used by the emulator harness; never URLs, ids, tokens, codes, PINs or server text.

Artwork uses a separate uncredentialed client limited to `https://image.tmdb.org` and the server's own non-API paths, with an in-memory cache only.

## Supported journeys

- **Library**: server-side search (`catalogue?q=`), Films/Series and **Available only** filters, kept for Back within the same profile visit. Fileless films show **Unavailable**; age-limited profiles only receive what the server allows.
- **Title details**: film metadata, **Play**/**Resume at …**/**Play from the beginning**, and **Choose version** when several versions exist (each keeps its own position; see [media versions](media-versions.md)). Series show every known season and episode, including unavailable episodes and Specials; an unloaded season says so. Opening an episode loads its own version list; a fileless episode explains itself and offers no playback.
- **Movie/episode playback** (`POST media-versions/:titleId/playback`): before any media is attached the app verifies the server's echo — file, version/range id and version key, mode (Auto=`adaptive`, Original=`direct`), requested audio track, burned-in caption track and mode, the quality cap (no served rung above it), start point and the session's own media URL. A reviewed episode range must also echo `timeline: episode-relative`, `startTime: 0`, a `mediaTimeOffset` within 0–0.1 s and a progress grant ([combined episode segments](combined-episode-segments.md)). Any mismatch stops the session and shows the reason; the app never falls back to another version, Original/Remux, or captionless playback.
- **Device check** ([playback capabilities](playback-capabilities.md)): Auto sessions are negotiated with `source: not-checked`, `reason: no-api` and every rung `unknown`. The contract has no source for Android MediaCodec answers, so the app does not claim checked decoder support; it verifies the negotiated answer with the shared `negotiatedProblem` rules (Kotlin port) and shows "Device decoding was not checked…". Original sessions are reported as not checked.
- **Source ownership** ([playback ownership](playback-ownership.md), protocol 1): a session that offers `mediaOwnership` is confirmed with `POST playback/:id/ownership {}` for the original captured profile, after the echo and device checks and before Media3 sees any URL. The answer must be the identical session (every field except `mediaOwnership`, now `tracked`, and a finite positive server-clock `expiresAt`) with exactly the media and caption URLs the app builds itself; anything else stops the original session and opens nothing. Only an omitted field is an older server: an explicit `null`, a fractional or out-of-range number, an unknown protocol, state or interval, or an offer that differs between the start and the capability answer is refused with an update message and no fallback. The lease is renewed with `POST playback/:id/heartbeat {}` every 15 seconds, one request at a time, while playing and while paused; renewals write no progress or history and `expiresAt` is never compared with the device clock. The first refused, malformed or lost renewal stops renewal, releases the player and clears the picture, sends one stop for the original session, writes nothing more and offers **Retry at …** (a fresh confirmed session at the last verified point with the same version, range, audio, PGS mode, text caption and cap) or **Back to title**. Each attempt owns its own teardown: renewal stops before the player is released, the verified position is saved (bounded to 10 s) and the original session's stop is then always sent (bounded to 5 s), even when the save failed or timed out. A confirmation that arrives after Back, a profile switch, disconnect or hiding is stopped and never attached, and a page can never be replaced under a live player. Older servers keep the previous untracked behaviour.
- **Player controls** (touch and remote): Back, Play/Pause, −10 s, +30 s, Audio, Captions, Quality, **Use Original**/**Use Auto** (not for ranges or burned-in captions), Version. Remote media keys (play/pause, play, pause, fast-forward, rewind, stop) work; D-pad moves between controls; the first key press reveals hidden controls.
- **Audio** reopens Auto at the current verified position with the chosen track and saves the language/role preference for the profile, as on web and Samsung. Original plays the file's own audio.
- **Quality** saves the film/series cap for the profile and reopens at the same position.
- **Captions**: Off, the version's own sidecars (`/api/subtitles/:id`) or, for ranges, the session's clipped sidecars, plus embedded text tracks served as WebVTT. The saved subtitle language picks a track only on an exact tag match (generic `pt` never matches `pt-PT`). Text captions are drawn on the item's own clock without reopening. Embedded PGS tracks the server can render offer **burned in · all captions** and **burned in · forced captions only**; choosing one reopens Auto at the same position, and the server must echo the exact track and mode. A refusal (for example a track with no forced captions) shows the server's reason with **Show all captions**/**Turn off captions**. Reviewed ranges offer exactly the server's capability for that range ([range-pgs-captions.md](range-pgs-captions.md)); unsupported bitmap tracks show the actual reason instead.
- **Progress**: a playback saves only after its own player instance reached READY at the requested point, every 10 s while playing, on pause, on Back and when the app is hidden. Opening, reopening or switching audio/cap/captions never writes a zero or earlier clock. Whole files save through `media-versions/:titleId/progress` with the version's file; ranges add `segmentId` and the session's grant on the episode-relative clock. A final save that fails is offered once on the next screen as an exact **Retry saving position**. At the end the item is marked complete and the next known episode is offered only if it is playable.
- **Live TV**: channel search, now/next, and **Watch live** through the channel's lease (`POST tv/playback/:channelId?clock=1`, heartbeat every 10 s, `DELETE` on Back or when the app is hidden). The lease reply is read strictly (exact 32-hex id, channel and the exact `/api/tv/stream/…?profile=…&session=…` URL the app builds itself); an unverifiable grant is released and nothing plays. A programme access boundary stops playback before the change. A recording that needs the tuner (`tuner-preempted`) stops media and waits for an explicit **Retry**; nothing reclaims the tuner automatically.
- **Live pause and rewind** ([live-timeshift.md](live-timeshift.md)): **Pause/Play**, **−30s**, **+30s** and **Live** (Return to live), with the remote's play/pause, play, pause, rewind and fast-forward keys driving the same state machine (`playback/LiveTimeshift.kt`). The player shows how far behind live it is and how much can be rewound, or the server's reason when pause and rewind are unavailable (off, invalid, restricted profile, provider shape, starting, capacity, restart, interrupted, stopped, update). An older server that sends no `timeshift`, an unreadable one, or a lease with fields this app does not know keeps ordinary live with that reason; nothing buffered ever opens from an unverified answer. Every snapshot reply is checked before Media3 sees it: exact keys, finite unrounded points in order, a start no later than asked, and exactly the lease URL plus `&view=<id>`.
  - One lease for the whole visit (`LiveVisit`), renewed every 10 s while playing and while paused, released once for the original profile on Back, hiding, a profile switch or disconnect. Each snapshot or return to live is a new Media3 instance; old instances are removed from every listener before release and cannot renew, end or release anything. No progress or history is written.
  - Pause from live freezes the picture at once and reserves the point Media3 reports as its own live latency behind the edge (6 s when it reports none); Resume re-checks the window and opens that snapshot. Seeks inside a snapshot are keyframe accurate; outside it a new snapshot is requested; earlier than the window offers the oldest point explicitly; within 4 s of live returns to live. A snapshot that plays to its end continues from exactly its own `end` on the server clock, never from Media3's time.
  - One action at a time ("Please wait…"); Return to live and recovery choices pre-empt. Every late status, snapshot or reopen after a newer action, a restriction, Back, a profile switch or hiding is discarded, and a late snapshot grant is dropped (`DELETE tv/timeshift/:lease`, serialized after it).
  - A paused point that leaves the window, a revoked buffer (restriction, setting turned off, interruption) or a failed snapshot stops Media3, detaches it and hides the video surface so the frozen picture is really gone, then offers **Oldest available** (only while the buffer is available) and **Return to live**. These choices survive later heartbeats and failed prepares; nothing resumes by itself. A lost lease, source, access or tuner ends the visit as for ordinary live, with no automatic retune.
  - Audio and caption choices carry into every reopen only when the new instance has the identical track layout; a changed audio layout holds playback and asks. Android has no live quality cap, so none is sent.
- **Recordings**: newest-first pages with **Older recordings**, details (restricted recordings show no title or description), and playback with private resume through `recordings/:id/progress`. Live and recording audio/caption choices apply to the current playback only.
- **Recording viewer lifetime** (`viewerProtocol: 1`, `src/lib/recording-viewers.ts`): when a recording advertises it, playback first opens a viewer (`POST recordings/:id/viewer`) for the captured profile and accepts only an exact receipt — protocol 1, a 32-hex id, the same recording and profile ids, `heartbeatSeconds: 15` and exactly `/api/recordings/:id/master.m3u8?profile=…&viewer=…` on the configured origin — before Media3 opens that URL (child, key and init URLs then carry the viewer token through the same origin-pinned client). The viewer is renewed every 15 seconds while playing and while paused (`…/viewer/:id/heartbeat`); renewals are not progress or history. A refused, failed or malformed start or renewal never falls back to the older unscoped URL: playback stops, the picture is cleared and **Retry** opens a fresh viewer at the last verified position. The viewer is closed (`DELETE …/viewer/:id`) on Back, errors, profile switch, disconnect, hiding the app and activity destruction; a grant that arrives after the screen changed, or that cannot be verified, is closed immediately. An unknown advertised protocol is refused; recordings from servers that advertise nothing keep the earlier playback path.
- **Background and process death**: Android cannot guarantee 15-second renewals while the app is hidden or suspended, so hiding a tracked movie/episode saves its verified position, closes the session and shows **Playback stopped when Lantern was hidden** with **Retry at …** (same options) on return; an untracked session from an older server pauses and saves instead. Nothing resumes by itself. Hiding also releases a live lease and saves and closes a protocol-1 recording viewer (the recording page then offers Resume). A process that is killed outright (for example force-stop) cannot send its stop; the server's 60-second lease ends that session. Configuration changes do not restart the screen. After process death the app restarts at the profile picker.

## Not yet supported

These remain explicit gaps, not hidden behaviour:

- Live and recording quality caps, version labels, watched-status editing, Watch next, recommendations, collections, requests, activity/reports, DVR scheduling/rules/edits, discovery/import and administrative screens (use the web app).
- An Android decoder evidence source for the capability contract. Adding one (for example from `MediaCodecInfo.VideoCapabilities`) needs a server contract change.
- Release signing, distribution and update channels; physical phone, tablet and Android TV hardware acceptance; HDR, passthrough and DRM. Apple clients do not exist.

## Evidence

- **JVM unit tests** (`app/src/test`): origin policy; native headers, redirect/origin refusal and safe errors through OkHttp's `MockWebServer`; the sealed credential store (origin/expiry binding, tampering, lost key, unavailable storage) with a software stand-in for Keystore; and contract tests that parse replies recorded from the production handler by `fixtures/contract-samples.mts` (offered and negotiated Auto sessions, capped/audio, Original, PGS forced-only and range sessions, version lists, titles, catalogue, bootstrap) and check echo verification, negotiation and refusal paths against them; and the recording viewer receipt checks (exact identity and master URL, unknown protocol never treated as legacy). `VodOwnershipTest` checks VOD ownership against recorded confirm/repeat/heartbeat/post-stop replies: omitted versus `null`/fractional/overflowing/unknown offers, exact URLs, identity changes, one owner per attempt, renewal without any player state, no overlap, a single first-failure report, late confirmations never attached, bounded stops of the original session, and strict `{}` POSTs for the captured profile over real HTTP.
- **Emulator acceptance** (`fixtures/emulator-acceptance.py`, using `fixtures/android_lab.py` and `fixtures/fixture-server.mts`): a task-owned API 36 AOSP phone image (touch) and Android TV image (D-pad and media keys only), a private adb server and explicit serial, the real app and Media3, and an ephemeral loopback Lantern (production `handleRequest`, file-backed SQLite, generated FFmpeg media, a fake local IPTV provider and one recording captured by the real DVR). It covers pairing approval, profile/PIN and age limits, sealed storage, Back during session preparation, decoded movie, range, PGS, live and recording frames, position/preference/progress rows, lease release and hiding, recording viewer open/renew-while-paused/close with every recording read carrying the viewer, profile isolation, process restart, revocation and disconnect, VOD ownership (confirmed before any media, renewed while paused with no progress writes, closed on hide with an explicit Retry, an injected refused renewal clearing the picture with no later writes, an episode played to its end stopping its own session), that every playback session, lease and viewer was closed, and that protected rows and source files are unchanged. The household password and PIN are generated per run and never logged; pairing codes are redacted.

Emulator results are software-decoder evidence on emulator images. They are not physical-device, firmware, hardware-decoder or distribution acceptance.

## Live snapshot clock in Media3 (measured)

Media3 1.11 anchors an HLS snapshot at the first PES timestamp of the first chunk it loads (`TimestampAdjuster`, `PesReader`), so a picture is shown later than its pipeline point by that chunk's decode-to-presentation gap. Measured on the API 36 phone emulator against bytes served by the production handler (a paused screenshot's frame number, the app-logged Media3 time of the last rendered picture, and FFmpeg decoding of the very segments the app fetched):

| Snapshot media                                | `presentationDelay` reported | Media3 lead measured |
| --------------------------------------------- | ---------------------------- | -------------------- |
| Provider HLS TS, no B-frames                  | 0                            | 0.000 s              |
| Provider HLS TS, x264 `-bf 2`                 | 0.08                         | 0.080 s              |
| Provider fMP4 (normalized by Lantern)         | 0.04                         | 0.040 s              |
| Native adaptive (FFmpeg `veryfast`, B-frames) | 0                            | 0.080 s              |
| Native copy (separate audio renditions)       | 0                            | 0.000 or 0.021 s     |

The initial checkpoint advertised `clock=1` and used `presentationDelay` for labels and expiry. That was inaccurate on native media. The current source maps the actual epoch-tagged video picture through the chunk that supplied it, using the exact grid of each parsed aligned video rendition. Opens and seeks use playlist time; the picture clock uses that picture's own measured lead. The latest APK's paused screenshots match the exact served pictures on all five formats, on phone and TV. Its native-copy seek checks also measure a new 21.331 ms anchor without moving the labels to an unshown target.

Continuations request exactly the previous snapshot's `end`. The initial checkpoint served contiguous pictures but lost one access unit before snapshot completion; the later snapshot-only EOF repair has separate before/after decoder evidence above. Full continuation and expiry acceptance on the newest clock APK remains open. Pause from live still lands at the keyframe at or before Media3's latency estimate: the original measurements replayed 1.1–3.9 s of pictures on Resume. Exact pause alignment is not claimed.

Emulator note: after an ordinary-live ABR switch between rungs of different sizes the emulator's `goldfish` decoder showed a stale top-left crop (pre-existing live path, display only); the identity fixture uses single-rung native sources to keep screenshots decodable.

## Completion-save message regression

Root independently reproduces a completion banner claiming a saved position after
a refused save on the API36 phone emulator. The message now claims success only
after a confirmed save from a verified player; uncertain replies say that Lantern
could not confirm the save. The rebuilt debug APK passes 48 JVM checks, lint,
build and v2 signature verification, plus ten phone-emulator regression checks
covering the refused-save trigger and successful-save control. Both sessions
confirm ownership, decode real media and stop; protected rows, media hashes and
owned cleanup checks pass. The earlier 45-phone/45-TV full journeys apply to the
preceding ownership APK. Those journeys and physical devices were not rerun for
this small message change.
