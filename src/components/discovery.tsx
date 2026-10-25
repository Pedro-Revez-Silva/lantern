import { useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { LoaderCircle } from 'lucide-react'
import { useApp, useData } from '../lib/client'
import type { Discovery, DiscoveryItem, Title } from '../lib/types'
import { ErrorState, Loading } from './ui'

export function MetadataCredit() {
  return (
    <p className="metadata-credit">
      <a href="https://www.themoviedb.org/" target="_blank" rel="noreferrer">
        <img className="metadata-logo" src="/art/tmdb.svg" alt="TMDB" />
      </a>{' '}
      · This product uses the TMDB API but is not endorsed or certified by TMDB.
    </p>
  )
}

export function ProviderDiscovery({ q, kind }: { q: string; kind: string }) {
  const [page, setPage] = useState(1)
  const data = useData<Discovery>(
    'discovery',
    `discovery?${new URLSearchParams({ q, kind, page: String(page) })}`,
  )
  return (
    <section className="provider-discovery">
      <div className="section-heading">
        <div>
          <h2>{q ? 'Beyond your catalogue' : 'Discover more stories'}</h2>
          <p>Find films and series to add to your watchlist or request.</p>
        </div>
      </div>
      {data.isPending ? (
        <Loading />
      ) : data.error ? (
        <ErrorState error={data.error} retry={() => data.refetch()} />
      ) : !data.data.configured ? (
        <div className="discovery-setup">
          <p>
            Connect movie and series discovery in the server configuration to search beyond the
            preview catalogue.
          </p>
        </div>
      ) : (
        <>
          {data.data.restricted && (
            <p className="muted">
              This profile can discover titles already classified for its age limit. An unrestricted
              profile can add and classify more titles.
            </p>
          )}
          {data.data.results.length ? (
            <div className="media-grid">
              {data.data.results.map((item) => (
                <DiscoveryCard key={`${item.kind}:${item.providerId}`} item={item} />
              ))}
            </div>
          ) : (
            <p>No additional titles on this page match this profile.</p>
          )}
          <div className="discovery-pagination">
            <button
              className="button secondary compact"
              disabled={page === 1}
              onClick={() => setPage(page - 1)}
            >
              Previous
            </button>
            <span>
              Page {page} of {data.data.pages}
            </span>
            <button
              className="button secondary compact"
              disabled={page >= data.data.pages}
              onClick={() => setPage(page + 1)}
            >
              Next
            </button>
          </div>
          <MetadataCredit />
        </>
      )}
    </section>
  )
}
function DiscoveryCard({ item }: { item: DiscoveryItem }) {
  const app = useApp(),
    navigate = useNavigate()
  const [busy, setBusy] = useState(false),
    [failedImage, setFailedImage] = useState(false)
  const open = async () => {
    setBusy(true)
    try {
      const titleId =
        item.titleId ||
        (
          await app.request<Title>('metadata/import', {
            method: 'POST',
            body: JSON.stringify({ kind: item.kind, providerId: item.providerId }),
          })
        ).id
      await navigate({ to: '/title/$id', params: { id: titleId } })
    } catch (error) {
      app.notify((error as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <button
      className="title-card poster-card discovery-card"
      disabled={busy}
      onClick={open}
      aria-label={`Open ${item.name}`}
    >
      <div className="card-art">
        {item.poster && !failedImage ? (
          <img
            src={item.poster}
            loading="lazy"
            decoding="async"
            alt=""
            onError={() => setFailedImage(true)}
          />
        ) : (
          <div className="artwork-fallback">
            <strong>{item.name}</strong>
          </div>
        )}
        <span className="card-availability">
          {busy ? (
            <LoaderCircle size={14} className="spin" />
          ) : item.titleId ? (
            'In catalogue'
          ) : (
            'Explore'
          )}
        </span>
      </div>
      <div className="card-caption">
        <h3>{item.name}</h3>
        <span>{item.kind === 'series' ? 'Series' : item.year || 'Film'}</span>
      </div>
    </button>
  )
}

export function SeasonLoader({ title, number }: { title: Title; number: number }) {
  const app = useApp()
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const season = title.seasons.find((s) => s.number === number)
  if (!title.metadata || !season || season.loaded) return null
  return (
    <div className="season-loader">
      <p>{season.episodeCount} episodes · Episode details have not been loaded yet.</p>
      {error && <p role="alert">{error}</p>}
      <button
        className="button secondary compact"
        disabled={busy}
        onClick={async () => {
          setBusy(true)
          setError('')
          try {
            await app.request(`metadata/${title.id}/seasons/${number}`, { method: 'POST' })
            await app.refresh()
          } catch (e) {
            setError((e as Error).message)
          } finally {
            setBusy(false)
          }
        }}
      >
        {busy ? 'Loading episode details…' : 'Load episode details'}
      </button>
    </div>
  )
}

export function MetadataManager({ title }: { title: Title }) {
  const app = useApp()
  const [providerId, setProviderId] = useState(String(title.metadata?.providerId ?? ''))
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  return (
    <form
      className="metadata-management"
      onSubmit={async (e) => {
        e.preventDefault()
        setBusy(true)
        setError('')
        try {
          await app.request('metadata/import', {
            method: 'POST',
            body: JSON.stringify({
              kind: title.kind,
              providerId: Number(providerId),
              targetId: title.id,
            }),
          })
          await app.refresh()
          app.notify('Metadata updated. Native history and files are preserved.')
        } catch (err) {
          setError((err as Error).message)
        } finally {
          setBusy(false)
        }
      }}
    >
      <h2>{title.metadata ? 'Refresh metadata' : 'Match this title'}</h2>
      <p>
        {title.metadata
          ? 'Refresh cast, artwork and season summaries. Your explicit age classification is preserved.'
          : 'Enter the TMDB identifier for this exact title. Existing series numbering requires a separate scene/broadcast mapping before linking.'}
      </p>
      <label>
        TMDB {title.kind === 'series' ? 'series' : 'movie'} ID{' '}
        <input
          aria-label="TMDB identifier"
          type="number"
          min="1"
          max="2147483647"
          required
          value={providerId}
          readOnly={!!title.metadata}
          onChange={(e) => setProviderId(e.target.value)}
        />
      </label>
      <button className="button secondary compact" disabled={busy}>
        {busy ? 'Updating…' : title.metadata ? 'Refresh metadata' : 'Link metadata'}
      </button>
      {error && <p role="alert">{error}</p>}
    </form>
  )
}
