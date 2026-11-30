import type { RecommendationSignal } from '../lib/collections.ts'
import { readableMedia } from './media-paths.ts'
import { ensureLibrarySchema, libraryTitleIds, resolveLibraries } from './library-sources.ts'
import { acquisitionMissing } from './acquisition-config.ts'
import { nodeServerCapabilities } from '../lib/server-capabilities.ts'
import { recordViewing } from './history.ts'
import { metadataRecord } from './metadata-record.ts'
import { completeSeriesScope, selectSeriesEpisode } from '../lib/series.ts'
import {
  episodePlayables,
  ensureSegmentSchema,
  segmentManaged,
  wholeFileAllowed,
} from './episode-segments.ts'
import {
  effectiveUpgradedFile,
  preferUpgraded,
  promotionsFor,
  upgradeManagedItem,
  UPGRADE_PROGRESS_REFUSAL,
} from './acquisition-upgrade-defaults.ts'
import { partsManaged } from './episode-parts-store.ts'
import { fileVersionKey, isPlayable, type Playable } from '../lib/combined-episodes.ts'
import { attachGrant } from './sessions.ts'
import type {
  Account,
  Bootstrap,
  Episode,
  Feed,
  Profile,
  RequestAllowance,
  RequestContext,
  RequestItem,
  RequestStatus,
  Title,
  Season,
  CatalogueCard,
  CataloguePage,
  ManagedRequest,
  RequestHousehold,
  LibraryState,
} from '../lib/types.ts'
import { Store, type Row, checkPassword, digest, fail, hashPassword, id } from './store.ts'
import { claimPendingActivation } from './jellyfin-migration-users.ts'
import { legacySourceIdentity } from './legacy-sign-in.ts'
import { identityProviderBootstrap } from './identity-provider.ts'
import { quickConnectAvailable } from './jellyfin-compat/auth.ts'
import { migrationCaptions } from './jellyfin-migration-presentation.ts'
import {
  allowedLibraryIds,
  fileLibraryAllowed,
  libraryHidden,
  libraryScopeSql,
  playableLibraryAllowed,
  titleLibraryHidden,
  withLibraryScope,
} from './library-access.ts'
import {
  importHoldFor,
  recentRequestTitles,
  releaseImportHoldOnApproval,
} from './request-import-holds.ts'
import { exactIdentities, oneCardPerIdentity } from './title-identity.ts'
import { compareNames } from './name-order.ts'
import { arrRequestStage } from './arr-fence.ts'
import { compareCodeUnits } from './code-units.ts'

export function profileDto(row: Row): Profile {
  const ageLimit =
    row.account_age_limit == null
      ? row.age_limit
      : row.age_limit == null
        ? row.account_age_limit
        : Math.min(row.age_limit, row.account_age_limit)
  return {
    id: row.id,
    accountId: row.account_id,
    accountName: row.account_name,
    name: row.name,
    avatar: row.avatar,
    ageLimit,
    canRequest: Boolean(row.can_request && row.account_can_request),
    canRecord: Boolean(
      row.can_record && row.account_can_record && row.account_id !== 'demo-household',
    ),
    locked: Boolean(row.pin),
    isManager: Boolean(row.is_manager),
  }
}
export function profiles(store: Store, device: string) {
  return store
    .all(
      `SELECT p.*, a.name account_name, a.age_limit account_age_limit, a.can_request account_can_request,a.can_record account_can_record FROM profiles p
    JOIN accounts a ON a.id=p.account_id JOIN account_sessions da ON da.account_id=a.id JOIN devices d ON d.token=da.device_token WHERE da.device_token=? AND (?=1 OR a.id<>'demo-household') AND a.disabled=0 AND p.disabled=0 AND da.expires_at>? AND d.expires_at>? ORDER BY a.created_at,p.rowid`,
      device,
      store.options.demo ? 1 : 0,
      Date.now(),
      Date.now(),
    )
    .map((row) => withLibraryScope(store, profileDto(row)))
}
export function active(store: Store, device: string | null): Profile {
  if (!device) return fail(401, 'Sign in to continue.')
  const session = store.one(
    'SELECT active_profile_id FROM devices WHERE token=? AND expires_at>?',
    device,
    Date.now(),
  )
  if (!session?.active_profile_id) return fail(401, 'Choose a profile to continue.')
  return (
    profiles(store, device).find((p) => p.id === session.active_profile_id) ??
    fail(403, 'This profile is not available on this device.')
  )
}
export function requireManager(store: Store, profile: Profile, admin = false) {
  const account =
    store.one(
      'SELECT a.*,p.is_manager FROM accounts a JOIN profiles p ON p.account_id=a.id WHERE a.id=? AND p.id=? AND a.disabled=0 AND p.disabled=0',
      profile.accountId,
      profile.id,
    ) ?? fail(403, 'This action requires the household owner.')
  if (!account.is_manager || (admin && !account.is_admin))
    fail(403, 'This action requires the household owner.')
  if (
    admin &&
    account.id === 'demo-household' &&
    !store.options.allowDemoAdministration &&
    !store.options.allowDemoAcquisition
  )
    fail(403, 'Demo profiles cannot use server administration. Use a native administrator account.')
  return account
}
export function bootstrap(store: Store, device: string | null): Bootstrap {
  const accounts: Account[] = device
    ? store
        .all(
          `SELECT a.* FROM accounts a JOIN account_sessions da ON a.id=da.account_id JOIN devices d ON d.token=da.device_token WHERE da.device_token=? AND (?=1 OR a.id<>'demo-household') AND a.disabled=0 AND da.expires_at>? AND d.expires_at>?`,
          device,
          store.options.demo ? 1 : 0,
          Date.now(),
          Date.now(),
        )
        .map((a) => ({
          id: a.id,
          name: a.name,
          username: a.username,
          isAdmin: Boolean(
            a.is_admin &&
            (a.id !== 'demo-household' ||
              store.options.allowDemoAdministration ||
              store.options.allowDemoAcquisition),
          ),
          canRequest: Boolean(a.can_request),
          canRecord: Boolean(a.can_record && a.id !== 'demo-household'),
          ageLimit: a.age_limit,
        }))
    : []
  const availableProfiles = device ? profiles(store, device) : []
  const current = device
    ? store.one('SELECT active_profile_id FROM devices WHERE token=?', device)?.active_profile_id
    : null
  return {
    accounts,
    profiles: availableProfiles,
    activeProfile: availableProfiles.find((p) => p.id === current) ?? null,
    demo: Boolean(store.options.demo),
    jellyfinMigration: Boolean(store.options.jellyfinUrl),
    recordingsConfigured: Boolean(store.options.recordingsRoot),
    acquisition: acquisitionMissing(store.options).length === 0,
    allowSignup: Boolean(store.options.allowSignup),
    identityProvider: identityProviderBootstrap(store),
    jellyfinQuickConnect: quickConnectAvailable(store),
    capabilities: nodeServerCapabilities,
  }
}
export function attachAccount(store: Store, device: string, accountId: string) {
  attachGrant(store, device, accountId)
  const availableProfiles = profiles(store, device)
  store.run(
    'UPDATE devices SET active_profile_id=? WHERE token=?',
    availableProfiles.length === 1 && !availableProfiles[0].locked ? availableProfiles[0].id : null,
    device,
  )
}
export async function createAccount(
  store: Store,
  username: string,
  password: string,
  name: string,
  externalId: string | null = null,
  guard?: { check: () => void; bind: (ownerProfileId: string) => void },
) {
  const normalized = username.normalize('NFKC').trim().toLowerCase()
  if (store.one('SELECT id FROM accounts WHERE username=?', normalized))
    fail(409, 'That username already exists.')
  const hash = await hashPassword(password)
  return store.transaction(() => {
    guard?.check()
    const accountId = id()
    const profileId = id()
    const firstAccount = !store.one(
      "SELECT id FROM accounts WHERE id<>'demo-household' AND external_id IS NULL LIMIT 1",
    )
    store.run(
      'INSERT INTO accounts (id,username,name,password,is_admin,external_id) VALUES (?,?,?,?,?,?)',
      accountId,
      normalized,
      name,
      hash,
      firstAccount && !externalId ? 1 : 0,
      externalId,
    )
    store.run(
      'INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,?,?,1)',
      profileId,
      accountId,
      name,
      'amber',
    )
    guard?.bind(profileId)
    return accountId
  })
}

export async function authenticate(
  store: Store,
  username: string,
  password: string,
): Promise<{ accountId: string; credential: string }> {
  const normalized = username.normalize('NFKC').trim().toLowerCase()
  const existing = store.one('SELECT * FROM accounts WHERE username=?', normalized)
  if (existing) {
    if (existing.disabled || (existing.id === 'demo-household' && !store.options.demo))
      return fail(401, 'The username or password is incorrect.')
    const claimed = await claimPendingActivation(store, existing, password)
    if (claimed) return claimed
    if (!(await checkPassword(password, existing.password)))
      return fail(401, 'The username or password is incorrect.')
    const live = store.one('SELECT password,disabled FROM accounts WHERE id=?', existing.id)
    if (!live || live.disabled || live.password !== existing.password)
      return fail(401, 'The username or password is incorrect.')
    return { accountId: existing.id, credential: existing.password }
  }
  if (!store.options.jellyfinUrl) return fail(401, 'The username or password is incorrect.')
  const base = store.options.jellyfinUrl.replace(/\/$/, '')
  const auth = `MediaBrowser Client="Lantern migration", Device="Lantern", DeviceId="${id()}", Version="0.1.0"`
  let response: Response
  try {
    response = await fetch(`${base}/Users/AuthenticateByName`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: auth },
      body: JSON.stringify({ Username: username, Pw: password }),
      signal: AbortSignal.timeout(10000),
      redirect: 'error',
    })
  } catch {
    return fail(502, 'The account migration service is unavailable. Try again later.')
  }
  if (!response.ok)
    return fail(
      response.status >= 500 ? 502 : 401,
      response.status >= 500
        ? 'The account migration service is unavailable.'
        : 'The username or password is incorrect.',
    )
  const result = (await response.json()) as Row
  const upstreamId = result.User?.Id
  if (!upstreamId || result.User?.Policy?.IsDisabled)
    return fail(401, 'This account cannot sign in.')
  // End the short-lived upstream session. No upstream token/password is persisted.
  if (result.AccessToken) {
    await fetch(`${base}/Sessions/Logout`, {
      method: 'POST',
      headers: { Authorization: `${auth}, Token="${encodeURIComponent(result.AccessToken)}"` },
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    }).catch(() => {})
  }
  const externalId = `${digest(base)}:${upstreamId}`
  const linked = store.one('SELECT id FROM accounts WHERE external_id=?', externalId)
  if (linked)
    return fail(409, 'This Jellyfin account was already migrated. Use its Lantern username.')
  const identity = legacySourceIdentity(store, result, externalId)
  const accountId = await createAccount(
    store,
    normalized,
    password,
    result.User.Name || username,
    externalId,
    identity,
  )
  const migrated = store.one('SELECT password FROM accounts WHERE id=?', accountId)!
  if (!(await checkPassword(password, migrated.password)))
    return fail(401, 'Household access changed. Sign in again.')
  return { accountId, credential: migrated.password }
}
export async function signIn(store: Store, username: string, password: string): Promise<string> {
  return (await authenticate(store, username, password)).accountId
}

export async function selectProfile(store: Store, device: string, profileId: string, pin?: string) {
  const profile =
    profiles(store, device).find((p) => p.id === profileId) ??
    fail(403, 'This profile is not available on this device.')
  const row = store.one('SELECT pin FROM profiles WHERE id=?', profileId)!
  if (row.pin && (!pin || !(await checkPassword(pin, row.pin))))
    fail(403, 'Enter the correct profile PIN.')
  store.transaction(() => {
    if (
      !profiles(store, device).some((p) => p.id === profileId) ||
      store.one('SELECT pin FROM profiles WHERE id=?', profileId)?.pin !== row.pin
    )
      fail(403, 'This profile changed. Choose it again.')
    store.run('UPDATE devices SET active_profile_id=? WHERE token=?', profileId, device)
  })
  return profile
}

export function visible(profile: Profile, row: Row) {
  return (
    (profile.ageLimit == null || (row.age_rating != null && row.age_rating <= profile.ageLimit)) &&
    !libraryHidden(profile, row)
  )
}
export function titleRow(store: Store, profile: Profile, titleId: string) {
  const row = store.one('SELECT * FROM titles WHERE id=?', titleId)
  if (!row || !visible(profile, row) || titleLibraryHidden(store, profile, row.id))
    return fail(404, 'This title is not available for this profile.')
  return row
}
function captions(store: Store, fileId: string | null) {
  if (!fileId) return []
  return store
    .all('SELECT id,language,label,path FROM subtitles WHERE file_id=? ORDER BY path', fileId)
    .filter((s) => readableMedia(store, s.path))
    .map(({ id, language, label }) => ({ id, language, label }))
    .concat(migrationCaptions(store, fileId))
}
const playableOf = (value: (Playable & { order?: number; ordinal?: number }) | undefined) =>
  value
    ? {
        kind: value.kind,
        fileId: value.fileId,
        segmentId: value.segmentId,
        ...(value.partsId ? { partsId: value.partsId } : {}),
        versionKey: value.versionKey,
        duration: value.duration,
      }
    : null
export function titleDto(store: Store, profile: Profile, row: Row): Title {
  const readable = store
    .all('SELECT rowid,* FROM files WHERE title_id=? AND present=1 ORDER BY rowid', row.id)
    .filter((f) => readableMedia(store, f.path) && fileLibraryAllowed(store, profile, f))
  // One shared resolver: whole files and valid reviewed ranges. A registered
  // combined file is never itself a playable file (episode-segments.ts).
  const playables = row.kind === 'series' ? episodePlayables(store, row.id, readable) : null
  for (const [episodeId, list] of playables ?? [])
    playables!.set(
      episodeId,
      list.filter((playable) => playableLibraryAllowed(store, profile, playable)),
    )
  let files = readable.filter((f) => wholeFileAllowed(store, f.id, f.path))
  // A reviewed upgrade leads its own item for new starts; a profile part-way
  // through the former source keeps it (acquisition-upgrade-defaults.ts).
  // Titles without promotions keep catalogue order exactly.
  const promotions = promotionsFor(store, row.id)
  if (promotions.length) {
    const items = [...new Set(promotions.map((p) => p.episode_id ?? null))]
    for (const episodeId of items) {
      const own = files.filter((f) => (f.episode_id ?? null) === episodeId)
      const ordered = preferUpgraded(promotions, episodeId, own, (f) => f.id)
      const chosen =
        effectiveUpgradedFile(store, profile.id, row.id, episodeId ?? row.id, ordered) ?? ordered[0]
      if (!chosen) continue
      files = [chosen, ...files.filter((f) => f !== chosen)]
      const list = episodeId ? playables?.get(episodeId) : undefined
      if (list) {
        const index = list.findIndex((p) => p.kind === 'file' && p.fileId === chosen.id)
        if (index > 0) list.unshift(...list.splice(index, 1))
      }
    }
  }
  const states = store.all(
    'SELECT * FROM progress WHERE profile_id=? AND title_id=? ORDER BY activity_order DESC,updated_at DESC,rowid DESC',
    profile.id,
    row.id,
  )
  const episodes: Episode[] = store
    .all('SELECT * FROM episodes WHERE title_id=? ORDER BY season,number', row.id)
    .map((ep) => {
      const file = files.find((f) => f.episode_id === ep.id)
      const state = states.find((s) => s.item_id === ep.id)
      const playable = playableOf(playables?.get(ep.id)?.[0])
      return {
        id: ep.id,
        name: ep.name,
        season: ep.season,
        number: ep.number,
        fileId: file?.id ?? null,
        playable,
        duration: playable?.duration ?? file?.duration ?? 0,
        position: state?.position ?? 0,
        completed: Boolean(state?.completed),
        subtitles: captions(store, file?.id ?? null),
      }
    })
  const seasonMetadata = store.all(
    'SELECT * FROM title_seasons WHERE title_id=? ORDER BY number',
    row.id,
  )
  const seasons: Season[] = [
    ...new Set([...seasonMetadata.map((s) => s.number), ...episodes.map((e) => e.season)]),
  ]
    .sort((a, b) => a - b)
    .map((number) => {
      const stored = seasonMetadata.find((s) => s.number === number)
      const known = episodes.filter((e) => e.season === number).length
      return {
        number,
        name: stored?.name || (number === 0 ? 'Specials' : `Season ${number}`),
        episodeCount: Math.max(stored?.episode_count ?? 0, known),
        loaded: stored ? Boolean(stored.loaded) && known >= stored.episode_count : true,
      }
    })
  const metadata = store.one(
    'SELECT provider_id,details FROM title_metadata WHERE title_id=?',
    row.id,
  )
  const interest = store.one(
    `SELECT i.id,d.seasons FROM interests i LEFT JOIN request_decisions d ON d.interest_id=i.id WHERE i.profile_id=? AND i.title_id=? AND i.withdrawn=0`,
    profile.id,
    row.id,
  )
  const scope: number[] | null = JSON.parse(interest?.seasons ?? 'null')
  const activity = states.map((s) => ({ itemId: s.item_id }))
  const selection = selectSeriesEpisode(episodes, seasons, activity, interest ? scope : null)
  // Existing viewing outside a request's scope still owns ordinary resume.
  const playback = states.length ? selectSeriesEpisode(episodes, seasons, activity) : selection
  const nextEpisode = playback.episode
  const file =
    row.kind === 'series'
      ? files.find((f) => f.episode_id === nextEpisode?.id)
      : files.find((f) => !f.episode_id)
  const state =
    row.kind === 'series'
      ? states.find((s) => s.item_id === nextEpisode?.id)
      : states.find((s) => s.item_id === row.id)
  const playable =
    row.kind === 'series'
      ? (episodes.find((e) => e.id === nextEpisode?.id)?.playable ?? null)
      : file
        ? {
            kind: 'file' as const,
            fileId: file.id as string,
            segmentId: null,
            versionKey: fileVersionKey(file.id),
            duration: Number(file.duration) || 0,
          }
        : null
  const duration =
    (row.kind === 'series' ? playable?.duration : 0) || file?.duration || row.duration
  const available = row.kind === 'series' ? episodes.some(isPlayable) : Boolean(file)
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    year: row.year,
    overview: row.overview,
    genres: JSON.parse(row.genres),
    ageRating: row.age_rating,
    duration,
    poster: row.poster,
    backdrop: row.backdrop,
    available,
    fileId: file?.id ?? null,
    playable,
    resolution: file?.resolution ?? null,
    requested: Boolean(interest),
    playEpisodeId: row.kind === 'series' ? (nextEpisode?.id ?? null) : null,
    playSeason: row.kind === 'series' ? playback.season : null,
    playbackAction:
      row.kind === 'series'
        ? playback.action
        : !file
          ? 'choose'
          : state?.completed
            ? 'replay'
            : state?.position > 0
              ? 'resume'
              : 'start',
    requestEpisodeId: row.kind === 'series' && interest ? (selection.episode?.id ?? null) : null,
    requestCompleted: interest
      ? row.kind === 'series'
        ? completeSeriesScope(episodes, seasons, scope)
        : Boolean(state?.completed)
      : null,
    requestAvailability: interest
      ? scopeAvailability(row.kind, episodes, available, scope, seasons)
      : null,
    inList: Boolean(
      store.one(
        'SELECT title_id FROM watchlist WHERE profile_id=? AND title_id=?',
        profile.id,
        row.id,
      ),
    ),
    favorite: Boolean(
      store.one(
        'SELECT title_id FROM favorites WHERE profile_id=? AND title_id=?',
        profile.id,
        row.id,
      ),
    ),
    ...personalTaste(store, profile.id, row.id),
    progress: state && state.duration > 0 ? Math.min(1, state.position / state.duration) : 0,
    position: state?.position ?? 0,
    completed:
      row.kind === 'series'
        ? completeSeriesScope(episodes, seasons, null)
        : Boolean(state?.completed),
    subtitles: captions(store, file?.id ?? null),
    sample: Boolean(row.sample),
    episodes,
    seasons,
    metadata: metadataRecord(metadata as { provider_id: unknown; details: unknown } | undefined),
    library: libraryState(store, row, profile),
  }
}
export function personalTaste(store: Store, profileId: string, titleId: string) {
  const favorite = !!store.one(
    'SELECT 1 FROM favorites WHERE profile_id=? AND title_id=?',
    profileId,
    titleId,
  )
  const signal = (store.one(
    'SELECT signal FROM recommendation_feedback WHERE profile_id=? AND title_id=?',
    profileId,
    titleId,
  )?.signal ?? null) as RecommendationSignal
  return { liked: favorite || signal === 'like', recommendationSignal: signal }
}
export function libraryState(store: Store, row: Row, profile?: Profile): LibraryState {
  const scope = profile ? libraryScopeSql(store, profile, 'files') : { sql: '1', params: [] }
  const files = store.all(
    `SELECT DISTINCT episode_id FROM files WHERE title_id=? AND ${scope.sql}`,
    row.id,
    ...scope.params,
  )
  if (!files.length) return 'none'
  if (row.kind !== 'series') return 'complete'
  const withFiles = new Set(files.map((file) => file.episode_id).filter(Boolean))
  const catalogued = store.all(
    'SELECT id,season FROM episodes WHERE title_id=? AND season>0',
    row.id,
  )
  const present = catalogued.filter((episode) => withFiles.has(episode.id))
  const seasonsShort = store
    .all(
      'SELECT number,episode_count FROM title_seasons WHERE title_id=? AND number>0 AND episode_count>0',
      row.id,
    )
    .some(
      (season) =>
        present.filter((episode) => episode.season === season.number).length < season.episode_count,
    )
  return present.length > 0 && present.length === catalogued.length && !seasonsShort
    ? 'complete'
    : 'partial'
}
export function scopeAvailability(
  kind: string,
  episodes: Episode[],
  available: boolean,
  seasons: number[] | null,
  summaries: Season[],
): RequestItem['availability'] {
  if (kind === 'movie') return available ? 'ready' : 'unavailable'
  const relevant = episodes.filter((e) => seasons == null || seasons.includes(e.season))
  const expected = summaries
    .filter((s) => seasons == null || seasons.includes(s.number))
    .reduce((n, s) => n + s.episodeCount, 0)
  const known = summaries.filter((s) => seasons == null || seasons.includes(s.number))
  return relevant.length > 0 &&
    known.every((s) => s.loaded) &&
    (seasons == null || seasons.every((n) => known.some((s) => s.number === n))) &&
    relevant.length >= expected &&
    relevant.every(isPlayable)
    ? 'ready'
    : relevant.some(isPlayable)
      ? 'partial'
      : 'unavailable'
}
type CatalogueFilters = {
  q?: string
  kind?: string
  available?: string
  genre?: string
  favorite?: string
  liked?: string
  watched?: string
  sort?: string
  year?: string
  library?: string
  sourceLibrary?: string
}

export function catalogue(store: Store, profile: Profile, filters: CatalogueFilters = {}) {
  return catalogueCandidates(store, profile, filters).map((candidate) => candidate.details())
}

export function watchlistTitles(store: Store, profile: Profile) {
  return catalogueCandidates(store, profile)
    .filter((candidate) => candidate.inList)
    .map((candidate) => candidate.details())
}

export function cataloguePage(
  store: Store,
  profile: Profile,
  filters: CatalogueFilters,
  offset: number,
  limit: number,
): CataloguePage {
  const candidates = catalogueCandidates(store, profile, filters)
  const items: CatalogueCard[] = candidates.slice(offset, offset + limit).map((candidate) => ({
    id: candidate.id,
    name: candidate.name,
    kind: candidate.kind,
    year: candidate.year,
    genres: candidate.genres,
    poster: candidate.row.poster,
    backdrop: candidate.row.backdrop,
    available: candidate.available,
    requested: candidate.requested,
    resumeProgress: candidate.playbackAction === 'resume' ? candidate.progress : null,
    library: libraryState(store, candidate.row, profile),
  }))
  return { items, total: candidates.length, offset, limit }
}

export function catalogueFacets(store: Store, profile: Profile) {
  const titles = store
    .all('SELECT id,genres,year,age_rating FROM titles')
    .filter((row) => visible(profile, row))
  ensureLibrarySchema(store)
  const visibleIds = new Set(titles.map((title) => title.id))
  const memberships = new Set(
    store
      .all(
        "SELECT DISTINCT title_id,library_id FROM files WHERE source='library' AND present=1 AND library_id IS NOT NULL",
      )
      .filter((file) => visibleIds.has(file.title_id))
      .filter((file) => allowedLibraryIds(store, profile)?.has(file.library_id) ?? true)
      .map((file) => file.library_id),
  )
  return {
    genres: [...new Set<string>(titles.flatMap((title) => JSON.parse(title.genres)))].sort(),
    years: [...new Set<number>(titles.map((title) => title.year).filter(Boolean))].sort(
      (a, b) => b - a,
    ),
    libraries: resolveLibraries(store)
      .libraries.filter((library) => memberships.has(library.id) && !library.problem)
      .map((library) => ({
        id: library.id,
        name: library.name,
        kind: library.kind,
        available: library.online,
      })),
  }
}

type CatalogueCandidate = Pick<
  Title,
  | 'id'
  | 'name'
  | 'kind'
  | 'year'
  | 'ageRating'
  | 'genres'
  | 'requested'
  | 'inList'
  | 'favorite'
  | 'liked'
  | 'completed'
  | 'progress'
  | 'position'
  | 'playbackAction'
  | 'requestAvailability'
  | 'requestCompleted'
  | 'fileId'
  | 'playable'
  | 'available'
> & { row: Row; details: () => Title }

function feedAvailability(store: Store, row: Row, profile: Profile) {
  const files = store.all(
    `SELECT rowid,* FROM files WHERE title_id=? AND present=1 AND
      ((?='movie' AND episode_id IS NULL) OR (?='series' AND EXISTS
        (SELECT 1 FROM episodes e WHERE e.id=files.episode_id AND e.title_id=files.title_id)))
      ORDER BY rowid`,
    row.id,
    row.kind,
    row.kind,
  )
  if (
    files.some(
      (file) =>
        readableMedia(store, file.path) &&
        wholeFileAllowed(store, file.id, file.path) &&
        fileLibraryAllowed(store, profile, file),
    )
  )
    return true
  if (row.kind !== 'series') return false
  const episodes = new Set(
    store.all('SELECT id FROM episodes WHERE title_id=?', row.id).map((e) => e.id),
  )
  return [...episodePlayables(store, row.id, []).entries()].some(
    ([episodeId, playables]) =>
      episodes.has(episodeId) &&
      playables.some((playable) => playableLibraryAllowed(store, profile, playable)),
  )
}

function catalogueCandidates(
  store: Store,
  profile: Profile,
  filters: CatalogueFilters = {},
): CatalogueCandidate[] {
  const sourceTitles = filters.sourceLibrary
    ? (allowedLibraryIds(store, profile)?.has(filters.sourceLibrary) ?? true)
      ? libraryTitleIds(store, filters.sourceLibrary)
      : new Set<string>()
    : null
  const discovering = filters.library === 'missing' || filters.library === 'any'
  const libraryTitles =
    filters.library === 'true' || discovering
      ? new Set(store.all('SELECT DISTINCT title_id FROM files').map((row) => row.title_id))
      : null
  const titleIds = (sql: string) => new Set(store.all(sql, profile.id).map((row) => row.title_id))
  const progressed = titleIds('SELECT DISTINCT title_id FROM progress WHERE profile_id=?')
  const requested = titleIds('SELECT title_id FROM interests WHERE profile_id=? AND withdrawn=0')
  const listed = titleIds('SELECT title_id FROM watchlist WHERE profile_id=?')
  const favorites = titleIds('SELECT title_id FROM favorites WHERE profile_id=?')
  const liked = new Set([
    ...favorites,
    ...titleIds(
      "SELECT title_id FROM recommendation_feedback WHERE profile_id=? AND signal='like'",
    ),
  ])
  const shown = store
    .all('SELECT * FROM titles ORDER BY year DESC,name')
    .filter((row) => visible(profile, row))
  return (
    discovering
      ? oneCardPerIdentity(shown, exactIdentities(store), libraryTitles!, requested)
      : shown
  )
    .filter((row) => !sourceTitles || sourceTitles.has(row.id))
    .filter(
      (row) =>
        !libraryTitles ||
        filters.library === 'any' ||
        (filters.library === 'missing' ? !libraryTitles.has(row.id) : libraryTitles.has(row.id)),
    )
    .filter(
      (row) =>
        !filters.q || `${row.name} ${row.overview}`.toLowerCase().includes(filters.q.toLowerCase()),
    )
    .filter((row) => !filters.kind || filters.kind === 'all' || row.kind === filters.kind)
    .filter((row) => !filters.genre || JSON.parse(row.genres).includes(filters.genre))
    .filter((row) => filters.favorite !== 'true' || favorites.has(row.id))
    .filter((row) => filters.liked !== 'true' || liked.has(row.id))
    .filter((row) => !filters.year || row.year === Number(filters.year))
    .map((row) => {
      let loaded: Title | undefined
      let available: boolean | undefined
      const details = () => (loaded ??= titleDto(store, profile, row))
      const active = progressed.has(row.id) || requested.has(row.id)
      return {
        row,
        id: row.id,
        name: row.name,
        kind: row.kind,
        year: row.year,
        ageRating: row.age_rating,
        genres: JSON.parse(row.genres),
        requested: requested.has(row.id),
        inList: listed.has(row.id),
        favorite: favorites.has(row.id),
        liked: liked.has(row.id),
        get completed() {
          return active ? details().completed : false
        },
        get progress() {
          return active ? details().progress : 0
        },
        get position() {
          return active ? details().position : 0
        },
        get playbackAction() {
          return active ? details().playbackAction : ('start' as const)
        },
        get requestAvailability() {
          return requested.has(row.id) ? details().requestAvailability : null
        },
        get requestCompleted() {
          return requested.has(row.id) ? details().requestCompleted : null
        },
        get fileId() {
          return details().fileId
        },
        get playable() {
          return details().playable
        },
        get available() {
          return (available ??= active
            ? details().available
            : feedAvailability(store, row, profile))
        },
        details,
      }
    })
    .filter((candidate) => filters.available !== 'true' || candidate.available)
    .filter((candidate) =>
      filters.watched === 'watched'
        ? candidate.completed
        : filters.watched === 'unwatched'
          ? !candidate.completed
          : filters.watched === 'progress'
            ? candidate.position > 0 && !candidate.completed
            : true,
    )
    .sort((a, b) =>
      filters.sort === 'name'
        ? compareNames(a.name, b.name)
        : filters.sort === 'oldest'
          ? a.year - b.year || compareNames(a.name, b.name)
          : b.year - a.year || compareNames(a.name, b.name),
    )
}

const WATCH_LATER_BOOST = 8
const LIKED_BOOST = 4
const WATCH_LATER_RAIL = 12

function tasteWeight(t: CatalogueCandidate) {
  return t.liked ? 4 : t.requested ? 3 : t.inList ? 2 : 1
}

export function feed(store: Store, profile: Profile): Feed {
  const all = catalogueCandidates(store, profile)
  const activity = new Map(
    store
      .all(
        'SELECT title_id,MAX(activity_order) activity_order,MAX(updated_at) updated_at FROM progress WHERE profile_id=? GROUP BY title_id',
        profile.id,
      )
      .map((r) => [r.title_id, r]),
  )
  const recentActivity = (a: CatalogueCandidate, b: CatalogueCandidate) =>
    (activity.get(b.id)?.activity_order ?? 0) - (activity.get(a.id)?.activity_order ?? 0) ||
    compareCodeUnits(
      String(activity.get(b.id)?.updated_at ?? ''),
      String(activity.get(a.id)?.updated_at ?? ''),
    )
  const feedback = new Map(
    store
      .all('SELECT title_id,signal FROM recommendation_feedback WHERE profile_id=?', profile.id)
      .map((row) => [row.title_id, row.signal]),
  )
  const rejected = (t: CatalogueCandidate) => ['dislike', 'hide'].includes(feedback.get(t.id))
  const interests = all.filter(
    (t) => t.requested || t.inList || t.liked || t.completed || t.progress > 0,
  )
  const weights = new Map<string, number>()
  for (const t of interests)
    if (!rejected(t))
      for (const genre of t.genres) weights.set(genre, (weights.get(genre) ?? 0) + tasteWeight(t))
  for (const title of all)
    if (feedback.get(title.id) === 'dislike')
      for (const genre of title.genres) weights.set(genre, (weights.get(genre) ?? 0) - 2)
  const recommended = all
    .filter(
      (t) => !t.completed && t.progress === 0 && !(t.available && t.requested) && !rejected(t),
    )
    .map((t) => {
      const genre = t.genres
        .slice()
        .sort((a, b) => (weights.get(b) ?? 0) - (weights.get(a) ?? 0))[0]
      const reference = interests.find(
        (other) => other.id !== t.id && other.genres.includes(genre) && other.requested,
      )
      return {
        candidate: t,
        reason: t.requested
          ? 'On your request list'
          : t.inList
            ? 'Saved to watch later'
            : t.liked
              ? 'Because you liked this title'
              : reference
                ? `Because you requested ${reference.name}`
                : (weights.get(genre) ?? 0) > 0
                  ? `More ${genre.toLowerCase()} for you`
                  : 'Something to discover',
        score:
          t.genres.reduce((n, g) => n + (weights.get(g) ?? 0), 0) +
          (t.available ? 3 : 0) +
          (t.inList ? WATCH_LATER_BOOST : 0) +
          (t.liked ? LIKED_BOOST : 0),
      }
    })
    .sort(
      (a, b) => Number(b.candidate.available) - Number(a.candidate.available) || b.score - a.score,
    )
    .slice(0, 10)
    .map(({ candidate, reason, score }) => ({ ...candidate.details(), reason, score }))
  const continuing = all
    .filter((t) => t.playbackAction === 'resume' && isPlayable(t))
    .sort(recentActivity)
  const ready = all.filter((t) => t.requestAvailability === 'ready' && !t.requestCompleted)
  const nextUp = all
    .filter(
      (t) => t.kind === 'series' && t.playbackAction === 'next' && t.available && isPlayable(t),
    )
    .sort(recentActivity)
  const featured = continuing[0] ?? nextUp[0] ?? ready[0] ?? all.find((t) => t.available) ?? all[0]
  const saved = new Map(
    store
      .all('SELECT title_id FROM watchlist WHERE profile_id=? ORDER BY rowid DESC', profile.id)
      .map((row, order) => [row.title_id as string, order]),
  )
  const watchLater = all
    .filter((t) => saved.has(t.id) && !t.completed)
    .sort((a, b) => saved.get(a.id)! - saved.get(b.id)!)
    .slice(0, WATCH_LATER_RAIL)
    .map((t) => t.details())
  return {
    featured: featured?.details() ?? null,
    continuing: continuing.map((t) => t.details()),
    nextUp: nextUp.map((t) => t.details()),
    ready: ready.map((t) => t.details()),
    recommended,
    watchLater,
    family: all
      .filter((t) => t.ageRating != null && t.ageRating < 12)
      .slice(0, 8)
      .map((t) => t.details()),
    recent: all
      .filter((t) => t.available)
      .slice(0, 10)
      .map((t) => t.details()),
  }
}
/**
 * Marks a film, one known episode, or every known episode of a series watched
 * or unwatched for one profile, recording each meaningful change as manual
 * history. `reviewedEpisodeIds` optionally binds a whole-series change to the
 * exact episode set the caller reviewed: it is compared with the current
 * episodes inside the write transaction, so episodes added after review are
 * refused rather than silently included. Omitting it keeps the legacy
 * behaviour. See docs/tizen-watched.md.
 */
export function setWatched(
  store: Store,
  profile: Profile,
  titleId: string,
  watched: boolean,
  episodeId?: string,
  reviewedEpisodeIds?: string[],
) {
  if (
    reviewedEpisodeIds &&
    (episodeId || new Set(reviewedEpisodeIds).size !== reviewedEpisodeIds.length)
  )
    fail(400, 'Choose the reviewed episodes of the whole series once each.')
  store.transaction(() => {
    const title = titleDto(store, profile, titleRow(store, profile, titleId))
    if (reviewedEpisodeIds && title.kind !== 'series')
      fail(400, 'Reviewed episodes apply only to a whole series.')
    if (
      title.kind === 'series' &&
      watched &&
      !episodeId &&
      title.seasons.some(
        (s) =>
          !s.loaded || title.episodes.filter((e) => e.season === s.number).length < s.episodeCount,
      )
    )
      fail(
        409,
        'Load all season episode details before marking the entire series watched. Individual episodes can still be updated.',
      )
    if (
      reviewedEpisodeIds &&
      (reviewedEpisodeIds.length !== title.episodes.length ||
        !title.episodes.every((e) => reviewedEpisodeIds.includes(e.id)))
    )
      fail(409, 'The episodes of this series changed. Review the latest list and try again.')
    const episodes = episodeId ? title.episodes.filter((e) => e.id === episodeId) : title.episodes
    if (episodeId && !episodes.length) fail(404, 'This episode is unavailable.')
    const items =
      title.kind === 'series'
        ? episodes.map((e) => ({ id: e.id, duration: e.duration }))
        : [{ id: title.id, duration: title.duration }]
    const updates = items.map((item) => ({
      ...item,
      prior: store.one(
        'SELECT completed,position FROM progress WHERE profile_id=? AND item_id=?',
        profile.id,
        item.id,
      ),
    }))
    if (
      !updates.some(
        ({ prior }) =>
          !prior || Boolean(prior.completed) !== watched || (!watched && prior.position > 0),
      )
    )
      return
    // One whole-series reset selects the beginning, including episodes that were
    // already unwatched; repeating the same operation is still a no-op.
    for (const item of watched ? updates : [...updates].reverse()) {
      const { prior } = item
      if (Boolean(prior?.completed) !== watched || (!watched && prior?.position > 0))
        recordViewing(
          store,
          profile.id,
          title.id,
          item.id,
          watched ? item.duration : 0,
          item.duration,
          watched,
          undefined,
          'manual',
        )
      store.run(
        `INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed,activity_order) VALUES (?,?,?,?,?,?,(SELECT COALESCE(MAX(activity_order),0)+1 FROM progress))
       ON CONFLICT(profile_id,item_id) DO UPDATE SET position=excluded.position,duration=excluded.duration,completed=excluded.completed,activity_order=excluded.activity_order,updated_at=CURRENT_TIMESTAMP`,
        profile.id,
        item.id,
        title.id,
        watched ? item.duration : 0,
        item.duration,
        watched ? 1 : 0,
      )
    }
  })
}
export function requestTitle(
  store: Store,
  profile: Profile,
  titleId: string,
  seasons: number[] | null = null,
) {
  const title = titleRow(store, profile, titleId)
  if (seasons != null) {
    const known = store
      .all(
        'SELECT season FROM episodes WHERE title_id=? UNION SELECT number AS season FROM title_seasons WHERE title_id=?',
        titleId,
        titleId,
      )
      .map((e) => e.season)
    if (
      title.kind !== 'series' ||
      !seasons.length ||
      seasons.some((s) => !Number.isInteger(s) || !known.includes(s))
    )
      fail(400, 'Choose valid seasons from this series.')
    seasons = [...new Set(seasons)].sort((a, b) => a - b)
  }
  const scope = JSON.stringify(seasons)
  if (!profile.canRequest) return fail(403, 'Requests are disabled for this profile.')
  store.transaction(() => {
    const existing = store.one(
      'SELECT i.id,i.withdrawn,d.seasons,d.state FROM interests i LEFT JOIN request_decisions d ON d.interest_id=i.id WHERE i.profile_id=? AND i.title_id=?',
      profile.id,
      titleId,
    )
    if (
      existing &&
      !existing.withdrawn &&
      (existing.seasons ?? 'null') === scope &&
      existing.state !== 'declined'
    )
      return
    const account = store.one('SELECT request_limit FROM accounts WHERE id=?', profile.accountId)!
    const recent = recentRequestTitles(store, profile.accountId)
    const alreadyCounted = recent.some((r) => r.titleId === titleId)
    if (!alreadyCounted && recent.length >= account.request_limit)
      fail(429, 'Your household has reached its daily request allowance.')
    store.run(
      'INSERT INTO interests (id,profile_id,title_id) VALUES (?,?,?) ON CONFLICT(profile_id,title_id) DO UPDATE SET withdrawn=0,requested_at=CURRENT_TIMESTAMP',
      id(),
      profile.id,
      titleId,
    )
    store.run('INSERT OR IGNORE INTO acquisitions (id,title_id) VALUES (?,?)', id(), titleId)
    const interest = store.one(
      'SELECT id FROM interests WHERE profile_id=? AND title_id=?',
      profile.id,
      titleId,
    )!
    const approval = store.one(
      'SELECT requires_approval FROM request_policies WHERE account_id=?',
      profile.accountId,
    )?.requires_approval
    store.run(
      `INSERT INTO request_decisions (interest_id,state,seasons) VALUES (?,?,?) ON CONFLICT(interest_id) DO UPDATE SET state=excluded.state,seasons=excluded.seasons,note='',reviewed_by=NULL,updated_at=CURRENT_TIMESTAMP`,
      interest.id,
      approval ? 'pending' : 'approved',
      scope,
    )
    store.run(
      'INSERT INTO request_events (id,title_id,profile_id,kind) VALUES (?,?,?,?)',
      id(),
      titleId,
      profile.id,
      existing && !existing.withdrawn && existing.state !== 'declined'
        ? 'scope-updated'
        : 'requested',
    )
    if (approval)
      store.run(
        'INSERT INTO request_events (id,title_id,profile_id,kind) VALUES (?,?,?,?)',
        id(),
        titleId,
        profile.id,
        'pending-approval',
      )
  })
}
export function requestAllowance(store: Store, profile: Profile): RequestAllowance {
  const limit = store.one(
    'SELECT request_limit FROM accounts WHERE id=?',
    profile.accountId,
  )!.request_limit
  const recent = recentRequestTitles(store, profile.accountId)
  return {
    limit,
    used: recent.length,
    remaining: Math.max(0, limit - recent.length),
    resetsAt: recent.length
      ? new Date(Date.parse(`${recent[0].latest.replace(' ', 'T')}Z`) + 86400000).toISOString()
      : null,
  }
}
export function requests(store: Store, profile: Profile, includeWithdrawn = false): RequestItem[] {
  return store
    .all(
      'SELECT * FROM interests WHERE profile_id=? AND (?=1 OR withdrawn=0) ORDER BY requested_at DESC,id',
      profile.id,
      includeWithdrawn ? 1 : 0,
    )
    .flatMap((interest) => {
      const row = store.one('SELECT * FROM titles WHERE id=?', interest.title_id)
      if (!row || !visible(profile, row)) return []
      const title = titleDto(store, profile, row)
      const decision = store.one('SELECT * FROM request_decisions WHERE interest_id=?', interest.id)
      const seasons: number[] | null = JSON.parse(decision?.seasons ?? 'null')
      const availability = scopeAvailability(
        title.kind,
        title.episodes,
        title.available,
        seasons,
        title.seasons,
      )
      const review: RequestItem['review'] = {
        state: decision?.state ?? 'approved',
        note: decision?.note ?? '',
      }
      const jobs = store
        .all(
          'SELECT * FROM download_jobs WHERE title_id=? ORDER BY updated_at DESC,rowid DESC',
          title.id,
        )
        .filter((j) => {
          const scope: number[] | null = JSON.parse(j.scope)
          return (
            title.kind === 'movie' ||
            seasons == null ||
            scope == null ||
            scope.some((s) => seasons.includes(s))
          )
        })
      const current = jobs.find((j) => j.state !== 'imported') ?? jobs[0]
      const arr =
        current && !['failed', 'imported'].includes(current.state)
          ? null
          : arrRequestStage(store, title.id)
      const native = arr ? undefined : current
      const importedMissing =
        native?.state === 'imported' &&
        store
          .all(
            'SELECT f.path,f.present FROM download_files d JOIN files f ON f.id=d.file_id WHERE d.job_id=?',
            native.id,
          )
          .some((f) => !f.present || !readableMedia(store, f.path))
      const nativeStage = native
        ? ['unknown', 'failed'].includes(native.state)
          ? 'failed'
          : native.state === 'submitting'
            ? 'searching'
            : native.state === 'imported'
              ? importedMissing
                ? 'failed'
                : null
              : native.state
        : null
      const preview = !current
        ? store.one('SELECT * FROM acquisition_previews WHERE title_id=?', title.id)
        : null
      const firstRequest =
        store.one(
          "SELECT MIN(occurred_at) first_at FROM request_events WHERE title_id=? AND profile_id=? AND kind='requested'",
          title.id,
          profile.id,
        )?.first_at ?? interest.requested_at
      const importHold = importHoldFor(store, interest.id)
      return [
        {
          id: interest.id,
          title,
          requestedAt: interest.requested_at,
          seasons,
          availability,
          review,
          ...(importHold ? { importHold } : {}),
          status: interest.withdrawn
            ? 'withdrawn'
            : availability === 'ready' && !arr?.unfulfilled
              ? 'ready'
              : review.state === 'pending'
                ? 'pending-approval'
                : review.state === 'declined'
                  ? 'declined'
                  : ((nativeStage ??
                      arr?.stage ??
                      preview?.status ??
                      (availability === 'partial' ? 'partial' : 'requested')) as RequestStatus),
          progress:
            !interest.withdrawn &&
            availability !== 'ready' &&
            review.state === 'approved' &&
            (nativeStage === 'downloading' ||
              arr?.stage === 'downloading' ||
              preview?.status === 'downloading')
              ? native
                ? Math.round(native.progress * 100)
                : arr
                  ? arr.progress
                  : (preview?.progress ?? null)
              : null,
          acquisition: native
            ? {
                message: importedMissing
                  ? 'Previously imported media is no longer available. Your request and history are retained for another acquisition.'
                  : native.message,
                connected: true,
              }
            : arr
              ? { message: arr.message, connected: true }
              : null,
          simulated: availability !== 'ready' && review.state === 'approved' && Boolean(preview),
          canSimulate: Boolean(
            !current &&
            store.options.demo &&
            profile.accountId === 'demo-household' &&
            profile.isManager &&
            review.state === 'approved' &&
            row.sample,
          ),
          automation:
            !interest.withdrawn && review.state === 'approved'
              ? store.one(
                  "SELECT state,message,next_at nextAt FROM background_jobs WHERE kind='acquire' AND title_id=?",
                  title.id,
                )
              : undefined,
          events: store
            .all(
              `SELECT * FROM request_events WHERE title_id=? AND
             (profile_id=? OR (profile_id IS NULL AND occurred_at>=?)) ORDER BY occurred_at,rowid`,
              title.id,
              profile.id,
              firstRequest,
            )
            .map((e) => ({
              id: e.id,
              kind: e.kind,
              at: e.occurred_at,
              simulated: Boolean(e.simulated),
            })),
          alsoWanted: store.one(
            'SELECT COUNT(*) count FROM interests WHERE title_id=? AND profile_id<>? AND withdrawn=0',
            title.id,
            profile.id,
          )!.count,
        },
      ]
    })
}
export function requestDetails(store: Store, profile: Profile, titleId: string): RequestItem {
  titleRow(store, profile, titleId)
  return (
    requests(store, profile, true).find((r) => r.title.id === titleId) ??
    fail(404, 'This profile has not requested this title.')
  )
}
export function requestContext(store: Store, profile: Profile, titleId: string): RequestContext {
  titleRow(store, profile, titleId)
  const allowance = requestAllowance(store, profile)
  const counted = recentRequestTitles(store, profile.accountId).some((r) => r.titleId === titleId)
  const reason = !profile.canRequest
    ? 'Requests are disabled for this profile.'
    : !counted && allowance.remaining === 0
      ? 'Your household has reached its request allowance. You can still save this title to your list.'
      : null
  return {
    requiresApproval: Boolean(
      store.one(
        'SELECT requires_approval FROM request_policies WHERE account_id=?',
        profile.accountId,
      )?.requires_approval,
    ),
    allowance,
    countsAgainstAllowance: !counted,
    canRequest: !reason,
    reason,
    existing: requests(store, profile, true).find((r) => r.title.id === titleId) ?? null,
    alsoWanted: store.one(
      'SELECT COUNT(*) count FROM interests WHERE title_id=? AND profile_id<>? AND withdrawn=0',
      titleId,
      profile.id,
    )!.count,
  }
}
export function requestHouseholds(store: Store, profile: Profile): RequestHousehold[] {
  requireManager(store, profile, true)
  return store
    .all(
      "SELECT a.id,a.name,p.requires_approval FROM accounts a LEFT JOIN request_policies p ON p.account_id=a.id WHERE (?=1 OR a.id<>'demo-household') ORDER BY a.name,a.rowid",
      store.options.demo ? 1 : 0,
    )
    .map((a) => ({ id: a.id, name: a.name, requiresApproval: Boolean(a.requires_approval) }))
}
export function setRequestPolicy(
  store: Store,
  profile: Profile,
  accountId: string,
  required: boolean,
) {
  requireManager(store, profile, true)
  if (!store.one('SELECT id FROM accounts WHERE id=?', accountId))
    fail(404, 'Household unavailable.')
  store.run(
    'INSERT INTO request_policies VALUES (?,?) ON CONFLICT(account_id) DO UPDATE SET requires_approval=excluded.requires_approval',
    accountId,
    required ? 1 : 0,
  )
}
export function managedRequests(store: Store, profile: Profile): ManagedRequest[] {
  requireManager(store, profile, true)
  return store
    .all(
      `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE (?=1 OR a.id<>'demo-household') ORDER BY p.rowid`,
      store.options.demo ? 1 : 0,
    )
    .flatMap((row) =>
      requests(store, profileDto(row))
        .filter((r) => visible(profile, store.one('SELECT * FROM titles WHERE id=?', r.title.id)!))
        .map((r) => ({ ...r, requestedBy: { name: row.name, accountName: row.account_name } })),
    )
    .sort((a, b) => compareCodeUnits(b.requestedAt, a.requestedAt))
}
export function reviewRequest(
  store: Store,
  profile: Profile,
  interestId: string,
  state: 'approved' | 'declined',
  note: string,
) {
  store.transaction(() => {
    requireManager(store, profile, true)
    const interest =
      store.one('SELECT * FROM interests WHERE id=?', interestId) ??
      fail(404, 'Request unavailable.')
    titleRow(store, profile, interest.title_id)
    if (interest.withdrawn) fail(409, 'This request was withdrawn.')
    if (state === 'declined' && !note.trim())
      fail(400, 'Add a reason so the requester knows what to change.')
    const previous = store.one('SELECT * FROM request_decisions WHERE interest_id=?', interestId)
    if (previous?.state === state && previous.note === note.trim()) return
    store.run(
      `INSERT INTO request_decisions (interest_id,state,note,reviewed_by) VALUES (?,?,?,?) ON CONFLICT(interest_id) DO UPDATE SET state=excluded.state,note=excluded.note,reviewed_by=excluded.reviewed_by,updated_at=CURRENT_TIMESTAMP`,
      interestId,
      state,
      note.trim(),
      profile.id,
    )
    if (state === 'approved') releaseImportHoldOnApproval(store, profile, interestId)
    store.run(
      'INSERT INTO request_events (id,title_id,profile_id,kind) VALUES (?,?,?,?)',
      id(),
      interest.title_id,
      interest.profile_id,
      state,
    )
  })
}
export function withdrawRequest(store: Store, profile: Profile, titleId: string) {
  const current = requestDetails(store, profile, titleId)
  if (current.status === 'withdrawn') return
  store.transaction(() => {
    titleRow(store, profile, titleId)
    const interest = store.one(
      'SELECT withdrawn FROM interests WHERE profile_id=? AND title_id=?',
      profile.id,
      titleId,
    )
    if (!interest) return fail(404, 'This profile has not requested this title.')
    if (interest.withdrawn) return
    store.run(
      'UPDATE interests SET withdrawn=1 WHERE profile_id=? AND title_id=?',
      profile.id,
      titleId,
    )
    store.run(
      'INSERT INTO request_events (id,title_id,profile_id,kind) VALUES (?,?,?,?)',
      id(),
      titleId,
      profile.id,
      'withdrawn',
    )
  })
}
export function previewAcquisition(
  store: Store,
  profile: Profile,
  titleId: string,
  status: 'requested' | 'searching' | 'downloading' | 'validating' | 'failed',
  progress: number | null,
  retry = false,
) {
  store.transaction(() => {
    const request = requestDetails(store, profile, titleId)
    if (!request.canSimulate)
      fail(403, 'Acquisition previews are only available to the demo household owner.')
    if (request.status === 'withdrawn' || request.availability === 'ready')
      fail(409, 'Only active requests without a playable file can be simulated.')
    if (retry && request.status !== 'failed') fail(409, 'This request does not need a retry.')
    store.run(
      `INSERT INTO acquisition_previews (title_id,status,progress) VALUES (?,?,?)
       ON CONFLICT(title_id) DO UPDATE SET status=excluded.status,progress=excluded.progress,updated_at=CURRENT_TIMESTAMP`,
      titleId,
      status,
      status === 'downloading' ? progress : null,
    )
    store.run(
      'INSERT INTO request_events (id,title_id,kind,simulated) VALUES (?,?,?,1)',
      id(),
      titleId,
      retry ? 'retry' : status,
    )
  })
}
export function saveProgress(
  store: Store,
  selected: Profile | (() => Profile),
  titleId: string,
  itemId: string,
  position: number,
  duration: number,
  completed: boolean,
  sessionKey?: string,
) {
  if (typeof selected === 'function') ensureSegmentSchema(store)
  store.transaction(() => {
    const profile = typeof selected === 'function' ? selected() : selected
    if (typeof selected === 'function') {
      if (segmentManaged(store, itemId))
        fail(
          409,
          'This episode plays from a reviewed range of a combined file. Update Lantern on this device to save its progress.',
        )
      if (partsManaged(store, itemId))
        fail(
          409,
          'This episode is joined from separate files. Update Lantern on this device to save its progress.',
        )
      if (upgradeManagedItem(store, titleId, itemId)) fail(409, UPGRADE_PROGRESS_REFUSAL)
    }
    const row = titleRow(store, profile, titleId)
    if (
      row.kind === 'series' &&
      !store.one('SELECT id FROM episodes WHERE id=? AND title_id=?', itemId, titleId)
    )
      fail(400, 'Unknown episode.')
    if (row.kind === 'movie' && itemId !== titleId) fail(400, 'Unknown media item.')
    writeProgress(store, profile, titleId, itemId, position, duration, completed, sessionKey)
  })
}
/**
 * The writes of `saveProgress` without its checks or transaction, for callers
 * that already validated the item and must commit more rows atomically.
 */
export function writeProgress(
  store: Store,
  profile: Profile,
  titleId: string,
  itemId: string,
  position: number,
  duration: number,
  completed: boolean,
  sessionKey?: string,
) {
  recordViewing(
    store,
    profile.id,
    titleId,
    itemId,
    Math.max(0, Math.min(position, duration)),
    duration,
    completed,
    sessionKey,
  )
  store.run(
    `INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed,activity_order) VALUES (?,?,?,?,?,?,(SELECT COALESCE(MAX(activity_order),0)+1 FROM progress))
    ON CONFLICT(profile_id,item_id) DO UPDATE SET position=excluded.position,duration=excluded.duration,completed=excluded.completed,activity_order=excluded.activity_order,updated_at=CURRENT_TIMESTAMP`,
    profile.id,
    itemId,
    titleId,
    Math.max(0, Math.min(position, duration)),
    duration,
    completed ? 1 : 0,
  )
}
