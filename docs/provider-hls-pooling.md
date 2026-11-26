# Provider HLS read sharing

Viewers and DVR captures of the same provider-HLS channel tend to request the
same playlists, segments and keys at about the same time. Lantern lets
overlapping, identical provider reads share one upstream request. It is an
in-flight coalescing pool, not a cache. The implementation is in
`src/server/provider-hls-pool.ts` and the wiring is in `src/server/tv.ts`.

## Freshness

An entry can be joined from the moment its upstream request starts until its
body has completed or failed. It is then removed from the pool. There is no
positive TTL, no post-completion reuse, no stale live playlist, no disk cache,
no SQL state and no new dependency. A request that arrives after a read has
completed always fetches fresh upstream bytes. That keeps live playlists and
rotating AES keys current.

A follower that joins during the header wait or during the body receives the
bytes of that one in-flight response. A follower that arrives mid-body replays
the chunks already received and then follows the live read.

## What is wired

| Read                                    | Caller                             | Kind       |
| --------------------------------------- | ---------------------------------- | ---------- |
| Live root (channel address, no token)   | `streamChannel`, provider-HLS path | `root`     |
| Live resource (opaque `resource` token) | `streamChannel`                    | `resource` |
| DVR initial root probe                  | `openRecordingSource`, first fetch | `root`     |
| DVR resource read (playlists, segments) | `openRecordingSource().read`       | `resource` |
| Provider pause-buffer sampler reads     | `ProviderTimeshift` (slot-owned)   | both       |

These stay unpooled and unchanged:

- native raw-TS transport ingest (`fetchLive` / `TransportOutput`) and the DVR
  native transport's source fetch, which are already shared per channel slot by
  the live tuner manager;
- channels whose address ends in `.ts` (routed to the native transport before
  any provider read);
- playlist and XMLTV metadata refresh (`readSource`);
- `HEAD` requests and requests with a malformed `Range` header. These keep the
  direct path, including its 416 refusal.

Live and DVR reads of the same key share. A live root request and a DVR root
probe of the same channel make one upstream request, and so do a live child
playlist request and a DVR read of it.

## Key isolation

The internal key is a SHA-256 digest of:

- the kind (`root` or `resource`);
- the exact server-owned channel id;
- the channel's current source binding (`channelSourceKey`, which includes
  configuration, channel address, video mode and tuner-group identity);
- the exact raw upstream URL, including userinfo (the Basic authentication
  Lantern derives from it) and every query token;
- the forwarded `Range` value.

These are the only request inputs that change the upstream bytes. Lantern
forwards `Range` and URL-derived `Authorization`, and nothing else besides the
runtime's fixed defaults. Two channels with identical URLs never share, because
the channel id is part of the key. Rewritten per-viewer URLs, session ids,
resource tokens, profiles and quality caps are never part of a key or a shared
value. Keys, URLs, resource ids and source keys are never exported or logged.

## Authorization

The pool shares raw upstream bytes and these headers only: `Content-Type`,
`Content-Length`, `Content-Range` and `Accept-Ranges`. Each subscriber then
applies its own quality cap, `#EXTM3U` validation, allowed-origin checks and
opaque URL rewriting, exactly as before. Rewritten playlists, resource tokens,
cap-filtered results and permission decisions are never shared.

Each subscriber supplies its own check:

- **Live viewers:** the source and tuner-group check, the active profile,
  channel and programme permission, and the session lease. A stopped or expired
  session receives 499.
- **DVR captures:** the existing capture check (recording lease, owner,
  permission, configuration and source keys), plus the stop signal and the live
  slot lease.

A subscriber is checked before it attaches, before every redirect hop of the
shared work, after the awaited response headers, and on every shared replay pull, including after waiting for another chunk. A
subscriber that loses access is refused before any further chunk is published
to it; previously delivered bytes cannot be recalled. The other subscribers continue. After the read returns, the existing
caller-side rechecks in `tv.ts` still run, as they did for direct reads.

Shared work has its own `AbortController`. It never runs under any
subscriber's signal or validator, and it runs outside the creator's async
execution context, so a cancelled background job cannot reach other
subscribers. Before every hop, the shared work runs a source-only validator
bound to `(channel, source)`, then every waiting subscriber's own check. A
source or tuner-group change, or an invalid group setting, stops all affected
work before the next redirect is followed. Per-hop allowed-origin checks are
unchanged, because shared work uses the same `sourceFetch`.

## Cancellation

- A subscriber whose signal aborts while waiting is detached and receives the
  abort reason. A reader whose signal aborts has its replay stream errored.
  Cancelling a response body detaches its reader and releases its pending wake
  registration immediately, without waiting for upstream progress.
- The creator leaving does not affect valid followers.
- When the last subscriber leaves, the upstream request is cancelled.
- The governing signals are the ones the direct path already uses: the client
  request plus the 20 s execution bound for live resources, the channel slot
  for live roots (with the client request as a detach-only signal), and the
  capture and slot signals for DVR.
- Store close aborts every entry, refuses waiters, errors readers and drops the
  pool. The pool registers on `store.disposers`, its timers are unref'd, and it
  is created lazily on the first eligible read of a Store.

## Eligibility

Eligibility is decided from the response status and declared headers. It is
never inferred from a URL extension. A response can be shared only when all of
the following hold:

- The status is 200, or 206 with `Content-Range` for a ranged read.
- There is no `Set-Cookie`, and `Cache-Control` has no `no-store` or `private`.
  `no-cache` is shareable, because in-flight sharing is not storage.
- Every `Vary` token is a request header Lantern sends identically for the key:
  `Accept`, `Accept-Encoding`, `Accept-Language`, `Authorization`, `Range` or
  `User-Agent`. Any other token, or `*`, declines.
- There is no `Content-Encoding` other than `identity`.
- `Content-Length`, if present, is a plain integer.
- The response is one of these:
  - **A playlist** (an `mpegurl` content type). It is shareable up to
    4,000,000 bytes, the existing live playlist read bound. A playlist with no
    declared length is shareable, and the full bound is reserved for it.
  - **A resource-kind media response** whose content type the live path already
    accepts (`video/*`, `audio/*`, `text/vtt`, `application/octet-stream`,
    `application/mp4` or `application/ttml+xml`) and whose `Content-Length` is
    declared and at most 16 MiB.

  Root reads are only shared as playlists, so raw TS roots keep their native
  transport behavior.

When a response is ineligible, or when its bytes cannot be reserved, the read
is declined. The pool hands the already-open response, unchanged with all its
headers, to one still-valid subscriber (the creator, when it is still
attached). The other waiters fall back to their ordinary direct fetch, so the
leader's request is never repeated. The handed response is again governed only
by that subscriber's direct signal, with no pool deadline. Its governing-signal listener is removed at body EOF, error
or cancellation. These direct responses retain their existing caller-side access
checks; the per-pull shared-replay guarantee applies only to pooled bodies. Unknown-length or
oversized media, compressed responses and private responses therefore keep
their existing direct streaming bytes and headers. Raw TS and arbitrary
unbounded media are never buffered.

Other overflow cases:

- If an unknown-length playlist grows past 4,000,000 bytes while shared, every
  subscriber receives the same 400 error that the live 4 MB read already gives.
  A DVR resource read, whose own bound is 24 MiB, retries that one read
  directly instead.
- Bodies longer or shorter than their declared length fail with 502.

## Limits

These are conservative defaults. They are not configuration, and there is no
environment variable.

| Limit                                                | Value                    |
| ---------------------------------------------------- | ------------------------ |
| Entries held (including cancelling/draining)         | 64                       |
| Attached subscribers, all entries                    | 256                      |
| Subscribers per entry                                | 32                       |
| Reserved body bytes, all entries                     | 64 MiB                   |
| Largest shared media resource (declared)             | 16 MiB                   |
| Largest shared playlist / unknown-length reservation | 4,000,000 bytes          |
| Whole shared read (all hops, headers, body)          | 30 s                     |
| Subscriber replay lifetime                           | 60 s from the read start |

Every redirect hop of shared work keeps `sourceFetch`'s 10 s header timeout.
A stalled shared read fails at its deadline, and live callers map that to their
existing error responses.

Reserved bytes stay accounted until upstream work has settled and every reader
has finished or been cancelled. An entry still cancelling or draining counts
against the entry limit, so retries cannot leak capacity.

When the pool is full, a new read is sent directly, exactly as before, and is
counted as `bypassed`. A follower above the per-entry limit also goes direct.
A full pool never refuses playback.

The shared-read bounds are the only new failure modes:

- Shared live resource reads now get the 10 s per-hop header timeout. They were
  previously bounded only by the 20 s request bound, which still applies to
  each viewer.
- Shared live root playlists and DVR reads now have the 30 s whole-read
  deadline. Previously they had no whole-read bound.
- A pooled waiter whose live session was stopped or expired during the wait
  receives 499 instead of bytes.

This optimization does not cap upstream HTTP/TCP work. Direct, declined and
bypassed reads, native transport and metadata refreshes still open their own
connections, and logical tuner slots remain logical channel slots. Pooling
changes no content, live or DVR source fingerprint, and no schema or backup
format.

## Status

`GET /api/tv/manage` (native administrators) includes
`tuners.providerHls`, a process-local `TvProviderHlsPool` aggregate. It is
null until the first eligible provider read in this process. It contains:

- entries, in-flight entries, waiting subscribers, readers, pending replay pulls and reserved bytes;
- the limits above, except the durations;
- totals since start: upstream reads started, followers that fully consumed a shared
  body, declined responses and saturated bypasses. Declined, refused, failed or
  cancelled attachments never increase the completed-sharing total.

It never includes channels, profiles, URLs, resource ids, source keys or
provider diagnostics. Reading it never creates the pool or any resource
(`peekProviderHlsPool`). TV settings shows it as one line under the tuner
status. Operational metrics and their DTO are unchanged.

## Tests

`tests/provider-hls-pooling.test.ts` uses a real Store, production
`handleRequest`, real DVR sources and gated loopback provider fixtures. It
covers:

- shared root, resource and mid-body reads, with per-viewer caps and tokens;
- live and DVR sharing;
- key isolation for channel, query, authentication and range;
- freshness, including rotating keys;
- creator and last-waiter cancellation;
- profile, lease and DVR owner revocation;
- invalidation at a held shared redirect;
- header eligibility and fallbacks;
- unknown-length, oversized and saturated cases;
- deadline and disposal;
- execution-context isolation;
- the DVR overflow retry;
- aggregate privacy.

`tests/provider-hls-pooling-web.test.tsx` renders the settings line.
`setProviderHlsPoolLimitsForTest` is a test seam only.

## Integration acceptance

The final integrated checkpoint passes 573 Node / 30 web tests, TypeScript,
formatting, the production image and two production-routing checks. Independent
review found and root fixed handoff-listener cleanup, cancelled-wake retention,
per-pull replay authorization and inflated sharing counts. The direct-path
controls retain their existing late-access behavior; the stronger replay
checks apply to pooled bodies.

Production browser checks proved synthetic decoding, quality/caption controls,
upstream-count-based root/resource sharing, freshness, cancellation, private
fallback, ranges, restrictions and worker/live root sharing. They did not prove
completed DVR capture or DVR resource sharing in a browser. Final-image layout
checks fit 320px, 375px and desktop widths; all exact fixture resources were
removed with protected personal state, history and original media unchanged.
Physical Samsung and real-provider acceptance remain separate. See
[verification](verification.md) for the original-image/final-fix evidence split.

## Provider pause-buffer sampler

When a [provider-HLS pause buffer](provider-hls-timeshift.md) is running, its
root, master and media-playlist polls and its segment fetches go through the
same pool with identical keys (channel, source binding, exact raw URL, kind,
no range) and the sampler's own subscriber check (source binding plus a
currently eligible explicit lease). They share only with reads that overlap
in time; a completed read is never reused, so the sampler is additional
provider traffic. The pool stores nothing for the buffer: archived bytes live
only in the sampler's live-cache reservation, and the pool's 64 MiB replay
credit is not live-cache space. Declined, bypassed and unknown-length reads
fall back to the sampler's own direct fetch with the same bounded per-pull
checks. The pool's semantics, limits and other callers are unchanged.
