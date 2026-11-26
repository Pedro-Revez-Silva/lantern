import { useEffect, useRef, useState } from 'react'
import { useApp } from '../lib/client'
import {
  JOB_EVENT_EXPORT_FILENAME,
  JOB_EVENT_EXPORT_MAX_EVENTS,
  isJobEventExport,
  jobEventExportPath,
  type JobEventExport,
} from '../lib/job-event-export'

const KIND_LABELS: Record<string, string> = {
  acquire: 'acquisition jobs',
  library: 'library refresh jobs',
  iptv: 'channel and guide refresh jobs',
}
const plural = (n: number, one: string, many: string) =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`
const scopeText = (kind: string, state: string) =>
  `${kind ? (KIND_LABELS[kind] ?? 'jobs') : 'all job types'}, ${state ? `current status ${state}` : 'any current status'}`

type State =
  | { kind: 'idle' }
  | { kind: 'busy'; key: string; run: number }
  | { kind: 'done'; key: string; run: number; counts: JobEventExport['counts'] }
  | { kind: 'error'; key: string; run: number; message: string }

/**
 * Explicit download of the stored background-job event timeline for the jobs
 * list's current type and status filters. Nothing is fetched until the button
 * is chosen. A reply that arrives after the profile or filters changed, or
 * after this view closed, is discarded instead of being saved. Mount it keyed
 * by profile so a profile change starts from a clean state.
 */
export function JobEventExportButton({ kind, state }: { kind: string; state: string }) {
  const app = useApp()
  const profileId = app.profile?.id ?? ''
  const key = JSON.stringify([profileId, kind, state])
  const [status, setStatus] = useState<State>({ kind: 'idle' })
  const live = useRef({ mounted: true, key, run: 0 })
  if (live.current.key !== key) {
    live.current.key = key
    live.current.run++
  }
  const urls = useRef(new Set<string>())
  useEffect(() => {
    const current = live.current,
      pending = urls.current
    current.mounted = true
    return () => {
      current.mounted = false
      current.run++
      for (const url of pending) URL.revokeObjectURL(url)
      pending.clear()
    }
  }, [])
  // A result for other filters (or another profile) is never shown here.
  const shown: State =
    status.kind !== 'idle' && status.key === key && status.run === live.current.run
      ? status
      : { kind: 'idle' }
  const download = async () => {
    const started = { run: ++live.current.run, key }
    const stale = () =>
      !live.current.mounted || live.current.run !== started.run || live.current.key !== started.key
    setStatus({ kind: 'busy', key, run: started.run })
    try {
      const data = await app.request<unknown>(jobEventExportPath({ kind, state }))
      if (stale()) return
      if (!isJobEventExport(data))
        throw new Error('The server sent an incomplete export. Nothing was saved.')
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
      )
      urls.current.add(url)
      const link = document.createElement('a')
      link.href = url
      link.download = JOB_EVENT_EXPORT_FILENAME
      link.rel = 'noopener'
      link.hidden = true
      document.body.appendChild(link)
      try {
        link.click()
      } finally {
        link.remove()
        // Revoked shortly after the browser has taken the file, or on unmount.
        setTimeout(() => {
          if (urls.current.delete(url)) URL.revokeObjectURL(url)
        }, 1000)
      }
      setStatus({ kind: 'done', key, run: started.run, counts: data.counts })
    } catch (error) {
      if (stale()) return
      setStatus({ kind: 'error', key, run: started.run, message: (error as Error).message })
    }
  }
  const busy = shown.kind === 'busy'
  return (
    <div className="job-event-export">
      <p className="field-hint">
        Download the stored event timeline for {scopeText(kind, state)} as a JSON file: job and
        event identifiers, types, statuses, attempt counts and times. Event messages and other
        details stay here in the jobs list. Events already removed by job event retention cannot be
        exported, and this file is not a backup. Up to{' '}
        {JOB_EVENT_EXPORT_MAX_EVENTS.toLocaleString()} events per file.
      </p>
      <button
        className="button secondary compact"
        aria-busy={busy}
        disabled={busy || !profileId || app.needsPicker}
        onClick={download}
      >
        {busy
          ? 'Preparing timeline…'
          : shown.kind === 'error'
            ? 'Try exporting the job-event timeline again'
            : 'Export job-event timeline'}
      </button>
      <p role="status" aria-live="polite">
        {busy
          ? 'Preparing the job-event timeline…'
          : shown.kind === 'done'
            ? `Downloaded ${plural(shown.counts.events, 'event', 'events')} from ${plural(shown.counts.jobs, 'job', 'jobs')}.`
            : ''}
      </p>
      {shown.kind === 'error' && (
        <p role="alert">The job-event timeline could not be exported. {shown.message}</p>
      )}
    </div>
  )
}
