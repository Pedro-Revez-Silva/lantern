import { z } from 'zod'
import {
  SEERR_MIGRATION_LIMITS as LIMITS,
  type SeerrMediaStatus,
  type SeerrMigrationConfiguration,
  type SeerrRequestStatus,
  type SeerrRouteState,
} from '../lib/seerr-migration.ts'
import type { ArrApp, ArrSetupOverrideRule, ArrSetupServer } from '../lib/arr.ts'
import { canonicalAddress } from './arr-config.ts'
import { digest, fail, HttpError, type Store } from './store.ts'
import { executionSignal } from './execution.ts'

export type SeerrMigrationOptions = {
  url?: string
  apiKey?: string
  instance?: string
  jellyfinServer?: string
}

export function seerrMigrationOptionsFromEnv(
  env: Record<string, string | undefined>,
): SeerrMigrationOptions | undefined {
  const url = env.LANTERN_SEERR_IMPORT_URL?.trim()
  const apiKey = env.LANTERN_SEERR_IMPORT_API_KEY?.trim()
  const instance = env.LANTERN_SEERR_IMPORT_INSTANCE?.trim()
  const jellyfinServer = env.LANTERN_SEERR_IMPORT_JELLYFIN_SERVER?.trim()
  if (!url && !apiKey && !instance && !jellyfinServer) return undefined
  return {
    url: url || undefined,
    apiKey: apiKey || undefined,
    instance: instance || undefined,
    jellyfinServer: jellyfinServer || undefined,
  }
}

export type SeerrConfig = {
  base: URL
  key: string
  instance: string
  jellyfinServer: string | null
  revision: string
}

export type SeerrConfiguration =
  { state: 'off' } | { state: 'invalid'; problem: string } | { state: 'ready'; config: SeerrConfig }

const INSTANCE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const HEX32 = /^[a-f0-9]{32}$/

export function seerrConfiguration(store: Store): SeerrConfiguration {
  const options = (store.options as { seerrMigration?: SeerrMigrationOptions }).seerrMigration
  if (!options) return { state: 'off' }
  const invalid = (problem: string) => ({ state: 'invalid' as const, problem })
  if (!options.url || !options.apiKey || !options.instance)
    return invalid(
      'Set the Seerr import address, API key and Seerr instance identity together, then restart Lantern.',
    )
  let base: URL
  try {
    base = new URL(options.url)
  } catch {
    return invalid('The Seerr import address is not a valid address.')
  }
  if (
    !['http:', 'https:'].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    return invalid('The Seerr import address must be a plain http(s) address without credentials.')
  base.pathname = base.pathname.replace(/\/+$/, '') + '/'
  if (!/^[A-Za-z0-9+/=._~-]{16,512}$/.test(options.apiKey))
    return invalid('The Seerr import API key is malformed.')
  const instance = options.instance.toLowerCase()
  if (!INSTANCE.test(instance)) return invalid('The Seerr instance identity is malformed.')
  const jellyfinServer = options.jellyfinServer
    ? options.jellyfinServer.replaceAll('-', '').toLowerCase()
    : null
  if (jellyfinServer !== null && !HEX32.test(jellyfinServer))
    return invalid('The Jellyfin server identity for Seerr people is malformed.')
  return {
    state: 'ready',
    config: {
      base,
      key: options.apiKey,
      instance,
      jellyfinServer,
      revision: digest(JSON.stringify(['seerr-1', base.href, instance, jellyfinServer])),
    },
  }
}

export function seerrMigrationConfiguration(store: Store): SeerrMigrationConfiguration {
  const configured = seerrConfiguration(store)
  if (configured.state !== 'ready') return configured
  return { state: 'ready', jellyfinLinks: configured.config.jellyfinServer !== null }
}

const UNREACHABLE = 'Seerr could not be reached. Check that it is running, then try again.'
const UNANSWERED = 'Seerr could not answer this read. Try again shortly.'
const REFUSED =
  'Seerr refused Lantern’s key. Check the Seerr import API key in the server settings.'
const UNEXPECTED = 'Seerr answered in a way Lantern does not understand.'

export type SeerrFailureKind =
  'server-error' | 'busy' | 'refused' | 'rejected' | 'unreachable' | 'unexpected' | 'intermediary'

export type SeerrReadTarget = { kind: 'movie' | 'series'; tmdbId: number }

export const INTERMEDIARY_MARKER = 'x-pilot-guard'

export class SeerrSourceError extends HttpError {
  kind: SeerrFailureKind
  sourceStatus: number | null
  target: SeerrReadTarget | null
  readBefore: SeerrReadTarget[] = []
  constructor(
    kind: SeerrFailureKind,
    sourceStatus: number | null,
    message: string,
    target: SeerrReadTarget | null,
  ) {
    super(502, message)
    this.kind = kind
    this.sourceStatus = sourceStatus
    this.target = target
  }
}

function failureKind(response: Response): SeerrFailureKind {
  if (response.headers.has(INTERMEDIARY_MARKER)) return 'intermediary'
  if (response.status === 401 || response.status === 403) return 'refused'
  if (response.status === 429) return 'busy'
  if (response.status >= 500 && response.status <= 599) return 'server-error'
  return 'rejected'
}

async function readBounded(response: Response, limit: number) {
  const reader = response.body?.getReader()
  if (!reader) fail(502, UNEXPECTED)
  const chunks: Uint8Array[] = []
  let length = 0
  for (;;) {
    const { done, value } = await reader!.read()
    if (done) break
    length += value.length
    if (length > limit) {
      await reader!.cancel()
      fail(502, 'Seerr sent more data than Lantern accepts for one read.')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const PATH =
  /^api\/v1\/(?:settings\/public|settings\/radarr|settings\/sonarr|overrideRule|user|user\/[1-9]\d{0,9}\/watchlist|request|request\/[1-9]\d{0,9}|movie\/[1-9]\d{0,9}|tv\/[1-9]\d{0,9})$/

export async function seerrGet(
  store: Store,
  config: SeerrConfig,
  path: string,
  query: Record<string, string> = {},
  limit: number = LIMITS.pageBytes,
  target: SeerrReadTarget | null = null,
): Promise<unknown | null> {
  if (!PATH.test(path)) fail(500, UNEXPECTED)
  const url = new URL(path, config.base)
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
  let response: Response
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: { 'X-Api-Key': config.key, Accept: 'application/json' },
      redirect: 'error',
      signal: executionSignal(store, LIMITS.timeoutMs),
    })
  } catch {
    throw new SeerrSourceError('unreachable', null, UNREACHABLE, target)
  }
  const marked = response.headers.has(INTERMEDIARY_MARKER)
  if (response.status === 404 && !marked) {
    await response.body?.cancel()
    return null
  }
  if (!response.ok || marked) {
    await response.body?.cancel()
    const kind = failureKind(response)
    throw new SeerrSourceError(
      kind,
      response.status,
      response.status === 401 || response.status === 403 ? REFUSED : UNANSWERED,
      target,
    )
  }
  try {
    return JSON.parse(await readBounded(response, limit))
  } catch (error) {
    throw new SeerrSourceError(
      'unexpected',
      response.status,
      error instanceof HttpError ? error.message : UNEXPECTED,
      target,
    )
  }
}

const sourceId = z
  .union([z.number().int().positive().max(2147483647), z.string().regex(/^[1-9]\d{0,9}$/)])
  .transform((value) => String(Number(value)))
const timestamp = z
  .string()
  .max(40)
  .refine((value) => Number.isFinite(Date.parse(value)))
const optionalText = (max: number) =>
  z
    .string()
    .nullish()
    .transform((value) => (value ? value.slice(0, max) : null))
const REQUEST_STATUSES: Record<number, SeerrRequestStatus> = {
  1: 'pending',
  2: 'approved',
  3: 'declined',
  4: 'failed',
  5: 'completed',
}
const MEDIA_STATUSES: Record<number, SeerrMediaStatus> = {
  1: 'unknown',
  2: 'pending',
  3: 'processing',
  4: 'partially-available',
  5: 'available',
  6: 'blocklisted',
  7: 'deleted',
}
const requestStatus = z
  .number()
  .int()
  .refine((n) => n in REQUEST_STATUSES)
  .transform((n) => REQUEST_STATUSES[n])
const mediaStatus = z
  .number()
  .int()
  .nullish()
  .transform((n) => (n != null && n in MEDIA_STATUSES ? MEDIA_STATUSES[n] : 'unknown'))
const USER_TYPES: Record<number, SourceUser['kind']> = {
  1: 'plex',
  2: 'local',
  3: 'jellyfin',
  4: 'emby',
}

const userSchema = z.object({
  id: sourceId,
  displayName: optionalText(200),
  username: optionalText(200),
  jellyfinUsername: optionalText(200),
  plexUsername: optionalText(200),
  jellyfinUserId: z
    .string()
    .nullish()
    .transform((value) => {
      const v = value?.replaceAll('-', '').toLowerCase()
      return v && HEX32.test(v) ? v : null
    }),
  userType: z
    .number()
    .int()
    .nullish()
    .transform((n): SourceUser['kind'] => (n != null && n in USER_TYPES ? USER_TYPES[n] : 'other')),
})

export type SourceUser = {
  id: string
  name: string
  username: string | null
  jellyfinUserId: string | null
  kind: 'plex' | 'local' | 'jellyfin' | 'emby' | 'other'
}

const withoutAddress = (value: string | null) => (value && !value.includes('@') ? value : null)

const toUser = (u: z.output<typeof userSchema>): SourceUser => ({
  id: u.id,
  name:
    withoutAddress(u.displayName) ||
    withoutAddress(u.username) ||
    withoutAddress(u.jellyfinUsername) ||
    withoutAddress(u.plexUsername) ||
    `Seerr person ${u.id}`,
  username: withoutAddress(u.username || u.jellyfinUsername || u.plexUsername || null),
  jellyfinUserId: u.jellyfinUserId,
  kind: u.userType,
})

const requestSchema = z.object({
  id: sourceId,
  status: requestStatus,
  type: z.enum(['movie', 'tv']),
  is4k: z.boolean().nullish(),
  createdAt: timestamp,
  updatedAt: timestamp,
  media: z.object({
    id: sourceId,
    tmdbId: z.number().int().positive().max(2147483647),
    tvdbId: z.number().int().positive().max(2147483647).nullish(),
    imdbId: z
      .string()
      .regex(/^tt\d{1,12}$/)
      .nullish()
      .catch(null),
    mediaType: z.enum(['movie', 'tv']),
    status: mediaStatus,
    status4k: mediaStatus,
  }),
  seasons: z
    .array(
      z.object({
        seasonNumber: z.number().int().min(0).max(999),
        status: requestStatus,
      }),
    )
    .max(200)
    .nullish(),
  requestedBy: userSchema,
  modifiedBy: userSchema.nullish(),
})

export type SourceRequest = {
  id: string
  kind: 'movie' | 'series'
  status: SeerrRequestStatus
  quality: 'standard' | '4k'
  createdAt: string
  updatedAt: string
  mediaId: string
  tmdbId: number
  tvdbId: number | null
  imdbId: string | null
  availability: SeerrMediaStatus
  seasons: { season: number; status: SeerrRequestStatus }[]
  requestedBy: SourceUser
  modifiedBy: SourceUser | null
}

export function parseSourceRequest(raw: unknown): SourceRequest | null {
  const parsed = requestSchema.safeParse(raw)
  if (!parsed.success) return null
  const r = parsed.data
  if ((r.type === 'movie') !== (r.media.mediaType === 'movie')) return null
  const quality = r.is4k ? '4k' : 'standard'
  const seasons = [...new Map((r.seasons ?? []).map((s) => [s.seasonNumber, s])).values()]
    .map((s) => ({ season: s.seasonNumber, status: s.status }))
    .sort((a, b) => a.season - b.season)
  if (r.type === 'tv' && !seasons.length) return null
  return {
    id: r.id,
    kind: r.type === 'movie' ? 'movie' : 'series',
    status: r.status,
    quality,
    createdAt: new Date(r.createdAt).toISOString(),
    updatedAt: new Date(r.updatedAt).toISOString(),
    mediaId: r.media.id,
    tmdbId: r.media.tmdbId,
    tvdbId: r.media.tvdbId ?? null,
    imdbId: r.media.imdbId ?? null,
    availability: quality === '4k' ? r.media.status4k : r.media.status,
    seasons: r.type === 'movie' ? [] : seasons,
    requestedBy: toUser(r.requestedBy),
    modifiedBy: r.modifiedBy ? toUser(r.modifiedBy) : null,
  }
}

export function sourceRequestFingerprint(request: SourceRequest) {
  return digest(JSON.stringify(request))
}

export const ROUTE_VERSION = 1
const ROUTE_ID_MAX = 2147483647
const ROUTE_FOLDER_MAX = 1024
const ROUTE_TAGS_MAX = 100
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/

export type StoredRouteFact =
  | { f: 'value'; v: number | string | number[] }
  | { f: 'unset' | 'absent' | 'unreadable' | 'not-applicable' }

export type SourceRoute = {
  canonical: string
  digest: string
  state: SeerrRouteState
}

const routeId = (min: number) => (value: unknown) =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= ROUTE_ID_MAX
    ? (value as number)
    : undefined

const routeFolder = (value: unknown) =>
  typeof value === 'string' &&
  value.length >= 1 &&
  value.length <= ROUTE_FOLDER_MAX &&
  !CONTROL_CHARACTER.test(value)
    ? value
    : undefined

const routeTags = (value: unknown) =>
  Array.isArray(value) &&
  value.length <= ROUTE_TAGS_MAX &&
  value.every((tag) => routeId(0)(tag) !== undefined)
    ? (value as number[]).map(Number)
    : undefined

function routeFact(
  raw: Record<string, unknown>,
  key: string,
  read: (value: unknown) => number | string | number[] | undefined,
): StoredRouteFact {
  if (!Object.hasOwn(raw, key)) return { f: 'absent' }
  if (raw[key] === null) return { f: 'unset' }
  const value = read(raw[key])
  return value === undefined ? { f: 'unreadable' } : { f: 'value', v: value }
}

export function routeStateOf(facts: StoredRouteFact[]): SeerrRouteState {
  if (facts.some((fact) => fact.f === 'unreadable')) return 'malformed'
  if (facts.some((fact) => fact.f === 'value')) return 'recorded'
  if (facts.some((fact) => fact.f === 'absent')) return 'incomplete'
  return 'no-choice'
}

export function sourceRoute(raw: unknown, kind: SourceRequest['kind']): SourceRoute {
  const record =
    raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {}
  const fields = {
    serverId: routeFact(record, 'serverId', routeId(0)),
    profileId: routeFact(record, 'profileId', routeId(1)),
    rootFolder: routeFact(record, 'rootFolder', routeFolder),
    languageProfileId:
      kind === 'series'
        ? routeFact(record, 'languageProfileId', routeId(1))
        : ({ f: 'not-applicable' } as const),
    tags: routeFact(record, 'tags', routeTags),
  }
  const canonical = JSON.stringify({ v: ROUTE_VERSION, kind, fields })
  return {
    canonical,
    digest: digest(canonical),
    state: routeStateOf(Object.values(fields).filter((fact) => fact.f !== 'not-applicable')),
  }
}

const pageSchema = z.object({
  pageInfo: z.object({ results: z.number().int().min(0).max(10_000_000) }),
  results: z.array(z.unknown()).max(LIMITS.pageSize),
})

export async function sourceInstance(store: Store, config: SeerrConfig) {
  const raw = await seerrGet(store, config, 'api/v1/settings/public')
  const parsed = z
    .object({
      plexClientIdentifier: z.string().max(64),
      applicationTitle: z.string().max(200).nullish(),
    })
    .safeParse(raw)
  if (!parsed.success) fail(502, UNEXPECTED)
  return {
    instance: parsed.data!.plexClientIdentifier.toLowerCase(),
    name: parsed.data!.applicationTitle?.trim() || 'Seerr',
  }
}

export async function sourceUsersPage(store: Store, config: SeerrConfig, skip: number) {
  const raw = await seerrGet(store, config, 'api/v1/user', {
    take: String(LIMITS.pageSize),
    skip: String(skip),
    sort: 'created',
    sortDirection: 'asc',
  })
  const page = pageSchema.safeParse(raw)
  if (!page.success) fail(502, UNEXPECTED)
  const users: SourceUser[] = []
  let unreadable = 0
  for (const item of page.data!.results) {
    const user = userSchema.safeParse(item)
    if (user.success) users.push(toUser(user.data))
    else unreadable++
  }
  return { total: page.data!.pageInfo.results, users, count: page.data!.results.length, unreadable }
}

export async function sourceRequestsPage(store: Store, config: SeerrConfig, skip: number) {
  const raw = await seerrGet(store, config, 'api/v1/request', {
    take: String(LIMITS.pageSize),
    skip: String(skip),
    filter: 'all',
    sort: 'added',
    sortDirection: 'asc',
  })
  const page = pageSchema.safeParse(raw)
  if (!page.success) fail(502, UNEXPECTED)
  const requests: SourceRequest[] = []
  const unreadable: string[] = []
  const routes = new Map<string, SourceRoute>()
  for (const item of page.data!.results) {
    const request = parseSourceRequest(item)
    if (request) {
      requests.push(request)
      routes.set(request.id, sourceRoute(item, request.kind))
    } else {
      const id = sourceId.safeParse((item as { id?: unknown } | null)?.id)
      if (id.success) unreadable.push(id.data)
    }
  }
  return {
    total: page.data!.pageInfo.results,
    requests,
    unreadable,
    count: page.data!.results.length,
    routes,
  }
}

export async function sourceRequest(store: Store, config: SeerrConfig, requestId: string) {
  const raw = await seerrGet(store, config, `api/v1/request/${requestId}`)
  if (raw === null) return { state: 'removed' as const }
  const request = parseSourceRequest(raw)
  return request && request.id === requestId
    ? { state: 'present' as const, request, route: sourceRoute(raw, request.kind) }
    : { state: 'unreadable' as const }
}

const titleSchema = z.object({
  id: z.number().int().positive(),
  adult: z.boolean().nullish(),
  title: z.string().max(300).nullish(),
  name: z.string().max(300).nullish(),
  originalTitle: z.string().max(300).nullish(),
  originalName: z.string().max(300).nullish(),
  originalLanguage: z.string().max(20).nullish(),
  overview: z.string().max(4000).nullish(),
  tagline: z.string().max(500).nullish(),
  status: z.string().max(100).nullish(),
  releaseDate: z.string().max(20).nullish(),
  firstAirDate: z.string().max(20).nullish(),
  runtime: z.number().nullish(),
  posterPath: z.string().max(200).nullish(),
  backdropPath: z.string().max(200).nullish(),
  genres: z
    .array(z.object({ name: z.string().max(100) }))
    .max(20)
    .nullish(),
  releases: z
    .object({
      results: z
        .array(
          z.object({
            iso_3166_1: z.string().max(4),
            release_dates: z
              .array(z.object({ certification: z.string().max(20).nullish() }))
              .max(50),
          }),
        )
        .max(300),
    })
    .nullish(),
  contentRatings: z
    .object({
      results: z
        .array(z.object({ iso_3166_1: z.string().max(4), rating: z.string().max(20).nullish() }))
        .max(300),
    })
    .nullish(),
  seasons: z
    .array(
      z.object({
        seasonNumber: z.number().int().min(0).max(999),
        episodeCount: z.number().int().min(0).max(10000),
        name: z.string().max(200).nullish(),
      }),
    )
    .max(101)
    .nullish(),
  externalIds: z
    .object({
      imdbId: z
        .string()
        .regex(/^tt\d{1,12}$/)
        .nullish()
        .catch(null),
      tvdbId: z.number().int().positive().nullish().catch(null),
    })
    .nullish(),
})

export type SourceTitle = {
  kind: 'movie' | 'series'
  tmdbId: number
  adult: boolean
  provider: Record<string, unknown>
}

function describedTitle(kind: 'movie' | 'series', tmdbId: number, t: z.infer<typeof titleSchema>) {
  return {
    kind,
    tmdbId,
    adult: t.adult === true,
    provider: {
      id: t.id,
      adult: t.adult === true,
      title: t.title ?? undefined,
      name: t.name ?? undefined,
      original_title: t.originalTitle ?? undefined,
      original_name: t.originalName ?? undefined,
      original_language: t.originalLanguage ?? undefined,
      overview: t.overview ?? '',
      tagline: t.tagline ?? '',
      status: t.status ?? '',
      release_date: t.releaseDate ?? undefined,
      first_air_date: t.firstAirDate ?? undefined,
      runtime: t.runtime ?? undefined,
      poster_path: t.posterPath ?? undefined,
      backdrop_path: t.backdropPath ?? undefined,
      genres: t.genres ?? [],
      release_dates: {
        results: (t.releases?.results ?? []).map((r) => ({
          iso_3166_1: r.iso_3166_1,
          release_dates: r.release_dates.map((d) => ({ certification: d.certification ?? '' })),
        })),
      },
      content_ratings: {
        results: (t.contentRatings?.results ?? []).map((r) => ({
          iso_3166_1: r.iso_3166_1,
          rating: r.rating ?? '',
        })),
      },
      seasons: (t.seasons ?? []).map((s) => ({
        season_number: s.seasonNumber,
        episode_count: s.episodeCount,
        name: s.name ?? '',
      })),
      external_ids: { imdb_id: t.externalIds?.imdbId ?? undefined },
    },
  } satisfies SourceTitle
}

const readTitle = (store: Store, config: SeerrConfig, kind: 'movie' | 'series', tmdbId: number) =>
  seerrGet(
    store,
    config,
    `api/v1/${kind === 'movie' ? 'movie' : 'tv'}/${tmdbId}`,
    {},
    LIMITS.detailBytes,
    { kind, tmdbId },
  )

export async function sourceTitle(
  store: Store,
  config: SeerrConfig,
  kind: 'movie' | 'series',
  tmdbId: number,
): Promise<SourceTitle | null> {
  const raw = await readTitle(store, config, kind, tmdbId)
  if (raw === null) return null
  const parsed = titleSchema.safeParse(raw)
  if (!parsed.success || parsed.data.id !== tmdbId) return null
  return describedTitle(kind, tmdbId, parsed.data)
}

export async function sourceTitleIdentities(
  store: Store,
  config: SeerrConfig,
  kind: 'movie' | 'series',
  tmdbId: number,
): Promise<{ title: SourceTitle | null; tvdbId: number | null; imdbId: string | null }> {
  const raw = await readTitle(store, config, kind, tmdbId)
  if (raw === null) return { title: null, tvdbId: null, imdbId: null }
  const parsed = titleSchema.safeParse(raw)
  if (!parsed.success || parsed.data.id !== tmdbId)
    return { title: null, tvdbId: null, imdbId: null }
  return {
    title: describedTitle(kind, tmdbId, parsed.data),
    tvdbId: kind === 'series' ? tvdbOf(raw) : null,
    imdbId: imdbOf(raw),
  }
}

const imdbOf = (raw: unknown) => {
  const value =
    raw && typeof raw === 'object' && 'externalIds' in raw
      ? (raw.externalIds as { imdbId?: unknown } | null)?.imdbId
      : undefined
  return typeof value === 'string' && /^tt\d{1,12}$/i.test(value) ? value.toLowerCase() : null
}

export type SourceTitleDetail =
  | { state: 'described'; title: SourceTitle; tvdbId: number | null }
  | { state: 'missing' }
  | { state: 'unreadable' }

const tvdbOf = (raw: unknown) => {
  const value =
    raw && typeof raw === 'object' && 'externalIds' in raw
      ? (raw.externalIds as { tvdbId?: unknown } | null)?.tvdbId
      : undefined
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 2147483647
    ? value
    : null
}

export async function sourceTitleDetail(
  store: Store,
  config: SeerrConfig,
  kind: 'movie' | 'series',
  tmdbId: number,
): Promise<SourceTitleDetail> {
  const raw = await readTitle(store, config, kind, tmdbId)
  if (raw === null) return { state: 'missing' }
  const parsed = titleSchema.safeParse(raw)
  if (!parsed.success || parsed.data.id !== tmdbId) return { state: 'unreadable' }
  if (!(kind === 'movie' ? parsed.data.title : parsed.data.name)?.trim())
    return { state: 'unreadable' }
  const seasonNumbers = (parsed.data.seasons ?? []).map((season) => season.seasonNumber)
  if (new Set(seasonNumbers).size !== seasonNumbers.length) return { state: 'unreadable' }
  return {
    state: 'described',
    title: describedTitle(kind, tmdbId, parsed.data),
    tvdbId: kind === 'series' ? tvdbOf(raw) : null,
  }
}

export type SourceWatchItem = { kind: 'movie' | 'series'; tmdbId: number }

const watchlistPageSchema = z.object({
  page: z.number().int().positive(),
  totalPages: z.number().int().nonnegative(),
  totalResults: z.number().int().nonnegative(),
  results: z.array(z.unknown()).max(200),
})

const watchItemSchema = z.object({
  tmdbId: z.number().int().positive().max(2147483647),
  mediaType: z.enum(['movie', 'tv']),
  createdAt: z.unknown().optional(),
})

export type SourceWatchlistPage = {
  page: number
  totalPages: number
  total: number
  items: SourceWatchItem[]
  unreadable: number
  fromPlex: boolean
}

export async function sourceWatchlistPage(
  store: Store,
  config: SeerrConfig,
  sourceUserId: string,
  page: number,
): Promise<SourceWatchlistPage | null> {
  if (!/^[1-9]\d{0,9}$/.test(sourceUserId) || !Number.isInteger(page) || page < 1 || page > 1000)
    fail(500, UNEXPECTED)
  const raw = await seerrGet(store, config, `api/v1/user/${sourceUserId}/watchlist`, {
    page: String(page),
  })
  if (raw === null) return null
  const parsed = watchlistPageSchema.safeParse(raw)
  if (!parsed.success) fail(502, UNEXPECTED)
  const data = parsed.data!
  const items: SourceWatchItem[] = []
  let unreadable = 0
  let fromPlex = false
  for (const entry of data.results) {
    if (entry && typeof entry === 'object' && !('createdAt' in entry)) fromPlex = true
    const item = watchItemSchema.safeParse(entry)
    if (!item.success) {
      unreadable++
      continue
    }
    items.push({
      kind: item.data.mediaType === 'tv' ? 'series' : 'movie',
      tmdbId: item.data.tmdbId,
    })
  }
  return {
    page: data.page,
    totalPages: data.totalPages,
    total: data.totalResults,
    items,
    unreadable,
    fromPlex,
  }
}

const MAX_ARR_SERVERS = 20
const MAX_OVERRIDE_RULES = 200
const ARR_SETTINGS_BYTES = 262_144
const UNKEPT_ADDRESS =
  'Seerr’s address for this server is malformed or carries credentials, so Lantern did not keep it.'
const HOSTNAME =
  /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$|^\[[0-9A-Fa-f:.]{2,45}\]$/
const BASE_PATH = /^(?:\/?[A-Za-z0-9._~-]+)*\/?$/
const arrId = z.number().int().min(0).max(2147483647)
const tagIds = z.array(arrId).max(50)

const serverFields = {
  id: arrId,
  name: z.string().max(200),
  hostname: z.string().max(255),
  port: z.number().int().min(1).max(65535),
  useSsl: z.boolean(),
  baseUrl: z.string().max(200).nullish(),
  activeProfileId: arrId,
  activeProfileName: z.string().max(200),
  activeDirectory: z.string().max(4096),
  tags: tagIds,
  is4k: z.boolean(),
  isDefault: z.boolean(),
  preventSearch: z.boolean(),
  tagRequests: z.boolean().nullish(),
  overrideRule: z.array(arrId).max(MAX_OVERRIDE_RULES).nullish(),
}
const radarrServer = z.object({ ...serverFields, minimumAvailability: z.string().max(40) })
const sonarrServer = z.object({
  ...serverFields,
  seriesType: z.string().max(40),
  animeSeriesType: z.string().max(40).nullish(),
  activeAnimeProfileId: arrId.nullish(),
  activeAnimeDirectory: z.string().max(4096).nullish(),
  animeTags: tagIds.nullish(),
  enableSeasonFolders: z.boolean(),
})
const overrideRule = z.object({
  id: arrId,
  radarrServiceId: arrId.nullish(),
  sonarrServiceId: arrId.nullish(),
  users: z.string().max(4000).nullish(),
  genre: z.string().max(4000).nullish(),
  language: z.string().max(4000).nullish(),
  keywords: z.string().max(4000).nullish(),
  profileId: arrId.nullish(),
  rootFolder: z.string().max(4096).nullish(),
  tags: z
    .string()
    .max(4000)
    .regex(/^\s*(?:\d{1,9}\s*)?(?:,\s*(?:\d{1,9}\s*)?)*$/)
    .nullish(),
})

function serverAddress(server: {
  hostname: string
  port: number
  useSsl: boolean
  baseUrl?: string | null
}) {
  const base = server.baseUrl ?? ''
  if (!HOSTNAME.test(server.hostname) || !BASE_PATH.test(base)) return null
  const path = base.replace(/^\/+/, '')
  return canonicalAddress(
    `${server.useSsl ? 'https' : 'http'}://${server.hostname}:${server.port}/${path}`,
  )
}

function sanitizedServer(
  app: ArrApp,
  server: z.infer<typeof radarrServer> | z.infer<typeof sonarrServer>,
): ArrSetupServer {
  const address = serverAddress(server)
  const series = 'enableSeasonFolders' in server ? server : null
  return {
    app,
    serverId: server.id,
    name: server.name.trim(),
    address,
    addressProblem: address ? null : UNKEPT_ADDRESS,
    is4k: server.is4k,
    isDefault: server.isDefault,
    qualityProfileId: server.activeProfileId,
    qualityProfileName: server.activeProfileName,
    rootFolderPath: server.activeDirectory,
    tags: [...new Set(server.tags)].sort((a, b) => a - b),
    searchOnAdd: !server.preventSearch,
    tagRequests: server.tagRequests === true,
    overrideRuleIds: [...new Set(server.overrideRule ?? [])].sort((a, b) => a - b),
    minimumAvailability: 'minimumAvailability' in server ? server.minimumAvailability : null,
    seasonFolder: series ? series.enableSeasonFolders : null,
    seriesType: series ? series.seriesType : null,
    anime:
      series && (series.activeAnimeProfileId != null || series.activeAnimeDirectory)
        ? {
            qualityProfileId: series.activeAnimeProfileId ?? null,
            rootFolderPath: series.activeAnimeDirectory || null,
            tags: [...new Set(series.animeTags ?? [])].sort((a, b) => a - b),
          }
        : null,
  }
}

function sanitizedRule(rule: z.infer<typeof overrideRule>): ArrSetupOverrideRule {
  const conditions = (['users', 'genre', 'language', 'keywords'] as const).filter(
    (name) => !!rule[name]?.trim(),
  )
  const tags = (rule.tags ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t !== '')
    .map(Number)
  return {
    id: rule.id,
    app: rule.radarrServiceId != null ? 'radarr' : rule.sonarrServiceId != null ? 'sonarr' : null,
    serverId: rule.radarrServiceId ?? rule.sonarrServiceId ?? null,
    conditions: [...conditions],
    qualityProfileId: rule.profileId ?? null,
    rootFolderPath: rule.rootFolder || null,
    tags: [...new Set(tags)].sort((a, b) => a - b),
  }
}

async function arrServers<T extends z.ZodTypeAny>(
  store: Store,
  config: SeerrConfig,
  app: ArrApp,
  schema: T,
): Promise<ArrSetupServer[]> {
  const raw = await seerrGet(store, config, `api/v1/settings/${app}`, {}, ARR_SETTINGS_BYTES)
  const parsed = z.array(schema).max(MAX_ARR_SERVERS).safeParse(raw)
  if (!parsed.success) fail(502, UNEXPECTED)
  return (parsed.data as z.infer<typeof radarrServer>[]).map((server) =>
    sanitizedServer(app, server),
  )
}

export async function sourceArrSettings(store: Store, config: SeerrConfig) {
  const source = await sourceInstance(store, config)
  if (source.instance !== config.instance)
    fail(409, 'This Seerr is not the instance Lantern is configured to read. Nothing was read.')
  const radarrServers = await arrServers(store, config, 'radarr', radarrServer)
  const sonarrServers = await arrServers(store, config, 'sonarr', sonarrServer)
  const rawRules = await seerrGet(store, config, 'api/v1/overrideRule', {}, ARR_SETTINGS_BYTES)
  let overrideRules: ArrSetupOverrideRule[] | null = null
  if (rawRules !== null) {
    const parsed = z.array(overrideRule).max(MAX_OVERRIDE_RULES).safeParse(rawRules)
    if (!parsed.success) fail(502, UNEXPECTED)
    overrideRules = parsed.data!.map(sanitizedRule).sort((a, b) => a.id - b.id)
  }
  return {
    instance: config.instance,
    servers: [...radarrServers, ...sonarrServers].sort(
      (a, b) => a.app.localeCompare(b.app) || a.serverId - b.serverId,
    ),
    overrideRules,
  }
}
