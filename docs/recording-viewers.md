# Recording viewer lifetimes

The server now supports explicit recording viewer leases. They protect an open
player between resource requests, including while paused. They are separate
from recording progress and never establish that any media was watched.

The server/API and generated-media checks are implemented, and the web player
and Samsung TV app use the protocol when a server advertises it (see
[Clients](#clients)). Older servers and other clients use the compatible
untracked path described below. No cleanup or retention policy is enabled by
this protocol.

## Client contract

A current recording DTO advertises `viewerProtocol: 1`. Older servers omit the
optional field. A client that receives this advertisement must verify a start
receipt before opening media and must not silently fall back after a refused or
unreadable start. All calls carry the profile captured for this playback.

| Method | Route                                                 | Body/result                                                                            |
| ------ | ----------------------------------------------------- | -------------------------------------------------------------------------------------- |
| POST   | `/api/recordings/:recording/viewer`                   | Strict `{}`; HTTP 201 viewer receipt                                                   |
| POST   | `/api/recordings/:recording/viewer/:viewer/heartbeat` | Strict `{}`; current receipt                                                           |
| DELETE | `/api/recordings/:recording/viewer/:viewer`           | Strict `{}`; waits for admitted work, then `{closed:true}`; repeated close is harmless |

These routes accept no query parameters and allow 120 requests per minute per
device. Responses are private/no-store. Existing recording access rules apply;
viewing does not require recording permission or administrator rights.

The receipt contains protocol 1, a random viewer id, the exact recording and
profile ids, an expiry timestamp, `heartbeatSeconds:15` and the recording's
viewer-bound master URL. The lease lasts 60 seconds. Clients renew every 15 seconds
while playing **and paused**, close on leaving/error/profile change, and close a
late-created viewer instead of opening its media. Failure or refusal must stop
the player; explicit Retry opens a fresh viewer. A heartbeat is not a progress
save. The expiry timestamp is advisory for display; the server enforces expiry.

The viewer is tied to one recording, device, profile and account. It cannot be
transferred or widened by changing URLs. The master propagates its `viewer`
parameter through tracks, segments, initialization maps and encryption keys;
quality caps keep their previous semantics. A malformed, duplicated, expired or
foreign viewer is refused, with no legacy fallback. There are at most 256
explicit viewers per Store and eight per device.

Every resource pull rechecks current access and the viewer. Bodies deliver at
most 64 KiB per pull with no read-ahead. Stop/expiry cancels admitted bodies and
retains the durable recording claim until pending archive reads actually
settle. The archive reader separately holds its asset claim until the descriptor
closes. A stopped viewer cannot acquire another body or be revived by heartbeat.

## Clients

The web `RecordingPlayer` and the Samsung app share the browser-safe helper in
`src/lib/recording-viewers.ts`. Each playback attempt owns one lease: it checks
the start receipt (protocol, token shape, exact recording and profile, numeric
expiry, 15 s heartbeat and the exact same-origin master the client builds
itself) before HLS.js, native HLS or AVPlay receives any URL. The Samsung cap
preflight uses the same viewer URL, and the cap is appended after it. Renewal
runs every 15 s whether the picture plays or is paused, never overlaps, and
stops at the first failure. A refused or unreadable start or renewal stops and
clears the picture and shows Retry and Back; Retry reloads the recording and
opens a fresh viewer at the kept position, with the same cap and track choices.
Nothing restarts on its own, and the web detail refresh keeps the stopped state
across a transient (non-4xx) failure.

Close is sent once, with the captured profile, after local teardown on leave,
end of playback, Retry, failure, profile change and disposal. It is never
awaited by navigation; the Samsung app waits at most 2 s for outstanding closes
when it is disposed. A grant that arrives after the attempt was abandoned, or
with a substituted receipt, is closed instead of opened. A server that omits
`viewerProtocol` keeps the previous untracked URLs; an unknown advertised
protocol is refused with an update message rather than played untracked.
An explicit null advertisement is unreadable and is also refused; only an
omitted field selects the older-server path.

Known limits: the web app clears the active profile before the old page
unmounts, so its close after a web profile switch is refused and that viewer
waits for expiry (at most 60 s). A server-side token issued with an unreadable
id cannot be closed by the client and also expires. A start whose reply is lost
in transit is likewise left to expiry.

## Compatibility and future cleanup

A resource GET without a viewer keeps working for older clients. Once its body
is delivered, its viewer lifetime is unknown: lack of progress or further
requests cannot prove it closed. One conservative archive-wide durable claim
therefore blocks cleanup through the reserved `archive:recordings` parent scope.
HEAD and failed requests leave no lasting unknown-viewer fence of their own. Cancelling a body before any bytes are pulled releases its temporary hold after work settles.
One legacy reader losing permission does not stop another device's reader.

Future archive lifecycle operations must use exact recording and asset scopes
with the reserved archive parent binding (`recordingMediaScope` and
`archiveAssetScope`). This intersects an unknown legacy fence without blocking
a disjoint known viewer. Whole-archive maintenance can instead claim the parent.
Capture, trim and asset read/publication owners use the same namespace.
Historical recording/asset claims without a parent tag also fence whole-archive
maintenance; the conflict lookup never rewrites their evidence. An
expired/crashed legacy claim remains protective, as do all unresolved
[media work claims](media-work-claims.md).

A fresh authorized legacy request can acquire a new owner after the previous
owner was lost. It never renews or forgets that predecessor. Known local legacy
owners are retained separately until the explicit cutover can stop and drain
them all; foreign or crashed owners still need reconciliation.

The internal `requireRecordingViewerLeases` primitive first refuses further
untracked reads, then stops and drains known local legacy work before releasing
its fence. This is **not an exposed setting or reviewed activation policy**.
That policy, persistence/startup wiring and reconciliation of foreign/crashed
claims remain lifecycle work. Process restart alone never authorizes deletion.
Explicit viewer tokens are process-local; after restart they cannot be reused.
Backup/restore already clears old worker claims, but filesystem reconciliation
still needs its own review before any lifecycle action.

## Evidence

The focused tests use the production handler, real SQLite, a second connection,
separate writer processes and actual archive reads. They cover paused ownership,
strict receipt/URL scope, cap/key/map propagation, expiry, forged device/profile
requests, slow-body profile change, write-lock authority rechecks, draining,
per-pull revocation, legacy isolation/cutover, capacity and unchanged protected
state. One generated recording is captured by the real DVR worker; its served
fragment is byte-identical to the archive and decodes exactly frames 0–47.

Most lifecycle cases use placeholder bytes and simulated read delays. No
browser, MediaSource, AVPlay, real IPTV, physical TV or Android acceptance is
inferred from those server tests.

Client checks (`tests/recording-viewers-web.test.tsx` and
`tests/recording-viewers-tizen.test.ts`) drive the real `RecordingPage` /
`RecordingPlayer` and `TvApp` against the production handler, SQLite and a
DVR-captured recording, as a Viewer profile without recording permission. Only
reply timing/tampering, the 15 s timer, HLS.js, AVPlay and the DOM are fakes; the
fakes decode nothing. A fragment fetched through the exact viewer URL each player
received decodes to consecutive captured frames with FFmpeg. These are not
browser, MediaSource, AVPlay or physical TV acceptance. See [DVR](dvr.md) and the
[implementation goals](implementation-goals.md) for the remaining work.

The client review fixes also discard a late Samsung viewer-loss result after navigation or newer playback, and a Retry reload after Back. The web completion banner does not claim a progress write succeeded when its result is unknown. Focused regression evidence is under `recording-viewer-ui-review-*`; physical firmware/browser timer behavior remains separate acceptance.
