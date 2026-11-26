import { useState, type FormEvent } from 'react'
import { useApp, useData } from '../lib/client'
import type { Title } from '../lib/types'
import type { Collection, CollectionSummary } from '../lib/collections'
import { Modal, Loading, ErrorState } from './ui'
import { TitleCard } from './media'

function CollectionForm({
  collection,
  close,
}: {
  collection?: CollectionSummary
  close: () => void
}) {
  const app = useApp(),
    [name, setName] = useState(collection?.name ?? ''),
    [description, setDescription] = useState(collection?.description ?? ''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      await app.request(collection ? `collections/${collection.id}` : 'collections', {
        method: 'POST',
        body: JSON.stringify({
          name,
          description,
          ...(collection ? { archived: collection.archived } : {}),
        }),
      })
      await app.refresh()
      close()
    } catch (error) {
      setError((error as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={collection ? 'Edit collection' : 'Create collection'}
      onClose={() => {
        if (!busy) close()
      }}
    >
      <form className="access-form" onSubmit={submit}>
        <label>
          Collection name
          <input
            required
            maxLength={100}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <label>
          Description
          <textarea
            maxLength={1000}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
        </label>
        {error && <p role="alert">{error}</p>}
        <button className="button primary" disabled={busy || !name.trim()}>
          {busy ? 'Saving…' : 'Save collection'}
        </button>
      </form>
    </Modal>
  )
}
export function CollectionsPanel() {
  const app = useApp(),
    [archived, setArchived] = useState(false),
    [creating, setCreating] = useState(false),
    [editing, setEditing] = useState<CollectionSummary | null>(null),
    [selected, setSelected] = useState<string | null>(null),
    [confirm, setConfirm] = useState<CollectionSummary | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const list = useData<CollectionSummary[]>('collections', `collections?archived=${archived}`)
  const archive = async (collection: CollectionSummary) => {
    setBusy(true)
    setError('')
    try {
      await app.request(`collections/${collection.id}`, {
        method: 'POST',
        body: JSON.stringify({
          name: collection.name,
          description: collection.description,
          archived: !collection.archived,
        }),
      })
      await app.refresh()
      setSelected(null)
      setConfirm(null)
    } catch (error) {
      setError((error as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="settings-section">
      <div className="page-heading">
        <h2>Your collections</h2>
        <p>Group stories for your profile. Add titles from their detail pages.</p>
      </div>
      <div className="personal-media-actions">
        <button className="button secondary" onClick={() => setCreating(true)}>
          Create collection
        </button>
        <button
          className="text-button"
          onClick={() => {
            setArchived(!archived)
            setSelected(null)
          }}
        >
          {archived ? 'Show active collections' : 'Show archived collections'}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {list.isPending ? (
        <Loading />
      ) : list.error ? (
        <ErrorState error={list.error} retry={() => list.refetch()} />
      ) : list.data.length ? (
        <div className="automation-jobs">
          {list.data.map((collection) => (
            <article key={collection.id}>
              <div>
                <button className="text-button" onClick={() => setSelected(collection.id)}>
                  {collection.name} · {collection.count}{' '}
                  {collection.count === 1 ? 'title' : 'titles'}
                </button>
                <p>{collection.description}</p>
              </div>
              <button className="text-button" onClick={() => setEditing(collection)}>
                Edit collection
              </button>
              <button
                className="text-button"
                disabled={busy}
                onClick={() => (collection.archived ? archive(collection) : setConfirm(collection))}
              >
                {collection.archived ? 'Restore collection' : 'Archive collection'}
              </button>
            </article>
          ))}
        </div>
      ) : (
        <p>{archived ? 'No archived collections.' : 'No collections yet.'}</p>
      )}
      {selected && <CollectionTitles key={`${app.profile?.id}:${selected}`} id={selected} />}
      {creating && <CollectionForm close={() => setCreating(false)} />}
      {editing && (
        <CollectionForm key={editing.id} collection={editing} close={() => setEditing(null)} />
      )}
      {confirm && (
        <Modal
          title={`Archive ${confirm.name}?`}
          onClose={() => {
            if (!busy) setConfirm(null)
          }}
        >
          <p>Keep this collection and its titles in your archive. You can restore it later.</p>
          {error && <p role="alert">{error}</p>}
          <button className="button primary" disabled={busy} onClick={() => archive(confirm)}>
            Confirm archive
          </button>
        </Modal>
      )}
    </section>
  )
}
function CollectionTitles({ id }: { id: string }) {
  const app = useApp(),
    data = useData<Collection>('collection', `collections/${id}`),
    [busy, setBusy] = useState(false)
  if (data.isPending) return <Loading />
  if (data.error) return <ErrorState error={data.error} retry={() => data.refetch()} />
  return (
    <div>
      <h3>{data.data.name}</h3>
      {!data.data.titles.length && <p>No visible titles in this collection.</p>}
      <div className="media-grid">
        {data.data.titles.map((title) => (
          <div key={title.id}>
            <TitleCard title={title} />
            {!data.data.archived && (
              <button
                className="text-button"
                disabled={busy}
                aria-label={`Remove ${title.name} from collection`}
                onClick={async () => {
                  setBusy(true)
                  try {
                    await app.request(`collections/${id}/titles/${title.id}`, {
                      method: 'POST',
                      body: JSON.stringify({ included: false }),
                    })
                    await app.refresh()
                  } catch (error) {
                    app.notify((error as Error).message)
                  } finally {
                    setBusy(false)
                  }
                }}
              >
                Remove from collection
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
export function CollectionPicker({ title, close }: { title: Title; close: () => void }) {
  const app = useApp(),
    list = useData<CollectionSummary[]>(
      'collections',
      `collections?title=${encodeURIComponent(title.id)}`,
    ),
    [busy, setBusy] = useState(false)
  return (
    <Modal
      title={`Collections for ${title.name}`}
      onClose={() => {
        if (!busy) close()
      }}
    >
      {list.isPending ? (
        <Loading />
      ) : list.error ? (
        <ErrorState error={list.error} />
      ) : list.data.length ? (
        list.data.map((collection) => (
          <label className="collection-choice" key={collection.id}>
            <input
              type="checkbox"
              checked={collection.included ?? false}
              disabled={busy}
              onChange={async (event) => {
                setBusy(true)
                try {
                  await app.request(`collections/${collection.id}/titles/${title.id}`, {
                    method: 'POST',
                    body: JSON.stringify({ included: event.target.checked }),
                  })
                  await app.refresh()
                } catch (error) {
                  app.notify((error as Error).message)
                } finally {
                  setBusy(false)
                }
              }}
            />
            {collection.name}
          </label>
        ))
      ) : (
        <p>Create a collection in Watch later, then add this title.</p>
      )}
    </Modal>
  )
}
