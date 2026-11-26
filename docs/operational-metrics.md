# Operational metrics

Lantern keeps a small, private, **process-local** set of runtime aggregates so a native
administrator can see how background work, live TV and movie/episode encoding behave right
now and over the last half hour. This helps when diagnosing Samsung playback problems: you
can tell tuner or encoder pressure apart from failing background work.

These metrics cover the whole server process. They are server operations data, not personal
viewing data. They never name a title, channel, profile, account, file, session or device,
and they hold no path, URL, source key, message, hash or credential. Per-viewer playback
telemetry (`/api/playback/metrics`) is separate and is not changed by this feature.

It is not a scheduler, an alerting system, a provider health check or a history of past
events. It does not read `background_events`. Retention can prune those, so they cannot
support runtime rates.

## Where to see it

- **Web:** Library → settings → _Server status_ → **Runtime metrics**. This shows only for a
  native administrator, never for the public demo household. The panel loads on its own,
  separately from the health card above it, so a failure in one never hides the other. It
  refreshes every 30 s while it is mounted. Refresh metrics fetches it now, and Retry metrics
  appears after an error. After a failed metrics read, interval polling, automatic retries and reconnect refetching stop until an explicit Retry succeeds (or the viewer opens the panel again). A successful Retry resumes normal polling. A switch of profile drops any reply
  that is still in flight, and so does closing the page.
- **API:** `GET /api/manage/metrics` (implemented in `src/server/operational-metrics.ts`,
  mounted in `src/server/http.ts`; typed contract in `src/lib/operational-metrics.ts`).
- **Not the offline CLI.** `npm run ops` (`scripts/operations.mts`) runs in its own process
  and cannot see another process's memory, so it does not report these metrics. Use the API
  or the web panel of the running server.

## Access

- Only a fresh, active, enabled native administrator profile (a household manager whose
  account is a server administrator) may read the metrics. The public demo household is
  always refused (403), even when the fixture options `allowDemoAdministration` or
  `allowDemoAcquisition` are set. Child profiles, managers who are not administrators,
  disabled accounts and anonymous devices are refused.
- The usual `X-Lantern-Profile` / `?profile=` active-profile check applies (409 if the
  profile changed). The route re-checks the profile after it builds the snapshot.
- The route is strict: GET only (other methods: 405), no subpaths (404), no query parameters
  of any kind (400). Nothing selects a profile, a job kind or a window.
- Rate limit: 30 requests per minute per device (429 beyond).
- Responses are JSON with `Cache-Control: private, no-store` and `nosniff`. On an internal
  failure the route returns a fixed message (`Server metrics are unavailable right now.`) and
  no diagnostics.
- There is no public metrics endpoint and no exporter.

## Lifetime, reset and memory

- The registry is per `Store` and lives only in memory. `startBackgroundJobs` starts it once
  per Store, together with the sampler. Nothing goes to SQLite, to disk or into backups. No
  schema is added.
- Observation starts when the server process starts its background services
  (`observation.startedAt`, wall clock, shown for display only). A restart, a reopened Store
  or a restore starts again from empty. Since-start counters are exact only for the current
  observation.
- When the Store closes, a disposer clears the sampler timer and marks the registry
  `stopped`. The timer is `unref`'d, so it never keeps the process alive. Hot module reload
  stops old samplers as well.
- If the background services were never started in a process, the response says so with
  `observation.state: "not-started"`. In that case it reports no attempts and has an empty
  timeline. Live and VOD gauges are still read safely.
- Fixed bounds (`OPERATIONAL_METRICS_LIMITS`):
  - a ring of the last **512** finished attempts;
  - a timeline of **60** samples;
  - three job kinds × seven outcomes of counters;
  - fixed-shape gauges.

  A test checks that a full-capacity response stays below **64 KiB**.

## Clocks, window and sampling

- Durations, windows and sample intervals use the **monotonic** clock
  (`performance.now()`). Wall-clock time (`Date.now()`) is used only for displayed
  timestamps (`generatedAt`, `startedAt`, `lastSampleAt`, `timeline[].at`).
- **Rate/latency window:** the last **30 minutes** (`windowMs`), or less when observation
  started more recently. If the 512-attempt ring dropped attempts that were still inside the
  window, `observation.window.truncated` is `true`. In that case `observation.window.coveredMs`
  gives the span the summaries really cover. The lower window boundary is inclusive; if eviction cuts through a group of completions with the same timestamp, that entire group is excluded from window summaries and coverage is marked truncated, even when it coincides exactly with observation start or the rolling boundary. Exact since-start counters still retain those completions.
- **Sampler:** nominally every **30 s** (`sampleIntervalMs`), plus one baseline sample at
  start. It keeps the latest 60 samples, about 30 minutes at the nominal period.
- **Gaps:** a tick can arrive late, for example when the event loop is blocked or the machine
  is suspended. When the gap is more than 1.5 × the period, the sample records
  `missedBefore` (nominal ticks missed) and the total goes up in `observation.missedSamples`.
  Missed samples are never backfilled or interpolated.
- A sample does only cheap in-memory work: no SQL, no filesystem, no provider calls, no
  lease changes.
- Reading the metrics changes nothing: counters, rings, timeline, leases, caches, catalogue
  and personal state all stay as they were.

## Background attempts (what is measured)

The metrics cover only the shared `BackgroundWorker` in `src/server/jobs.ts`, for the job kinds
`acquire`, `library` and `iptv`. They do **not** observe the DVR, recording-edit/trim,
DVR-rule, notification-delivery or job-event-retention workers.

The worker counts an attempt only after it has actually claimed a job: its SQLite lease
transaction committed. Duration is the monotonic time from just after the claim until the
outcome is decided. It is never derived from `updated_at`. Each claimed attempt finishes at
most once, with one of these outcomes:

| Outcome       | Meaning (job state written)                                                                                                                                                                 |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `completed`   | The handler finished the work (`completed`).                                                                                                                                                |
| `waiting`     | A normal periodic pass (library scan, TV refresh) or a wait on an external step (`waiting`). **Not a failure.**                                                                             |
| `review`      | The handler, or a 400/403/404/409 refusal, needs an administrator (`review`).                                                                                                               |
| `cancelled`   | The handler found no approved interest left (`cancelled`).                                                                                                                                  |
| `interrupted` | The configuration changed or the worker was interrupted, so the job was re-queued (`queued`).                                                                                               |
| `retry`       | Unexpected failure, with a backoff retry scheduled (`retry`). **The only outcome counted as a failure.**                                                                                    |
| `lost`        | The attempt ended after this worker no longer held its lease (expired or taken over, worker stopped, Store closed). This attempt wrote no outcome. The lease is recovered by a later claim. |

The worker records an outcome only when its own lease-checked final update succeeded. Data updates, heartbeat renewal and finalization require the same still-running owner and an unexpired lease. An expired owner leaves its running row for a fresh claim and records `lost`; an interrupted worker with a valid lease can re-queue normally.
Otherwise the outcome is `lost`. The observation hook never changes leases, retry backoff,
failure counts, dedupe, automation settings, events or error handling, and it never throws
into the worker. A test runs identical worker scenarios with and without metrics and checks
that the job rows, retry data and events are identical.

Each job kind reports:

- `inFlight`: attempts claimed and not yet finished.
- `oldestInFlightMs`: age of the oldest in-flight attempt, or `null`. This exposes stuck
  work.
- `sinceStart`: exact counts for the current observation. They include `claimed`,
  `recoveredLeases` (claims that recovered an expired lease), `finished` and a count per
  outcome.
- `window`: attempts finished in the covered window, with:
  - `finished`, which is the denominator;
  - a count per outcome;
  - `retryShare` = retry ÷ finished, or `null` when nothing finished;
  - `duration` (`count`, `p50Ms`, `p95Ms`, `maxMs`, nearest-rank over the attempts in the
    window), or `null` when there were no observations.

  No rate or latency is ever invented as zero.

`jobs.window` gives the same window summary for all kinds together. An attempt whose kind is
not in the fixed set is counted only in `observation.unclassifiedAttempts`.

## Live TV gauges

These are read through `peekLiveAggregate` (`src/server/tv-sessions.ts`). The read does not
run the lease sweep, create a live manager or cache, open upstream connections, or acquire,
release or refresh a lease. The existing `liveManager(store).stats()` contract used by the
TV guide is unchanged and still sweeps.

- `state`: `not-started` when no live session has been requested in this process. Counts are
  then truly zero and cache fields are `null`. Otherwise `active`.
- `tunersUsed` / `tunerLimit`: occupied channel slots and the configured maximum (1–16).
- `viewerLeases`: viewer leases held. A lease lasts up to 45 s after its last heartbeat. The
  owner's sweep, which runs every second, releases expired leases, so this count can be about
  a second behind.
- `transports`: slots counted by state:
  - `awaiting`: tuner held, no transport yet;
  - `starting`, `live`, `ended`, `failed`;
  - `stopping`: closing.
- `videoModes`: running transports counted as `adaptive` or `copy`.
- `cacheReservedBytes` / `cacheLimitBytes`: the admission budget that running transports hold
  in the live cache. This is not bytes on disk. Measuring the bytes would need a directory
  scan, which metrics never do. Both are `null` before the live cache opens.

No per-channel data is returned.

## Movie/episode (VOD) gauges

These are read through `peekPlaybackAggregate` (`src/server/playback.ts`) and
`PlaybackCache.aggregate()` (`src/server/playback-cache.ts`). The read never creates the
playback manager, the cache or its directory, runs ffmpeg or scans the filesystem. The
existing `playbackStats` contract is unchanged.

- `state`: `not-started` until playback work opens the encoder cache in this process. Cache
  fields are `null` until then. Otherwise `active`.
- `slotsActive` / `slotsQueued` / `slotLimit` / `queueLimit`: media processing slots, which
  ffmpeg/ffprobe renders, remux streams and probes share. The limit is 1–4 (configured
  concurrency) and the waiting queue holds up to 16.
- `cacheAllocatedBytes`: bytes allocated by cached outputs, plus recent partial files found
  when the cache started. While the cache is still starting, this can be lower than the final
  figure.
- `cacheReservedBytes`: bytes reserved by renders in progress.
- `cacheLimitBytes`: the configured cache maximum.
- `cachedOutputs`: the number of cached outputs.
- `hitsSinceCacheOpened` / `rendersSinceCacheOpened`: cache reuses and completed new renders
  since the cache opened in this process.

## Timeline samples

Each sample has the following fields:

- `at` (wall clock, for display);
- `elapsedMs` and `intervalMs` (monotonic);
- `missedBefore`;
- `liveTunersUsed`, `liveViewerLeases`, `liveCacheReservedBytes`;
- `vodSlotsActive`, `vodSlotsQueued`, `vodCacheReservedBytes`;
- `attemptsFinished`, `attemptsRetry`, `attemptsLost` (counts since the previous sample);
- `vodHits`, `vodRenders` (counts since the previous sample, or `null` before the cache
  opens).

The web panel draws tuner use and media slots (active + queued) as a small native SVG with an
`aria-label`. Below it, a table of the latest ten samples gives the same information as text.

## Limits

- The figures cover one process and the time since it started. They are not a long-term
  history, and they do not persist across restarts, restores or Store reopenings.
- Percentiles come from at most 512 recent attempts. The `truncated` flag shows when the
  window is only partly covered.
- Viewer leases can be up to about a second behind the owner's sweep, and live cache bytes
  are a reservation budget.
- No external monitoring, alert delivery or scraping endpoint is configured. Those remain
  separate deployment work.

## Tests

- `tests/operational-metrics.test.ts` covers:
  - window, latency, coverage and truncation, with deterministic clocks;
  - sampler gaps and bounds;
  - read-only snapshots;
  - timer start once, unref, disposal and reset on restart;
  - real BackgroundWorker attempts, checked against a run without metrics;
  - independence from retained events;
  - live claim/release, live cache reservation and VOD queue/reservation/render/hit
    lifecycles, with no resource initialization or sweeping.
- `tests/operational-metrics-http.test.ts` covers, through production `handleRequest`:
  - the allowlisted response shape and the no-leak check;
  - private/no-store headers;
  - strict query, method and path handling;
  - refusal of nonadmins, children, other households, anonymous devices and the demo
    household;
  - the profile-change check, the rate limit and the read-only database state.
- `tests/operational-metrics-web.test.tsx` covers, with the real AppProvider and handler:
  - observed, empty and error/Retry states;
  - health independence in both directions;
  - stale replies across a profile switch or unmount being discarded.

## Acceptance checkpoint · 2026-11-08

The integrated source passes 517 Node tests and 28 web tests, TypeScript, formatting, the rebuilt production image and two production-routing checks. Independent boundary review found three defects now covered by root regressions: partial timestamp-cohort coverage, expired-lease finalization/classification and automatic error retries. A real component timer check confirms manual recovery beyond the polling interval.

Production-browser acceptance exercised a real library waiting attempt, decoded synthetic live/VOD gauges, tuner release, cache activity, access/privacy, contained mobile tables and actual process restart reset. That image predates the three fixes; final regression/build evidence is recorded separately in `docs/verification.md`. Protected state and media remained intact except intended owner playback progress/history. All disposable acceptance resources were removed. Physical Samsung, long-term monitoring and real-provider validation remain separate.
