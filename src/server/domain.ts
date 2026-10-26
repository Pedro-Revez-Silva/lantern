import { readableMedia } from './media-paths.ts'
import { acquisitionMissing } from './acquisition-config.ts'
import { recordViewing } from './history.ts'
import { completeSeriesScope, selectSeriesEpisode } from '../lib/series.ts'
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
  ManagedRequest,
  RequestHousehold,
} from '../lib/types.ts'
import { Store, type Row, checkPassword, digest, fail, hashPassword, id } from './store.ts'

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
    locked: Boolean(row.pin),
    isManager: Boolean(row.is_manager),
  }
}
export function profiles(store: Store, device: string) {
  return store
    .all(
      `SELECT p.*, a.name account_name, a.age_limit account_age_limit, a.can_request account_can_request FROM profiles p
    JOIN accounts a ON a.id=p.account_id JOIN account_sessions da ON da.account_id=a.id JOIN devices d ON d.token=da.device_token WHERE da.device_token=? AND (?=1 OR a.id<>'demo-household') AND a.disabled=0 AND p.disabled=0 AND da.expires_at>? AND d.expires_at>? ORDER BY a.created_at,p.rowid`,
      device,
      store.options.demo ? 1 : 0,
      Date.now(),
      Date.now(),
    )
    .map(profileDto)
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
) {
  const normalized = username.normalize('NFKC').trim().toLowerCase()
  if (store.one('SELECT id FROM accounts WHERE username=?', normalized))
    fail(409, 'That username already exists.')
  const hash = await hashPassword(password)
  return store.transaction(() => {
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
  const accountId = await createAccount(
    store,
    normalized,
    password,
    result.User.Name || username,
    externalId,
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
  return profile.ageLimit == null || (row.age_rating != null && row.age_rating <= profile.ageLimit)
}
export function titleRow(store: Store, profile: Profile, titleId: string) {
  const row = store.one('SELECT * FROM titles WHERE id=?', titleId)
  if (!row || !visible(profile, row))
    return fail(404, 'This title is not available for this profile.')
  return row
}
function captions(store: Store, fileId: string | null) {
  if (!fileId) return []
  return store
    .all('SELECT id,language,label,path FROM subtitles WHERE file_id=?', fileId)
    .filter((s) => readableMedia(store, s.path))
    .map(({ id, language, label }) => ({ id, language, label }))
}
export function titleDto(store: Store, profile: Profile, row: Row): Title {
  const files = store
    .all('SELECT * FROM files WHERE title_id=? AND present=1 ORDER BY rowid', row.id)
    .filter((f) => readableMedia(store, f.path))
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
      return {
        id: ep.id,
        name: ep.name,
        season: ep.season,
        number: ep.number,
        fileId: file?.id ?? null,
        duration: file?.duration ?? 0,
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
  const metadata = store.one('SELECT details FROM title_metadata WHERE title_id=?', row.id)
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
  const duration = file?.duration || row.duration
  const available = row.kind === 'series' ? episodes.some((e) => e.fileId) : Boolean(file)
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
    metadata: metadata ? JSON.parse(metadata.details) : null,
  }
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
    relevant.every((e) => e.fileId)
    ? 'ready'
    : relevant.some((e) => e.fileId)
      ? 'partial'
      : 'unavailable'
}
export function catalogue(
  store: Store,
  profile: Profile,
  filters: {
    q?: string
    kind?: string
    available?: string
    genre?: string
    favorite?: string
    watched?: string
    sort?: string
    year?: string
    library?: string
  } = {},
) {
  return store
    .all('SELECT * FROM titles ORDER BY year DESC,name')
    .filter((row) => visible(profile, row))
    .filter(
      (row) =>
        !filters.q ||
        `${row.name} ${row.overview}`.toLocaleLowerCase().includes(filters.q.toLocaleLowerCase()),
    )
    .filter((row) => !filters.kind || filters.kind === 'all' || row.kind === filters.kind)
    .map((row) => titleDto(store, profile, row))
    .filter((t) => filters.available !== 'true' || t.available)
    .filter((t) => !filters.genre || t.genres.includes(filters.genre))
    .filter((t) => filters.favorite !== 'true' || t.favorite)
    .filter(
      (t) =>
        filters.library !== 'true' ||
        Boolean(store.one('SELECT id FROM files WHERE title_id=?', t.id)),
    )
    .filter((t) => !filters.year || t.year === Number(filters.year))
    .filter((t) =>
      filters.watched === 'watched'
        ? t.completed
        : filters.watched === 'unwatched'
          ? !t.completed
          : filters.watched === 'progress'
            ? t.position > 0 && !t.completed
            : true,
    )
    .sort((a, b) =>
      filters.sort === 'name'
        ? a.name.localeCompare(b.name)
        : filters.sort === 'oldest'
          ? a.year - b.year
          : b.year - a.year || a.name.localeCompare(b.name),
    )
}
export function feed(store: Store, profile: Profile): Feed {
  const all = catalogue(store, profile)
  const activity = new Map(
    store
      .all(
        'SELECT title_id,MAX(activity_order) activity_order,MAX(updated_at) updated_at FROM progress WHERE profile_id=? GROUP BY title_id',
        profile.id,
      )
      .map((r) => [r.title_id, r]),
  )
  const recentActivity = (a: Title, b: Title) =>
    (activity.get(b.id)?.activity_order ?? 0) - (activity.get(a.id)?.activity_order ?? 0) ||
    String(activity.get(b.id)?.updated_at ?? '').localeCompare(
      String(activity.get(a.id)?.updated_at ?? ''),
    )
  const interests = all.filter(
    (t) => t.requested || t.inList || t.favorite || t.completed || t.progress > 0,
  )
  const weights = new Map<string, number>()
  for (const t of interests)
    for (const genre of t.genres)
      weights.set(genre, (weights.get(genre) ?? 0) + (t.favorite ? 4 : t.requested ? 3 : 1))
  const recommended = all
    .filter((t) => !t.completed && t.progress === 0 && !(t.available && t.requested))
    .map((t) => {
      const genre = t.genres
        .slice()
        .sort((a, b) => (weights.get(b) ?? 0) - (weights.get(a) ?? 0))[0]
      const reference = interests.find(
        (other) => other.id !== t.id && other.genres.includes(genre) && other.requested,
      )
      return {
        ...t,
        reason: t.requested
          ? 'On your request list'
          : reference
            ? `Because you requested ${reference.name}`
            : weights.has(genre)
              ? `More ${genre.toLowerCase()} for you`
              : 'Something to discover',
        score: t.genres.reduce((n, g) => n + (weights.get(g) ?? 0), 0) + (t.available ? 3 : 0),
      }
    })
    .sort((a, b) => Number(b.available) - Number(a.available) || b.score - a.score)
    .slice(0, 10)
  const continuing = all
    .filter((t) => t.fileId && t.playbackAction === 'resume')
    .sort(recentActivity)
  const ready = all.filter((t) => t.requestAvailability === 'ready' && !t.requestCompleted)
  const nextUp = all
    .filter(
      (t) => t.kind === 'series' && t.available && t.playbackAction === 'next' && Boolean(t.fileId),
    )
    .sort(recentActivity)
  return {
    featured:
      continuing[0] ?? nextUp[0] ?? ready[0] ?? all.find((t) => t.available) ?? all[0] ?? null,
    continuing,
    nextUp,
    ready,
    recommended,
    family: all.filter((t) => t.ageRating != null && t.ageRating < 12).slice(0, 8),
    recent: all.filter((t) => t.available).slice(0, 10),
  }
}
export function setWatched(
  store: Store,
  profile: Profile,
  titleId: string,
  watched: boolean,
  episodeId?: string,
) {
  const title = titleDto(store, profile, titleRow(store, profile, titleId))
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
  const episodes = episodeId ? title.episodes.filter((e) => e.id === episodeId) : title.episodes
  if (episodeId && !episodes.length) fail(404, 'This episode is unavailable.')
  const items =
    title.kind === 'series'
      ? episodes.map((e) => ({ id: e.id, duration: e.duration }))
      : [{ id: title.id, duration: title.duration }]
  store.transaction(() => {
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
    const count = store.one(
      `SELECT COUNT(DISTINCT i.title_id) count FROM interests i JOIN profiles p ON p.id=i.profile_id
      WHERE p.account_id=? AND i.requested_at>datetime('now','-1 day')`,
      profile.accountId,
    )!.count
    const alreadyCounted = store.one(
      `SELECT i.id FROM interests i JOIN profiles p ON p.id=i.profile_id WHERE p.account_id=? AND i.title_id=? AND i.requested_at>datetime('now','-1 day')`,
      profile.accountId,
      titleId,
    )
    if (!alreadyCounted && count >= account.request_limit)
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
  const recent = store.all(
    `SELECT i.title_id,MAX(i.requested_at) latest FROM interests i JOIN profiles p ON p.id=i.profile_id
     WHERE p.account_id=? AND i.requested_at>datetime('now','-1 day') GROUP BY i.title_id ORDER BY latest`,
    profile.accountId,
  )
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
      const native = jobs.find((j) => j.state !== 'imported') ?? jobs[0]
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
      const preview = !native
        ? store.one('SELECT * FROM acquisition_previews WHERE title_id=?', title.id)
        : null
      const firstRequest =
        store.one(
          "SELECT MIN(occurred_at) first_at FROM request_events WHERE title_id=? AND profile_id=? AND kind='requested'",
          title.id,
          profile.id,
        )?.first_at ?? interest.requested_at
      return [
        {
          id: interest.id,
          title,
          requestedAt: interest.requested_at,
          seasons,
          availability,
          review,
          status: interest.withdrawn
            ? 'withdrawn'
            : availability === 'ready'
              ? 'ready'
              : review.state === 'pending'
                ? 'pending-approval'
                : review.state === 'declined'
                  ? 'declined'
                  : ((nativeStage ??
                      preview?.status ??
                      (availability === 'partial' ? 'partial' : 'requested')) as RequestStatus),
          progress:
            !interest.withdrawn &&
            availability !== 'ready' &&
            review.state === 'approved' &&
            (nativeStage === 'downloading' || preview?.status === 'downloading')
              ? native
                ? Math.round(native.progress * 100)
                : (preview?.progress ?? null)
              : null,
          acquisition: native
            ? {
                message: importedMissing
                  ? 'Previously imported media is no longer available. Your request and history are retained for another acquisition.'
                  : native.message,
                connected: true,
              }
            : null,
          simulated: availability !== 'ready' && review.state === 'approved' && Boolean(preview),
          canSimulate: Boolean(
            !native &&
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
  const counted = store.one(
    `SELECT i.id FROM interests i JOIN profiles p ON p.id=i.profile_id
     WHERE p.account_id=? AND i.title_id=? AND i.requested_at>datetime('now','-1 day')`,
    profile.accountId,
    titleId,
  )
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
      "SELECT a.id,a.name,p.requires_approval FROM accounts a LEFT JOIN request_policies p ON p.account_id=a.id WHERE (?=1 OR a.id<>'demo-household') ORDER BY a.name",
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
      `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE (?=1 OR a.id<>'demo-household')`,
      store.options.demo ? 1 : 0,
    )
    .flatMap((row) =>
      requests(store, profileDto(row))
        .filter((r) => visible(profile, store.one('SELECT * FROM titles WHERE id=?', r.title.id)!))
        .map((r) => ({ ...r, requestedBy: { name: row.name, accountName: row.account_name } })),
    )
    .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt))
}
export function reviewRequest(
  store: Store,
  profile: Profile,
  interestId: string,
  state: 'approved' | 'declined',
  note: string,
) {
  requireManager(store, profile, true)
  const interest =
    store.one('SELECT * FROM interests WHERE id=?', interestId) ?? fail(404, 'Request unavailable.')
  titleRow(store, profile, interest.title_id)
  if (interest.withdrawn) fail(409, 'This request was withdrawn.')
  if (state === 'declined' && !note.trim())
    fail(400, 'Add a reason so the requester knows what to change.')
  const previous = store.one('SELECT * FROM request_decisions WHERE interest_id=?', interestId)
  if (previous?.state === state && previous.note === note.trim()) return
  store.transaction(() => {
    store.run(
      `INSERT INTO request_decisions (interest_id,state,note,reviewed_by) VALUES (?,?,?,?) ON CONFLICT(interest_id) DO UPDATE SET state=excluded.state,note=excluded.note,reviewed_by=excluded.reviewed_by,updated_at=CURRENT_TIMESTAMP`,
      interestId,
      state,
      note.trim(),
      profile.id,
    )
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
  const request = requestDetails(store, profile, titleId)
  if (!request.canSimulate)
    fail(403, 'Acquisition previews are only available to the demo household owner.')
  if (request.status === 'withdrawn' || request.availability === 'ready')
    fail(409, 'Only active requests without a playable file can be simulated.')
  if (retry && request.status !== 'failed') fail(409, 'This request does not need a retry.')
  store.transaction(() => {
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
  profile: Profile,
  titleId: string,
  itemId: string,
  position: number,
  duration: number,
  completed: boolean,
  sessionKey?: string,
) {
  const row = titleRow(store, profile, titleId)
  if (
    row.kind === 'series' &&
    !store.one('SELECT id FROM episodes WHERE id=? AND title_id=?', itemId, titleId)
  )
    fail(400, 'Unknown episode.')
  if (row.kind === 'movie' && itemId !== titleId) fail(400, 'Unknown media item.')
  store.transaction(() => {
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
  })
}
