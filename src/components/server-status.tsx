import { useData } from '../lib/client'
import type { ServerOverview } from '../lib/operations'
import { ErrorState, Loading } from './ui'
import { OperationalMetricsPanel } from './operational-metrics'
import { EncoderStatusPanel } from './encoder-status'

/** Health, encoder status and runtime metrics load independently; one failing never hides another. */
export function ServerStatus() {
  return (
    <>
      <ServerHealth />
      <EncoderStatusPanel />
      <OperationalMetricsPanel />
    </>
  )
}

function ServerHealth() {
  const status = useData<ServerOverview>('server-status', 'manage/status', {
    refetchInterval: 30000,
  })
  if (status.isPending) return <Loading message="Checking server status…" />
  if (status.error) return <ErrorState error={status.error} retry={() => status.refetch()} />
  const data = status.data,
    bytes = (value: number) => `${(value / 1024 ** 3).toFixed(2)} GiB`
  return (
    <section className="settings-section">
      <div className="settings-section-title">
        <h2>Server status</h2>
      </div>
      <div className="settings-card">
        <div className="setting-row">
          <div>
            <h3>Database {data.database.healthy ? 'healthy' : 'needs attention'}</h3>
            <p>
              {bytes(data.database.bytes)} allocated · checked{' '}
              {new Date(data.checkedAt).toLocaleTimeString()}
            </p>
          </div>
          <button
            className="button secondary compact"
            disabled={status.isFetching}
            onClick={() => status.refetch()}
          >
            Refresh status
          </button>
        </div>
        <div className="setting-row">
          <div>
            <h3>Background work</h3>
            <p>
              {data.overdueJobs} overdue jobs · {data.expiredRecordingLeases} expired recording
              leases
            </p>
            <p>
              {data.jobs.length
                ? data.jobs.map((job) => `${job.count} ${job.state}`).join(' · ')
                : 'No jobs yet.'}
            </p>
            {data.backgroundWarnings?.map((warning) => (
              <p key={warning}>{warning}</p>
            ))}
          </div>
        </div>
        <div className="setting-row">
          <div>
            <h3>Recording storage</h3>
            <p>
              {!data.archive.configured
                ? 'Not configured'
                : data.archive.available
                  ? `${bytes(data.archive.freeBytes!)} free`
                  : 'Storage is unavailable. Check the configured drive.'}
            </p>
            <p>{data.recordings.map((item) => `${item.count} ${item.state}`).join(' · ')}</p>
          </div>
        </div>
        <div className="setting-row">
          <div>
            <h3>Service connections</h3>
            <p>
              {Object.entries(data.sources)
                .map(
                  ([name, configured]) =>
                    `${name}: ${name === 'acquisition' && data.capabilities?.acquisition === false ? 'unavailable' : configured ? 'configured' : 'not configured'}`,
                )
                .join(' · ')}
            </p>
            <p>
              Connection configuration does not confirm provider availability. Inspect job history
              for request failures.
            </p>
          </div>
        </div>
      </div>
    </section>
  )
}
