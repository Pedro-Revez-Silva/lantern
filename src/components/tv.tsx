import { useEffect, useState } from 'react'
import { Link } from '@tanstack/react-router'
import {
  ArrowLeft,
  ArrowRight,
  Heart,
  LoaderCircle,
  Play,
  Radio,
  RefreshCw,
  Search,
  Tv,
  LockKeyhole,
} from 'lucide-react'
import { useApp, useData } from '../lib/client'
import type { TvChannel, TvGuide, TvProgramme } from '../lib/types'
import { ErrorState, Empty, Loading } from './ui'
import { Shell } from './shell'
import { TvVideo } from './tv-video'
import { RecordChannel } from './recordings'
import { RecordAllAirings } from './dvr-rules'
import { ProgrammeSearch } from './programme-search'
import { guideEpisodeText } from '../lib/guide-evidence'
import { CatchupPlayer, CatchupSection } from './tv-catchup'
import type { TvCatchupProgramme } from '../lib/types'

export function programmeTime(value: string) {
  return new Date(value).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
}
function ChannelFavorite({ channel }: { channel: TvChannel }) {
  const app = useApp(),
    [busy, setBusy] = useState(false)
  const toggle = async () => {
    setBusy(true)
    try {
      await app.request(`tv/favorite/${channel.id}`, {
        method: 'POST',
        body: JSON.stringify({ favorite: !channel.favorite }),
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
      className={`icon-button ${channel.favorite ? 'is-favorite' : ''}`}
      aria-label={`${channel.favorite ? 'Unfavourite' : 'Favourite'} ${channel.name}`}
      aria-pressed={channel.favorite}
      disabled={busy}
      onClick={toggle}
    >
      <Heart size={19} fill={channel.favorite ? 'currentColor' : 'none'} />
    </button>
  )
}
/** Source-attributed guide numbers/labels; nothing when the guide supplied none. */
function GuideEpisode({ programme }: { programme: TvProgramme }) {
  const text = guideEpisodeText(programme.guideEpisode)
  return text ? <p className="field-hint">{text}</p> : null
}
function Programme({ programme, label }: { programme: TvProgramme | null; label: string }) {
  const episode = guideEpisodeText(programme?.guideEpisode)
  return (
    <div className="tv-programme">
      <span>
        {label}
        {programme
          ? ` · ${programmeTime(programme.start)}${programme.end ? `–${programmeTime(programme.end)}` : ''}`
          : ''}
      </span>
      <strong>{programme?.title ?? 'Programme information unavailable'}</strong>
      {programme?.ageRating != null && <small>{programme.ageRating}+</small>}
      {programme?.category && <small>{programme.category}</small>}
      {episode ? <small>{episode}</small> : null}
    </div>
  )
}
export function TvPage() {
  return (
    <Shell>
      <TvContent />
    </Shell>
  )
}
function TvContent() {
  const app = useApp(),
    [q, setQ] = useState(''),
    [query, setQuery] = useState(''),
    [group, setGroup] = useState(''),
    [favorite, setFavorite] = useState(false),
    [view, setView] = useState('guide'),
    [limit, setLimit] = useState(60),
    [offset, setOffset] = useState(0),
    [baseTime] = useState(() => Date.now()),
    [refreshing, setRefreshing] = useState(false),
    [findProgramme, setFindProgramme] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setQuery(q), 200)
    return () => clearTimeout(timer)
  }, [q])
  const params = new URLSearchParams({
    q: query,
    group,
    favorite: String(favorite),
    limit: String(limit),
    ...(offset ? { at: new Date(baseTime + offset * 3600000).toISOString() } : {}),
  })
  const guide = useData<TvGuide>('tv', `tv?${params}`, { refetchInterval: 30000 })
  const admin =
    app.profile?.isManager &&
    app.data?.accounts.find((a) => a.id === app.profile?.accountId)?.isAdmin
  const refresh = async () => {
    setRefreshing(true)
    try {
      await app.request('tv/refresh', { method: 'POST', body: '{}' })
      await app.refresh()
    } catch (e) {
      app.notify((e as Error).message)
    } finally {
      setRefreshing(false)
    }
  }
  return (
    <div className="page-content tv-page">
      <div className="page-heading">
        <span className="eyebrow">SOMETHING GOOD, RIGHT NOW</span>
        <h1>Your window to live TV.</h1>
        <p>Find a channel, see what’s on and settle in.</p>
      </div>
      {guide.data?.source === 'demo' && (
        <p className="tv-source-note">
          <Radio size={18} />
          Demo channels repeat official trailers. The schedule below is a demonstration, not a live
          broadcast.
        </p>
      )}
      {guide.data?.warning && (
        <p className="tv-source-note" role="status">
          {guide.data.warning}
        </p>
      )}
      <div className="catalogue-tools">
        <Link to="/recordings" className="text-button">
          Recordings
        </Link>
        <label className="search-field">
          <Search size={19} />
          <input
            aria-label="Search channels"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Find a channel…"
          />
          {q && (
            <button className="inline-button" onClick={() => setQ('')}>
              Clear
            </button>
          )}
        </label>
        <button
          className={`filter-pill ${findProgramme ? 'selected' : ''}`}
          aria-pressed={findProgramme}
          onClick={() => setFindProgramme((open) => !open)}
        >
          <Search size={15} />
          Find a programme
        </button>
        <div className="filter-controls">
          <div className="segmented" role="group" aria-label="Live TV view">
            <button
              aria-pressed={view === 'guide'}
              className={view === 'guide' ? 'selected' : ''}
              onClick={() => setView('guide')}
            >
              Programme guide
            </button>
            <button
              aria-pressed={view === 'channels'}
              className={view === 'channels' ? 'selected' : ''}
              onClick={() => setView('channels')}
            >
              Channels
            </button>
          </div>
          <select
            aria-label="Channel group"
            value={group}
            onChange={(e) => setGroup(e.target.value)}
          >
            <option value="">All groups</option>
            {guide.data?.groups.map((g) => (
              <option key={g} value={g}>
                {g}
              </option>
            ))}
          </select>
          <button
            className={`filter-pill ${favorite ? 'selected' : ''}`}
            aria-pressed={favorite}
            onClick={() => setFavorite(!favorite)}
          >
            <Heart size={15} />
            Favourites
          </button>
          {admin && (
            <Link to="/tv-settings" className="text-button">
              Guide settings
            </Link>
          )}
          {admin && (
            <button className="text-button" onClick={refresh} disabled={refreshing}>
              {refreshing ? <LoaderCircle className="spin" size={16} /> : <RefreshCw size={16} />}
              Refresh source
            </button>
          )}
        </div>
      </div>
      {findProgramme && (
        // Keyed by profile: another profile never sees this profile's query or results.
        <ProgrammeSearch key={app.profile?.id ?? ''} onClose={() => setFindProgramme(false)} />
      )}
      {view === 'guide' && (
        <div className="tv-time-controls">
          <button
            className="icon-button"
            aria-label="Earlier programmes"
            disabled={offset <= -24}
            onClick={() => setOffset((v) => v - 2)}
          >
            <ArrowLeft size={18} />
          </button>
          <strong>
            {offset
              ? new Date(baseTime + offset * 3600000).toLocaleString(undefined, {
                  weekday: 'short',
                  hour: '2-digit',
                  minute: '2-digit',
                })
              : 'On now & up next'}
          </strong>
          <button className="text-button" onClick={() => setOffset(0)} disabled={offset === 0}>
            Now
          </button>
          <button
            className="icon-button"
            aria-label="Later programmes"
            disabled={offset >= 48}
            onClick={() => setOffset((v) => v + 2)}
          >
            <ArrowRight size={18} />
          </button>
          <span>
            {guide.data?.total ?? 0} {guide.data?.total === 1 ? 'channel' : 'channels'}
          </span>
        </div>
      )}
      {guide.isPending ? (
        <Loading message="Finding what’s on…" />
      ) : guide.error ? (
        <ErrorState error={guide.error} retry={() => guide.refetch()} />
      ) : guide.data.channels.length ? (
        <div className={view === 'guide' ? 'tv-guide' : 'tv-channel-grid'}>
          {guide.data.channels.map((channel) =>
            view === 'guide' ? (
              <article className="tv-guide-row" key={channel.id}>
                <div className="tv-channel-name">
                  <span className="tv-channel-number">{channel.number}</span>
                  <div>
                    <Link to="/live/$id" params={{ id: channel.id }}>
                      {channel.name}
                    </Link>
                    <small>
                      {channel.group}
                      {channel.sample ? ' · Demo' : ''}
                    </small>
                  </div>
                  <ChannelFavorite channel={channel} />
                </div>
                <Link to="/live/$id" params={{ id: channel.id }} className="tv-guide-slot">
                  <Programme programme={channel.now} label={offset ? 'At this time' : 'Now'} />
                </Link>
                <Link to="/live/$id" params={{ id: channel.id }} className="tv-guide-slot">
                  <Programme programme={channel.next} label="Next" />
                </Link>
                {channel.available && channel.playbackAllowed ? (
                  <Link
                    to="/live/$id"
                    params={{ id: channel.id }}
                    className="icon-button"
                    aria-label={`Watch ${channel.name}`}
                  >
                    <Play size={20} />
                  </Link>
                ) : (
                  <span
                    className="icon-button"
                    aria-label={`${channel.name} unavailable for this profile`}
                  >
                    <LockKeyhole size={18} />
                  </span>
                )}
              </article>
            ) : (
              <article className="tv-channel-card" key={channel.id}>
                <div className="tv-channel-card-top">
                  <span className="tv-channel-number">{channel.number}</span>
                  <ChannelFavorite channel={channel} />
                </div>
                <Tv size={32} />
                <h2>{channel.name}</h2>
                <p>
                  {channel.group}
                  {channel.sample ? ' · Demo' : ''}
                </p>
                <Programme programme={channel.now} label="On now" />
                {channel.available && channel.playbackAllowed ? (
                  <Link
                    to="/live/$id"
                    params={{ id: channel.id }}
                    className="button secondary compact"
                  >
                    <Play size={16} />
                    Watch channel
                  </Link>
                ) : (
                  <p className="muted">
                    {channel.playbackAllowed
                      ? 'Source unavailable'
                      : 'Unavailable for this profile'}
                  </p>
                )}
              </article>
            ),
          )}
        </div>
      ) : (
        <Empty
          title={
            guide.data.source === 'not-configured'
              ? 'Connect your television.'
              : 'No channels match.'
          }
          description={
            guide.data.source === 'not-configured'
              ? 'An administrator can connect an M3U playlist and XMLTV programme guide in the server configuration.'
              : 'Try another search, group or favourites filter. Unclassified channels stay hidden from restricted profiles.'
          }
        />
      )}
      {guide.data?.more && (
        <button
          className="button secondary tv-load-more"
          disabled={limit >= 500}
          onClick={() => setLimit((v) => Math.min(500, v + 60))}
        >
          {limit >= 500 ? 'Narrow your search to see more channels' : 'Show more channels'}
        </button>
      )}
      {admin && (
        <div className="tv-setup-help">
          <h2>Your IPTV source</h2>
          <p>
            Connect an M3U playlist and optional XMLTV guide on the server. The playlist’s host and
            explicit allowed origins control which streams Lantern can fetch. Unclassified channels
            are hidden from restricted profiles; classify them on the channel screen.
          </p>
          <p>
            Provider HLS uses its available quality variants. Lantern converts raw transport streams
            for browser playback and shares one ingest between viewers of the same channel. Record
            channels and guide programmes in Recordings. Pause and rewind are available on supported
            native channels when enabled for your server and profile.
          </p>
          <Link to="/library" className="text-button">
            Library and settings
            <ArrowRight size={16} />
          </Link>
        </div>
      )}
    </div>
  )
}
export function LivePage({ id }: { id: string }) {
  return (
    <Shell>
      <LiveContent key={id} id={id} />
    </Shell>
  )
}
function LiveContent({ id }: { id: string }) {
  const app = useApp(),
    channel = useData<TvChannel>('tv-channel', `tv/channel/${id}`, { refetchInterval: 30000 }),
    [rating, setRating] = useState<{ value: string; revision?: string } | null>(null),
    [busy, setBusy] = useState(false),
    [recheckAt, setRecheckAt] = useState<number | null>(null),
    // A past airing replaces live until the viewer chooses Back or Return to live.
    [archive, setArchive] = useState<TvCatchupProgramme | null>(null),
    // After Back from catch-up, live waits for an explicit Watch live.
    [liveHeld, setLiveHeld] = useState(false)
  useEffect(() => {
    if (app.profile?.ageLimit == null || !channel.data?.accessChangeAt) return
    const at = Date.parse(channel.data.accessChangeAt),
      delay = Math.max(0, at - Date.parse(channel.data.serverTime))
    const timer = setTimeout(
      () => {
        setRecheckAt(at)
        channel.refetch()
      },
      Math.min(delay, 2147483647),
    )
    return () => clearTimeout(timer)
  }, [
    app.profile?.ageLimit,
    channel.data?.accessChangeAt,
    channel.data?.serverTime,
    channel.refetch,
  ])
  const admin =
    app.profile?.isManager &&
    app.data?.accounts.find((a) => a.id === app.profile?.accountId)?.isAdmin
  if (channel.isPending) return <Loading message="Tuning in…" />
  if (channel.error)
    return (
      <div className="page-content">
        <Link to="/tv" className="back-link">
          <ArrowLeft size={16} />
          Back to live TV
        </Link>
        <ErrorState error={channel.error} retry={() => channel.refetch()} />
      </div>
    )
  const c = channel.data
  const checking = recheckAt != null && Date.parse(c.serverTime) < recheckAt
  const classify = async () => {
    setBusy(true)
    try {
      const value = rating?.value ?? String(c.ageRating ?? '')
      await app.request(`tv/channel/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          ageRating: value === '' ? null : Number(value),
          classificationRevision: rating ? rating.revision : c.classificationRevision,
        }),
      })
      setRating(null)
      await channel.refetch()
      await app.refresh()
      app.notify('Channel classification updated.')
    } catch (e) {
      app.notify((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="page-content tv-live-page">
      <Link to="/tv" className="back-link">
        <ArrowLeft size={16} />
        Back to live TV
      </Link>
      <div className="tv-live-heading">
        <div>
          <span className="eyebrow">{c.sample ? 'DEMO CHANNEL' : 'LIVE TV'}</span>
          <h1>{c.name}</h1>
          <p>
            {c.group} · Channel {c.number}
          </p>
        </div>
        <ChannelFavorite channel={c} />
        <RecordChannel channelId={c.id} name={c.name} />
      </div>
      {c.sample && (
        <p className="tv-source-note">
          This channel loops an official trailer. Its guide is a demonstration.
        </p>
      )}
      {archive ? (
        <CatchupPlayer
          key={`${app.profile?.id}:${archive.id}`}
          channel={c}
          programme={archive}
          onBack={() => {
            setArchive(null)
            setLiveHeld(true)
          }}
          onLive={() => {
            setArchive(null)
            setLiveHeld(false)
          }}
        />
      ) : liveHeld && c.available ? (
        <div className="tv-live-held">
          <button className="button primary" onClick={() => setLiveHeld(false)}>
            <Play size={16} aria-hidden /> Watch live
          </button>
        </div>
      ) : (
        c.available && <TvVideo channel={c} suspended={checking || !c.playbackAllowed} />
      )}
      {archive ? null : checking ? (
        <Loading message="Checking the current programme…" />
      ) : c.available && !c.playbackAllowed ? (
        <Empty
          title="This programme is unavailable for this profile."
          description="Restricted profiles need current guide times and an allowed programme classification."
        />
      ) : !c.available ? (
        <Empty
          title="This channel is not ready to play."
          description="The source is unavailable or its stream host needs to be allowed in the server configuration."
        />
      ) : null}
      <div className="tv-now-next">
        <Programme programme={c.now} label="On now" />
        <Programme programme={c.next} label="Up next" />
      </div>
      {c.now?.description && <p className="tv-programme-description">{c.now.description}</p>}
      <section className="tv-schedule">
        <h2>Later on {c.name}</h2>
        {c.programmes
          .filter((p) => Date.parse(p.start) > Date.now())
          .map((p) => (
            <article key={p.id}>
              <time dateTime={p.start}>
                {programmeTime(p.start)}
                {p.end ? `–${programmeTime(p.end)}` : ''}
              </time>
              <div>
                <h3>{p.title}</h3>
                <GuideEpisode programme={p} />
                <p>{p.description}</p>
              </div>
              <RecordChannel channelId={c.id} name={c.name} programme={p} />
              <RecordAllAirings channelId={c.id} channelName={c.name} programme={p} />
            </article>
          ))}
      </section>
      <CatchupSection
        key={app.profile?.id}
        channel={c}
        playing={archive?.id ?? null}
        onPlay={(p) => {
          setArchive(p)
          window.scrollTo?.({ top: 0 })
        }}
      />
      {admin && (
        <div className="classification-form">
          <Link to="/tv-settings" className="text-button">
            Match guide and rating labels
          </Link>
          <label>
            Channel age classification
            <select
              value={rating?.value ?? String(c.ageRating ?? '')}
              onChange={(e) =>
                setRating({ value: e.target.value, revision: c.classificationRevision })
              }
              disabled={busy}
            >
              <option value="">Unclassified</option>
              {[0, 6, 8, 10, 12, 14, 16, 18].map((age) => (
                <option key={age} value={age}>
                  {age}+
                </option>
              ))}
            </select>
          </label>
          <button className="button secondary compact" onClick={classify} disabled={busy}>
            Save classification
          </button>
          <p>
            This is the channel’s minimum age and the fallback when no programme rating is supplied.
            Unknown channels stay hidden from restricted profiles.
          </p>
        </div>
      )}
    </div>
  )
}
