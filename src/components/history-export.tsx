import { useEffect, useRef, useState } from 'react'
import { useApp } from '../lib/client'
import {
  HISTORY_EXPORT_PATH,
  historyExportFilename,
  isHistoryExport,
  type HistoryExport,
} from '../lib/history-export'

type State =
  | { kind: 'idle' }
  | { kind: 'busy' }
  | { kind: 'done'; counts: HistoryExport['counts'] }
  | { kind: 'error'; message: string }

const plural = (n: number, one: string, many: string) =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`

/**
 * Explicit download of the active profile's own viewing history. Nothing is
 * fetched until the button is chosen. A result that arrives after the profile
 * changed (or after this view closed) is discarded instead of being saved.
 */
export function HistoryExportButton() {
  const app = useApp()
  const [state, setState] = useState<State>({ kind: 'idle' })
  const profileId = app.profile?.id
  const live = useRef({ mounted: true, profileId, run: 0 })
  live.current.profileId = profileId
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
  // A profile change invalidates any download still in flight.
  useEffect(() => {
    live.current.run++
    setState({ kind: 'idle' })
  }, [profileId])
  const download = async () => {
    const started = { run: ++live.current.run, profileId }
    const stale = () =>
      !live.current.mounted ||
      live.current.run !== started.run ||
      live.current.profileId !== started.profileId
    setState({ kind: 'busy' })
    try {
      const data = await app.request<unknown>(HISTORY_EXPORT_PATH)
      if (stale()) return
      if (!isHistoryExport(data))
        throw new Error('The server sent an incomplete export. Nothing was saved.')
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
      )
      urls.current.add(url)
      const link = document.createElement('a')
      link.href = url
      link.download = historyExportFilename(data.exportedAt)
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
      setState({ kind: 'done', counts: data.counts })
    } catch (error) {
      if (stale()) return
      setState({ kind: 'error', message: (error as Error).message })
    }
  }
  const busy = state.kind === 'busy'
  return (
    <div className="history-export">
      <p>
        Download everything Lantern has recorded for {app.profile?.name ?? 'this profile'} as a JSON
        file: playback sessions, watched and unwatched changes, and history imported from another
        server, each labelled separately. Positions show where playback stopped, not how long you
        watched. Other profiles and titles outside this profile’s age limit are not included.
      </p>
      <button
        className="button secondary compact"
        aria-busy={busy}
        disabled={busy || !profileId || app.needsPicker}
        onClick={download}
      >
        {busy
          ? 'Preparing download…'
          : state.kind === 'error'
            ? 'Try downloading viewing history again'
            : 'Download viewing history'}
      </button>
      <p role="status" aria-live="polite">
        {busy
          ? 'Preparing your viewing history…'
          : state.kind === 'done'
            ? `Downloaded ${plural(state.counts.playbackSessions, 'playback session', 'playback sessions')}, ${plural(state.counts.manualChanges, 'watched-state change', 'watched-state changes')} and ${plural(state.counts.importedRecords, 'imported record', 'imported records')}.`
            : ''}
      </p>
      {state.kind === 'error' && (
        <p role="alert">Your viewing history could not be downloaded. {state.message}</p>
      )}
    </div>
  )
}
