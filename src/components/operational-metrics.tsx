import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import { useApp } from '../lib/client'
import {
  METRIC_OUTCOMES,
  type MetricsSample,
  type OperationalMetrics,
  type WindowSummary,
} from '../lib/operational-metrics'

const KIND_LABEL = { acquire: 'Acquisition', library: 'Library scan', iptv: 'TV refresh' } as const
const OUTCOME_LABEL = {
  completed: 'completed',
  waiting: 'waiting',
  review: 'review',
  cancelled: 'cancelled',
  interrupted: 'interrupted',
  retry: 'retry (failed)',
  lost: 'lost lease',
} as const

const mib = (value: number | null) =>
  value === null ? 'not open' : `${(value / 1048576).toFixed(1)} MiB`
const duration = (ms: number) =>
  ms < 1000
    ? `${ms} ms`
    : ms < 120000
      ? `${(ms / 1000).toFixed(1)} s`
      : `${Math.round(ms / 60000)} min`
const clock = (at: number) => new Date(at).toLocaleTimeString()

function windowText(summary: WindowSummary) {
  if (!summary.finished) return 'No finished attempts observed in this window.'
  const outcomes = METRIC_OUTCOMES.filter((o) => summary.outcomes[o])
    .map((o) => `${summary.outcomes[o]} ${OUTCOME_LABEL[o]}`)
    .join(' · ')
  const share =
    summary.retryShare === null ? '' : ` · ${Math.round(summary.retryShare * 100)}% retry`
  return `${summary.finished} finished${share} · ${outcomes}`
}

/** Small native SVG of tuner and media-slot pressure; the table below is the text alternative. */
function PressureChart({
  samples,
  tunerLimit,
  slotLimit,
}: {
  samples: MetricsSample[]
  tunerLimit: number
  slotLimit: number
}) {
  if (samples.length < 2) return null
  const width = 300,
    height = 60,
    top = Math.max(
      1,
      tunerLimit,
      slotLimit,
      ...samples.map((s) => s.vodSlotsActive + s.vodSlotsQueued),
    ),
    x = (i: number) => (i / (samples.length - 1)) * width,
    y = (v: number) => height - (v / top) * (height - 4) - 2,
    line = (pick: (s: MetricsSample) => number) =>
      samples.map((s, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(pick(s)).toFixed(1)}`).join(' ')
  return (
    <svg
      role="img"
      aria-label={`Pressure over the last ${samples.length} samples: live tuners in use (solid) and media slots active plus queued (dashed). Scale 0 to ${top}.`}
      viewBox={`0 0 ${width} ${height}`}
      width="100%"
      height={height}
      style={{ maxWidth: 420, display: 'block', margin: '10px 0' }}
    >
      <line x1="0" x2={width} y1={height - 2} y2={height - 2} stroke="#2b2e34" />
      <path d={line((s) => s.liveTunersUsed)} fill="none" stroke="#c9a96a" strokeWidth="1.5" />
      <path
        d={line((s) => s.vodSlotsActive + s.vodSlotsQueued)}
        fill="none"
        stroke="#7fa7c9"
        strokeWidth="1.5"
        strokeDasharray="4 3"
      />
    </svg>
  )
}

export function OperationalMetricsPanel() {
  const app = useApp()
  const metrics = useQuery<OperationalMetrics>({
    queryKey: ['operational-metrics', app.profile?.id, 'manage/metrics'],
    queryFn: () => app.request<OperationalMetrics>('manage/metrics'),
    enabled: !!app.profile && !app.needsPicker,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: (query) => (query.state.status === 'error' ? false : 30000),
  })
  return (
    <section className="settings-section" aria-labelledby="operational-metrics-heading">
      <div className="settings-section-title">
        <h2 id="operational-metrics-heading">Runtime metrics</h2>
      </div>
      <div className="settings-card">
        <MetricsBody metrics={metrics} />
      </div>
    </section>
  )
}

function MetricsBody({ metrics }: { metrics: UseQueryResult<OperationalMetrics, Error> }) {
  if (metrics.isPending)
    return (
      <div className="setting-row">
        <p role="status">Reading runtime metrics…</p>
      </div>
    )
  if (metrics.error)
    return (
      <div className="setting-row">
        <div role="alert">
          <h3>Runtime metrics unavailable</h3>
          <p>{metrics.error.message} No values are shown rather than guessing zeros.</p>
        </div>
        <button
          className="button secondary compact"
          disabled={metrics.isFetching}
          onClick={() => metrics.refetch()}
        >
          Retry metrics
        </button>
      </div>
    )
  const data = metrics.data,
    o = data.observation,
    { live, vod } = data,
    recent = data.timeline.slice(-10).reverse()
  return (
    <>
      <div className="setting-row">
        <div>
          <h3>
            {o.state === 'observing'
              ? `Observing since ${clock(o.startedAt!)}`
              : o.state === 'stopped'
                ? 'Observation stopped'
                : 'Not observing in this process'}
          </h3>
          <p>
            Whole-server aggregates for this process only; not personal viewing data. Counters reset
            when the server restarts or is restored. Samples every {o.sampleIntervalMs / 1000} s ·
            rates over the last {o.windowMs / 60000} min · {o.samplesTaken} samples
            {o.missedSamples ? `, ${o.missedSamples} missed (delayed timer, not backfilled)` : ''}
            {o.lastSampleAt ? ` · last ${clock(o.lastSampleAt)}` : ''}.
          </p>
        </div>
        <button
          className="button secondary compact"
          disabled={metrics.isFetching}
          onClick={() => metrics.refetch()}
        >
          Refresh metrics
        </button>
      </div>
      <div className="setting-row">
        <div>
          <h3>Background attempts</h3>
          <p>
            {o.state === 'not-started'
              ? 'Background services are not running in this process, so no attempts are observed.'
              : windowText(data.jobs.window)}
            {o.window.truncated
              ? ` Covers only the last ${duration(o.window.coveredMs)}: older attempts in the window left the ${o.attemptCapacity}-attempt buffer.`
              : ''}
          </p>
          <p>
            Observes the shared acquisition, library and TV refresh worker only (not DVR, trim or
            notification workers).
          </p>
          <div className="matching-table">
            <table>
              <caption>Observed attempts by job kind (last {o.windowMs / 60000} min)</caption>
              <thead>
                <tr>
                  <th scope="col">Kind</th>
                  <th scope="col">Finished</th>
                  <th scope="col">Outcomes</th>
                  <th scope="col">Duration p50 / p95</th>
                  <th scope="col">Running now</th>
                </tr>
              </thead>
              <tbody>
                {data.jobs.kinds.map((k) => (
                  <tr key={k.kind}>
                    <th scope="row">{KIND_LABEL[k.kind]}</th>
                    <td>{k.window.finished}</td>
                    <td>
                      {k.window.finished
                        ? METRIC_OUTCOMES.filter((x) => k.window.outcomes[x])
                            .map((x) => `${k.window.outcomes[x]} ${OUTCOME_LABEL[x]}`)
                            .join(', ')
                        : 'none observed'}
                    </td>
                    <td>
                      {k.window.duration
                        ? `${duration(k.window.duration.p50Ms)} / ${duration(k.window.duration.p95Ms)}`
                        : 'no observations'}
                    </td>
                    <td>
                      {k.inFlight
                        ? `${k.inFlight} (oldest ${duration(k.oldestInFlightMs ?? 0)})`
                        : '0'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
      <div className="setting-row">
        <div>
          <h3>Live TV pressure</h3>
          <p>
            {live.state === 'not-started'
              ? `No live TV session since start · ${live.tunerLimit} tuners configured.`
              : `${live.tunersUsed} of ${live.tunerLimit} tuners in use · ${live.viewerLeases} viewer leases · ${live.transports.live} live, ${live.transports.starting} starting, ${live.transports.awaiting} awaiting, ${live.transports.ended} ended, ${live.transports.failed} failed, ${live.transports.stopping} stopping · cache reserved ${mib(live.cacheReservedBytes)}${live.cacheLimitBytes === null ? '' : ` of ${mib(live.cacheLimitBytes)}`}`}
          </p>
        </div>
      </div>
      <div className="setting-row">
        <div>
          <h3>Movie and episode encoding</h3>
          <p>
            {vod.slotsActive} of {vod.slotLimit} media processing slots active · {vod.slotsQueued}{' '}
            queued (limit {vod.queueLimit})
            {vod.state === 'not-started'
              ? ' · encoder cache not opened since start.'
              : ` · cache ${mib(vod.cacheAllocatedBytes)} allocated + ${mib(vod.cacheReservedBytes)} reserved of ${mib(vod.cacheLimitBytes)} · ${vod.hitsSinceCacheOpened} hits, ${vod.rendersSinceCacheOpened} renders since the cache opened.`}
          </p>
        </div>
      </div>
      <div className="setting-row">
        <div>
          <h3>Recent pressure</h3>
          {data.timeline.length < 2 ? (
            <p>Not enough samples yet to show change.</p>
          ) : (
            <>
              <PressureChart
                samples={data.timeline}
                tunerLimit={live.tunerLimit}
                slotLimit={vod.slotLimit}
              />
              <div className="matching-table">
                <table>
                  <caption>Latest {recent.length} samples (newest first)</caption>
                  <thead>
                    <tr>
                      <th scope="col">Time</th>
                      <th scope="col">Tuners</th>
                      <th scope="col">Media slots active / queued</th>
                      <th scope="col">Attempts finished (retry)</th>
                      <th scope="col">Gap</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recent.map((s) => (
                      <tr key={s.elapsedMs}>
                        <th scope="row">{clock(s.at)}</th>
                        <td>{s.liveTunersUsed}</td>
                        <td>
                          {s.vodSlotsActive} / {s.vodSlotsQueued}
                        </td>
                        <td>
                          {s.attemptsFinished} ({s.attemptsRetry})
                        </td>
                        <td>{s.missedBefore ? `${s.missedBefore} missed` : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </div>
    </>
  )
}
