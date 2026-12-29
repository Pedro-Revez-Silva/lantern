import { useState, type FormEvent } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import {
  Bookmark,
  CheckCircle2,
  ChevronRight,
  Clock3,
  CircleHelp,
  FolderOpen,
  Globe,
  HardDrive,
  Heart,
  Layers,
  Plus,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Users,
} from 'lucide-react'
import { useApp, useData, api } from '../lib/client'
import type { Bootstrap, Feed, LibraryStatus, Title, TitlePresentation } from '../lib/types'
import { Shell } from './shell'
import { BrowseContent, TitleBackLink, useRestorePlace, useTitleOrigin } from './library-browse'
import { Artwork, Availability, Meta, Shelf, TitleActions, TitleCard } from './media'
import { Empty, ErrorState, Loading, Modal } from './ui'
import { CreateProfile, ProtectProfile } from './auth'
import { MetadataManager } from './discovery'
import {
  DetailsPanel,
  EpisodesPanel,
  runtimeLabel,
  SuggestedPanel,
  TitleTabs,
  usePresentation,
  type TitleTab,
} from './title-details'
import { AcquisitionPanel } from './acquisition'
import { AcquisitionUpgrades } from './acquisition-upgrades'
import { SeriesMatchingPanel } from './series-matching'
import { TitleQuickActions } from './personal-media'
import { RecordingsHome } from './recordings'
import { PairTv } from './pair-tv'
import { AndroidDownloadSection } from './android-download'
import { AppleDownloadSection } from './apple-download'
import { JellyfinQuickConnect } from './jellyfin-quick-connect'
import { ServerStatus } from './server-status'
import { CollectionsPanel } from './collections'
import { PlaylistsPanel } from './playlists'
import { MediaVersionLabels } from './media-versions'
import { SubtitleOwnerSection } from './subtitle-owner'
import { FileBindingCorrection } from './file-bindings'
import { CombinedEpisodes } from './combined-episodes'
import { MediaProtectionSection, transientProtectionError } from './media-keep'
import { EpisodeRecordingRules } from './dvr-episode-identity'
import { HistoryImportSection } from './history-import'
import { NotificationDeliverySection } from './notification-delivery'
import { LibrarySources } from './library-sources'
import { MetadataSourcesSection } from './metadata-sources'
import { JellyfinMigrationSection } from './jellyfin-migration'
import { SeerrMigrationSection } from './seerr-migration'
import { ArrSetupSection } from './arr-setup'
import { JellyfinOrganisationSection } from './jellyfin-organisation'
import type { LibraryScanResult } from '../lib/library-sources'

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
  useRestorePlace('home', !!feed.data)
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
  const resume = featured.playbackAction === 'resume' && featured.duration > 0
  return (
    <>
      <section className="spotlight" aria-labelledby="spotlight-title">
        <div className="spotlight-art">
          <Artwork title={featured} backdrop eager />
        </div>
        <div className="spotlight-content">
          <Availability title={featured} />
          <h1 id="spotlight-title">{featured.name}</h1>
          <Meta title={featured} />
          {featured.overview && <p className="spotlight-overview">{featured.overview}</p>}
          <TitleActions title={featured} origin="home" />
          {resume && (
            <div className="spotlight-progress" aria-hidden="true">
              <span
                style={{ width: `${Math.min(1, featured.position / featured.duration) * 100}%` }}
              />
            </div>
          )}
          {featured.sample && (
            <p className="hero-footnote">
              Preview catalogue · Demo playback uses official trailers
            </p>
          )}
        </div>
      </section>
      <div className="home-shelves">
        {feed.data.continuing.length > 0 && (
          <Shelf title="Continue watching">
            {feed.data.continuing.map((t) => (
              <TitleCard key={t.id} title={t} landscape origin="home" />
            ))}
          </Shelf>
        )}
        {feed.data.nextUp.length > 0 && (
          <Shelf title="Next episodes">
            {feed.data.nextUp.map((t) => (
              <TitleCard key={t.id} title={t} landscape origin="home" />
            ))}
          </Shelf>
        )}
        <RecordingsHome />
        {ready.length > 0 && (
          <Shelf title="Ready from your requests" link="requests">
            {ready.map((t) => (
              <TitleCard key={t.id} title={t} landscape origin="home" />
            ))}
          </Shelf>
        )}
        {feed.data.watchLater?.length ? (
          <Shelf title="Watch later" subtitle="Saved to come back to" link="list">
            {feed.data.watchLater.map((t) => (
              <TitleCard key={t.id} title={t} origin="home" />
            ))}
          </Shelf>
        ) : null}
        <Shelf title={`Picked for ${app.profile?.name}`} link="discover">
          {feed.data.recommended.map((t) => (
            <TitleCard key={t.id} title={t} origin="home" />
          ))}
        </Shelf>
        {feed.data.family.length > 0 && (
          <Shelf title="For the family" link="discover">
            {feed.data.family.map((t) => (
              <TitleCard key={t.id} title={t} origin="home" />
            ))}
          </Shelf>
        )}
        {!feed.data.continuing.length && !feed.data.ready.length && feed.data.recent.length > 0 && (
          <Shelf title="Recently added" link="browse">
            {feed.data.recent.map((t) => (
              <TitleCard key={t.id} title={t} landscape origin="home" />
            ))}
          </Shelf>
        )}
      </div>
    </>
  )
}

export function DiscoverPage() {
  return (
    <Shell>
      <BrowseContent />
    </Shell>
  )
}
export function LibraryBrowsePage() {
  return (
    <Shell>
      <BrowseContent libraryOnly />
    </Shell>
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
  useRestorePlace('list', !!titles.data)
  return (
    <div className="page-content">
      <div className="page-heading">
        <span className="eyebrow">FOR ANOTHER GOOD EVENING</span>
        <h1>Watch later</h1>
        <p>
          Titles you saved with the bookmark. They come first in your recommendations until you
          watch them.
        </p>
        <Link to="/browse" search={{ favorite: true }} className="text-button list-liked-link">
          <Heart size={16} aria-hidden="true" />
          Titles you liked
        </Link>
      </div>
      {titles.isPending ? (
        <Loading />
      ) : titles.error ? (
        <ErrorState error={titles.error} />
      ) : titles.data.length ? (
        <div className="media-grid">
          {titles.data.map((t) => (
            <TitleCard key={t.id} title={t} origin="list" />
          ))}
        </div>
      ) : (
        <Empty
          title="Keep a good story close."
          description="Use the bookmark on any title to save it for later."
        >
          <Link to="/discover" className="button primary">
            Find something to save
            <Bookmark size={17} />
          </Link>
        </Empty>
      )}
      <CollectionsPanel />
      <PlaylistsPanel />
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
    [season, setSeason] = useState<number | null>(null),
    [tab, setTab] = useState<TitleTab | null>(null),
    presentation = usePresentation(id),
    origin = useTitleOrigin()
  if (title.error && (!title.data || !transientProtectionError(title.error)))
    return (
      <div className="page-content title-unavailable">
        <TitleBackLink titleId={id} />
        <ErrorState error={title.error} />
      </div>
    )
  if (!title.data) return <Loading />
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
  const nativeTools = isAdmin && app.profile?.accountId !== 'demo-household'
  const features = app.data?.capabilities
  const presented = presentation.data?.state === 'ready' ? presentation.data : undefined
  const synopsis = isScanPlaceholder(t.overview) ? (presented?.facts?.overview ?? '') : t.overview
  const heroArt = { ...t, backdrop: t.backdrop || presented?.facts?.backdrop || '' }
  const tabs: TitleTab[] =
    t.kind === 'series' ? ['episodes', 'suggested', 'details'] : ['suggested', 'details']
  const suggestionsSettled =
    presentation.isError || (!!presentation.data && !presented?.related.length)
  const activeTab: TitleTab =
    tab ?? (t.kind === 'series' ? 'episodes' : suggestionsSettled ? 'details' : 'suggested')
  const recordingRules =
    t.kind === 'series' && !t.sample && app.profile?.accountId !== 'demo-household'
  return (
    <>
      <section
        className={`title-hero ${heroArt.backdrop || t.id === 'sintel' ? 'has-backdrop' : ''}`}
        aria-labelledby="title-heading"
      >
        <div className="title-backdrop" aria-hidden="true">
          <Artwork key={heroArt.backdrop} title={heroArt} backdrop eager />
        </div>
        <div className="title-hero-inner">
          <div className="title-main">
            {title.error ? (
              <p role="alert">Title details could not be refreshed. {title.error.message}</p>
            ) : null}
            <TitleBackLink titleId={t.id} />
            <TitleStatus title={t} />
            <h1 id="title-heading">{t.name}</h1>
            <HeroFacts title={t} presentation={presented} />
            {synopsis ? <p className="title-synopsis">{synopsis}</p> : null}
            <div className="title-action-bar">
              <TitleActions title={t} detail origin={origin} />
              <TitleQuickActions key={`${app.profile?.id}:${t.id}`} title={t} />
            </div>
            {t.sample && (
              <p className="hero-footnote">
                Preview catalogue · Playable samples are official trailers, with sample captions.
              </p>
            )}
          </div>
        </div>
      </section>
      <div className="detail-body title-body">
        <TitleTabs
          tabs={tabs}
          active={activeTab}
          onChange={setTab}
          panels={{
            episodes:
              t.kind === 'series' ? (
                <EpisodesPanel title={t} season={selectedSeason} onSeason={setSeason} />
              ) : null,
            suggested: (
              <SuggestedPanel
                title={t}
                presentation={presentation.data}
                failed={presentation.isError}
                origin={origin}
              />
            ),
            details: (
              <DetailsPanel
                title={t}
                synopsis={synopsis}
                presentation={presentation.data}
                failed={presentation.isError}
                availability={libraryLabel(t)}
              />
            ),
          }}
        />
        {(isAdmin || recordingRules) && (
          <details className="manage-title">
            <summary>
              <span>
                <strong>{isAdmin ? 'Manage title' : 'Recording rules'}</strong>
                <span>
                  {isAdmin
                    ? `${recordingRules ? 'Recording rules, files' : 'Files'}, versions, captions, metadata and classification`
                    : 'Record new airings of this series'}
                </span>
              </span>
            </summary>
            <div className="manage-title-body">
              {recordingRules ? (
                <EpisodeRecordingRules
                  key={`episode-rules:${app.profile?.id}:${t.id}`}
                  titleId={t.id}
                  titleName={t.name}
                />
              ) : null}
              {isAdmin && (
                <>
                  {nativeTools && <MediaVersionLabels titleId={t.id} sample={t.sample} />}
                  {nativeTools && (
                    <FileBindingCorrection key={`file-bindings:${t.id}`} titleId={t.id} />
                  )}
                  {nativeTools && !t.sample && (t.kind !== 'series' || t.playEpisodeId) ? (
                    <SubtitleOwnerSection
                      titleId={t.id}
                      episodeId={t.kind === 'series' ? t.playEpisodeId : null}
                    />
                  ) : null}
                  {nativeTools && t.kind === 'series' ? (
                    <CombinedEpisodes
                      key={`combined-episodes:${app.profile?.id}:${t.id}`}
                      title={t}
                    />
                  ) : null}
                  {features?.mediaProtection !== false && (
                    <MediaProtectionSection
                      key={`media-keep:${app.profile?.id}:${t.id}`}
                      title={t}
                      season={selectedSeason}
                    />
                  )}
                  {features?.acquisition !== false && nativeTools && !t.sample ? (
                    <AcquisitionUpgrades key={`acquisition-upgrades:${t.id}`} title={t} />
                  ) : null}
                  <AcquisitionPanel key={`acquisition:${t.id}`} title={t} />
                  {features?.acquisition === false &&
                  nativeTools &&
                  t.kind === 'series' &&
                  !t.sample ? (
                    <SeriesMatchingPanel key={t.id} title={t} />
                  ) : null}
                  <MetadataManager key={t.id} title={t} />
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
                      Unclassified titles stay hidden from age-restricted profiles. Preview ratings
                      are illustrative.
                    </p>
                  </form>
                </>
              )}
            </div>
          </details>
        )}
      </div>
    </>
  )
}

function HeroFacts({
  title,
  presentation,
}: {
  title: Title
  presentation: TitlePresentation | undefined
}) {
  const facts = presentation?.facts
  const seasons = title.seasons.filter((s) => s.number > 0).length
  const length =
    title.kind === 'series'
      ? seasons
        ? `${seasons} ${seasons === 1 ? 'season' : 'seasons'}`
        : ''
      : title.duration > 0
        ? runtimeLabel(title.duration / 60)
        : facts?.runtime
          ? runtimeLabel(facts.runtime)
          : ''
  const genres = (title.genres.length ? title.genres : (facts?.genres ?? [])).slice(0, 2)
  return (
    <div className="title-meta hero-facts">
      <span className="age-badge">
        {title.ageRating == null ? 'Unrated' : `${title.ageRating}+`}
      </span>
      {title.resolution && <span className="quality-badge">{title.resolution}</span>}
      <span className="hero-fact-line">
        {[title.year || null, length || null, genres.join(', ') || null]
          .filter(Boolean)
          .join(' • ')}
      </span>
    </div>
  )
}

const SCAN_PLACEHOLDER =
  'Discovered in your media library. Metadata and age classification can be added by the administrator.'

function isScanPlaceholder(text: string) {
  return text.trim() === SCAN_PLACEHOLDER
}

function libraryLabel(t: Title) {
  if (t.library === 'complete')
    return t.available ? 'In your library' : 'In your library, not playable right now'
  if (t.library === 'partial')
    return t.available ? 'Partly in your library' : 'Partly in your library, not playable right now'
  if (t.library === 'none')
    return t.requested ? 'Requested, not in your library yet' : 'Not in your library'
  return t.available ? 'In your library' : 'Request to add to your library'
}

function TitleStatus({ title }: { title: Title }) {
  if (!title.library) return <Availability title={title} />
  const inLibrary = title.library !== 'none'
  return (
    <span className={`availability title-status ${inLibrary && title.available ? 'ready' : ''}`}>
      {inLibrary ? <CheckCircle2 size={15} /> : <Clock3 size={15} />}
      {title.library === 'none' && title.requested
        ? title.requestAvailability === 'partial'
          ? 'Requested · some episodes are ready'
          : 'Requested · not in your library yet'
        : libraryLabel(title)}
    </span>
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
  const scan = async (library?: string) => {
    setBusy(true)
    try {
      const result = await app.request<LibraryScanResult>('library/scan', {
        method: 'POST',
        body: JSON.stringify(library ? { library } : {}),
      })
      app.notify(`Scan complete. Found ${result.files} files across ${result.titles} titles.`)
    } catch (e) {
      app.notify((e as Error).message)
    } finally {
      await app.refresh().catch(() => {})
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
      <AndroidDownloadSection />
      <AppleDownloadSection />
      <PairTv />
      <JellyfinQuickConnect />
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
      {app.data?.capabilities?.historyImport !== false &&
        app.profile?.accountId !== 'demo-household' && <HistoryImportSection />}
      {app.profile?.accountId !== 'demo-household' && <NotificationDeliverySection />}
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
                  ? 'Your media libraries are configured. Scanning only reads files.'
                  : 'No media folder connected. The demo uses official Blender trailers.'}
              </p>
            </div>
            {admin && (
              <button
                className="button secondary compact"
                disabled={busy || !status.data?.mediaRootConfigured}
                onClick={() => scan()}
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
          {admin && status.data && (
            <LibrarySources
              status={status.data}
              admin={true}
              busy={busy}
              onScan={(id) => {
                void scan(id)
              }}
            />
          )}
          {admin && !status.data?.mediaRootConfigured && (
            <p className="settings-note">
              Configure named libraries with <code>LANTERN_LIBRARIES</code> or a single folder with{' '}
              <code>LANTERN_MEDIA_ROOT</code> in the server environment. Restart Lantern after
              changing the configuration.
            </p>
          )}
        </div>
      </section>
      {/* Unrestricted native administrators only (docs/metadata-sources.md). */}
      <MetadataSourcesSection />
      {app.data?.capabilities?.jellyfinMigration !== false && <JellyfinMigrationSection />}
      {app.data?.capabilities?.jellyfinOrganisation !== false && <JellyfinOrganisationSection />}
      {app.data?.capabilities?.seerrMigration !== false && <SeerrMigrationSection />}
      {app.data?.capabilities?.acquisition !== false && <ArrSetupSection />}
      {admin && app.profile?.accountId !== 'demo-household' && <ServerStatus />}
      <section className="settings-section">
        <div className="settings-section-title">
          <Layers size={21} />
          <h2>Connected services</h2>
        </div>
        <div className="settings-card">
          {app.data?.capabilities?.jellyfinMigration !== false && (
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
          )}
          <div className="setting-row">
            <div>
              <h3>Acquisition</h3>
              <p>
                {app.data?.acquisition
                  ? 'Requests route to configured acquisition services: Radarr or Sonarr routes, or Prowlarr releases through a configured downloader with policy review where needed.'
                  : 'Requests are saved locally. No download or acquisition service receives them yet.'}
              </p>
            </div>
            <span className="setting-badge neutral">
              {app.data?.acquisition ? 'Connected' : 'Not connected'}
            </span>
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
