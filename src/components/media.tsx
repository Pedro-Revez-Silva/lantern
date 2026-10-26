import { Link } from '@tanstack/react-router'
import { ArrowRight, Check, CircleCheck, Clock3, Play, Plus } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { useApp } from '../lib/client'
import type { Title } from '../lib/types'
import { timeLabel } from './ui'
import { RequestButton } from './request-actions'

export function Artwork({
  title,
  backdrop = false,
  eager = false,
}: {
  title: Title
  backdrop?: boolean
  eager?: boolean
}) {
  const [failed, setFailed] = useState<string | null>(null)
  const source =
    backdrop && title.id === 'sintel'
      ? '/art/sintel-backdrop.jpg'
      : backdrop
        ? title.backdrop
        : title.poster
  return source && failed !== source ? (
    <img
      src={source}
      alt=""
      loading={eager ? 'eager' : 'lazy'}
      decoding="async"
      onError={() => setFailed(source)}
    />
  ) : (
    <div
      className={`artwork-fallback genre-${title.genres[0]?.replaceAll(' ', '-').toLowerCase()}`}
      aria-hidden="true"
    >
      <span>✦</span>
      {!backdrop && <strong>{title.name}</strong>}
    </div>
  )
}
export function Meta({ title }: { title: Title }) {
  return (
    <div className="title-meta">
      <span>{title.year || 'From your library'}</span>
      <span className="age-badge">
        {title.ageRating == null ? 'Unrated' : `${title.ageRating}+`}
      </span>
      <span>
        {title.kind === 'series'
          ? `${title.seasons.reduce((n, s) => n + s.episodeCount, 0)} episodes`
          : timeLabel(title.duration)}
      </span>
      <span>{title.genres[0]}</span>
      {title.resolution && <span className="quality-badge">{title.resolution}</span>}
    </div>
  )
}
export function TitleCard({ title, landscape = false }: { title: Title; landscape?: boolean }) {
  const episode = title.episodes.find((e) => e.id === title.playEpisodeId)
  return (
    <Link
      to="/title/$id"
      params={{ id: title.id }}
      className={`title-card ${landscape ? 'landscape-card' : 'poster-card'}`}
      aria-label={`${title.name}${title.available ? ', available to watch' : ''}`}
    >
      <div className="card-art">
        <Artwork title={title} backdrop={landscape} />
        <span className={`card-availability ${title.available ? 'available' : ''}`}>
          {title.available ? (
            <>
              <span />
              Watch now
            </>
          ) : title.requested ? (
            <>
              <Check size={11} />
              Requested
            </>
          ) : (
            <>
              <Plus size={11} />
              Request
            </>
          )}
        </span>
        {landscape && (
          <span className="card-play">
            <Play size={21} fill="currentColor" />
          </span>
        )}
        {title.playbackAction === 'resume' && (
          <div className="progress-track">
            <span style={{ width: `${title.progress * 100}%` }} />
          </div>
        )}
      </div>
      <div className="card-caption">
        <h3>{title.name}</h3>
        <span>
          {landscape && episode && ['resume', 'next'].includes(title.playbackAction)
            ? `S${episode.season} · E${episode.number}${title.playbackAction === 'resume' ? ` · ${timeLabel(Math.max(0, title.duration - title.position))} left` : ''}`
            : landscape && title.playbackAction === 'resume'
              ? `${timeLabel(Math.max(0, title.duration - title.position))} left`
              : title.kind === 'series'
                ? 'Series'
                : title.year}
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
}: {
  title: string
  subtitle?: string
  children: ReactNode
  link?: 'discover' | 'requests' | 'list'
}) {
  return (
    <section className="shelf">
      <div className="section-heading">
        <div>
          <h2>{title}</h2>
          {subtitle && <p>{subtitle}</p>}
        </div>
        {link && (
          <Link to={`/${link}`} className="see-all">
            View all
            <ArrowRight size={15} />
          </Link>
        )}
      </div>
      <div className="media-rail">{children}</div>
    </section>
  )
}
export function TitleActions({ title, detail = false }: { title: Title; detail?: boolean }) {
  const app = useApp(),
    [busy, setBusy] = useState(false)
  const action = async (path: string, method = 'POST') => {
    setBusy(true)
    try {
      await app.request(path, { method, body: '{}' })
      await app.refresh()
      app.notify(
        path.startsWith('list/')
          ? title.inList
            ? 'Removed from your list.'
            : 'Saved to your list.'
          : 'Request saved. We’ll keep it here for you.',
      )
    } catch (e) {
      app.notify((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="title-actions">
      {title.available && title.kind === 'series' && (!title.playEpisodeId || !title.fileId) ? (
        <Link to="/title/$id" params={{ id: title.id }} hash="episodes" className="button primary">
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
            ? 'Continue watching'
            : title.playbackAction === 'replay'
              ? 'Watch again'
              : title.playbackAction === 'next'
                ? 'Continue series'
                : title.sample && title.kind === 'movie'
                  ? 'Play trailer'
                  : 'Watch now'}
        </Link>
      ) : (
        <RequestButton title={title} />
      )}
      {detail ? (
        <button
          className="button secondary"
          disabled={busy}
          onClick={() => action(`list/${title.id}`)}
        >
          {title.inList ? <Check size={19} /> : <Plus size={19} />}My list
        </button>
      ) : (
        <Link to="/title/$id" params={{ id: title.id }} className="button secondary">
          More info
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
