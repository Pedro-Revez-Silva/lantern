import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Link, useNavigate, useRouter } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { Play } from 'lucide-react'
import { useApp, useData } from '../lib/client'
import { placeOfEntry, type TitleOrigin } from '../lib/browse'
import type {
  DiscoveryItem,
  Episode,
  PresentationPerson,
  SeasonPresentation,
  Title,
  TitlePresentation,
} from '../lib/types'
import { isPlayable } from '../lib/combined-episodes'
import { discoveryStatus, MetadataCredit, SeasonLoader } from './discovery'
import { EpisodeWatched } from './personal-media'
import { MediaVersionsPanel } from './media-versions'

export type TitleTab = 'episodes' | 'suggested' | 'details'

const tabLabels: Record<TitleTab, string> = {
  episodes: 'Episodes',
  suggested: 'Suggested',
  details: 'Details',
}

export function runtimeLabel(minutes: number) {
  const hours = Math.floor(minutes / 60)
  const rest = Math.round(minutes % 60)
  return hours ? (rest ? `${hours}h ${rest}m` : `${hours}h`) : `${rest}m`
}

function languageName(code: string) {
  if (!code) return ''
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code.toUpperCase()
  } catch {
    return code.toUpperCase()
  }
}

function dateLabel(value: string) {
  const date = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(date.getTime())
    ? date.toLocaleDateString('en-GB', {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
        timeZone: 'UTC',
      })
    : value
}

export function usePresentation(titleId: string) {
  return useData<TitlePresentation>('title-presentation', `titles/${titleId}/presentation`)
}

export function TitleTabs({
  tabs,
  active,
  onChange,
  panels,
}: {
  tabs: TitleTab[]
  active: TitleTab
  onChange: (tab: TitleTab) => void
  panels: Record<TitleTab, ReactNode>
}) {
  const refs = useRef(new Map<TitleTab, HTMLButtonElement>())
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = tabs.indexOf(active)
    const target: Record<string, number> = {
      ArrowRight: (index + 1) % tabs.length,
      ArrowLeft: (index - 1 + tabs.length) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }
    if (!(event.key in target)) return
    event.preventDefault()
    const next = tabs[target[event.key]]
    onChange(next)
    refs.current.get(next)?.focus()
  }
  return (
    <div className="title-tabs">
      <div className="title-tablist" role="tablist" aria-label="Title sections" onKeyDown={move}>
        {tabs.map((tab) => (
          <button
            key={tab}
            ref={(element) => {
              if (element) refs.current.set(tab, element)
              else refs.current.delete(tab)
            }}
            id={`title-tab-${tab}`}
            role="tab"
            type="button"
            aria-selected={active === tab}
            aria-controls={`title-panel-${tab}`}
            tabIndex={active === tab ? 0 : -1}
            onClick={() => onChange(tab)}
          >
            {tabLabels[tab]}
          </button>
        ))}
      </div>
      {tabs.map((tab) => (
        <div
          key={tab}
          id={`title-panel-${tab}`}
          role="tabpanel"
          aria-labelledby={`title-tab-${tab}`}
          hidden={active !== tab}
          className={`title-panel title-panel-${tab}`}
        >
          {panels[tab]}
        </div>
      ))}
    </div>
  )
}

function readyCount(t: Title, season: number) {
  const entry = t.seasons.find((s) => s.number === season)
  const episodes = t.episodes.filter((e) => e.season === season)
  const ready = episodes.filter((e) => isPlayable(e)).length
  const total = Math.max(entry?.episodeCount ?? 0, episodes.length)
  return `${ready} of ${total} ${total === 1 ? 'episode' : 'episodes'} ready to play`
}

export function EpisodesPanel({
  title,
  season,
  onSeason,
}: {
  title: Title
  season: number
  onSeason: (season: number) => void
}) {
  const seasonDetails = useData<SeasonPresentation>(
    'title-season-presentation',
    `titles/${title.id}/presentation/seasons/${season}`,
  )
  const reviewed = new Map(
    (seasonDetails.data?.state === 'ready' ? seasonDetails.data.episodes : []).map((episode) => [
      episode.episodeId,
      episode,
    ]),
  )
  const episodes = title.episodes.filter((e) => e.season === season)
  return (
    <section aria-label={`Episodes of ${title.name}`}>
      <div className="episode-toolbar">
        {title.seasons.length > 0 && (
          <label className="season-picker">
            <select
              aria-label="Season"
              value={season}
              onChange={(e) => onSeason(Number(e.target.value))}
            >
              {title.seasons.map((s) => (
                <option key={s.number} value={s.number}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <p>{readyCount(title, season)}</p>
      </div>
      <SeasonLoader key={`${title.id}:${season}`} title={title} number={season} />
      {episodes.length ? (
        <ol className="episode-grid">
          {episodes.map((episode) => (
            <EpisodeCard
              key={episode.id}
              title={title}
              episode={episode}
              reviewed={reviewed.get(episode.id) ?? null}
            />
          ))}
        </ol>
      ) : (
        <p className="title-empty">No episodes of this season are in your library yet.</p>
      )}
    </section>
  )
}

function EpisodeCard({
  title,
  episode,
  reviewed,
}: {
  title: Title
  episode: Episode
  reviewed: SeasonPresentation['episodes'][number] | null
}) {
  const [stillFailed, setStillFailed] = useState(false)
  const playable = isPlayable(episode)
  const progress =
    !episode.completed && episode.duration > 0 && episode.position > 0
      ? Math.min(100, Math.round((episode.position / episode.duration) * 100))
      : 0
  const length =
    episode.duration > 0
      ? runtimeLabel(episode.duration / 60)
      : reviewed?.runtime
        ? runtimeLabel(reviewed.runtime)
        : ''
  const still =
    reviewed?.still && !stillFailed ? (
      <img
        src={reviewed.still}
        alt=""
        loading="lazy"
        decoding="async"
        onError={() => setStillFailed(true)}
      />
    ) : (
      <span className="episode-still-fallback" aria-hidden="true">
        E{episode.number}
      </span>
    )
  return (
    <li className="episode-card">
      {playable ? (
        <Link
          to="/watch/$id"
          params={{ id: title.id }}
          search={{ episode: episode.id }}
          className="episode-still"
          aria-label={`Play ${episode.name}`}
        >
          {still}
          <span className="episode-play" aria-hidden="true">
            <Play size={20} />
          </span>
          {progress > 0 && (
            <span className="episode-progress" aria-hidden="true">
              <span style={{ width: `${progress}%` }} />
            </span>
          )}
        </Link>
      ) : (
        <div className="episode-still is-unavailable">{still}</div>
      )}
      <div className="episode-text">
        <h3>
          {episode.number}. {episode.name}
        </h3>
        {reviewed?.overview ? <p>{reviewed.overview}</p> : null}
        <div className="episode-meta">
          <span className="episode-facts">
            {[
              length,
              !playable ? 'Unavailable' : null,
              episode.completed ? 'Watched' : progress > 0 ? `${progress}% watched` : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
          <EpisodeWatched titleId={title.id} episode={episode} />
        </div>
      </div>
    </li>
  )
}

function providerNote(presentation: TitlePresentation | undefined, failed: boolean) {
  if (failed || presentation?.state === 'unavailable')
    return presentation?.message || 'Cast, details and suggestions are unavailable right now.'
  if (presentation?.state === 'unidentified')
    return 'Suggestions, cast and provider details appear once this title is matched to TMDB.'
  return ''
}

export function SuggestedPanel({
  title,
  presentation,
  failed,
  origin,
}: {
  title: Title
  presentation: TitlePresentation | undefined
  failed: boolean
  origin?: TitleOrigin
}) {
  if (!presentation && !failed) return <p className="title-empty">Finding related titles…</p>
  const note = providerNote(presentation, failed)
  if (note) return <p className="title-empty">{note}</p>
  if (!presentation?.related.length)
    return <p className="title-empty">No related titles are listed for {title.name}.</p>
  return (
    <ul className="related-grid" aria-label={`Suggested for ${title.name}`}>
      {presentation.related.map((item) => (
        <RelatedCard
          key={`${item.kind}:${item.providerId}`}
          item={item}
          fromTitleId={title.id}
          origin={origin}
        />
      ))}
    </ul>
  )
}

function RelatedCard({
  item,
  fromTitleId,
  origin,
}: {
  item: DiscoveryItem
  fromTitleId: string
  origin?: TitleOrigin
}) {
  const app = useApp(),
    navigate = useNavigate(),
    router = useRouter(),
    queryClient = useQueryClient()
  const [busy, setBusy] = useState(false),
    [failedArt, setFailedArt] = useState<string[]>([])
  const status = discoveryStatus(item)
  const art = [item.backdrop, item.poster].find((source) => source && !failedArt.includes(source))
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
      if (!item.titleId)
        await queryClient.invalidateQueries({
          predicate: (query) =>
            ['discovery', 'catalogue-page', 'title-presentation'].includes(
              String(query.queryKey[0]),
            ),
          refetchType: 'none',
        })
      const returning =
        app.profile && origin
          ? placeOfEntry(app.profile.id, origin, fromTitleId, router.history.location.state)
          : null
      const marker: Record<string, string> = returning ? { followedFrom: returning.journey } : {}
      await navigate({
        to: '/title/$id',
        params: { id: titleId },
        search: origin ? { from: origin } : {},
        state: marker,
      })
    } catch (error) {
      app.notify((error as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <li>
      <button
        type="button"
        className="related-card"
        disabled={busy}
        onClick={open}
        data-title-id={item.titleId ?? undefined}
        aria-label={`Open ${item.name}, ${item.kind === 'series' ? 'series' : 'film'}${item.year ? `, ${item.year}` : ''}, ${status.label.toLowerCase()}`}
      >
        <span className={`related-art ${art === item.poster ? 'is-poster' : ''}`}>
          {art ? (
            <img
              src={art}
              alt=""
              loading="lazy"
              decoding="async"
              onError={() => setFailedArt((list) => [...list, art])}
            />
          ) : (
            <span className="related-fallback" aria-hidden="true">
              {item.name}
            </span>
          )}
          <span className={`card-availability status-${status.tone}`}>{status.label}</span>
        </span>
        <span className="related-caption">
          <strong>{item.name}</strong>
          <span>
            {[item.year || null, item.kind === 'series' ? 'Series' : 'Film']
              .filter(Boolean)
              .join(' · ')}
          </span>
        </span>
      </button>
    </li>
  )
}

function initials(name: string) {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0])
    .join('')
}

function PersonPhoto({ person }: { person: PresentationPerson }) {
  const [failed, setFailed] = useState(false)
  return (
    <span className="person-photo" aria-hidden="true">
      {person.image && !failed ? (
        <img
          src={person.image}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
        />
      ) : (
        initials(person.name)
      )}
    </span>
  )
}

function People({ heading, people }: { heading: string; people: PresentationPerson[] }) {
  if (!people.length) return null
  return (
    <section className="title-people" aria-label={heading}>
      <h3>{heading}</h3>
      <ul>
        {people.map((person, index) => (
          <li key={`${person.name}:${person.role}:${index}`}>
            <PersonPhoto key={person.image} person={person} />
            <strong>{person.name}</strong>
            {person.role && <span>{person.role}</span>}
          </li>
        ))}
      </ul>
    </section>
  )
}

function Fact({ label, value }: { label: string; value: ReactNode }) {
  if (value == null || value === '') return null
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  )
}

function FactGroup({ heading, facts }: { heading: string; facts: [string, string][] }) {
  const shown = facts.filter(([, value]) => value)
  if (!shown.length) return null
  return (
    <section aria-label={heading}>
      <h3>{heading}</h3>
      <dl>
        {shown.map(([label, value]) => (
          <Fact key={label} label={label} value={value} />
        ))}
      </dl>
    </section>
  )
}

export function DetailsPanel({
  title,
  synopsis,
  presentation,
  failed,
  availability,
}: {
  title: Title
  synopsis: string
  presentation: TitlePresentation | undefined
  failed: boolean
  availability: string
}) {
  const facts = presentation?.state === 'ready' ? presentation.facts : null
  const crew = presentation?.state === 'ready' ? presentation.crew : []
  const cast =
    presentation?.state === 'ready'
      ? presentation.cast
      : (title.metadata?.cast ?? []).map((person) => ({
          name: person.name,
          role: person.character,
          image: '',
        }))
  const note = providerNote(presentation, failed)
  const crewLine = (role: string) =>
    crew
      .filter((person) => person.role === role)
      .map((person) => person.name)
      .join(', ')
  const episodesInLibrary = title.episodes.filter((e) => isPlayable(e)).length
  const lantern: [string, string][] = [
    [
      'Availability',
      title.kind === 'series'
        ? `${availability} · ${episodesInLibrary} episodes ready`
        : availability,
    ],
    [
      'Runtime',
      title.kind === 'movie' && title.duration > 0 ? runtimeLabel(title.duration / 60) : '',
    ],
    ['Age classification', title.ageRating == null ? 'Not classified' : `${title.ageRating}+`],
    ['Genres', title.genres.join(', ')],
    [
      'Subtitles',
      title.subtitles
        .map((s) => (s.language === 'pt-PT' ? 'Português (Portugal)' : s.label))
        .join(' · '),
    ],
  ]
  const provider: [string, string][] = [
    [
      title.kind === 'series' ? 'First aired' : 'Released',
      facts?.released ? dateLabel(facts.released) : '',
    ],
    ['Last aired', facts?.lastAired ? dateLabel(facts.lastAired) : ''],
    [
      'Listed runtime',
      facts?.runtime
        ? `${runtimeLabel(facts.runtime)}${title.kind === 'series' ? ' per episode' : ''}`
        : '',
    ],
    [
      'Seasons',
      facts?.seasons
        ? `${facts.seasons}${facts.episodes ? ` · ${facts.episodes} episodes` : ''}`
        : '',
    ],
    ['Genres', title.genres.length ? '' : (facts?.genres ?? []).join(', ')],
    [
      'Rating',
      facts?.certification
        ? `${facts.certificationCountry} ${facts.certification}`
        : title.metadata?.certification
          ? `${title.metadata.certificationCountry} ${title.metadata.certification}`
          : '',
    ],
    [
      'Original title',
      facts?.originalName && facts.originalName !== title.name ? facts.originalName : '',
    ],
    [
      'Original language',
      languageName(facts?.originalLanguage ?? title.metadata?.originalLanguage ?? ''),
    ],
    ['Spoken languages', facts?.languages.join(', ') ?? ''],
    ['Countries', facts?.countries.join(', ') ?? ''],
    [
      title.kind === 'series' ? 'Networks' : 'Studios',
      (title.kind === 'series' ? facts?.networks : facts?.studios)?.join(', ') ?? '',
    ],
    ['Status', facts?.status || title.metadata?.status || ''],
  ]
  return (
    <div className="title-details-grid">
      <div className="title-details-main">
        <section className="title-about-text" aria-label={`About ${title.name}`}>
          <h2>{title.name}</h2>
          {facts?.tagline || title.metadata?.tagline ? (
            <p className="title-tagline">{facts?.tagline || title.metadata?.tagline}</p>
          ) : null}
          {synopsis ? <p>{synopsis}</p> : <p className="title-empty">No synopsis yet.</p>}
          {note && <p className="title-empty">{note}</p>}
          {!presentation && !failed && <p className="title-empty">Loading cast and details…</p>}
          <dl className="title-crew">
            <Fact
              label="Directed by"
              value={crewLine('Director') || title.metadata?.directors.join(', ')}
            />
            <Fact label="Written by" value={crewLine('Writer')} />
            <Fact label="Created by" value={crewLine('Creator')} />
          </dl>
        </section>
        <People heading="Cast" people={cast} />
      </div>
      <div className="title-facts-list">
        <FactGroup heading="In Lantern" facts={lantern} />
        <FactGroup
          heading={presentation?.source === 'jellyfin' ? 'From Jellyfin' : 'From TMDB'}
          facts={provider}
        />
        {title.metadata?.trailer && (
          <a
            className="button secondary compact"
            href={title.metadata.trailer}
            target="_blank"
            rel="noreferrer"
          >
            Watch official trailer
          </a>
        )}
      </div>
      <div className="title-details-extra">
        <MediaVersionsPanel
          titleId={title.id}
          episodeId={title.kind === 'series' ? title.playEpisodeId : null}
        />
        {((presentation?.state === 'ready' &&
          (presentation.source !== 'jellyfin' || presentation.related.length > 0)) ||
          title.metadata) && <MetadataCredit />}
      </div>
    </div>
  )
}
