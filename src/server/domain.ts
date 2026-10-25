import { existsSync } from 'node:fs'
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
    JOIN accounts a ON a.id=p.account_id JOIN device_accounts da ON da.account_id=a.id WHERE da.device_token=? AND (?=1 OR a.id<>'demo-household') ORDER BY a.created_at,p.rowid`,
      device,
      store.options.demo ? 1 : 0,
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
  const account = store.one('SELECT * FROM accounts WHERE id=?', profile.accountId)!
  if (!profile.isManager || (admin && !account.is_admin))
    fail(403, 'This action requires the household owner.')
  return account
}
export function bootstrap(store: Store, device: string | null): Bootstrap {
  const accounts: Account[] = device
    ? store
        .all(
          `SELECT a.* FROM accounts a JOIN device_accounts da ON a.id=da.account_id WHERE da.device_token=? AND (?=1 OR a.id<>'demo-household')`,
          device,
          store.options.demo ? 1 : 0,
        )
        .map((a) => ({
          id: a.id,
          name: a.name,
          username: a.username,
          isAdmin: Boolean(a.is_admin),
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
    allowSignup: Boolean(store.options.allowSignup),
  }
}
export function attachAccount(store: Store, device: string, accountId: string) {
  store.run('INSERT OR IGNORE INTO device_accounts VALUES (?,?)', device, accountId)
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

export async function signIn(store: Store, username: string, password: string): Promise<string> {
  const normalized = username.normalize('NFKC').trim().toLowerCase()
  const existing = store.one('SELECT * FROM accounts WHERE username=?', normalized)
  if (existing) {
    if (existing.id === 'demo-household' && !store.options.demo)
      return fail(401, 'The username or password is incorrect.')
    if (!(await checkPassword(password, existing.password)))
      return fail(401, 'The username or password is incorrect.')
    return existing.id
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
  return createAccount(store, normalized, password, result.User.Name || username, externalId)
}

export async function selectProfile(store: Store, device: string, profileId: string, pin?: string) {
  const profile =
    profiles(store, device).find((p) => p.id === profileId) ??
    fail(403, 'This profile is not available on this device.')
  const row = store.one('SELECT pin FROM profiles WHERE id=?', profileId)!
  if (row.pin && (!pin || !(await checkPassword(pin, row.pin))))
    fail(403, 'Enter the correct profile PIN.')
  store.run('UPDATE devices SET active_profile_id=? WHERE token=?', profileId, device)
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
    .filter((s) => existsSync(s.path))
    .map(({ id, language, label }) => ({ id, language, label }))
}
export function titleDto(store: Store, profile: Profile, row: Row): Title {
  const files = store
    .all('SELECT * FROM files WHERE title_id=? AND present=1 ORDER BY rowid', row.id)
    .filter((f) => existsSync(f.path))
  const states = store.all(
    'SELECT * FROM progress WHERE profile_id=? AND title_id=?',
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
  const nextEpisode =
    episodes.find((e) => !e.completed && e.fileId) ?? episodes.find((e) => e.fileId)
  const file =
    row.kind === 'series'
      ? files.find((f) => f.episode_id === nextEpisode?.id)
      : files.find((f) => !f.episode_id)
  const state =
    row.kind === 'series'
      ? states.find((s) => s.item_id === nextEpisode?.id)
      : states.find((s) => s.item_id === row.id)
  const duration = file?.duration || row.duration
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
    available: Boolean(file),
    fileId: file?.id ?? null,
    resolution: file?.resolution ?? null,
    requested: Boolean(
      store.one(
        'SELECT id FROM interests WHERE profile_id=? AND title_id=? AND withdrawn=0',
        profile.id,
        row.id,
      ),
    ),
    inList: Boolean(
      store.one(
        'SELECT title_id FROM watchlist WHERE profile_id=? AND title_id=?',
        profile.id,
        row.id,
      ),
    ),
    progress: state && state.duration > 0 ? Math.min(1, state.position / state.duration) : 0,
    position: state?.position ?? 0,
    completed:
      row.kind === 'series'
        ? episodes.length > 0 && episodes.every((e) => e.completed)
        : Boolean(state?.completed),
    subtitles: captions(store, file?.id ?? null),
    sample: Boolean(row.sample),
    episodes,
  }
}
export function catalogue(
  store: Store,
  profile: Profile,
  filters: { q?: string; kind?: string; available?: string; genre?: string } = {},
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
}
export function feed(store: Store, profile: Profile): Feed {
  const all = catalogue(store, profile)
  const interests = all.filter((t) => t.requested || t.inList || t.completed || t.progress > 0)
  const weights = new Map<string, number>()
  for (const t of interests)
    for (const genre of t.genres)
      weights.set(genre, (weights.get(genre) ?? 0) + (t.requested ? 3 : 1))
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
  const continuing = all.filter(
    (t) => t.available && !t.completed && t.progress > 0.01 && t.progress < 0.98,
  )
  const ready = all.filter((t) => t.available && t.requested && !t.completed)
  return {
    featured: continuing[0] ?? ready[0] ?? all.find((t) => t.available) ?? all[0] ?? null,
    continuing,
    ready,
    recommended,
    family: all.filter((t) => t.ageRating != null && t.ageRating < 12).slice(0, 8),
    recent: all.filter((t) => t.available).slice(0, 10),
  }
}
export function requestTitle(store: Store, profile: Profile, titleId: string) {
  titleRow(store, profile, titleId)
  if (!profile.canRequest) return fail(403, 'Requests are disabled for this profile.')
  store.transaction(() => {
    if (
      store.one(
        'SELECT id FROM interests WHERE profile_id=? AND title_id=? AND withdrawn=0',
        profile.id,
        titleId,
      )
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
    store.run(
      'INSERT INTO request_events (id,title_id,profile_id,kind) VALUES (?,?,?,?)',
      id(),
      titleId,
      profile.id,
      'requested',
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
      const preview = store.one('SELECT * FROM acquisition_previews WHERE title_id=?', title.id)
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
          status: interest.withdrawn
            ? 'withdrawn'
            : title.available
              ? 'ready'
              : ((preview?.status ?? 'requested') as RequestStatus),
          progress:
            !interest.withdrawn && !title.available && preview?.status === 'downloading'
              ? preview.progress
              : null,
          simulated: !title.available && Boolean(preview),
          canSimulate: Boolean(
            store.options.demo &&
            profile.accountId === 'demo-household' &&
            profile.isManager &&
            row.sample,
          ),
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
  status: Exclude<RequestStatus, 'ready' | 'withdrawn'>,
  progress: number | null,
  retry = false,
) {
  const request = requestDetails(store, profile, titleId)
  if (!request.canSimulate)
    fail(403, 'Acquisition previews are only available to the demo household owner.')
  if (request.status === 'withdrawn' || request.title.available)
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
) {
  const row = titleRow(store, profile, titleId)
  if (
    row.kind === 'series' &&
    !store.one('SELECT id FROM episodes WHERE id=? AND title_id=?', itemId, titleId)
  )
    fail(400, 'Unknown episode.')
  if (row.kind === 'movie' && itemId !== titleId) fail(400, 'Unknown media item.')
  store.run(
    `INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed) VALUES (?,?,?,?,?,?)
    ON CONFLICT(profile_id,item_id) DO UPDATE SET position=excluded.position,duration=excluded.duration,completed=excluded.completed,updated_at=CURRENT_TIMESTAMP`,
    profile.id,
    itemId,
    titleId,
    Math.max(0, Math.min(position, duration)),
    duration,
    completed ? 1 : 0,
  )
}
