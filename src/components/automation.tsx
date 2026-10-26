import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import { useApp, useData } from '../lib/client'
import type { AutomationSettings, AutomationStatus } from '../lib/types'
import { ErrorState, Loading } from './ui'

export function AutomationPanel() {
  const app = useApp()
  if (app.profile?.accountId === 'demo-household')
    return (
      <p className="field-hint">
        Automatic acquisition and refresh jobs are managed by a native administrator. The public
        demo stays disconnected.
      </p>
    )
  return <AutomationControls />
}
function AutomationControls() {
  const app = useApp(),
    status = useData<AutomationStatus>('automation', 'manage/automation', {
      refetchInterval: 10000,
    })
  const [busy, setBusy] = useState<string | null>(null),
    [error, setError] = useState('')
  if (status.isPending) return <Loading />
  if (status.error) return <ErrorState error={status.error} retry={() => status.refetch()} />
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
      <p>
        Approved requests can be acquired in the background. Uncertain language, episode mappings
        and editions wait for review. Existing downloads keep their seeding rules.
      </p>
      <div className="automation-settings">
        {(
          [
            ['acquisition', 'Acquire approved requests'],
            ['library', 'Refresh the library'],
            ['iptv', 'Refresh channels and guide'],
          ] as const
        ).map(([key, label]) => (
          <label className="toggle-row" key={key}>
            <input
              type="checkbox"
              checked={status.data.settings[key]}
              disabled={busy !== null}
              onChange={(e) => update({ ...status.data.settings, [key]: e.target.checked })}
            />
            {label}
          </label>
        ))}
      </div>
      <details>
        <summary>Refresh intervals</summary>
        <form
          className="automation-intervals"
          key={JSON.stringify(status.data.settings)}
          onSubmit={(e) => {
            e.preventDefault()
            const fields = new FormData(e.currentTarget)
            update({
              ...status.data.settings,
              searchMinutes: Number(fields.get('searchMinutes')),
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
          ).map(([key, label]) => (
            <label key={key}>
              {label} (minutes)
              <input
                type="number"
                name={key}
                min={5}
                max={1440}
                defaultValue={status.data.settings[key]}
                required
              />
            </label>
          ))}
          <button className="button secondary compact" disabled={busy !== null}>
            Save intervals
          </button>
        </form>
      </details>
      {error && <p role="alert">{error}</p>}
      {status.data.jobs.length > 0 ? (
        <div className="automation-jobs">
          {status.data.jobs.map((job) => (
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
            </article>
          ))}
        </div>
      ) : (
        <p>Jobs appear when approved requests or scheduled refreshes need work.</p>
      )}
    </section>
  )
}
