import { useEffect, useState, type MouseEvent } from 'react'
import { useNavigate, useRouter } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { LoaderCircle } from 'lucide-react'
import { useApp, useData } from '../lib/client'
import { historyEntry, pendingPlace, rememberPlace } from '../lib/browse'
import type { CataloguePage, Discovery, DiscoveryItem, Title } from '../lib/types'
import { ErrorState, Loading } from './ui'
import { useRestorePlace } from './library-browse'
import { MetadataAttachment } from './metadata-attachment'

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

export function ProviderDiscovery({
  q,
  kind,
  missingOnly = false,
  localPath,
}: {
  q: string
  kind: string
  missingOnly?: boolean
  localPath?: string
}) {
  const app = useApp(),
    router = useRouter()
  const providerQuery = new URLSearchParams({
    q,
    kind,
    ...(missingOnly ? { scope: 'missing' } : {}),
  }).toString()
  const [page, setPage] = useState(() => {
    const place = app.profile
      ? pendingPlace(
          app.profile.id,
          'discover',
          router.state.location.href,
          historyEntry(router.history.location.state).key,
        )
      : null
    return place?.provider?.query === providerQuery ? place.provider.page : 1
  })
  const data = useData<Discovery>(
    'discovery',
    `discovery?${new URLSearchParams({
      q,
      kind,
      page: String(page),
      ...(missingOnly ? { scope: 'missing' } : {}),
    })}`,
  )
  const pages = data.data?.pages ?? 0
  useEffect(() => {
    if (pages > 0 && page > pages) setPage(pages)
  }, [page, pages])
  const local = useData<CataloguePage>('catalogue-page', localPath ?? 'catalogue/page')
  const shown = new Set(localPath ? (local.data?.items ?? []).map((item) => item.id) : [])
  const results = (data.data?.results ?? []).filter(
    (item) => !item.titleId || !shown.has(item.titleId),
  )
  const absent = results.filter((item) => item.library !== null && item.library !== undefined)
  const unmatched = results.filter((item) => item.library === null || item.library === undefined)
  useRestorePlace('discover', !!data.data && !data.isFetching && !local.isFetching)
  return (
    <section className="provider-discovery" aria-labelledby="provider-discovery-heading">
      <div className="section-heading">
        <div>
          <h2 id="provider-discovery-heading">
            {missingOnly
              ? 'Not in your library yet'
              : q
                ? 'More to request'
                : 'Discover more stories'}
          </h2>
          <p>
            {missingOnly
              ? 'Trending films and series you can request.'
              : q
                ? 'Matches from TMDB that are not already shown above.'
                : 'Find films and series to add to your watchlist or request.'}
          </p>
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
          {!!data.data.unlinkedLibrary && (
            <p className="discovery-note">
              {data.data.unlinkedLibrary === 1
                ? '1 library title is not matched to TMDB yet, so Discover cannot recognise it.'
                : `${data.data.unlinkedLibrary} library titles are not matched to TMDB yet, so Discover cannot recognise them.`}{' '}
              Results marked Unmatched may already be in your library. An administrator can match
              them with a TMDB identity review in Metadata sources, or Link metadata on a title.
            </p>
          )}
          {missingOnly ? (
            <>
              {absent.length ? (
                <div className="media-grid">
                  {absent.map((item) => (
                    <DiscoveryCard
                      key={`${item.kind}:${item.providerId}`}
                      item={item}
                      provider={{ query: providerQuery, page }}
                    />
                  ))}
                </div>
              ) : (
                <p className="discovery-note">
                  No title on this page is confirmed missing from your library.
                </p>
              )}
              {unmatched.length > 0 && (
                <section
                  className="discovery-unmatched"
                  aria-labelledby="discovery-unmatched-heading"
                >
                  <h3 id="discovery-unmatched-heading">Not matched to your library yet</h3>
                  <p className="discovery-note">
                    These may already be in your library. Lantern cannot tell until their library
                    titles are matched to TMDB.
                  </p>
                  <div className="media-grid">
                    {unmatched.map((item) => (
                      <DiscoveryCard
                        key={`${item.kind}:${item.providerId}`}
                        item={item}
                        provider={{ query: providerQuery, page }}
                      />
                    ))}
                  </div>
                </section>
              )}
            </>
          ) : results.length ? (
            <div className="media-grid">
              {results.map((item) => (
                <DiscoveryCard
                  key={`${item.kind}:${item.providerId}`}
                  item={item}
                  provider={{ query: providerQuery, page }}
                />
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

export function discoveryStatus(item: DiscoveryItem) {
  if (item.library === 'complete') return { tone: 'library', label: 'In library' }
  if (item.library === 'partial') return { tone: 'library', label: 'Partly in library' }
  if (item.titleId && item.requested) return { tone: 'requested', label: 'Requested' }
  if (item.library === 'none') return { tone: 'request', label: 'Not in library' }
  return { tone: 'muted', label: 'Unmatched' }
}

function DiscoveryCard({
  item,
  provider,
}: {
  item: DiscoveryItem
  provider: { query: string; page: number }
}) {
  const app = useApp(),
    navigate = useNavigate(),
    router = useRouter(),
    queryClient = useQueryClient()
  const [busy, setBusy] = useState(false),
    [failedImage, setFailedImage] = useState(false)
  const status = discoveryStatus(item)
  const open = async (event: MouseEvent<HTMLButtonElement>) => {
    const card = event.currentTarget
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
      if (!item.titleId)
        await queryClient.invalidateQueries({
          predicate: (query) => ['discovery', 'catalogue-page'].includes(String(query.queryKey[0])),
          refetchType: 'none',
        })
      if (app.profile) {
        const entry = historyEntry(router.history.location.state)
        rememberPlace(app.profile.id, 'discover', {
          href: router.state.location.href,
          titleId,
          occurrence: Math.max(
            0,
            Array.from(document.querySelectorAll<HTMLElement>('[data-title-id]'))
              .filter((element) => element.dataset.titleId === titleId)
              .indexOf(card),
          ),
          scrollY: window.scrollY,
          historyIndex: entry.index,
          historyKey: entry.key,
          provider,
        })
      }
      await navigate({ to: '/title/$id', params: { id: titleId }, search: { from: 'discover' } })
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
      data-title-id={item.titleId ?? undefined}
      aria-label={`Open ${item.name}, ${item.kind === 'series' ? 'series' : 'film'}, ${status.label.toLowerCase()}`}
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
        <span className={`card-availability status-${status.tone}`}>
          {busy ? <LoaderCircle size={14} className="spin" /> : null}
          {status.label}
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
  // A local series keeps its numbering: provider episodes attach only through
  // an explicit reviewed mapping, never through the ordinary link below.
  // Same tree position before and after attaching, so its receipt survives.
  const local = title.kind === 'series' && !title.metadata && title.episodes.length > 0
  return (
    <>
      {local ? null : <MetadataForm title={title} />}
      {title.kind === 'series' && (local || title.metadata) ? (
        <MetadataAttachment title={title} />
      ) : null}
    </>
  )
}
function MetadataForm({ title }: { title: Title }) {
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
          ? 'Refresh cast, artwork and title details. Your explicit age classification is preserved.'
          : 'Enter the TMDB identifier for this exact title.'}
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
