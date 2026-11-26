import { useState, type FormEvent } from 'react'
import { Link } from '@tanstack/react-router'
import { useApp, useData } from '../lib/client'
import {
  PLAYLIST_LIMITS,
  playlistEntryLabel,
  type Playlist,
  type PlaylistEntry,
  type PlaylistSummary,
} from '../lib/playlists'
import { Modal, Loading, ErrorState } from './ui'

export function PlaylistsPanel() {
  const list = useData<PlaylistSummary[]>('playlists', 'playlists')
  const [selected, setSelected] = useState<string | null>(null)
  const app = useApp()
  if (list.isPending || list.error || !list.data.length) return null
  return (
    <section className="settings-section playlists-panel">
      <div className="page-heading">
        <h2>Your playlists</h2>
        <p>Entries play one at a time, in the order you keep here.</p>
      </div>
      <div className="automation-jobs">
        {list.data.map((playlist) => (
          <article key={playlist.id}>
            <div>
              <button
                className="text-button"
                aria-expanded={selected === playlist.id}
                onClick={() => setSelected(selected === playlist.id ? null : playlist.id)}
              >
                {playlist.name} · {playlist.count} {playlist.count === 1 ? 'entry' : 'entries'}
              </button>
              {playlist.description ? <p>{playlist.description}</p> : null}
            </div>
          </article>
        ))}
      </div>
      {selected && (
        <PlaylistEntries
          key={`${app.profile?.id}:${selected}`}
          id={selected}
          onGone={() => setSelected(null)}
        />
      )}
    </section>
  )
}

function PlaylistEntries({ id, onGone }: { id: string; onGone: () => void }) {
  const app = useApp()
  const data = useData<Playlist>('playlist', `playlists/${id}`)
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  if (data.isPending) return <Loading />
  if (data.error) return <ErrorState error={data.error} retry={() => data.refetch()} />
  const playlist = data.data
  const act = async (path: string, body: Record<string, unknown>, gone = false) => {
    setBusy(true)
    setError('')
    try {
      await app.request(`playlists/${id}${path}`, {
        method: 'POST',
        body: JSON.stringify({ ...body, revision: playlist.revision }),
      })
      await app.refresh()
      if (gone) onGone()
    } catch (e) {
      setError((e as Error).message)
      await data.refetch()
    } finally {
      setBusy(false)
    }
  }
  const move = (entry: PlaylistEntry, before: PlaylistEntry | null) =>
    act(`/entries/${entry.id}/move`, { before: before?.id ?? null })
  const entries = playlist.entries
  return (
    <div className="playlist-entries">
      <h3>{playlist.name}</h3>
      <div className="personal-media-actions">
        <button className="text-button" disabled={busy} onClick={() => setEditing(true)}>
          Rename playlist
        </button>
        <button className="text-button" disabled={busy} onClick={() => setDeleting(true)}>
          Delete playlist
        </button>
      </div>
      {error ? <p role="alert">{error}</p> : null}
      {!entries.length && <p>No visible entries in this playlist.</p>}
      <div className="automation-jobs" role="list">
        {entries.map((entry, index) => {
          const playable = entry.episode ? entry.episode.available : entry.title.available
          return (
            <article key={entry.id} role="listitem">
              <div>
                <p>
                  {entry.position}. {playlistEntryLabel(entry)}
                </p>
                {!playable ? <p>Not available to play right now.</p> : null}
              </div>
              {playable ? (
                <Link
                  className="button secondary compact"
                  to="/watch/$id"
                  params={{ id: entry.title.id }}
                  search={{ episode: entry.episode?.id }}
                  aria-label={`Play ${playlistEntryLabel(entry)}`}
                >
                  Play
                </Link>
              ) : null}
              <button
                className="text-button"
                disabled={busy || index === 0}
                aria-label={`Move ${playlistEntryLabel(entry)} up`}
                onClick={() => void move(entry, entries[index - 1])}
              >
                Move up
              </button>
              <button
                className="text-button"
                disabled={busy || index === entries.length - 1}
                aria-label={`Move ${playlistEntryLabel(entry)} down`}
                onClick={() => void move(entry, entries[index + 2] ?? null)}
              >
                Move down
              </button>
              <button
                className="text-button"
                disabled={busy}
                aria-label={`Remove ${playlistEntryLabel(entry)} from playlist`}
                onClick={() => void act(`/entries/${entry.id}/remove`, {})}
              >
                Remove
              </button>
            </article>
          )
        })}
      </div>
      {editing && (
        <RenamePlaylist
          playlist={playlist}
          close={() => setEditing(false)}
          save={async (name, description) => {
            await act('', { name, description })
            setEditing(false)
          }}
        />
      )}
      {deleting && (
        <Modal
          title={`Delete ${playlist.name}?`}
          onClose={() => {
            if (!busy) setDeleting(false)
          }}
        >
          <p>The playlist and its order are removed. Your titles and viewing stay as they are.</p>
          <button
            className="button primary"
            disabled={busy}
            onClick={() => void act('/delete', {}, true)}
          >
            Confirm delete
          </button>
        </Modal>
      )}
    </div>
  )
}

function RenamePlaylist({
  playlist,
  close,
  save,
}: {
  playlist: Playlist
  close: () => void
  save: (name: string, description: string) => Promise<void>
}) {
  const [name, setName] = useState(playlist.name)
  const [description, setDescription] = useState(playlist.description)
  const [busy, setBusy] = useState(false)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    try {
      await save(name, description)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title="Rename playlist" onClose={() => !busy && close()}>
      <form className="access-form" onSubmit={submit}>
        <label>
          Playlist name
          <input
            required
            maxLength={PLAYLIST_LIMITS.name}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <label>
          Description
          <textarea
            maxLength={PLAYLIST_LIMITS.description}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
        </label>
        <button className="button primary" disabled={busy || !name.trim()}>
          {busy ? 'Saving…' : 'Save playlist'}
        </button>
      </form>
    </Modal>
  )
}
