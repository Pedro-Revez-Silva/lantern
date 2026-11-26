# VOD playback source ownership

Movie and series playback now holds durable source ownership for as long as a
player, its cache work or a raw read can still touch the source. That includes
pending starts, paused players and shared cache builds. Ownership uses the
[media work claims](media-work-claims.md) and is a lifecycle fence only. It never
grants access, and every request keeps its existing profile, title, binding,
range, stat and fingerprint checks. No cleanup, purge, retention or filesystem
policy is enabled by it.

## Client contract

A current server adds an optional field to every `PlaybackSession`:

```json
"mediaOwnership": { "protocol": 1, "state": "offered", "heartbeatSeconds": 15 }
```

The start request is unchanged: there is no new start-body flag, so strict
older APIs still accept current clients.

| Method | Route                         | Body/result                                                         |
| ------ | ----------------------------- | ------------------------------------------------------------------- |
| POST   | `/api/playback/:id/ownership` | Strict `{}`. Returns the same exact session, now `state:'tracked'`. |
| POST   | `/api/playback/:id/heartbeat` | Strict `{}`. Renews a tracked lease; returns the same session.      |
| POST   | `/api/playback/:id/stop`      | Unchanged. A verified stop ends the session after its work closes.  |

The ownership and heartbeat routes take no query parameters, refuse any other
method with 405, allow 120 requests per minute per device and answer
`private, no-store`. They need the same device and the captured profile header,
and normal Viewer rights are enough. A forged, foreign, unknown, stopped or
lapsed session is refused (404/409) and is never resurrected.

- **Confirm before media.** A client that sees the offer confirms it before
  any HLS.js, native-HLS or AVPlay URL opens. The answer is the identical
  session (id, file, version/range, mode, backend, audio, captions and PGS
  mode, start, levels, capability state and URLs). It differs only in
  `mediaOwnership.state` and `expiresAt`, which reflects a 60 s lease.
  Repeating the confirmation reports the current state; it opens nothing new
  and does not renew.
- **Renew while playing and paused.** Clients renew every 15 s, playing or
  paused. A heartbeat writes no progress, history or metrics. It cannot change
  the playback identity or widen a cap, and it cannot revive an ended or lapsed
  lease. `expiresAt` is server-clock data; clients never compare it with their
  own clock.
- **Older servers.** Only an _omitted_ field selects the older path. A null,
  malformed, unknown-protocol or already-tracked start offer is refused with an
  update message. A refused or unreadable confirmation or renewal stops the
  player; nothing falls back to untracked playback.
- **Explicit recovery.** After losing ownership, Retry opens a fresh session
  at the last verified position with the same playback mode and choices.
  Original and Remux stay selected; the player never changes modes to recover
  a lost lease. The web player retains the confirmed starting position even
  before metadata loads, ignores teardown clock resets, and never reopens a
  lost native-HLS URL when its quality cap changes.

## Server lifetimes

- **Pending start.** Before the first probe, slot wait or source read, a start
  claims the native file ID, its recorded library parent and the observed
  device/inode. A reviewed-range start also claims the sidecars its session
  will list, up to the 64-resource batch. The claim is taken in its own short
  transaction. Afterwards the actor, source binding and physical identity are
  checked again, because acquiring may have waited for another process. A
  conflict refuses the start (409) before any probe. A failed start releases
  only after everything it awaited has settled.
  `playbackInvolves` still sees pending starts. It also sees ended sessions
  until their admitted work closes.
- **Tracked session.** Ownership lasts while its 60 s lease is renewed. Only
  heartbeats renew it; resource activity does not. Expiry, stop, a capability
  refusal, capacity eviction, a lost claim or closing the Store ends admission.
  It also aborts admitted reads. The claim is released only after every
  admitted body, process and output has actually closed.
- **Untracked (older-client) session.** The existing 30-minute resource-activity
  TTL is kept. Once such a session has delivered media bytes, its viewer
  lifetime is unknown. Expiry, eviction or a lost owner then leaves a
  per-source **unknown-viewer fence** (a durable `playback` claim on the same
  scope). Only an explicit verified stop proves that the player closed and
  lets the fence go once no other holder remains. A session that delivered
  nothing (for example, HEAD only) releases normally.
- **Refusals.** A changed profile, access, binding or source refuses the
  request and discards bytes in flight on the next pull. The session's owner
  stays protective until a stop or the lease/TTL ends it: a refusal never
  proves that a viewer closed.
- **Uncertainty is protective.** Expiry, a closed database, a lost claim or a
  failed descriptor close never proves that I/O ended. Such rows are left in
  place, and nothing prunes abandoned claims.

## Shared cache work

Each derived build has its **own** `cache` claim on the physical source. That
covers adaptive segments, text-caption extraction, range outputs, PGS track
extraction and index reads, metadata probes and the remux child. The claim is
taken before the build queues for a slot. It is held through FFmpeg/FFprobe
`close` (exit plus closed output, including output a descendant inherited)
and through partial-file cleanup or publication.

When the slot is granted, the build checks the _current_ physical source and
binding, never the creating session. Each subscriber's own access check runs
before it joins and again at slot admission. A refused subscriber leaves; the
build starts only while one valid subscriber remains. One creator leaving or
being revoked therefore never cancels another valid waiter. When the last
subscriber leaves, or the Store closes, the process is stopped, and ownership
waits for its real close. Cache keys, renderer identities, software/VAAPI,
All/Forced/Off PGS, range and text-caption outputs are unchanged.

Session bodies hold their session through actual descriptor closure. This
applies to cache hits, freshly rendered outputs, Original and caption text.
They are demand-driven, at most 64 KiB per pull, with no read-ahead, and every
pull rechecks the session, access and source. Remux holds its session read,
its own source claim and its processing slot until the child and its output
have closed, even after the request was cancelled. Its remaining output is
drained and discarded, never delivered. HEAD opens no body and leaves no
unknown-viewer fence, but work it started (for example, a build) is held until
settled.

## Raw streams and captions

`GET/HEAD /api/stream/:fileId` without a server-owned session context counts as
untracked viewing. Its existing range, combined-file and alias refusals are
unchanged. A completed raw read is not a complete viewing lifetime: delivered
bytes leave a per-source unknown-viewer fence. HEAD, a 416 response and a read
cancelled before any bytes leave none. A session's Original request passes an
internal server-owned context through `streamFile`; no URL, body or header can
create one.

Sidecar and embedded caption reads hold their parent and caption resources
through their actual I/O. They never mark the media inactive.

## Internal cutover

`requireVodSourceOwnership(store)` is an **internal** reviewed-cutover
primitive, not an HTTP or environment switch and not cleanup permission. It
works in this order:

1. Refuse new untracked media: offered sessions' media, raw GET, HEAD and
   Range, including query and path variants.
2. End known local untracked work and wait for it to close.
3. Only then release this process's unknown-viewer fences.

Tracked sessions continue. Crashed or foreign owner rows are never touched. A
read whose close failed keeps the cutover waiting. Persistent reviewed
activation, startup wiring and reconciliation of foreign or crashed rows
remain lifecycle work.

## Clients

The web player (`vod-video.tsx`) and the Samsung app (`clients/tizen/main.ts`)
share the browser-safe helper `src/lib/vod-ownership.ts`. Each attempt uses
one lease:

- **Open.** The existing range/caption/capability echo checks run first. Then
  the offer is confirmed and the answer checked: exact session and the
  same-origin URLs the client builds itself. Only then does media open.
- **Renew.** The lease renews every 15 s without overlap, playing or paused.
- **Loss.** On the first refused, malformed or lost answer, the client tears
  down locally, sends one stop and shows Retry/Back. Nothing writes again
  automatically or reopens on its own.
- **Retry.** Retry reopens at the verified position with the same version,
  range, audio, PGS mode and cap.
- **Stop.** The stop is sent after local teardown and a bounded
  [progress drain](playback-progress.md), with the captured profile.
  The stop request itself is best effort and bounded: Samsung waits at most
  2 s. A confirmation that arrives after Back, unmount, disposal, a
  profile or version change is stopped, never opened.
- **Progress.** A failed start saves no zero or old-attempt progress. The
  current progress queue fences completions and drops unsent writes on known
  ownership loss; its integration verification is tracked separately from
  the earlier ownership checks below.

## Evidence

`tests/vod-ownership.test.ts` and `tests/vod-ownership-cache.test.ts` use the
real `startPlayback`/`handleRequest` path with on-disk SQLite, a peer
connection, separate writer processes and actual FFprobe/FFmpeg and file
reads. They cover:

- parent, alias and maintenance holds before probes, and binding rechecks
  after a lock wait;
- the strict and forged handshake, heartbeats that write nothing, and paused
  tracked leases with drain before release;
- claim expiry under a lock, untracked fences on stop, expiry and eviction,
  raw HEAD/cancel/delivery and the drained cutover;
- a creator revoked while a follower decodes real frames, queued and running
  cancellation with inherited output, cache-hit drain and per-pull
  revocation, remux close, and PGS extraction reuse;
- unchanged cache identities and protected state.

`tests/vod-ownership-web.test.tsx` (Bun) and `tests/vod-ownership-tizen.test.ts`
drive the real `PlayerPage` and `TvApp`, fetching and decoding the exact media
URL each player received. Fakes are limited to happy-dom media, AVPlay, held
or tampered replies and the 15 s timer. They do not establish browser,
MediaSource, AVPlay, firmware or physical-device acceptance.

## Limits

- Lease and TTL lapses in the tests move the live session's server deadline;
  they do not wait real minutes.
- The web app clears the active profile before the old page unmounts. That
  stop is refused, and the session expires conservatively (60 s for a tracked
  lease).
- A confirmation or stop whose reply is lost in transit is left to expiry.
- Untracked sessions and raw reads accumulate per-source fences until the
  reviewed cutover runs, so older clients can block future cleanup by design.
- Android currently ignores the offer and keeps the older-client behavior.
- Capacity limits (four per device, 256 per server) are unchanged and apply
  to tracked sessions too.
