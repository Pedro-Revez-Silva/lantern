# Samsung/Tizen client

`clients/tizen/` is a separate packaged TV client using Lantern's existing HTTP domain API. It does not wrap Jellyfin or Seerr. The web application remains available for household/server administration and advanced settings.

**Live TV → Find a programme** searches future titles across the profile’s channels, with remote-friendly paging and exact airing review. Back keeps the query, results and focus. Recording requires a separate confirmation with padding and priority; a changed guide or source requires reviewing again. See [programme search](programme-search.md).

## Build and install

The initial target is Tizen 6.5 or newer, with JavaScript compiled for Chromium 85. Actual TV model/year and firmware still require acceptance. Node, Bun, FFmpeg and Python 3 are needed to build the local package:

```sh
bun install --frozen-lockfile
bun run tv:build --server https://lantern.your-network.example
```

Use the exact origin your TV can reach, without a path, query or embedded credentials. `localhost` on the TV means the TV itself. The server must be deliberately bound/routed to an address reachable from the TV; the default Lantern server only listens on loopback. For a controlled LAN evaluation, `HOST` selects the production server's bind address. No LAN binding, firewall rule, tunnel, production service or public deployment is enabled by the build.

The output is `dist/tizen/` plus `dist/lantern-tv-unsigned.wgt`. The unsigned archive is a review artifact and cannot substitute for Samsung certificate signing. Its `config.xml` limits network/CSP access to the selected Lantern origin and TMDB's artwork CDN, declares internet/remote-input access, disables prelaunch and loads the platform WebAPI library. The package contains no household passwords, service keys or device credential.

With the Samsung TV SDK/Web CLI, a valid certificate profile and a permitted developer-mode TV/emulator, follow [Samsung's CLI procedure](https://developer.samsung.com/smarttv/develop/getting-started/using-sdk/command-line-interface.html):

```sh
tizen build-web -- dist/tizen
tizen package -t wgt -s YOUR_CERTIFICATE_PROFILE -- dist/tizen/.buildResult
sdb devices
tizen install -t YOUR_TARGET --name Lantern.wgt -- dist/tizen/.buildResult
tizen run -t YOUR_TARGET -p LanternTV1.Lantern
```

Use the actual filename emitted by the SDK's package command if it differs. Certificate creation, TV developer-mode permission, installation and firmware playback have not been performed on this machine. The Tizen SDK is not installed here.

## Pairing and profile access

On first connection the TV displays an eight-character, five-minute connection code. In an existing Lantern household-manager web session, open **Library and settings → Connect a device**, enter that code, review the TV label and confirm with the household password. Only approve a code visible on your own TV. The password never reaches the TV.

The TV receives its own newly issued device credential. SQLite stores only its digest, and approval attaches only the approving household. A code is not a credential. Polling approval consumes the challenge; expired/used codes cannot authorize another device. Approval rechecks current manager identity, device attachment and password after password hashing. Pairing creation and code approval have rate/capacity limits.

Choose a profile on the TV; profile PINs, current age/request limits and revocation use the same native server contracts as the web client. Packaged apps use authenticated CORS without ambient cookies. The native AVPlay engine receives the TV's issued credential through its documented HTTP-cookie setting; it is never placed in a stream URL, report or artwork request. AVPlay only receives media from the configured Lantern origin's `/api/` paths.

**Remember this TV securely** uses the app-owned [Samsung KeyManager](https://developer.samsung.com/smarttv/develop/api-references/tizen-web-device-api-references/keymanager-api.html) alias, bound to the configured server and grant expiry. Only the issued device credential is stored; household passwords and profile PINs are excluded. No localStorage, IndexedDB or plaintext-file fallback is used. On restart, Lantern validates the grant and returns to the profile picker; a previously active or PIN-protected profile is never selected silently. A server outage retains the saved grant and offers Retry. Expired/revoked grants clear the stored credential and return to pairing. If KeyManager is missing or cannot save, the connection remains in memory for that visit only. Save/removal operations are serialized so a delayed save cannot restore a credential after disconnect.

Existing paired sign-ins expire within thirty days and can be revoked from **Manage household → devices**. **Disconnect TV** revokes the server grant and removes the app-owned saved credential. Rebuilding for another origin cannot forward an old credential to that server. Since the target is Tizen 6.5+, no obsolete keymanager privilege is declared. Real-device secure-storage behavior still requires acceptance. Public demo profiles remain unable to use real acquisition or DVR services.

## Supported journeys

- [Library filters and sort](tizen-library.md) with server-side title/description search, type, availability, favourites, viewing state, genre, release year, named media libraries and explicit Apply/Cancel. Applied criteria survive Back to Library within the same profile visit.
- [Watch next](tizen-watch-next.md), immediately after Library in the menu, with Continue watching, Next episodes and Ready requests in the server’s order. Cards name the server-selected episode and open normal details; browsing changes no viewing state.
- [Watched status](tizen-watched.md) for films, exact known episodes and fully loaded series, including unavailable episodes and Specials. Explicit confirmation explains resume resets; bulk requests bind the reviewed episode list, and history labels changes as manual.
- [Recommendations and feedback](tizen-recommendations.md) with this profile’s server-ordered suggestions and reasons, plus Like, Less like this, Hide and Reset on title details. Feedback preserves saved titles, favourites and viewing state; uncertain saves require an exact retry or reload.
- [Private collections](tizen-collections.md) with create/edit, visible title membership, retained archive/restore and own-profile access. Add or remove titles from their details; collection actions preserve media, requests and viewing state.
- [Activity](tizen-activity.md) with the profile’s paged inbox, explicit read controls, private viewing history and own report conversations with reply/close/reopen. Opening an update does not mark it read; history browsing creates no viewing or progress.
- [Report a problem](tizen-reporting.md) from a film or series detail page, including missing media and an exact known episode. Description and choices are sent only on explicit submission; failures retain the draft, and saved reports open their personal conversation.

- Optional [subtitle check evidence](subtitle-evidence.md) for the exact movie/episode version's existing sidecars. Badges distinguish sampled words, timing-only checks and unchecked translations; the selected caption's note explains the limits. The lookup never delays playback and late responses cannot reopen controls after Back.
- **Playback settings** saves audio language/role, exact subtitle language and film/series quality caps for the selected profile, shared with the web client. Live/recording track choices also update those preferences. Restarting, reopening or switching channels rematches language and declared role rather than retaining a stream index. Generic `por`/`pt` stays distinct from `pt-PT` and `pt-BR`. Unavailable audio preferences leave source audio in place; missing exact subtitles stay off. Tracks without usable language metadata can be chosen for the current playback only. Roles apply when the source identifies them.
- Profile/PIN selection, library search, favourites, saved titles, TMDB discovery/import, known-season loading and episode selection.
- [Personal requests](tizen-requests.md) with remote season selection, exact-scope updates, shared allowance and approval notices, personal status/history and safe withdrawal. An explicit subset never becomes all future seasons. Administrative approval/decline remains in the web app.
- Adaptive H.264/AAC or original-file movie/series playback, source audio selection, quality caps, exact-language sidecar/embedded text captions, personal resume/completion and next episode. Missing files/unloaded metadata stop automatic progression.
- Channel search, groups/favourites, paged channel discovery, now/next/schedule details and native HLS playback with shared tuner leases. Stopping/Back or hiding a live app releases its lease. Programme boundaries stop and close AVPlay before reopening access, including native buffered media. Server resource authorization remains authoritative.
- Shared recording discovery with older/newer pages, growing/offline archive playback, personal resume and native audio/text tracks. Permitted profiles can schedule manual or guide recordings, set programme padding, and confirm Stop/retry from the TV. Owners and managers can edit recording titles/descriptions on the TV with review and confirmation. Advanced guide settings remain in the web application.
- Directional remote focus, Enter, Back, media play/pause/stop, seek controls and explicit exit. Text/select controls retain native keyboard navigation. Hiding movie playback pauses and saves; it does not resume automatically in the background. The AppCommon screensaver is disabled while playing and restored on pause/stop/exit, following [Samsung's screensaver guide](https://developer.samsung.com/smarttv/develop/guides/fundamentals/setting-screensaver.html).

Live pause/rewind, when the server enables it, uses the remote's play/pause/rewind/forward keys and on-screen Back 30s, Forward 30s and Return to live; rewound points play immutable server snapshots as ordinary VOD HLS rather than relying on AVPlay's live seek window. The same controls apply to [supported clear provider-HLS streams](provider-hls-timeshift.md), with segment/keyframe seeks and approximate initial live-pause placement. See [live pause and rewind](live-timeshift.md); physical-device acceptance remains open.

Native audio switching requires PLAYING, so a paused viewer must resume explicitly before changing audio. Subtitle switching is permitted while paused, following Samsung's AVPlay contract. Decoder selection errors leave saved preferences intact. A failed preference save restores the previous track when available; if the decoder cannot restore audio, the UI reports that the change applies only to the current playback. Turning subtitles off clears text and ignores late native caption callbacks. Repeated cues replace the previous cue timer. Films/series, live TV and recordings have separate saved quality caps. Live/archive caps filter declared HLS resolutions and ask before source-quality playback when a cap cannot be enforced. See [quality behavior and recording edits](tizen-quality.md).

Samsung's [AVPlay guide](https://developer.samsung.com/smarttv/develop/guides/multimedia/media-playback/using-avplay.html), [API reference](https://developer.samsung.com/smarttv/develop/api-references/samsung-product-api-references/avplay-api.html) and [remote-control reference](https://developer.samsung.com/smarttv/develop/guides/user-interaction/remote-control.html) define the native boundary. AVPlay calls follow its IDLE/READY/PLAYING/PAUSED lifecycle, and cancellation invalidates late preparation callbacks.

## Evidence and device acceptance

Automated tests cover pairing/review/expiry, digest-only credential storage, native CORS, stale profiles, child restrictions, revocation/disconnect and unchanged web CSRF guards. Injectable AVPlay tests cover state ordering, seconds/milliseconds, same-origin credential containment, seeking, cancellation, remote-key mapping and caption parsing. A DOM integration test runs the packaged client through the real Lantern API and SQLite, checks an authenticated HLS manifest using its issued native cookie, and verifies saved progress after remote Back. The native engine itself is simulated in these tests.

On the actual TV, verify signing/install/launch, code confirmation, PIN input, D-pad/focus/Back, adaptive and original playback, pause/seek/resume, exact pt-PT captions, source audio changes, next-episode boundaries, programme age transitions, independent tuner viewers, recording playback, revoked access, app hide/resume and network loss. Record model, firmware, codecs, first-frame delay/stalls, resolution and subtitle/audio observations.

Explicit PGS burn-in ([pgs-captions.md](pgs-captions.md)) is server-rendered into Auto video; its TV tests use a fake AVPlay. Hardware decoding, firmware HLS cookie forwarding, HDR correctness, codec/container/audio passthrough, caption rendering and programme-boundary buffer clearing need real-device evidence. DRM, secure-storage/hide-resume hardware acceptance and older Tizen targets are separate follow-up work. Building a `.wgt` and simulating AVPlay do not establish Samsung compatibility.

Continuation tests cover secure credential expiry/origin binding, delayed-save/disconnect ordering, native restart without a new pairing, offline retry, revocation recovery, padded guide scheduling and confirmed cancellation, and cursor-based recording browsing through the real domain API. The KeyManager and AVPlay boundaries are simulated; this is not a firmware acceptance result.

Playback-preference tests additionally exercise settings saves, source audio/declared-role matching, exact regional captions, malformed/absent metadata, reordered native tracks after restart, archive playback, profile isolation, paused audio, decoder/save failures, subtitle-off callbacks, repeated cues and playback-only unlabelled choices. A generated film verifies saved quality/audio choices through Lantern's real playback API and reopens the stream after in-player changes. No preview server or real TV is started for these checks.

## Recording planning and version selection

The client supports explicit movie/episode versions, reviewed labels and independent version resume. Switching offers the target version’s own resume position or its beginning; source tracks and timestamps never carry across editions. Obsolete playback actions are discarded after a slow save when the viewer has navigated elsewhere or changed profiles. See [media versions](media-versions.md).

Recordings support priorities when scheduling and editing a pending recording, plus a shared-tuner conflict forecast. Active captures keep their tuner. The forecast is advisory and cannot predict live viewers or provider failures. See [DVR planning](dvr-planning.md).

Recurring guide rules can now be created and managed with the TV remote, including padding, future-only priorities, revision checks and separate confirmation before cancelling unstarted schedules. Running captures and recorded media are retained. See [Samsung rule controls](tizen-rules.md). **Airings** now chooses all matching airings (the default) or only broadcasts explicitly labelled new by the guide, with draft/review and saved-policy controls. Episode numbers and repeat/new labels remain provider assertions. Unknown or conflicting labels cannot qualify as new; this adds no series identity or episode deduplication. See [guide evidence and policy limits](dvr-guide-evidence.md).

Stable finished recordings now support reviewed [trimmed copies](dvr-edits.md) from the native detail screen: choose a range, review the normalized frames/tracks, confirm, follow job status and open the new copy. The original remains available with its independent resume position. Remote/DOM tests use the production API with stale-navigation and permission checks; physical Samsung playback and focus acceptance remain open.

## Production API routing smoke check

The file API route forwards OPTIONS as well as GET/HEAD/POST/PATCH/DELETE to the native handler. This is required for packaged clients and the cross-origin browser harness to send pairing and authenticated requests. Direct handler tests alone do not exercise that framework dispatch.

For an explicitly started isolated production fixture, set `LANTERN_TEST_ORIGIN` to its loopback origin and run `bun run test:production-tv`. The two tests check four CORS preflights and JSON pairing creation through the actual built server. They create one pending fixture pairing challenge, whose issued credential stays only in test memory. The normal Node suite does not start a server or run these smoke checks. Actual TV signing/install and firmware behavior still need separate acceptance.

The recording schedule also applies server-configured [provider tuner-group budgets](tuner-groups.md). It explains when invalid configuration or changed/unloaded sources prevent a trustworthy forecast, instead of reporting every incomplete plan as too many schedules. Numeric budget changes do not preempt a running capture.
