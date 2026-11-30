import { useState } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useApp } from '../lib/client'
import type { AutomationSettings, AutomationStatus } from '../lib/types'
import { ErrorState, Loading } from './ui'
import { JobEventRetentionSection } from './job-retention'
import { JobEventExportButton } from './job-event-export'
import { LibraryRecoverySection } from './library-recovery'
import { RecordingRetentionSection } from './recording-retention'
// library-retention island import (docs/library-retention.md)
import { LibraryRetentionSection } from './library-retention'
import { RecordingOrphanSection } from './recording-orphans'
import { RecordingOrphanPurgeSection } from './recording-orphan-purge'

export function AutomationPanel() {
  const app = useApp()
  const features = app.data?.capabilities
  if (app.profile?.accountId === 'demo-household')
    return (
      <p className="field-hint">
        Automatic acquisition and refresh jobs are managed by a native administrator. The public
        demo stays disconnected.
      </p>
    )
  // A sibling outside AutomationControls' polling loading/error returns, so a
  // refresh never unmounts a pending library-recovery review or lost write.
  return (
    <>
      <AutomationControls />
      {features?.libraryLifecycle !== false && (
        <LibraryRecoverySection key={app.profile?.id ?? 'none'} />
      )}
      {features?.recordingLifecycle !== false && (
        <RecordingRetentionSection key={`recording-retention:${app.profile?.id ?? 'none'}`} />
      )}
      {/* BEGIN library-retention island */}
      {features?.libraryLifecycle !== false && (
        <LibraryRetentionSection key={`library-retention:${app.profile?.id ?? 'none'}`} />
      )}
      {/* END library-retention island */}
      {features?.recordingLifecycle !== false && (
        <>
          <RecordingOrphanSection key={`recording-orphans:${app.profile?.id ?? 'none'}`} />
          <RecordingOrphanPurgeSection
            key={`recording-orphan-purge:${app.profile?.id ?? 'none'}`}
          />
        </>
      )}
    </>
  )
}
function AutomationControls() {
  const [kind, setKind] = useState(''),
    [jobState, setJobState] = useState('')
  const app = useApp(),
    status = useInfiniteQuery({
      queryKey: ['automation', app.profile?.id, kind, jobState],
      initialPageParam: '',
      queryFn: ({ pageParam }) =>
        app.request<AutomationStatus>(
          `manage/automation?${new URLSearchParams({ limit: '50', kind, state: jobState, ...(pageParam ? { cursor: pageParam } : {}) })}`,
        ),
      getNextPageParam: (page) => page.nextCursor ?? undefined,
      enabled: !!app.profile && !app.needsPicker,
      refetchInterval: 10000,
    })
  const [busy, setBusy] = useState<string | null>(null),
    [error, setError] = useState('')
  const acquisition = app.data?.capabilities?.acquisition !== false
  if (status.isPending) return <Loading />
  if (status.error) return <ErrorState error={status.error} retry={() => status.refetch()} />
  const settings = status.data.pages[0].settings,
    jobs = Array.from(
      new Map(status.data.pages.flatMap((page) => page.jobs).map((job) => [job.id, job])).values(),
    )
  const update = async (next: AutomationSettings) => {
    setBusy('settings')
    setError('')
    try {
      await app.request('manage/automation', { method: 'POST', body: JSON.stringify(next) })
      await status.refetch()
      app.notify('Background work settings saved.')
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(null)
    }
  }
  return (
    <section className="automation-panel">
      <h2>Keep things moving.</h2>
      {acquisition && (
        <p>
          Approved requests can be acquired in the background. Uncertain language, episode mappings
          and editions wait for review. Existing downloads keep their seeding rules.
        </p>
      )}
      <div className="automation-settings">
        {(
          [
            ['acquisition', 'Acquire approved requests'],
            ['library', 'Refresh the library'],
            ['iptv', 'Refresh channels and guide'],
          ] as const
        )
          .filter(([key]) => acquisition || key !== 'acquisition')
          .map(([key, label]) => (
            <label className="toggle-row" key={key}>
              <input
                type="checkbox"
                checked={settings[key]}
                disabled={busy !== null}
                onChange={(e) => update({ ...settings, [key]: e.target.checked })}
              />
              {label}
            </label>
          ))}
      </div>
      <details>
        <summary>Refresh intervals</summary>
        <form
          className="automation-intervals"
          key={JSON.stringify(settings)}
          onSubmit={(e) => {
            e.preventDefault()
            const fields = new FormData(e.currentTarget)
            update({
              ...settings,
              searchMinutes: acquisition
                ? Number(fields.get('searchMinutes'))
                : settings.searchMinutes,
              libraryMinutes: Number(fields.get('libraryMinutes')),
              iptvMinutes: Number(fields.get('iptvMinutes')),
            })
          }}
        >
          {(
            [
              ['searchMinutes', 'Release searches'],
              ['libraryMinutes', 'Library refresh'],
              ['iptvMinutes', 'Guide refresh'],
            ] as const
          )
            .filter(([key]) => acquisition || key !== 'searchMinutes')
            .map(([key, label]) => (
              <label key={key}>
                {label} (minutes)
                <input
                  type="number"
                  name={key}
                  min={5}
                  max={1440}
                  defaultValue={settings[key]}
                  required
                />
              </label>
            ))}
          <button className="button secondary compact" disabled={busy !== null}>
            Save intervals
          </button>
        </form>
      </details>
      <JobEventRetentionSection key={app.profile?.id} />
      {error && <p role="alert">{error}</p>}
      <div className="inline-fields">
        <label>
          Job type
          <select value={kind} onChange={(event) => setKind(event.target.value)}>
            <option value="">All types</option>
            <option value="acquire">Acquisition</option>
            <option value="library">Library</option>
            <option value="iptv">Channels and guide</option>
          </select>
        </label>
        <label>
          Job status
          <select value={jobState} onChange={(event) => setJobState(event.target.value)}>
            <option value="">All statuses</option>
            {[
              'queued',
              'running',
              'waiting',
              'retry',
              'review',
              'completed',
              'failed',
              'cancelled',
            ].map((state) => (
              <option value={state} key={state}>
                {state}
              </option>
            ))}
          </select>
        </label>
      </div>
      <JobEventExportButton
        key={`job-event-export:${app.profile?.id ?? ''}`}
        kind={kind}
        state={jobState}
      />
      {jobs.length > 0 ? (
        <div className="automation-jobs">
          {jobs.map((job) => (
            <article key={job.id}>
              <div>
                <h3>
                  {job.titleId ? (
                    <Link to="/title/$id" params={{ id: job.titleId }}>
                      {job.titleName}
                    </Link>
                  ) : job.kind === 'library' ? (
                    'Library refresh'
                  ) : (
                    'Channel and guide refresh'
                  )}
                </h3>
                <p>
                  <strong>{job.state === 'review' ? 'Needs review' : job.state}</strong> ·{' '}
                  {job.message || 'Waiting for the worker.'}
                </p>
                {['waiting', 'retry', 'queued'].includes(job.state) && (
                  <small>
                    Next check: {job.nextAt ? new Date(job.nextAt).toLocaleString() : 'shortly'}
                  </small>
                )}
                <details>
                  <summary>Job history · {job.attempts} runs</summary>
                  <ul>
                    {job.events.map((event, i) => (
                      <li key={`${event.at}:${i}`}>
                        {new Date(event.at).toLocaleString()} · {event.message}
                      </li>
                    ))}
                  </ul>
                </details>
              </div>
              {(acquisition || (job.kind !== 'acquire' && job.kind !== 'upgrade')) && (
                <button
                  className="button secondary compact"
                  aria-label={`Retry ${job.titleName || job.kind}`}
                  disabled={busy !== null || job.state === 'running' || job.state === 'cancelled'}
                  onClick={async () => {
                    setBusy(job.id)
                    setError('')
                    try {
                      await app.request(`manage/jobs/${job.id}`, { method: 'POST' })
                      await status.refetch()
                    } catch (e) {
                      setError((e as Error).message)
                    } finally {
                      setBusy(null)
                    }
                  }}
                >
                  Retry now
                </button>
              )}
            </article>
          ))}
        </div>
      ) : (
        <p>
          {acquisition
            ? 'Jobs appear when approved requests or scheduled refreshes need work.'
            : 'Jobs appear when the library or TV guide needs a scheduled refresh.'}
        </p>
      )}
      {status.hasNextPage && (
        <button
          className="button secondary"
          disabled={status.isFetchingNextPage}
          onClick={() => status.fetchNextPage()}
        >
          {status.isFetchingNextPage ? 'Loading jobs…' : 'Show older jobs'}
        </button>
      )}
    </section>
  )
}
