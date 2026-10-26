import { useEffect, useState, type FormEvent } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import {
  ArrowLeft,
  ArrowRight,
  Bookmark,
  Check,
  CheckCircle2,
  ChevronRight,
  CircleHelp,
  FolderOpen,
  Globe,
  HardDrive,
  Heart,
  Layers,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Users,
} from 'lucide-react'
import { useApp, useData, api } from '../lib/client'
import type { Bootstrap, Feed, LibraryStatus, Title } from '../lib/types'
import { Shell } from './shell'
import { Artwork, Availability, Meta, Shelf, TitleActions, TitleCard } from './media'
import { Empty, ErrorState, Loading, Modal, timeLabel } from './ui'
import { CreateProfile, ProtectProfile } from './auth'
import { ProviderDiscovery, MetadataCredit, SeasonLoader, MetadataManager } from './discovery'
import { AcquisitionPanel } from './acquisition'
import { ReportProblem } from './activity'
import { EpisodeWatched, PersonalMediaActions } from './personal-media'
import { RecordingsHome } from './recordings'

export function HomePage() {
  return (
    <Shell cinematic>
      <HomeContent />
    </Shell>
  )
}
function HomeContent() {
  const app = useApp(),
    feed = useData<Feed>('feed')
  if (feed.isPending) return <Loading />
  if (feed.error) return <ErrorState error={feed.error} retry={() => feed.refetch()} />
  const featured = feed.data.featured
  const ready = feed.data.ready.filter(
    (t) => ![...feed.data.continuing, ...feed.data.nextUp].some((c) => c.id === t.id),
  )
  if (!featured)
    return (
      <div className="page-content">
        <RecordingsHome />
        <Empty
          title="Let’s make this place yours."
          description="Your library is waiting for its first story."
        >
          <Link to="/library" className="button primary">
            <FolderOpen size={18} />
            Set up your library
          </Link>
        </Empty>
      </div>
    )
  return (
    <>
      <section className="hero">
        <div className="hero-art">
          <Artwork title={featured} backdrop eager />
        </div>
        <div className="hero-shade" />
        <div className="hero-content">
          <span className="eyebrow">
            <span className="eyebrow-line" />
            YOUR EVENING, SORTED
          </span>
          <Availability title={featured} />
          <h1 className={featured.id === 'sintel' ? 'sintel-title' : ''}>{featured.name}</h1>
          <Meta title={featured} />
          <p className="hero-description">{featured.overview}</p>
          <TitleActions title={featured} />
          {featured.sample && (
            <p className="hero-footnote">
              Discover open cinema · Demo playback uses official trailers
            </p>
          )}
        </div>
        <span className="hero-side-note">FIND YOUR NEXT GOOD WATCH</span>
      </section>
      <div className="home-shelves">
        {feed.data.continuing.length > 0 && (
          <Shelf title="Pick up where you left off" subtitle="The good part is still ahead.">
            {feed.data.continuing.map((t) => (
              <TitleCard key={t.id} title={t} landscape />
            ))}
          </Shelf>
        )}
        {feed.data.nextUp.length > 0 && (
          <Shelf
            title="The next episode is waiting."
            subtitle="Carry on with the series you’ve started."
          >
            {feed.data.nextUp.map((t) => (
              <TitleCard key={t.id} title={t} landscape />
            ))}
          </Shelf>
        )}
        <RecordingsHome />
        {ready.length > 0 && (
          <Shelf
            title="You asked. It’s here."
            subtitle="Your requests, ready for a good night in."
            link="requests"
          >
            {ready.map((t) => (
              <TitleCard key={t.id} title={t} landscape />
            ))}
          </Shelf>
        )}
        <Shelf
          title={`A little more ${app.profile?.name}`}
          subtitle="Picked from the stories you watch, save and ask for."
          link="discover"
        >
          {feed.data.recommended.map((t) => (
            <TitleCard key={t.id} title={t} />
          ))}
        </Shelf>
        {feed.data.family.length > 0 && (
          <Shelf
            title="Better together"
            subtitle="A few favourites for a family night."
            link="discover"
          >
            {feed.data.family.map((t) => (
              <TitleCard key={t.id} title={t} />
            ))}
          </Shelf>
        )}
        {!feed.data.continuing.length && !feed.data.ready.length && feed.data.recent.length > 0 && (
          <Shelf title="Ready when you are" subtitle="Already in your library. Just press play.">
            {feed.data.recent.map((t) => (
              <TitleCard key={t.id} title={t} landscape />
            ))}
          </Shelf>
        )}
      </div>
    </>
  )
}

export function DiscoverPage({ initialQuery = '' }: { initialQuery?: string }) {
  return (
    <Shell>
      <BrowseContent initialQuery={initialQuery} />
    </Shell>
  )
}
export function LibraryBrowsePage() {
  return (
    <Shell>
      <BrowseContent initialQuery="" libraryOnly />
    </Shell>
  )
}
function BrowseContent({
  initialQuery,
  libraryOnly = false,
}: {
  initialQuery: string
  libraryOnly?: boolean
}) {
  const [q, setQ] = useState(initialQuery),
    [debounced, setDebounced] = useState(initialQuery),
    [kind, setKind] = useState('all'),
    [available, setAvailable] = useState(false),
    [genre, setGenre] = useState(''),
    [favorite, setFavorite] = useState(false),
    [watched, setWatched] = useState('all'),
    [sort, setSort] = useState('newest'),
    [year, setYear] = useState('')
  const facets = useData<{ genres: string[]; years: number[] }>(
    'catalogue-facets',
    'catalogue/facets',
  )
  useEffect(() => {
    setQ(initialQuery)
    setDebounced(initialQuery)
  }, [initialQuery])
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(q), 200)
    return () => clearTimeout(timer)
  }, [q])
  const params = new URLSearchParams({
    q: debounced,
    kind,
    available: String(available),
    genre,
    favorite: String(favorite),
    watched,
    sort,
    year,
    library: String(libraryOnly),
  })
  const titles = useData<Title[]>('catalogue', `catalogue?${params}`)
  return (
    <div className="page-content">
      <div className="page-heading">
        <span className="eyebrow">
          {libraryOnly ? 'YOUR STORIES, TOGETHER' : 'FOLLOW YOUR CURIOSITY'}
        </span>
        <h1>{libraryOnly ? 'A library for your kind of evening.' : 'Find your next favourite.'}</h1>
        <p>
          {libraryOnly
            ? 'Films and series from your library, with your own favourites and viewing progress.'
            : 'Already here or still on your wish list. It all starts with a story.'}
        </p>
        {libraryOnly && (
          <div className="library-shortcuts">
            <Link to="/discover" className="text-button">
              Discover and request
              <ArrowRight size={16} />
            </Link>
            <Link to="/list" className="text-button">
              My watchlist
              <Bookmark size={16} />
            </Link>
          </div>
        )}
      </div>
      <div className="catalogue-tools">
        <label className="search-field">
          <Search size={20} />
          <input
            aria-label="Search films and shows"
            placeholder="Search films and shows…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          {q && (
            <button className="inline-button" onClick={() => setQ('')} aria-label="Clear search">
              Clear
            </button>
          )}
        </label>
        <div className="filter-controls">
          <div className="segmented" aria-label="Content type">
            {[
              ['all', 'All stories'],
              ['movie', 'Films'],
              ['series', 'Series'],
            ].map(([value, label]) => (
              <button
                key={value}
                className={kind === value ? 'selected' : ''}
                aria-pressed={kind === value}
                onClick={() => setKind(value)}
              >
                {label}
              </button>
            ))}
          </div>
          <label className="genre-select">
            <SlidersHorizontal size={15} />
            <select aria-label="Genre" value={genre} onChange={(e) => setGenre(e.target.value)}>
              <option value="">All genres</option>
              {(facets.data?.genres ?? []).map((g) => (
                <option key={g}>{g}</option>
              ))}
            </select>
          </label>
          <button
            className={`filter-pill ${available ? 'selected' : ''}`}
            aria-pressed={available}
            onClick={() => setAvailable(!available)}
          >
            <span className="status-dot" />
            Ready to watch{available && <Check size={14} />}
          </button>
          <button
            className={`filter-pill ${favorite ? 'selected' : ''}`}
            aria-pressed={favorite}
            onClick={() => setFavorite(!favorite)}
          >
            <Heart size={14} />
            Favourites
          </button>
          <select
            aria-label="Viewing status"
            value={watched}
            onChange={(e) => setWatched(e.target.value)}
          >
            <option value="all">All viewing states</option>
            <option value="unwatched">Unwatched</option>
            <option value="progress">In progress</option>
            <option value="watched">Watched</option>
          </select>
          <select aria-label="Release year" value={year} onChange={(e) => setYear(e.target.value)}>
            <option value="">All years</option>
            {facets.data?.years.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
          <select aria-label="Sort library" value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="newest">Newest first</option>
            <option value="oldest">Oldest first</option>
            <option value="name">Title A–Z</option>
          </select>
        </div>
      </div>
      {titles.isPending ? (
        <Loading />
      ) : titles.error ? (
        <ErrorState error={titles.error} />
      ) : titles.data.length ? (
        <>
          <div className="results-heading">
            <span>
              {titles.data.length} {titles.data.length === 1 ? 'story' : 'stories'} to explore
            </span>
            <span>{available ? 'In your library' : 'Watch or request, all in one place'}</span>
          </div>
          <div className="media-grid">
            {titles.data.map((t) => (
              <TitleCard key={t.id} title={t} />
            ))}
          </div>
        </>
      ) : (
        <Empty
          title="A new plot twist."
          description="No stories match those filters. Try another title or a different genre."
        />
      )}
      {!libraryOnly && !available && !favorite && watched === 'all' && !genre && !year && (
        <ProviderDiscovery key={`${debounced}:${kind}`} q={debounced} kind={kind} />
      )}
    </div>
  )
}

export function ListPage() {
  return (
    <Shell>
      <ListContent />
    </Shell>
  )
}
function ListContent() {
  const titles = useData<Title[]>('list')
  return (
    <div className="page-content">
      <div className="page-heading">
        <span className="eyebrow">FOR ANOTHER GOOD EVENING</span>
        <h1>A little list of possibilities.</h1>
        <p>Stories you’ve saved, waiting for the right moment.</p>
      </div>
      {titles.isPending ? (
        <Loading />
      ) : titles.error ? (
        <ErrorState error={titles.error} />
      ) : titles.data.length ? (
        <div className="media-grid">
          {titles.data.map((t) => (
            <TitleCard key={t.id} title={t} />
          ))}
        </div>
      ) : (
        <Empty
          title="Keep a good story close."
          description="Add films and shows to your list from any title page."
        >
          <Link to="/discover" className="button primary">
            Find something to save
            <Bookmark size={17} />
          </Link>
        </Empty>
      )}
    </div>
  )
}

export function TitlePage({ id }: { id: string }) {
  const app = useApp()
  return (
    <Shell cinematic>
      <TitleContent key={`${app.profile?.id}:${id}`} id={id} />
    </Shell>
  )
}
function TitleContent({ id }: { id: string }) {
  const app = useApp(),
    title = useData<Title>('title', `titles/${id}`),
    [rating, setRating] = useState<string | null>(null),
    [busy, setBusy] = useState(false),
    [season, setSeason] = useState<number | null>(null)
  if (title.isPending) return <Loading />
  if (title.error) return <ErrorState error={title.error} />
  const t = title.data,
    selectedSeason =
      season ??
      t.playSeason ??
      t.seasons.find((s) => s.number > 0)?.number ??
      t.seasons[0]?.number ??
      1,
    isAdmin =
      app.profile?.isManager &&
      app.data?.accounts.find((a) => a.id === app.profile?.accountId)?.isAdmin
  const classify = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    const value = rating ?? String(t.ageRating ?? '')
    try {
      await app.request(`titles/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ ageRating: value === '' ? null : Number(value) }),
      })
      await app.refresh()
      app.notify('Content age limit updated.')
    } catch (e) {
      app.notify((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <section className="detail-hero">
        <div className="detail-backdrop">
          <Artwork title={t} backdrop eager />
        </div>
        <div className="detail-shade" />
        <div className="detail-content">
          <Link to="/discover" className="back-link">
            <ArrowLeft size={16} />
            Back to discover
          </Link>
          <Availability title={t} />
          <h1>{t.name}</h1>
          <Meta title={t} />
          <p className="detail-overview">{t.overview}</p>
          <TitleActions title={t} detail />
          <PersonalMediaActions title={t} />
          <ReportProblem key={`${app.profile?.id}:${t.id}`} title={t} />
          {t.sample && (
            <p className="hero-footnote">
              Preview catalogue · Playable samples are official trailers, with sample captions.
            </p>
          )}
        </div>
        <div className="detail-poster">
          <Artwork title={t} />
        </div>
      </section>
      <div className="detail-body">
        {t.kind === 'series' && (
          <section id="episodes" className="episodes-section">
            <div className="section-heading">
              <div>
                <h2>Settle in for the next one.</h2>
                <p>
                  {t.seasons.reduce((n, s) => n + s.episodeCount, 0)} episodes across{' '}
                  {t.seasons.length} {t.seasons.length === 1 ? 'season' : 'seasons'}
                </p>
              </div>
              <select
                aria-label="Season"
                value={selectedSeason}
                onChange={(e) => setSeason(Number(e.target.value))}
              >
                {t.seasons.map((s) => (
                  <option key={s.number} value={s.number}>
                    {s.name} ({s.episodeCount})
                  </option>
                ))}
              </select>
            </div>
            <SeasonLoader key={`${t.id}:${selectedSeason}`} title={t} number={selectedSeason} />
            {t.episodes
              .filter((e) => e.season === selectedSeason)
              .map((ep) => (
                <div className="episode-row" key={ep.id}>
                  <span className="episode-number">{String(ep.number).padStart(2, '0')}</span>
                  <div>
                    <h3>{ep.name}</h3>
                    <span>
                      {ep.duration ? timeLabel(ep.duration) : 'Not available yet'}
                      {ep.completed ? ' · Watched' : ep.position > 0 ? ' · In progress' : ''}
                    </span>
                  </div>
                  {ep.fileId ? (
                    <Link
                      to="/watch/$id"
                      params={{ id: t.id }}
                      search={{ episode: ep.id }}
                      className="icon-button"
                      aria-label={`Play ${ep.name}`}
                    >
                      <Play size={21} />
                    </Link>
                  ) : (
                    <span className="muted">Unavailable</span>
                  )}
                  <EpisodeWatched titleId={t.id} episode={ep} />
                </div>
              ))}
          </section>
        )}
        <section className="title-information">
          <div>
            <h2>The details</h2>
            <dl>
              <div>
                <dt>Genres</dt>
                <dd>{t.genres.join(', ') || 'Not classified'}</dd>
              </div>
              <div>
                <dt>Availability</dt>
                <dd>{t.available ? 'In your library' : 'Request to add to your library'}</dd>
              </div>
              <div>
                <dt>Subtitles</dt>
                <dd>
                  {t.subtitles
                    .map((s) => (s.language === 'pt-PT' ? 'Português (Portugal)' : s.label))
                    .join(' · ') || 'No supported sidecar subtitles available'}
                </dd>
              </div>
              <div>
                <dt>Playback</dt>
                <dd>Adaptive Auto and Original · personal quality and track preferences</dd>
              </div>
            </dl>
          </div>
          <div className="detail-note">
            <ShieldCheck size={23} />
            <h3>Your space stays yours.</h3>
            <p>
              Watch progress, requests and recommendations are saved to {app.profile?.name}’s
              profile.
            </p>
            {!t.available && (
              <p>
                {app.data?.acquisition
                  ? 'Approved requests follow the configured acquisition policy. Tracking shows progress and any review still needed.'
                  : 'Requesting records your interest. Acquisition services are not connected in this preview.'}
              </p>
            )}
          </div>
        </section>
        {t.metadata && (
          <section className="metadata-details">
            {t.metadata.tagline && <p className="metadata-tagline">{t.metadata.tagline}</p>}
            <h2>Cast and production</h2>
            {t.metadata.directors.length > 0 && (
              <p>Directed by {t.metadata.directors.join(', ')}</p>
            )}
            <p>
              {t.metadata.originalName} · Original language:{' '}
              {t.metadata.originalLanguage.toUpperCase()} · {t.metadata.status}
            </p>
            <p>
              {t.metadata.certification
                ? `${t.metadata.certificationCountry} certification: ${t.metadata.certification}`
                : `No ${t.metadata.certificationCountry} certification available. An administrator can classify this title.`}
            </p>
            <div className="cast-grid">
              {t.metadata.cast.map((person, i) => (
                <div key={`${person.name}:${i}`}>
                  <strong>{person.name}</strong>
                  <span>{person.character}</span>
                </div>
              ))}
            </div>
            {t.metadata.trailer && (
              <a
                className="button secondary compact"
                href={t.metadata.trailer}
                target="_blank"
                rel="noreferrer"
              >
                Watch official trailer
              </a>
            )}
            <MetadataCredit />
          </section>
        )}
        {isAdmin && <AcquisitionPanel key={`acquisition:${t.id}`} title={t} />}
        {isAdmin && <MetadataManager key={t.id} title={t} />}
        {isAdmin && (
          <form onSubmit={classify} className="classification-form">
            <label>
              Content age classification
              <select
                value={rating ?? String(t.ageRating ?? '')}
                onChange={(e) => setRating(e.target.value)}
              >
                <option value="">Unclassified</option>
                {[0, 6, 8, 10, 12, 14, 16, 18].map((a) => (
                  <option key={a} value={a}>
                    {a}+
                  </option>
                ))}
              </select>
            </label>
            <button className="button secondary compact" disabled={busy}>
              Save classification
            </button>
            <p>
              Unclassified titles stay hidden from age-restricted profiles. Preview ratings are
              illustrative.
            </p>
          </form>
        )}
      </div>
    </>
  )
}

export function LibraryPage() {
  return (
    <Shell>
      <LibraryContent />
    </Shell>
  )
}
function LibraryContent() {
  const app = useApp(),
    navigate = useNavigate(),
    status = useData<LibraryStatus>('library-status', 'library/status'),
    preferences = useData<{ subtitleLanguage: string; audioLanguage: string }>('preferences')
  const [busy, setBusy] = useState(false),
    [create, setCreate] = useState(false),
    [protect, setProtect] = useState(false)
  const account = app.data?.accounts.find((a) => a.id === app.profile?.accountId),
    admin = account?.isAdmin && app.profile?.isManager
  const scan = async () => {
    setBusy(true)
    try {
      const result = await app.request<{ files: number; titles: number }>('library/scan', {
        method: 'POST',
        body: '{}',
      })
      await app.refresh()
      app.notify(`Scan complete. Found ${result.files} files across ${result.titles} titles.`)
    } catch (e) {
      app.notify((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const updateSubtitle = async (value: string) => {
    try {
      await app.request('preferences', {
        method: 'POST',
        body: JSON.stringify({ audioLanguage: 'original', subtitleLanguage: value }),
      })
      await app.refresh()
      app.notify('Subtitle preference saved to your profile.')
    } catch (e) {
      app.notify((e as Error).message)
    }
  }
  const logout = async () => {
    if (!account) return
    try {
      const next = await api<Bootstrap>('auth/logout', {
        method: 'POST',
        body: JSON.stringify({ accountId: account.id }),
      })
      app.accept(next)
      await navigate({ to: '/profiles' })
    } catch (e) {
      app.notify((e as Error).message)
    }
  }
  return (
    <div className="page-content settings-page">
      <div className="page-heading">
        <span className="eyebrow">BEHIND A GOOD NIGHT IN</span>
        <h1>Your library, your way.</h1>
        <p>A few simple settings. More time for the stories.</p>
      </div>
      <section className="settings-section">
        <div className="settings-section-title">
          <Users size={21} />
          <h2>Your household</h2>
        </div>
        <div className="settings-card">
          <div className="setting-row">
            <div>
              <h3>{account?.name}</h3>
              <p>
                Watching as {app.profile?.name} ·{' '}
                {app.profile?.ageLimit != null
                  ? `Content up to age ${app.profile.ageLimit}`
                  : 'Household content permissions'}
              </p>
            </div>
            <button className="button secondary compact" onClick={() => setCreate(true)}>
              <Plus size={15} />
              Add profile
            </button>
          </div>
          <div className="setting-row">
            <div>
              <h3>People on this device</h3>
              <p>
                {app.data?.profiles.length} profiles across {app.data?.accounts.length} households
              </p>
            </div>
            <Link to="/profiles" className="text-button">
              Manage access
              <ChevronRight size={17} />
            </Link>
          </div>
          {app.profile?.isManager && account?.id !== 'demo-household' && (
            <div className="setting-row">
              <div>
                <h3>Household access</h3>
                <p>Manage profiles, passwords and signed-in devices.</p>
              </div>
              <Link to="/household" className="text-button">
                Manage household
                <ChevronRight size={17} />
              </Link>
            </div>
          )}
          <div className="setting-row">
            <div>
              <h3>Profile protection</h3>
              <p>
                {app.profile?.locked
                  ? 'A PIN protects this profile when selecting who’s watching.'
                  : 'Add a PIN to protect adult profiles on shared screens.'}
              </p>
            </div>
            <button className="button secondary compact" onClick={() => setProtect(true)}>
              Set profile PIN
            </button>
          </div>
          <div className="setting-row">
            <div>
              <h3>Subtitle preference</h3>
              <p>
                Saved for this profile. Portugal Portuguese is kept separate from other variants.
              </p>
            </div>
            <select
              aria-label="Preferred subtitle language"
              value={preferences.data?.subtitleLanguage ?? 'en'}
              onChange={(e) => updateSubtitle(e.target.value)}
            >
              <option value="en">English</option>
              <option value="pt-PT">Português (Portugal)</option>
              <option value="off">Off</option>
            </select>
          </div>
        </div>
      </section>
      {admin && (
        <section className="settings-section">
          <div className="settings-section-title">
            <ShieldCheck size={21} />
            <h2>Request management</h2>
          </div>
          <div className="settings-card">
            <div className="setting-row">
              <div>
                <h3>Requests and approval policies</h3>
                <p>
                  Review requests from all households, approve or decline with a reason, and manage
                  automatic approval.
                </p>
              </div>
              <Link to="/manage-requests" className="button secondary compact">
                Manage requests
                <ChevronRight size={16} />
              </Link>
            </div>
          </div>
        </section>
      )}
      <section className="settings-section">
        <div className="settings-section-title">
          <FolderOpen size={21} />
          <h2>Media library</h2>
        </div>
        <div className="settings-card">
          <div className="setting-row">
            <div>
              <h3>
                {status.data?.files ?? '—'} playback sources · {status.data?.titles ?? '—'}{' '}
                catalogue titles
              </h3>
              <p>
                {status.data?.mediaRootConfigured
                  ? 'Your media folder is configured. Scanning only reads files.'
                  : 'No media folder connected. The demo uses official Blender trailers.'}
              </p>
            </div>
            {admin && (
              <button
                className="button secondary compact"
                disabled={busy || !status.data?.mediaRootConfigured}
                onClick={scan}
              >
                <RefreshCw size={15} className={busy ? 'spin' : ''} />
                {busy ? 'Scanning…' : 'Scan library'}
              </button>
            )}
          </div>
          <div className="setting-row">
            <div>
              <h3>Independent catalogue</h3>
              <p>Files can come and go. Titles, requests and viewing history stay.</p>
            </div>
            <span className="setting-badge">
              <CheckCircle2 size={14} />
              Native to Lantern
            </span>
          </div>
          {admin && !status.data?.mediaRootConfigured && (
            <p className="settings-note">
              To try your own files, set <code>LANTERN_MEDIA_ROOT</code> in the project’s
              environment and restart Lantern. No production library is connected automatically.
            </p>
          )}
        </div>
      </section>
      <section className="settings-section">
        <div className="settings-section-title">
          <Layers size={21} />
          <h2>Connected services</h2>
        </div>
        <div className="settings-card">
          <div className="setting-row">
            <div>
              <h3>Account migration</h3>
              <p>
                {app.data?.jellyfinMigration
                  ? 'Existing Jellyfin accounts migrate at first sign-in. Lantern then owns their credentials.'
                  : 'Lantern accounts are native. Jellyfin first-login migration is available when configured.'}
              </p>
            </div>
            <span className="setting-badge neutral">
              {app.data?.jellyfinMigration ? 'Configured' : 'Optional'}
            </span>
          </div>
          <div className="setting-row">
            <div>
              <h3>Acquisition</h3>
              <p>
                {app.data?.acquisition
                  ? 'Requests are native to Lantern. Administrators can review policy-compliant Prowlarr releases and track them through qBittorrent.'
                  : 'Requests are saved locally. No download or acquisition service receives them yet.'}
              </p>
            </div>
            <span className="setting-badge neutral">Not connected</span>
          </div>
          <div className="setting-row">
            <div>
              <h3>Playback</h3>
              <p>Direct file streaming with resume, external subtitles and episode transitions.</p>
            </div>
            <span className="setting-badge neutral">Original quality</span>
          </div>
        </div>
      </section>
      <div className="settings-end">
        <span>
          <ShieldCheck size={17} />
          No automated removal is enabled.
        </span>
        <button className="subtle-button" onClick={logout}>
          Sign out of {account?.name}
        </button>
      </div>
      {create && <CreateProfile onClose={() => setCreate(false)} />}
      {protect && <ProtectProfile onClose={() => setProtect(false)} />}
    </div>
  )
}
