import { posix } from 'node:path'
import { digest, fail, type Store } from './store.ts'
import { executionSignal } from './execution.ts'
import {
  JELLYFIN_REFUSED,
  JELLYFIN_UNREACHABLE,
  get,
  getJson,
  type JellyfinConfig,
  type JellyfinMapping,
} from './jellyfin-source.ts'
import { JELLYFIN_MIGRATION_LIMITS as LIMITS } from '../lib/jellyfin-migration.ts'
import { readPolicyFlags, type PolicyFlags } from './jellyfin-migration-policy.ts'

export const UNREADABLE = 'Jellyfin returned an answer Lantern could not read. Nothing was changed.'
const HEX32 = /^[a-f0-9]{32}$/
const TAG = /^[A-Za-z0-9]{1,64}$/

export const guid = (value: unknown) => {
  if (typeof value !== 'string') return null
  const v = value.replaceAll('-', '').toLowerCase()
  return HEX32.test(v) ? v : null
}
const text = (value: unknown, max: number) =>
  typeof value === 'string'
    ? value
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .trim()
        .slice(0, max)
    : ''
const whole = (value: unknown, min: number, max: number) =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max
    ? (value as number)
    : null
const finite = (value: unknown, min: number, max: number) =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
    ? Math.round(value * 10) / 10
    : null
const record = (value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
const list = (value: unknown, max: number) => (Array.isArray(value) ? value.slice(0, max) : [])
const names = (value: unknown, max: number) =>
  [
    ...new Set(
      list(value, max * 2)
        .map((v) => text(typeof v === 'string' ? v : record(v).Name, 120))
        .filter(Boolean),
    ),
  ].slice(0, max)
const absolutePath = (value: unknown) =>
  typeof value === 'string' &&
  value.length <= 4096 &&
  value.startsWith('/') &&
  !value.includes('\0') &&
  posix.normalize(value) === value
    ? value
    : null
const isoTime = (value: unknown) => {
  if (typeof value !== 'string' || value.startsWith('0001-')) return null
  const at = Date.parse(value)
  return Number.isFinite(at) && at >= Date.UTC(1870, 0, 1) && at <= Date.UTC(2100, 0, 1)
    ? new Date(at).toISOString()
    : null
}

export type SourceUser = {
  id: string
  name: string
  administrator: boolean
  disabled: boolean
  hasPassword: boolean
  maxRating: number | null
  maxSubRating: number | null
  ratingInvalid: boolean
  blockUnrated: string[]
  policyKnown: boolean
  unsupportedPolicy: string[]
  policyFlags: PolicyFlags
  allLibraries: boolean
  libraries: string[]
  audioLanguage: string | null
  subtitleLanguage: string | null
  subtitleMode: string | null
  lastActivityAt: string | null
}

export type SourceSubtitle = {
  index: number
  codec: string
  language: string
  title: string
  external: boolean
  path: string | null
  forced: boolean
}

export type SourceItem = {
  id: string
  type: 'Movie' | 'Series' | 'Episode'
  name: string
  originalTitle: string
  year: number | null
  premiere: string | null
  endDate: string | null
  overview: string
  tagline: string
  genres: string[]
  studios: string[]
  countries: string[]
  officialRating: string
  communityRating: number | null
  criticRating: number | null
  status: string
  people: { name: string; role: string; type: string; id: string | null; image: string | null }[]
  providerIds: { tmdb?: string; imdb?: string; tvdb?: string }
  path: string | null
  seriesId: string | null
  seasonId: string | null
  seriesName: string
  season: number | null
  episode: number | null
  episodeEnd: number | null
  displayOrder: string
  runtimeTicks: number | null
  poster: string | null
  backdrop: string | null
  mediaSourceId: string | null
  mediaSources: number
  subtitles: SourceSubtitle[]
  valid: boolean
}

const PEOPLE_TYPES = new Set(['Actor', 'Director', 'Writer', 'Producer', 'GuestStar', 'Composer'])

function subtitlesOf(source: Record<string, unknown>): SourceSubtitle[] {
  return list(source.MediaStreams, 200)
    .map(record)
    .filter((s) => s.Type === 'Subtitle')
    .slice(0, 60)
    .flatMap((s) => {
      const index = whole(s.Index, 0, 10000)
      if (index === null) return []
      return [
        {
          index,
          codec: text(s.Codec, 30).toLowerCase(),
          language: text(s.Language, 35),
          title: text(s.Title ?? s.DisplayTitle, 120),
          external: s.IsExternal === true,
          path: s.IsExternal === true ? absolutePath(s.Path) : null,
          forced: s.IsForced === true,
        },
      ]
    })
}

export function normalizeItem(raw: unknown, serverId: string): SourceItem | null {
  const r = record(raw)
  const id = guid(r.Id)
  if (!id) return null
  const type = r.Type === 'Movie' || r.Type === 'Series' || r.Type === 'Episode' ? r.Type : null
  if (!type) return null
  const ids = record(r.ProviderIds)
  const provider = (key: string, pattern: RegExp) => {
    const value = Object.entries(ids).find(([k]) => k.toLowerCase() === key)?.[1]
    return typeof value === 'string' && pattern.test(value) ? value : undefined
  }
  const providerIds: SourceItem['providerIds'] = {}
  const tmdb = provider('tmdb', /^[1-9]\d{0,9}$/)
  if (tmdb && Number(tmdb) <= 2147483647) providerIds.tmdb = tmdb
  const imdb = provider('imdb', /^tt\d{5,10}$/)
  if (imdb) providerIds.imdb = imdb
  const tvdb = provider('tvdb', /^[1-9]\d{0,9}$/)
  if (tvdb) providerIds.tvdb = tvdb
  const tags = record(r.ImageTags)
  const backdrops = list(r.BackdropImageTags, 1)
  const sources = list(r.MediaSources, 20).map(record)
  const primarySource = sources[0] ?? {}
  const name = text(r.Name, 300)
  const server = guid(r.ServerId)
  const seriesId = guid(r.SeriesId)
  const season = whole(r.ParentIndexNumber, 0, 10000)
  const episode = whole(r.IndexNumber, 0, 10000)
  const runtime = whole(r.RunTimeTicks, 0, 10 * 86400 * 10_000_000)
  return {
    id,
    type,
    name,
    originalTitle: text(r.OriginalTitle, 300),
    year: whole(r.ProductionYear, 1870, 2100),
    premiere: isoTime(r.PremiereDate),
    endDate: isoTime(r.EndDate),
    overview: typeof r.Overview === 'string' ? r.Overview.slice(0, 4000) : '',
    tagline: text(list(r.Taglines, 1)[0], 500),
    genres: names(r.Genres, 20),
    studios: names(r.Studios, 20),
    countries: names(r.ProductionLocations, 10),
    officialRating: text(r.OfficialRating, 20),
    communityRating: finite(r.CommunityRating, 0, 10),
    criticRating: finite(r.CriticRating, 0, 100),
    status: text(r.Status, 40),
    people: list(r.People, 200)
      .map(record)
      .filter((p) => PEOPLE_TYPES.has(String(p.Type)))
      .slice(0, 60)
      .map((p) => ({
        name: text(p.Name, 120),
        role: text(p.Role, 120),
        type: String(p.Type),
        id: guid(p.Id),
        image:
          typeof p.PrimaryImageTag === 'string' && TAG.test(p.PrimaryImageTag)
            ? p.PrimaryImageTag
            : null,
      }))
      .filter((p) => p.name),
    providerIds,
    path: absolutePath(r.Path),
    seriesId,
    seasonId: guid(r.SeasonId),
    seriesName: text(r.SeriesName, 300),
    season,
    episode,
    episodeEnd: whole(r.IndexNumberEnd, 0, 10000),
    displayOrder: text(r.DisplayOrder, 40).toLowerCase(),
    runtimeTicks: runtime,
    poster: typeof tags.Primary === 'string' && TAG.test(tags.Primary) ? tags.Primary : null,
    backdrop:
      typeof backdrops[0] === 'string' && TAG.test(backdrops[0]) ? (backdrops[0] as string) : null,
    mediaSourceId: guid(primarySource.Id),
    mediaSources: sources.length,
    subtitles: subtitlesOf(primarySource),
    valid: !!name && (server === null || server === serverId) && (type !== 'Episode' || !!seriesId),
  }
}

export const fingerprint = (item: SourceItem) => digest(JSON.stringify(item))

const ITEM_FIELDS =
  'Path,ProviderIds,Overview,Genres,People,Studios,Taglines,OfficialRating,CommunityRating,CriticRating,OriginalTitle,PremiereDate,EndDate,ProductionLocations,MediaSources,MediaStreams,Status,DisplayOrder'

function page(value: Record<string, unknown>, limit: number) {
  const total = value.TotalRecordCount
  if (!Array.isArray(value.Items) || !Number.isSafeInteger(total) || (total as number) < 0)
    fail(502, UNREADABLE)
  if ((value.Items as unknown[]).length > limit) fail(502, UNREADABLE)
  return { total: total as number, items: value.Items as unknown[] }
}

export async function sourceItemsPage(
  store: Store,
  config: JellyfinConfig,
  serverId: string,
  mapping: JellyfinMapping,
  type: SourceItem['type'],
  start: number,
) {
  const limit = LIMITS.itemPage
  const reply = page(
    await getJson(store, config, 'Items', {
      Recursive: 'true',
      IncludeItemTypes: type,
      Fields: ITEM_FIELDS,
      SortBy: 'SortName,ProductionYear',
      SortOrder: 'Ascending',
      StartIndex: String(start),
      Limit: String(limit),
      EnableUserData: 'false',
      EnableImages: 'true',
      EnableTotalRecordCount: 'true',
      ...(mapping.jellyfinLibrary ? { ParentId: mapping.jellyfinLibrary } : {}),
      ...(config.user ? { userId: config.user } : {}),
    }),
    limit,
  )
  return {
    total: reply.total,
    items: reply.items.map((raw) => normalizeItem(raw, serverId)),
  }
}

export async function sourceItemsByIds(
  store: Store,
  config: JellyfinConfig,
  serverId: string,
  ids: string[],
) {
  if (!ids.length) return new Map<string, SourceItem>()
  if (ids.length > 50 || ids.some((i) => !HEX32.test(i))) fail(500, UNREADABLE)
  const reply = page(
    await getJson(store, config, 'Items', {
      Ids: ids.join(','),
      Fields: ITEM_FIELDS,
      EnableUserData: 'false',
      EnableImages: 'true',
      EnableTotalRecordCount: 'true',
      ...(config.user ? { userId: config.user } : {}),
    }),
    ids.length,
  )
  const found = new Map<string, SourceItem>()
  for (const raw of reply.items) {
    const item = normalizeItem(raw, serverId)
    if (item && ids.includes(item.id)) found.set(item.id, item)
  }
  return found
}

const policyRating = (value: unknown) =>
  value == null
    ? { value: null, invalid: false }
    : Number.isSafeInteger(value)
      ? { value: value as number, invalid: false }
      : { value: null, invalid: true }

export type SourceLibrary = { id: string; name: string; locations: string[] }

export async function sourceLibraries(
  store: Store,
  config: JellyfinConfig,
): Promise<SourceLibrary[]> {
  const reply = await get(store, config, 'Library/VirtualFolders', {}, 'application/json', 1048576)
  if (reply.status === 401 || reply.status === 403) fail(502, JELLYFIN_REFUSED)
  if (reply.status !== 200) fail(502, JELLYFIN_UNREACHABLE)
  let raw: unknown
  try {
    raw = JSON.parse(Buffer.from(reply.bytes).toString('utf8'))
  } catch {
    return fail(502, UNREADABLE)
  }
  if (!Array.isArray(raw) || raw.length > LIMITS.sourceLibraries) fail(502, UNREADABLE)
  const libraries: SourceLibrary[] = []
  for (const entry of raw as unknown[]) {
    const r = record(entry)
    const id = guid(r.ItemId)
    if (!id) fail(502, UNREADABLE)
    libraries.push({
      id: id!,
      name: text(r.Name, 120) || 'Library',
      locations: [
        ...new Set(
          list(r.Locations, 50)
            .map(absolutePath)
            .filter((v): v is string => !!v),
        ),
      ].sort(),
    })
  }
  if (new Set(libraries.map((l) => l.id)).size !== libraries.length) fail(502, UNREADABLE)
  return libraries
}

export async function sourceUsers(store: Store, config: JellyfinConfig): Promise<SourceUser[]> {
  const reply = await get(store, config, 'Users', {}, 'application/json', 4 * 1048576)
  if (reply.status === 401 || reply.status === 403) fail(502, JELLYFIN_REFUSED)
  if (reply.status !== 200) fail(502, JELLYFIN_UNREACHABLE)
  let raw: unknown
  try {
    raw = JSON.parse(Buffer.from(reply.bytes).toString('utf8'))
  } catch {
    return fail(502, UNREADABLE)
  }
  if (!Array.isArray(raw) || raw.length > LIMITS.sourceUsers) fail(502, UNREADABLE)
  const users: SourceUser[] = []
  for (const entry of raw as unknown[]) {
    const u = record(entry)
    const id = guid(u.Id)
    const name = text(u.Name, 100)
    if (!id || !name) fail(502, UNREADABLE)
    const policy = record(u.Policy)
    const configuration = record(u.Configuration)
    const rating = policyRating(policy.MaxParentalRating)
    const subRating = policyRating(policy.MaxParentalSubRating)
    const lang = (value: unknown) => {
      const v = text(value, 35)
      return /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/.test(v) ? v : null
    }
    users.push({
      id: id!,
      name,
      administrator: policy.IsAdministrator === true,
      disabled: policy.IsDisabled === true,
      hasPassword: u.HasPassword !== false,
      maxRating: rating.value,
      maxSubRating: subRating.value,
      ratingInvalid: rating.invalid || subRating.invalid,
      blockUnrated: [
        ...new Set(
          list(policy.BlockUnratedItems, 20)
            .map((v) => text(v, 40))
            .filter(Boolean),
        ),
      ].sort(),
      policyKnown: typeof policy.EnableAllFolders === 'boolean',
      unsupportedPolicy: [
        ...(list(policy.BlockedTags, 1).length || list(policy.AllowedTags, 1).length
          ? ['tags']
          : []),
        ...(list(policy.AccessSchedules, 1).length ? ['schedule'] : []),
        ...(policy.EnableMediaPlayback === false ? ['playback'] : []),
      ],
      policyFlags: readPolicyFlags(policy),
      allLibraries: policy.EnableAllFolders === true,
      libraries: list(policy.EnabledFolders, 200)
        .map(guid)
        .filter((v): v is string => !!v),
      audioLanguage: lang(configuration.AudioLanguagePreference),
      subtitleLanguage: lang(configuration.SubtitleLanguagePreference),
      subtitleMode: text(configuration.SubtitleMode, 20) || null,
      lastActivityAt: isoTime(u.LastActivityDate),
    })
  }
  if (new Set(users.map((u) => u.id)).size !== users.length) fail(502, UNREADABLE)
  return users
}

export type SourceUserState = {
  id: string
  type: SourceItem['type']
  played: boolean
  positionTicks: number
  playCount: number
  favorite: boolean
  lastPlayedAt: string | null
  likes: boolean | null
  likesMalformed: boolean
  viewingState: boolean
}

export async function sourceUserStatePage(
  store: Store,
  config: JellyfinConfig,
  userId: string,
  start: number,
) {
  if (!HEX32.test(userId)) fail(500, UNREADABLE)
  const limit = LIMITS.userStatePage
  const reply = page(
    await getJson(store, config, `Users/${userId}/Items`, {
      Recursive: 'true',
      IncludeItemTypes: 'Movie,Series,Episode',
      SortBy: 'SortName',
      SortOrder: 'Ascending',
      StartIndex: String(start),
      Limit: String(limit),
      EnableImages: 'false',
      EnableUserData: 'true',
      EnableTotalRecordCount: 'true',
    }),
    limit,
  )
  const entries: SourceUserState[] = []
  for (const raw of reply.items) {
    const r = record(raw)
    const id = guid(r.Id)
    const type = r.Type === 'Movie' || r.Type === 'Series' || r.Type === 'Episode' ? r.Type : null
    if (!id || !type) continue
    const data = record(r.UserData)
    const played = data.Played === true
    const positionTicks = whole(data.PlaybackPositionTicks, 0, 10 * 86400 * 10_000_000) ?? 0
    const favorite = data.IsFavorite === true
    const viewingState = played || positionTicks > 0 || favorite
    entries.push({
      id,
      type,
      played,
      positionTicks,
      playCount: whole(data.PlayCount, 0, 1_000_000) ?? 0,
      favorite,
      lastPlayedAt: isoTime(data.LastPlayedDate),
      likes: typeof data.Likes === 'boolean' ? data.Likes : null,
      likesMalformed:
        data.Likes !== undefined && data.Likes !== null && typeof data.Likes !== 'boolean',
      viewingState,
    })
  }
  return { total: reply.total, entries }
}

const SUBTITLE_FORMATS: Record<string, 'srt' | 'vtt'> = {
  srt: 'srt',
  subrip: 'srt',
  vtt: 'vtt',
  webvtt: 'vtt',
}
export const subtitleFormat = (codec: string) => SUBTITLE_FORMATS[codec.toLowerCase()] ?? null

export async function sourceSubtitle(
  store: Store,
  config: JellyfinConfig,
  itemId: string,
  mediaSourceId: string,
  index: number,
  format: 'srt' | 'vtt',
) {
  if (!HEX32.test(itemId) || !HEX32.test(mediaSourceId) || !Number.isSafeInteger(index)) return null
  const reply = await get(
    store,
    config,
    `Videos/${itemId}/${mediaSourceId}/Subtitles/${index}/Stream.${format}`,
    {},
    format === 'vtt' ? 'text/vtt' : 'application/x-subrip, text/plain',
    LIMITS.subtitleBytes,
  )
  if (reply.status === 401 || reply.status === 403) fail(502, JELLYFIN_REFUSED)
  if (reply.status !== 200) return null
  return reply.bytes
}

export type CredentialCheck =
  | { state: 'verified'; userId: string; serverId: string }
  | { state: 'refused' }
  | { state: 'unavailable' }

export async function verifySourceCredential(
  store: Store,
  config: JellyfinConfig,
  sourceName: string,
  password: string,
): Promise<CredentialCheck> {
  const device = digest(`lantern-migration-claim:${Date.now()}:${Math.random()}`).slice(0, 32)
  const authorization = `MediaBrowser Client="Lantern", Device="Lantern account claim", DeviceId="${device}", Version="1"`
  const url = new URL('Users/AuthenticateByName', config.base)
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: authorization,
      },
      body: JSON.stringify({ Username: sourceName, Pw: password }),
      redirect: 'error',
      signal: executionSignal(store, 10000),
    })
  } catch {
    return { state: 'unavailable' }
  }
  if (response.status === 401 || response.status === 403 || response.status === 400) {
    await response.body?.cancel().catch(() => {})
    return { state: 'refused' }
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    return { state: 'unavailable' }
  }
  let result: Record<string, unknown>
  try {
    const raw = await response.text()
    if (raw.length > 1048576) return { state: 'unavailable' }
    result = record(JSON.parse(raw))
  } catch {
    return { state: 'unavailable' }
  }
  const user = record(result.User)
  const token = typeof result.AccessToken === 'string' ? result.AccessToken : null
  if (token && /^[A-Za-z0-9._~-]{8,256}$/.test(token))
    await fetch(new URL('Sessions/Logout', config.base), {
      method: 'POST',
      headers: { Authorization: `${authorization}, Token="${token}"` },
      redirect: 'error',
      signal: executionSignal(store, 5000),
    })
      .then((r) => r.body?.cancel())
      .catch(() => {})
  const userId = guid(user.Id)
  const serverId = guid(result.ServerId ?? user.ServerId)
  if (!userId || !serverId || record(user.Policy).IsDisabled === true) return { state: 'refused' }
  return { state: 'verified', userId, serverId }
}
