import { useState } from 'react'
import { Check, CheckCircle2, Heart } from 'lucide-react'
import { useApp } from '../lib/client'
import type { Episode, Title } from '../lib/types'
import { Modal } from './ui'

export function PersonalMediaActions({ title }: { title: Title }) {
  const app = useApp(),
    [busy, setBusy] = useState(false),
    [confirm, setConfirm] = useState(false)
  const update = async (path: string, value: object) => {
    setBusy(true)
    try {
      await app.request(`${path}/${title.id}`, { method: 'POST', body: JSON.stringify(value) })
      await app.refresh()
      setConfirm(false)
    } catch (e) {
      app.notify((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const missingEpisodeDetails =
    title.kind === 'series' &&
    title.seasons.some(
      (s) =>
        !s.loaded || title.episodes.filter((e) => e.season === s.number).length < s.episodeCount,
    )
  return (
    <>
      <div className="personal-media-actions">
        <button
          className={`text-button ${title.favorite ? 'is-favorite' : ''}`}
          disabled={busy}
          aria-pressed={title.favorite}
          onClick={() => update('favorites', { favorite: !title.favorite })}
        >
          <Heart size={17} fill={title.favorite ? 'currentColor' : 'none'} />
          {title.favorite ? 'Favourite' : 'Add to favourites'}
        </button>
        <button
          className="text-button"
          title={
            missingEpisodeDetails
              ? 'Load all season details to update the complete series'
              : undefined
          }
          disabled={busy || missingEpisodeDetails}
          onClick={() =>
            title.kind === 'series'
              ? setConfirm(true)
              : update('watched', { watched: !title.completed })
          }
        >
          <CheckCircle2 size={17} />
          {title.completed ? 'Mark unwatched' : 'Mark watched'}
        </button>
      </div>
      {missingEpisodeDetails && (
        <p className="field-hint">
          Load all season details to mark the complete series watched. You can update individual
          episodes below.
        </p>
      )}
      {confirm && (
        <Modal
          title={title.completed ? 'Mark this series unwatched?' : 'Mark this series watched?'}
          onClose={() => {
            if (!busy) setConfirm(false)
          }}
        >
          <p className="modal-description">
            This updates all known episodes for your profile. Marking unwatched resets their resume
            positions. Other profiles and media files are unaffected.
          </p>
          <div className="modal-actions">
            <button className="button secondary" disabled={busy} onClick={() => setConfirm(false)}>
              Cancel
            </button>
            <button
              className="button primary"
              disabled={busy}
              onClick={() => update('watched', { watched: !title.completed })}
            >
              {busy ? 'Saving…' : title.completed ? 'Mark unwatched' : 'Mark watched'}
            </button>
          </div>
        </Modal>
      )}
    </>
  )
}
export function EpisodeWatched({ titleId, episode }: { titleId: string; episode: Episode }) {
  const app = useApp(),
    [busy, setBusy] = useState(false)
  const toggle = async () => {
    setBusy(true)
    try {
      await app.request(`watched/${titleId}`, {
        method: 'POST',
        body: JSON.stringify({ watched: !episode.completed, episodeId: episode.id }),
      })
      await app.refresh()
    } catch (e) {
      app.notify((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <button
      className={`icon-button ${episode.completed ? 'episode-watched' : ''}`}
      disabled={busy}
      aria-label={`${episode.completed ? 'Mark unwatched' : 'Mark watched'}: ${episode.name}`}
      aria-pressed={episode.completed}
      onClick={toggle}
    >
      <Check size={18} />
    </button>
  )
}
