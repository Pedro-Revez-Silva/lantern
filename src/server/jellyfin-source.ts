/**
 * Read-only Jellyfin metadata source for reviewed imports
 * (docs/metadata-sources.md). Separate from `JELLYFIN_URL` first-login account
 * migration: configuring it never enables Jellyfin sign-in, account migration
 * or history import.
 *
 * Operator configuration only (never an HTTP field):
 *   LANTERN_JELLYFIN_IMPORT_URL        http(s) base URL, optional base path
 *   LANTERN_JELLYFIN_IMPORT_API_KEY    Jellyfin API key (Dashboard → API Keys)
 *   LANTERN_JELLYFIN_IMPORT_USER       optional Jellyfin user id (32 hex)
 *   LANTERN_JELLYFIN_IMPORT_LIBRARIES  JSON [{"library":"films","path":"/mnt/media/Movies",
 *                                       "jellyfinLibrary":"<optional 32-hex library id>"}]
 *
 * Every request is a GET built from the configured base and validated ids,
 * sends the key only in the Authorization header, follows no redirect, and
 * has a timeout and a byte limit. Replies are shape-checked; unknown fields are
 * dropped. No message ever echoes the URL, key, item paths or upstream text.
 */
import { posix } from 'node:path'
import { z } from 'zod'
import { fail, digest, HttpError, type Store } from './store.ts'
import { executionSignal } from './execution.ts'
import { resolveLibraries } from './library-sources.ts'
import { inside } from './media-paths.ts'
import { checkImage, type CheckedImage } from './artwork-store.ts'
import { LIBRARY_ID_PATTERN } from '../lib/library-sources.ts'
import { METADATA_SOURCES_LIMITS as LIMITS, type ArtworkSlot } from '../lib/metadata-sources.ts'

export type JellyfinImportOptions = {
  url?: string
  apiKey?: string
  user?: string
  /** Raw LANTERN_JELLYFIN_IMPORT_LIBRARIES JSON or parsed mappings. */
  libraries?: string | { library: string; path: string; jellyfinLibrary?: string }[]
}
export type MetadataSourcesOptions = { jellyfin?: JellyfinImportOptions }

/** Unset URL and key: feature off. Anything partial is configured but unavailable. */
export function metadataSourcesOptionsFromEnv(
  env: Record<string, string | undefined>,
): MetadataSourcesOptions | undefined {
  const url = env.LANTERN_JELLYFIN_IMPORT_URL?.trim()
  const apiKey = env.LANTERN_JELLYFIN_IMPORT_API_KEY?.trim()
  const libraries = env.LANTERN_JELLYFIN_IMPORT_LIBRARIES?.trim()
  if (!url && !apiKey && !libraries) return undefined
  return {
    jellyfin: {
      url: url || undefined,
      apiKey: apiKey || undefined,
      user: env.LANTERN_JELLYFIN_IMPORT_USER?.trim() || undefined,
      libraries: libraries || undefined,
    },
  }
}

export type JellyfinMapping = {
  library: string
  name: string
  kind: 'movies' | 'series' | 'mixed'
  /** Jellyfin-side path prefix. Server-internal. */
  remote: string
  /** Lantern library real path. Server-internal. */
  local: string
  jellyfinLibrary: string | null
  online: boolean
}
export type JellyfinConfig = {
  base: URL
  key: string
  user: string | null
  mappings: JellyfinMapping[]
  /** Digest of everything that decides what a review means; never the key itself. */
  revision: string
}

const HEX32 = /^[a-f0-9]{32}$/
const mappingSchema = z
  .object({
    library: z.string().regex(LIBRARY_ID_PATTERN),
    path: z.string().min(1).max(4096),
    jellyfinLibrary: z.string().min(32).max(36).optional(),
  })
  .strict()
const guid = (value: string) => {
  const v = value.replaceAll('-', '').toLowerCase()
  return HEX32.test(v) ? v : null
}
const cleanPrefix = (value: string) => {
  if (!value.startsWith('/') || value.includes('\0') || value.length > 4096) return null
  const trimmed = value.length > 1 ? value.replace(/\/+$/, '') : value
  return posix.normalize(trimmed) === trimmed && trimmed !== '/' ? trimmed : null
}

export type JellyfinConfiguration =
  | { state: 'off' }
  | { state: 'invalid'; problem: string }
  | { state: 'ready'; config: JellyfinConfig }

/** Validated configuration. Messages never echo URLs, keys or paths. */
export function jellyfinConfiguration(store: Store): JellyfinConfiguration {
  const options = (store.options as { metadataSources?: MetadataSourcesOptions }).metadataSources
    ?.jellyfin
  if (!options) return { state: 'off' }
  const invalid = (problem: string) => ({ state: 'invalid' as const, problem })
  if (!options.url || !options.apiKey || !options.libraries)
    return invalid(
      'Set the Jellyfin import URL, API key and library mappings together, then restart Lantern.',
    )
  let base: URL
  try {
    base = new URL(options.url)
  } catch {
    return invalid('The Jellyfin import URL is not a valid address.')
  }
  if (
    !['http:', 'https:'].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    return invalid('The Jellyfin import URL must be a plain http(s) address without credentials.')
  base.pathname = base.pathname.replace(/\/+$/, '') + '/'
  if (!/^[A-Za-z0-9._~-]{16,256}$/.test(options.apiKey))
    return invalid('The Jellyfin import API key is malformed.')
  const user = options.user ? guid(options.user) : null
  if (options.user && !user) return invalid('The Jellyfin import user id is malformed.')
  let raw: unknown = options.libraries
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    } catch {
      return invalid('The Jellyfin library mappings are not valid JSON.')
    }
  }
  const parsed = z.array(mappingSchema).min(1).max(16).safeParse(raw)
  if (!parsed.success) return invalid('The Jellyfin library mappings are malformed.')
  const libraries = resolveLibraries(store).libraries
  const mappings: JellyfinMapping[] = []
  for (const entry of parsed.data) {
    const remote = cleanPrefix(entry.path)
    if (!remote) return invalid('A Jellyfin library path must be an absolute, normalised folder.')
    const library = libraries.find((l) => l.id === entry.library)
    if (!library) return invalid('A Jellyfin mapping names a library Lantern does not have.')
    const jellyfinLibrary = entry.jellyfinLibrary ? guid(entry.jellyfinLibrary) : null
    if (entry.jellyfinLibrary && !jellyfinLibrary)
      return invalid('A Jellyfin library id is malformed.')
    if (mappings.some((m) => m.library === library.id))
      return invalid('Each Lantern library can be mapped once.')
    mappings.push({
      library: library.id,
      name: library.name,
      kind: library.kind,
      remote,
      local: library.physical ?? library.path,
      jellyfinLibrary,
      online: library.online && !library.problem && !!library.physical,
    })
  }
  const nested = (values: string[]) =>
    values.some((a, i) => values.some((b, j) => i !== j && inside(a, b)))
  if (nested(mappings.map((m) => m.remote)))
    return invalid('Jellyfin library paths must not contain one another.')
  const revision = digest(
    JSON.stringify({
      base: base.href,
      key: digest(`lantern-jellyfin-import:${options.apiKey}`),
      user,
      mappings: mappings.map((m) => [m.library, m.local, m.remote, m.jellyfinLibrary]),
    }),
  )
  return { state: 'ready', config: { base, key: options.apiKey, user, mappings, revision } }
}

// ------------------------------------------------------------------ HTTP

const TIMEOUT_MS = 15000
const JSON_BYTES = 4 * 1048576
export const JELLYFIN_UNREACHABLE = 'Jellyfin could not be reached. Nothing was changed.'
export const JELLYFIN_REFUSED =
  'Jellyfin refused the import API key. Check the server configuration.'

type Fetched = { status: number; type: string; bytes: Uint8Array }

/** One bounded GET. `path` is built by this module from validated ids only. */
export async function get(
  store: Store,
  config: JellyfinConfig,
  path: string,
  query: Record<string, string>,
  accept: string,
  maxBytes: number,
): Promise<Fetched> {
  const url = new URL(path.replace(/^\//, ''), config.base)
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
  if (url.origin !== config.base.origin || !url.pathname.startsWith(config.base.pathname))
    fail(500, JELLYFIN_UNREACHABLE)
  let response: Response
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `MediaBrowser Client="Lantern", Device="Lantern server", DeviceId="lantern-metadata-import", Version="1", Token="${config.key}"`,
        Accept: accept,
      },
      redirect: 'error',
      signal: executionSignal(store, TIMEOUT_MS),
    })
  } catch {
    return fail(502, JELLYFIN_UNREACHABLE)
  }
  try {
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      return { status: response.status, type: '', bytes: new Uint8Array() }
    }
    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {})
      return { status: 413, type: '', bytes: new Uint8Array() }
    }
    const reader = response.body?.getReader()
    if (!reader) return { status: response.status, type: '', bytes: new Uint8Array() }
    const chunks: Uint8Array[] = []
    let length = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.length
      if (length > maxBytes) {
        await reader.cancel().catch(() => {})
        return { status: 413, type: '', bytes: new Uint8Array() }
      }
      chunks.push(value)
    }
    return {
      status: response.status,
      type: response.headers.get('content-type') ?? '',
      bytes: new Uint8Array(Buffer.concat(chunks)),
    }
  } catch {
    return fail(502, JELLYFIN_UNREACHABLE)
  }
}

export async function getJson(
  store: Store,
  config: JellyfinConfig,
  path: string,
  query: Record<string, string> = {},
) {
  const reply = await get(store, config, path, query, 'application/json', JSON_BYTES)
  if (reply.status === 401 || reply.status === 403) fail(502, JELLYFIN_REFUSED)
  if (reply.status === 404) fail(404, 'Jellyfin no longer has this library or item.')
  if (reply.status !== 200) fail(502, JELLYFIN_UNREACHABLE)
  try {
    const value = JSON.parse(Buffer.from(reply.bytes).toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
    return value as Record<string, unknown>
  } catch {
    return fail(502, 'Jellyfin returned an answer Lantern could not read. Nothing was changed.')
  }
}

const shortText = (value: unknown, max: number) =>
  typeof value === 'string'
    ? value
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .trim()
        .slice(0, max)
    : ''

/** Authenticated server identity: proves the key works and pins the server id. */
export async function jellyfinServer(store: Store, config: JellyfinConfig) {
  const info = await getJson(store, config, 'System/Info')
  const id = typeof info.Id === 'string' ? guid(info.Id) : null
  if (!id) fail(502, 'Jellyfin returned an answer Lantern could not read. Nothing was changed.')
  return {
    id: id!,
    name: shortText(info.ServerName, 100) || 'Jellyfin',
    version: shortText(info.Version, 40),
  }
}

export type JellyfinItem = {
  id: string
  type: 'Movie' | 'Series' | 'Episode'
  name: string
  year: number | null
  overview: string
  genres: string[]
  path: string | null
  tmdb: number | null
  poster: string | null
  backdrop: string | null
  seriesId: string | null
  /** False when required fields were missing or malformed. */
  valid: boolean
}
const TAG = /^[A-Za-z0-9]{1,64}$/
function item(raw: unknown, type: JellyfinItem['type'], serverId: string): JellyfinItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id = typeof r.Id === 'string' ? guid(r.Id) : null
  if (!id) return null
  const server = typeof r.ServerId === 'string' ? guid(r.ServerId) : null
  const name = shortText(r.Name, 300)
  const path =
    typeof r.Path === 'string' &&
    r.Path.length <= 4096 &&
    r.Path.startsWith('/') &&
    !r.Path.includes('\0') &&
    posix.normalize(r.Path) === r.Path
      ? r.Path
      : null
  const year =
    Number.isInteger(r.ProductionYear) &&
    (r.ProductionYear as number) >= 1870 &&
    (r.ProductionYear as number) <= 2100
      ? (r.ProductionYear as number)
      : null
  const genres = Array.isArray(r.Genres)
    ? [
        ...new Set(
          r.Genres.slice(0, 30)
            .map((g) => shortText(g, 100))
            .filter(Boolean),
        ),
      ].slice(0, 20)
    : []
  const ids =
    r.ProviderIds && typeof r.ProviderIds === 'object' && !Array.isArray(r.ProviderIds)
      ? (r.ProviderIds as Record<string, unknown>)
      : {}
  const tmdbRaw = Object.entries(ids).find(([k]) => k.toLowerCase() === 'tmdb')?.[1]
  const tmdb =
    typeof tmdbRaw === 'string' && /^[1-9]\d{0,9}$/.test(tmdbRaw) && Number(tmdbRaw) <= 2147483647
      ? Number(tmdbRaw)
      : null
  const tags =
    r.ImageTags && typeof r.ImageTags === 'object' && !Array.isArray(r.ImageTags)
      ? (r.ImageTags as Record<string, unknown>)
      : {}
  const poster = typeof tags.Primary === 'string' && TAG.test(tags.Primary) ? tags.Primary : null
  const backdrops = Array.isArray(r.BackdropImageTags) ? r.BackdropImageTags : []
  const backdrop =
    typeof backdrops[0] === 'string' && TAG.test(backdrops[0]) ? (backdrops[0] as string) : null
  const seriesId = typeof r.SeriesId === 'string' ? guid(r.SeriesId) : null
  const overview = typeof r.Overview === 'string' ? r.Overview.slice(0, 4000) : ''
  return {
    id,
    type,
    name,
    year,
    overview,
    genres,
    path,
    tmdb,
    poster,
    backdrop,
    seriesId,
    valid:
      r.Type === type &&
      !!name &&
      (server === null || server === serverId) &&
      (type !== 'Episode' || !!seriesId),
  }
}

/** One bounded page of a mapped library. */
export async function jellyfinPage(
  store: Store,
  config: JellyfinConfig,
  serverId: string,
  mapping: JellyfinMapping,
  type: 'Movie' | 'Series',
  start: number,
  limit: number,
) {
  const page = await getJson(store, config, 'Items', {
    Recursive: 'true',
    IncludeItemTypes: type,
    Fields: 'Path,ProviderIds,Overview,Genres',
    SortBy: 'SortName,ProductionYear',
    SortOrder: 'Ascending',
    StartIndex: String(start),
    Limit: String(limit),
    EnableUserData: 'false',
    EnableTotalRecordCount: 'true',
    ...(mapping.jellyfinLibrary ? { ParentId: mapping.jellyfinLibrary } : {}),
    ...(config.user ? { userId: config.user } : {}),
  })
  const total = page.TotalRecordCount
  if (!Array.isArray(page.Items) || !Number.isSafeInteger(total) || (total as number) < 0)
    fail(502, 'Jellyfin returned an answer Lantern could not read. Nothing was changed.')
  if ((page.Items as unknown[]).length > limit)
    fail(502, 'Jellyfin returned an answer Lantern could not read. Nothing was changed.')
  const items = (page.Items as unknown[]).map((raw) => item(raw, type, serverId))
  return { total: total as number, items }
}

/** Every episode of one series, bounded; `null` when the series is too large to attest. */
export async function jellyfinEpisodes(
  store: Store,
  config: JellyfinConfig,
  serverId: string,
  seriesId: string,
  check: () => void,
) {
  const episodes: JellyfinItem[] = []
  for (let start = 0; ; start += 500) {
    const page = await getJson(store, config, 'Items', {
      ParentId: seriesId,
      Recursive: 'true',
      IncludeItemTypes: 'Episode',
      Fields: 'Path',
      SortBy: 'SortName',
      StartIndex: String(start),
      Limit: '500',
      EnableImages: 'false',
      EnableUserData: 'false',
      EnableTotalRecordCount: 'true',
      ...(config.user ? { userId: config.user } : {}),
    })
    check()
    const total = page.TotalRecordCount
    if (!Array.isArray(page.Items) || !Number.isSafeInteger(total) || page.Items.length > 500)
      fail(502, 'Jellyfin returned an answer Lantern could not read. Nothing was changed.')
    if ((total as number) > LIMITS.seriesEpisodes) return null
    for (const raw of page.Items as unknown[]) {
      const ep = item(raw, 'Episode', serverId)
      // Only episodes Jellyfin itself places in this series attest it.
      if (ep?.valid && ep.seriesId === seriesId) episodes.push(ep)
    }
    if ((page.Items as unknown[]).length < 500 || start + 500 >= (total as number)) break
  }
  return episodes
}

export type ArtFetch =
  { state: 'ok'; image: CheckedImage } | { state: 'none' } | { state: 'unavailable' }

/** One bounded image by its current tag. Never throws for an image problem. */
export async function jellyfinImage(
  store: Store,
  config: JellyfinConfig,
  itemId: string,
  slot: ArtworkSlot,
  tag: string | null,
): Promise<ArtFetch> {
  if (!tag) return { state: 'none' }
  if (!HEX32.test(itemId) || !TAG.test(tag)) return { state: 'unavailable' }
  try {
    const reply = await get(
      store,
      config,
      slot === 'poster' ? `Items/${itemId}/Images/Primary` : `Items/${itemId}/Images/Backdrop/0`,
      { tag, quality: '90', ...(slot === 'poster' ? { maxWidth: '780' } : { maxWidth: '1920' }) },
      'image/jpeg, image/png, image/webp',
      LIMITS.imageBytes,
    )
    if (reply.status === 401 || reply.status === 403) fail(502, JELLYFIN_REFUSED)
    if (reply.status !== 200) return { state: 'unavailable' }
    const image = checkImage(reply.bytes, reply.type)
    return image ? { state: 'ok', image } : { state: 'unavailable' }
  } catch (error) {
    if (error instanceof HttpError && error.message === JELLYFIN_REFUSED) throw error
    return { state: 'unavailable' }
  }
}

/** Local path for a Jellyfin path through exactly this mapping, or null. */
export function mapJellyfinPath(mapping: JellyfinMapping, path: string | null) {
  if (!path || !inside(mapping.remote, path) || path === mapping.remote) return null
  return posix.join(mapping.local, path.slice(mapping.remote.length + 1))
}
