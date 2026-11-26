import { Link, useRouter } from '@tanstack/react-router'
import { ArrowRight, Check, CircleCheck, Clock3, Film, Play, Plus, Tv } from 'lucide-react'
import { useId, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react'
import { useApp } from '../lib/client'
import type { CatalogueCard, Title } from '../lib/types'
import { isPlayable } from '../lib/combined-episodes'
import { historyEntry, rememberPlace, type BrowseSearch, type TitleOrigin } from '../lib/browse'
import { timeLabel } from './ui'
import { RequestButton } from './request-actions'

type ArtworkTitle = Pick<Title, 'id' | 'name' | 'genres' | 'poster' | 'backdrop'> &
  Partial<Pick<Title, 'kind'>>

function artworkHue(id: string) {
  let hue = 17
  for (const character of id) hue = (hue * 31 + character.charCodeAt(0)) % 360
  return hue
}

export function Artwork({
  title,
  backdrop = false,
  eager = false,
}: {
  title: ArtworkTitle
  backdrop?: boolean
  eager?: boolean
}) {
  const [failed, setFailed] = useState<readonly string[]>([])
  const primary =
    backdrop && title.id === 'sintel'
      ? '/art/sintel-backdrop.jpg'
      : backdrop
        ? title.backdrop
        : title.poster
  const secondary = backdrop ? title.poster : title.backdrop
  const usable = (source: string) => !!source && !failed.includes(source)
  const fail = (source: string) => setFailed((list) => [...list, source])
  const image = (source: string) => (
    <img
      src={source}
      alt=""
      loading={eager ? 'eager' : 'lazy'}
      decoding="async"
      onError={() => fail(source)}
    />
  )
  const tint = { '--art-hue': artworkHue(title.id) } as CSSProperties
  if (usable(primary)) return image(primary)
  if (usable(secondary))
    return (
      <div
        className={`artwork-composed ${backdrop ? 'poster-beside' : 'backdrop-above'}`}
        style={tint}
        aria-hidden="true"
      >
        {image(secondary)}
        {!backdrop && <strong>{title.name}</strong>}
      </div>
    )
  const Icon = title.kind === 'series' ? Tv : Film
  return (
    <div
      className={`artwork-fallback genre-${title.genres[0]?.replaceAll(' ', '-').toLowerCase()}`}
      style={tint}
      aria-hidden="true"
    >
      <Icon className="artwork-fallback-icon" size={backdrop ? 26 : 22} strokeWidth={1.6} />
      {!backdrop && <strong>{title.name}</strong>}
    </div>
  )
}
export function Meta({ title }: { title: Title }) {
  return (
    <div className="title-meta">
      {title.year ? <span>{title.year}</span> : null}
      <span className="age-badge">
        {title.ageRating == null ? 'Unrated' : `${title.ageRating}+`}
      </span>
      <span>
        {title.kind === 'series'
          ? `${title.seasons.reduce((n, s) => n + s.episodeCount, 0)} episodes`
          : timeLabel(title.duration)}
      </span>
      {title.genres[0] ? <span>{title.genres[0]}</span> : null}
      {title.resolution && <span className="quality-badge">{title.resolution}</span>}
    </div>
  )
}
function cardStatus(title: Title | CatalogueCard, statusBadge: boolean) {
  const library = title.library
  if (library === 'complete' || library === 'partial') {
    if (!title.available) return { tone: 'muted', label: 'Not playable now' }
    if (library === 'partial') return { tone: 'library', label: 'Partly in library' }
    return statusBadge ? { tone: 'library', label: 'In library' } : null
  }
  if (title.available) return statusBadge ? { tone: 'library', label: 'In library' } : null
  return title.requested
    ? { tone: 'requested', label: 'Requested' }
    : { tone: 'request', label: 'Request' }
}

export function TitleCard({
  title,
  landscape = false,
  origin,
  statusBadge = false,
}: {
  title: Title | CatalogueCard
  landscape?: boolean
  origin?: TitleOrigin
  statusBadge?: boolean
}) {
  const app = useApp(),
    router = useRouter()
  const details = 'episodes' in title ? title : null
  const episode = details?.episodes.find((e) => e.id === details.playEpisodeId)
  const action = details?.playbackAction
  const remaining = details ? Math.max(0, details.duration - details.position) : 0
  const resumeProgress =
    'resumeProgress' in title ? title.resumeProgress : action === 'resume' ? title.progress : null
  const status = cardStatus(title, statusBadge)
  const remember = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!origin || !app.profile) return
    const sameTitle = Array.from(document.querySelectorAll<HTMLElement>('[data-title-id]')).filter(
      (element) => element.dataset.titleId === title.id,
    )
    const entry = historyEntry(router.history.location.state)
    rememberPlace(app.profile.id, origin, {
      href: router.state.location.href,
      titleId: title.id,
      occurrence: Math.max(0, sameTitle.indexOf(event.currentTarget)),
      scrollY: window.scrollY,
      historyIndex: entry.index,
      historyKey: entry.key,
    })
  }
  return (
    <Link
      to="/title/$id"
      params={{ id: title.id }}
      search={origin ? { from: origin } : undefined}
      className={`title-card ${landscape ? 'landscape-card' : 'poster-card'}`}
      aria-label={`${title.name}${title.available ? ', available to watch' : ''}${status && status.tone !== 'request' ? `, ${status.label.toLowerCase()}` : ''}`}
      data-title-id={title.id}
      onClick={remember}
    >
      <div className="card-art">
        <Artwork title={title} backdrop={landscape} />
        {status && (
          <span className={`card-availability status-${status.tone}`}>
            {status.tone === 'library' ? (
              <CircleCheck size={11} aria-hidden="true" />
            ) : status.tone === 'requested' ? (
              <Check size={11} aria-hidden="true" />
            ) : status.tone === 'request' ? (
              <Plus size={11} aria-hidden="true" />
            ) : null}
            {status.label}
          </span>
        )}
        {resumeProgress != null && (
          <div className="progress-track">
            <span style={{ width: `${resumeProgress * 100}%` }} />
          </div>
        )}
      </div>
      <div className="card-caption">
        <h3>{title.name}</h3>
        <span>
          {landscape && episode && (action === 'resume' || action === 'next')
            ? `S${episode.season} · E${episode.number}${action === 'resume' ? ` · ${timeLabel(remaining)} left` : ''}`
            : landscape && action === 'resume'
              ? `${timeLabel(remaining)} left`
              : title.kind === 'series'
                ? 'Series'
                : title.year || null}
        </span>
      </div>
      {title.reason && <p className="card-reason">{title.reason}</p>}
    </Link>
  )
}
export function Shelf({
  title,
  subtitle,
  children,
  link,
  linkSearch,
}: {
  title: string
  subtitle?: string
  children: ReactNode
  link?: 'discover' | 'requests' | 'list' | 'browse'
  linkSearch?: BrowseSearch
}) {
  const heading = useId()
  return (
    <section className="shelf" aria-labelledby={heading}>
      <div className="section-heading">
        <div>
          <h2 id={heading}>{title}</h2>
          {subtitle && <p>{subtitle}</p>}
        </div>
        {link && (
          <Link
            to={`/${link}`}
            search={linkSearch}
            className="see-all"
            aria-label={`View all: ${title}`}
          >
            View all
            <ArrowRight size={15} />
          </Link>
        )}
      </div>
      <div className="media-rail">{children}</div>
    </section>
  )
}
export function TitleActions({
  title,
  detail = false,
  origin,
}: {
  title: Title
  detail?: boolean
  origin?: TitleOrigin
}) {
  const originSearch = origin ? { from: origin } : undefined
  const episode = title.episodes.find((e) => e.id === title.playEpisodeId)
  const note =
    title.playbackAction === 'resume' && title.duration > title.position
      ? `${timeLabel(title.duration - title.position)} left`
      : title.playbackAction === 'next' && episode
        ? `S${episode.season} · E${episode.number}`
        : null
  return (
    <div className="title-actions">
      {title.available &&
      title.kind === 'series' &&
      (!title.playEpisodeId || !isPlayable(title)) ? (
        <Link
          to="/title/$id"
          params={{ id: title.id }}
          search={originSearch}
          hash="episodes"
          className="button primary"
        >
          Choose an episode
          <ArrowRight size={17} />
        </Link>
      ) : title.available ? (
        <Link
          to="/watch/$id"
          params={{ id: title.id }}
          search={{ episode: title.playEpisodeId ?? undefined }}
          className="button primary"
        >
          <Play size={19} fill="currentColor" />
          {title.playbackAction === 'resume'
            ? 'Resume'
            : title.playbackAction === 'replay'
              ? 'Watch again'
              : title.playbackAction === 'next'
                ? 'Continue series'
                : title.sample && title.kind === 'movie'
                  ? 'Play trailer'
                  : 'Play'}
          {note && <span className="button-note">{note}</span>}
        </Link>
      ) : (
        <RequestButton title={title} />
      )}
      {detail ? null : (
        <Link
          to="/title/$id"
          params={{ id: title.id }}
          search={originSearch}
          className="button secondary"
        >
          Details
          <ArrowRight size={17} />
        </Link>
      )}
      {detail && title.kind === 'series' && (title.available || title.requested) && (
        <RequestButton title={title} label="Request seasons" force />
      )}
    </div>
  )
}
export function Availability({ title }: { title: Title }) {
  return (
    <span className={`availability ${title.available ? 'ready' : ''}`}>
      {title.available ? <CircleCheck size={15} /> : <Clock3 size={15} />}
      {title.available
        ? title.requestAvailability === 'ready'
          ? 'Your request is ready to watch'
          : title.requestAvailability === 'partial'
            ? 'Some requested episodes are available'
            : 'In your library'
        : title.requested
          ? 'On your request list'
          : 'Something to look forward to'}
    </span>
  )
}
