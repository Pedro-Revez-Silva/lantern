import { randomBytes } from 'node:crypto'
import { routeArtwork } from '../artwork-store.ts'
import { setWatched, titleRow } from '../domain.ts'
import { setTaste, type Taste } from '../collections.ts'
import type { RecommendationSignal } from '../../lib/collections.ts'
import { requireManager } from '../domain.ts'
import { HttpError, fail, type Row, type Store } from '../store.ts'
import { episodeLibraryScopeSql, libraryScopeInlineSql } from '../library-access.ts'
import { consolidatedTitleSql } from '../title-consolidation.ts'
import type { Profile } from '../../lib/types.ts'
import { compatConfig, normalizeGuid, type JellyfinCompatConfig } from './config.ts'
import { CompatIds, ensureCompatSchema, type NativeRef } from './ids.ts'
import {
  authenticateByName,
  authenticateRequest,
  authenticateWithQuickConnect,
  authorizeQuickConnect,
  clientInfo,
  contextForDevice,
  createApiKey,
  initiateQuickConnect,
  limitAttempts,
  listApiKeys,
  logout,
  nativeCookieProfile,
  previewQuickConnect,
  quickConnectState,
  requestToken,
  revokeApiKey,
  type CompatContext,
} from './auth.ts'
import { publicSystemInfo, sessionDto, systemInfo, userDto } from './dto.ts'
import {
  genreDetail,
  genres,
  groupingOptions,
  itemCounts,
  itemFilters,
  localizationOptions,
  searchHints,
  similarItems,
  themeMedia,
} from './clients.ts'
import {
  itemVersions,
  itemVersionsFor,
  sourceListing,
  versionOwner,
  type PlayableRef,
} from './versions.ts'
import {
  parsePersonNativeId,
  personArtPath,
  seasonStills,
  stillArtPath,
  titleCredits,
} from './facts.ts'
import { routeJellyfinMigrationMedia } from '../jellyfin-migration-presentation.ts'
import {
  collectionDetail,
  collectionTitles,
  organisationView,
  organisationViews,
  playlistDetail,
  playlistEntries,
} from './organisation.ts'
import {
  MAX_PAGE,
  TICKS,
  boundedPage,
  currentArtwork,
  episodeItem,
  episodeListing,
  libraryViews,
  nativeSeason,
  ownedTitleSql,
  queryTitles,
  scopedProgressSql,
  seasonItem,
  seasonListing,
  seriesDetail,
  titleItems,
  titleRowsByIds,
  imageTag,
  verifyImageTag,
  visibleArgs,
  visibleSql,
  type ItemQuery,
} from './items.ts'
import {
  latestPlay,
  parseDeviceProfile,
  playForRequest,
  playResource,
  playbackInfo,
  plays,
  playsMediaSource,
  reportPlayback,
  retirePlay,
  stopDevicePlays,
  subtitleResource,
  subtitleTrackEvents,
  type PlaybackRequest,
} from './playback.ts'

const BODY_LIMIT = 262144
const UNSUPPORTED = [
  /^livetv(\/|$)/,
  /^library\/(refresh|virtualfolders|media\/updated|movies|series)/,
  /^plugins(\/|$)/,
  /^packages(\/|$)/,
  /^repositories(\/|$)/,
  /^scheduledtasks(\/|$)/,
  /^system\/(configuration|restart|shutdown|logs|activitylog)/,
  /^startup(\/|$)/,
  /^devices(\/|$)/,
  /^collections(\/|$)/,
  /^syncplay(\/|$)/,
  /^audio(\/|$)/,
  /^artists(\/|$)/,
  /^musicgenres(\/|$)/,
  /^persons(\/|$)/,
  /^studios(\/|$)/,
  /^notifications(\/|$)/,
  /^livestreams(\/|$)/,
  /^environment(\/|$)/,
  /^backup(\/|$)/,
  /^trickplay(\/|$)/,
  /^lyrics(\/|$)/,
  /^channels(\/|$)/,
  /^items\/[^/]+\/(remotesearch|refresh|download|file|externalidinfos|contenttype|metadataeditor|criticreviews|instantmix)/,
  /^items\/remotesearch/,
  /^videos\/[^/]+\/(additionalparts|alternatesources|live\.m3u8|main\.m3u8|master\.m3u8|hls)/,
  /^videos\/mergeversions/,
]

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,HEAD,POST,DELETE,OPTIONS',
  'Access-Control-Allow-Headers':
    'Authorization,X-Emby-Authorization,X-Emby-Token,X-MediaBrowser-Token,Content-Type,Range,Accept,Cache-Control,If-None-Match,If-Modified-Since',
  'Access-Control-Expose-Headers': 'Content-Range,Accept-Ranges,Content-Length',
  'Access-Control-Max-Age': '600',
}

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
const empty = (status = 204) =>
  new Response(null, { status, headers: { 'Cache-Control': 'no-store' } })
function problem(status: number, title: string) {
  return new Response(JSON.stringify({ type: 'about:blank', title, status }), {
    status,
    headers: {
      'Content-Type': 'application/problem+json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

async function readBody(request: Request): Promise<Row> {
  if (Number(request.headers.get('content-length')) > BODY_LIMIT) fail(413, 'Request too large.')
  const bytes = await request.arrayBuffer()
  if (bytes.byteLength > BODY_LIMIT) fail(413, 'Request too large.')
  const text = new TextDecoder().decode(bytes).trim()
  if (!text) return {}
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : fail(400, 'Expected a JSON object.')
  } catch (error) {
    if (error instanceof HttpError) throw error
    return fail(400, 'The request body is not valid JSON.')
  }
}

function field(body: Row, name: string) {
  const key = Object.keys(body).find((k) => k.toLowerCase() === name.toLowerCase())
  return key === undefined ? undefined : body[key]
}

class Query {
  private readonly values = new Map<string, string>()
  constructor(url: URL) {
    for (const [key, value] of url.searchParams) {
      const name = key.toLowerCase()
      const previous = this.values.get(name)
      this.values.set(name, previous === undefined ? value : `${previous},${value}`)
    }
  }
  text(name: string) {
    return this.values.get(name.toLowerCase()) ?? null
  }
  list(name: string) {
    const value = this.text(name)
    return value
      ? value
          .split(/[,|]/)
          .map((v) => v.trim())
          .filter(Boolean)
      : []
  }
  number(name: string) {
    const value = this.text(name)
    if (value == null || value === '') return null
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : fail(400, `${name} must be a number.`)
  }
  bool(name: string) {
    const value = this.text(name)?.toLowerCase()
    return value === 'true' ? true : value === 'false' ? false : null
  }
}

type Route = {
  store: Store
  config: JellyfinCompatConfig
  ids: CompatIds
  request: Request
  url: URL
  method: string
  parts: string[]
  lower: string
  query: Query
  basePath: string
  countedRateFamily?: string
}

function auth(route: Route) {
  return authenticateRequest(route.store, route.config, route.ids, route.request, route.url)
}

function afterBody(route: Route, context: CompatContext) {
  const current = contextForDevice(route.store, route.config, route.ids, context.device)
  if (current.profile.id !== context.profile.id)
    fail(401, 'This Jellyfin sign-in is no longer valid.')
  return current
}

function requireSelf(context: CompatContext, value: string | null | undefined) {
  if (value == null || value === '' || value.toLowerCase() === 'me') return
  if (!context.ids.matchesUser(context.profile.id, normalizeGuid(value)))
    fail(403, 'This sign-in cannot access another user.')
}

function itemQuery(query: Query): ItemQuery {
  return {
    parentId: query.text('parentId'),
    includeTypes: query.list('includeItemTypes').map((t) => t.toLowerCase()),
    excludeTypes: query.list('excludeItemTypes').map((t) => t.toLowerCase()),
    recursive: query.bool('recursive') ?? false,
    searchTerm: query.text('searchTerm'),
    sortBy: query.list('sortBy'),
    sortOrder: query.list('sortOrder'),
    startIndex: query.number('startIndex') ?? 0,
    limit: query.number('limit'),
    ids: query.text('ids') != null ? query.list('ids') : null,
    filters: query.list('filters'),
    isFavorite: query.bool('isFavorite'),
    isPlayed: query.bool('isPlayed'),
    years: query.list('years').map(Number).filter(Number.isSafeInteger),
    genres: query.list('genres'),
    genreIds: query.text('genreIds') != null ? query.list('genreIds') : null,
    studioIds: query.text('studioIds') != null ? query.list('studioIds') : null,
    officialRatings: query.text('officialRatings') != null ? query.list('officialRatings') : null,
  }
}

function titleKinds(query: ItemQuery): ('movie' | 'series')[] {
  const include = query.includeTypes ?? []
  const exclude = new Set(query.excludeTypes ?? [])
  const wanted: ('movie' | 'series')[] = []
  if ((!include.length || include.includes('movie')) && !exclude.has('movie')) wanted.push('movie')
  if ((!include.length || include.includes('series')) && !exclude.has('series'))
    wanted.push('series')
  return wanted
}

function withMediaSources(context: CompatContext, item: Row, ref: NativeRef, fields: string[]) {
  if (!fields.includes('mediasources')) return item
  if (ref.kind !== 'movie' && ref.kind !== 'episode') return item
  try {
    return {
      ...item,
      MediaSources: sourceListing(context, itemVersions(context, ref as PlayableRef)),
    }
  } catch (error) {
    if (error instanceof HttpError) return { ...item, MediaSources: [] }
    throw error
  }
}

function versionDetail(context: CompatContext, owner: PlayableRef, versionId: string) {
  const item = withCredits(context, itemFor(context, owner), owner)
  const versions = itemVersionsFor(context, owner, versionId)
  const { version } = versions.sources[0]
  const resumeAt = version.resume.completed ? 0 : version.resume.position
  return {
    ...item,
    Id: versionId,
    RunTimeTicks: version.duration > 0 ? Math.round(version.duration * TICKS) : undefined,
    UserData: {
      ...(item.UserData as Row),
      ItemId: versionId,
      Key: versionId,
      PlaybackPositionTicks: Math.round(resumeAt * TICKS),
      PlayedPercentage:
        resumeAt > 0 && version.duration > 0
          ? Math.min(100, (resumeAt / version.duration) * 100)
          : undefined,
    },
    MediaSources: sourceListing(context, versions),
  }
}

function withCredits(context: CompatContext, item: Row, ref: NativeRef) {
  if (ref.kind !== 'movie' && ref.kind !== 'series') return item
  const row = titleRow(context.store, context.profile, ref.nativeId)
  return {
    ...item,
    ...titleCredits(context, row, (itemId, slot, sha) => imageTag(context, itemId, slot, sha)),
  }
}

function scopedEpisode(context: CompatContext, id: string) {
  const { store, profile } = context
  return (
    store.one<{ title_id: string; season: number }>(
      `SELECT e.title_id,e.season FROM episodes e WHERE e.id=? AND
       ${episodeLibraryScopeSql(store, profile, 'e.id')}`,
      id,
    ) ?? fail(404, 'Item not found.')
  )
}

function itemFor(context: CompatContext, ref: NativeRef): Row {
  if (ref.kind === 'movie' || ref.kind === 'series') {
    const row = titleRow(context.store, context.profile, ref.nativeId)
    if (row.kind !== ref.kind) fail(404, 'Item not found.')
    const [item] = titleItems(context, titleRowsByIds(context.store, [row.id]))
    return item
  }
  if (ref.kind === 'season') {
    const season = nativeSeason(ref.nativeId)
    const { row, title } = seriesDetail(context, season.titleId)
    if (!title.episodes.some((e) => e.season === season.season && e.playable))
      fail(404, 'Item not found.')
    return seasonItem(context, row, title, season.season)
  }
  if (ref.kind === 'episode') {
    const episode = scopedEpisode(context, ref.nativeId)
    const { row, title } = seriesDetail(context, episode.title_id)
    return episodeItem(context, row, title, ref.nativeId)
  }
  if (ref.kind === 'library') {
    return (
      libraryViews(context).find((v) => v.Id === context.ids.id('library', ref.nativeId)) ??
      fail(404, 'Item not found.')
    )
  }
  return fail(404, 'Item not found.')
}

function itemsByIds(context: CompatContext, query: ItemQuery, fields: string[]) {
  if (query.ids!.length > 200) fail(400, 'Request at most 200 ids at once.')
  boundedPage(query)
  const items: Row[] = []
  for (const value of query.ids!) {
    const ref = context.ids.resolve(value)
    if (!ref || ref.kind === 'user' || ref.kind === 'media-source') continue
    try {
      items.push(withMediaSources(context, itemFor(context, ref), ref, fields))
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 404) throw error
    }
  }
  return pageOf(items, query)
}

function pageOf(items: Row[], query: ItemQuery) {
  const { start, limit } = boundedPage(query)
  return {
    Items: items.slice(start, start + limit),
    TotalRecordCount: items.length,
    StartIndex: start,
  }
}

function queryItems(context: CompatContext, query: ItemQuery, fields: string[]) {
  if (query.ids) return itemsByIds(context, query, fields)
  const parent = query.parentId
    ? context.ids.require(query.parentId, [
        'library',
        'series',
        'season',
        'view',
        'playlist',
        'collection',
      ])
    : null
  const include = query.includeTypes ?? []
  if (parent?.kind === 'view') return pageOf(organisationView(context, parent.nativeId), query)
  if (parent?.kind === 'playlist')
    return pageOf(
      playlistEntries(context, parent.nativeId).map((item) =>
        withPlayableSources(context, item, fields),
      ),
      query,
    )
  if (parent?.kind === 'collection')
    return pageOf(
      collectionTitles(context, parent.nativeId).map((item) =>
        withPlayableSources(context, item, fields),
      ),
      query,
    )
  if (!parent && include.length && include.every((t) => t === 'boxset' || t === 'playlist'))
    return pageOf(
      [
        ...(include.includes('boxset') ? organisationView(context, 'collections') : []),
        ...(include.includes('playlist') ? organisationView(context, 'playlists') : []),
      ],
      query,
    )
  if (parent?.kind === 'series' || parent?.kind === 'season') {
    const seriesId =
      parent.kind === 'series' ? parent.nativeId : nativeSeason(parent.nativeId).titleId
    const { row, title } = seriesDetail(context, seriesId)
    const wantsEpisodes = parent.kind === 'season' || query.recursive || include.includes('episode')
    const items = wantsEpisodes
      ? episodeListing(
          context,
          row,
          title,
          parent.kind === 'season' ? nativeSeason(parent.nativeId).season : null,
        )
      : seasonListing(context, row, title)
    return pageOf(
      items.map((item) => (wantsEpisodes ? withEpisodeSources(context, item, fields) : item)),
      query,
    )
  }
  if (
    !parent &&
    !query.recursive &&
    !include.length &&
    !query.searchTerm &&
    !query.filters?.length &&
    query.genreIds == null &&
    query.studioIds == null &&
    query.officialRatings == null
  )
    return {
      Items: libraryViews(context),
      TotalRecordCount: libraryViews(context).length,
      StartIndex: 0,
    }
  const page = queryTitles(context, query, {
    libraryId: parent?.nativeId,
    kinds: titleKinds(query),
  })
  if (!fields.includes('mediasources')) return page
  return {
    ...page,
    Items: page.Items.map((item) =>
      item.Type === 'Movie'
        ? withMediaSources(context, item, context.ids.require(item.Id, ['movie']), fields)
        : item,
    ),
  }
}

function episodeQueue(items: Row[], startItemId: string | null, adjacentTo: string | null) {
  const from = startItemId ? items.findIndex((item) => item.Id === startItemId) : 0
  const started = from < 0 ? [] : items.slice(from)
  if (!adjacentTo) return started
  const at = started.findIndex((item) => item.Id === adjacentTo)
  return at < 0 ? [] : started.slice(Math.max(0, at - 1), at + 2)
}

function withPlayableSources(context: CompatContext, item: Row, fields: string[]) {
  if (item.Type === 'Episode') return withEpisodeSources(context, item, fields)
  if (item.Type === 'Movie' && fields.includes('mediasources'))
    return withMediaSources(context, item, context.ids.require(item.Id, ['movie']), fields)
  return item
}

function withEpisodeSources(context: CompatContext, item: Row, fields: string[]) {
  return fields.includes('mediasources')
    ? withMediaSources(context, item, context.ids.require(item.Id, ['episode']), fields)
    : item
}

function onlyOtherMediaTypes(query: Query) {
  const mediaTypes = query.list('mediaTypes').map((type) => type.toLowerCase())
  return mediaTypes.length > 0 && !mediaTypes.includes('video')
}

function emptyPage(query: Query) {
  return { Items: [], TotalRecordCount: 0, StartIndex: query.number('startIndex') ?? 0 }
}

function latest(context: CompatContext, query: Query) {
  const limit = Math.min(Math.max(query.number('limit') ?? 20, 0), 100)
  const parentId = query.text('parentId')
  const parent = parentId ? context.ids.require(parentId, ['library']) : null
  const include = query.list('includeItemTypes').map((t) => t.toLowerCase())
  const page = queryTitles(
    context,
    { sortBy: ['DateCreated'], sortOrder: ['Descending'], limit, includeTypes: include },
    { libraryId: parent?.nativeId, kinds: titleKinds({ includeTypes: include }) },
  )
  return page.Items
}

function resume(context: CompatContext, query: Query) {
  const { store, profile } = context
  const { start, limit } = boundedPage({
    startIndex: query.number('startIndex') ?? 0,
    limit: query.number('limit'),
  })
  const where = `p.profile_id=? AND p.completed=0 AND p.position>0 AND ${visibleSql()} AND ${consolidatedTitleSql(store)} AND EXISTS (SELECT 1 FROM files f WHERE f.title_id=t.id AND f.present=1 AND ${libraryScopeInlineSql(store, profile)} AND ((t.kind='movie' AND f.episode_id IS NULL) OR f.episode_id=p.item_id))`
  const args = [profile.id, ...visibleArgs(profile)]
  const total = store.one<{ n: number }>(
    `SELECT COUNT(*) n FROM progress p JOIN titles t ON t.id=p.title_id WHERE ${where}`,
    ...args,
  )!.n
  const rows = store.all(
    `SELECT p.item_id,t.id title_id,t.kind FROM progress p JOIN titles t ON t.id=p.title_id WHERE ${where}
     ORDER BY p.activity_order DESC,p.updated_at DESC,p.rowid LIMIT ? OFFSET ?`,
    ...args,
    Math.min(limit, 200),
    start,
  )
  const details = new Map<string, ReturnType<typeof seriesDetail>>()
  const items = rows.flatMap((row): Row[] => {
    if (row.kind === 'movie') return titleItems(context, titleRowsByIds(store, [row.title_id]))
    const detail = details.get(row.title_id) ?? seriesDetail(context, row.title_id)
    details.set(row.title_id, detail)
    return detail.title.episodes.some((e) => e.id === row.item_id && e.playable)
      ? [episodeItem(context, detail.row, detail.title, row.item_id)]
      : []
  })
  return { Items: items, TotalRecordCount: total, StartIndex: start }
}

function nextUp(context: CompatContext, query: Query) {
  const { store, profile } = context
  const seriesFilter = query.text('seriesId')
  const series = seriesFilter ? context.ids.require(seriesFilter, ['series']).nativeId : null
  const candidates = store.all(
    `SELECT t.id FROM titles t JOIN progress p ON p.title_id=t.id AND p.profile_id=?
     WHERE t.kind='series' AND ${visibleSql()} AND (? IS NULL OR t.id=?) AND ${ownedTitleSql(store, 't', profile)}
       AND ${scopedProgressSql(store, profile)}
     GROUP BY t.id ORDER BY MAX(p.activity_order) DESC,t.id LIMIT 100`,
    profile.id,
    ...visibleArgs(profile),
    series,
    series,
  )
  const enableResumable = query.bool('enableResumable') ?? true
  const items: Row[] = []
  for (const candidate of candidates) {
    const { row, title } = seriesDetail(context, candidate.id)
    const episode = title.episodes.find((e) => e.id === title.playEpisodeId)
    if (!episode || !episode.playable || episode.completed) continue
    if (!enableResumable && episode.position > 0) continue
    if (!['start', 'resume', 'next'].includes(title.playbackAction)) continue
    items.push(episodeItem(context, row, title, episode.id))
  }
  return pageOf(items, {
    startIndex: query.number('startIndex') ?? 0,
    limit: query.number('limit'),
  })
}

function userDataFor(context: CompatContext, ref: NativeRef) {
  return (itemFor(context, ref).UserData ?? {}) as Row
}

function markPlayed(context: CompatContext, ref: NativeRef, watched: boolean) {
  const { store, profile } = context
  if (ref.kind === 'movie' || ref.kind === 'series')
    setWatched(store, profile, ref.nativeId, watched)
  else if (ref.kind === 'episode') {
    const episode =
      store.one('SELECT title_id FROM episodes WHERE id=?', ref.nativeId) ??
      fail(404, 'Item not found.')
    setWatched(store, profile, episode.title_id, watched, ref.nativeId)
  } else if (ref.kind === 'season') {
    const season = nativeSeason(ref.nativeId)
    const { title } = seriesDetail(context, season.titleId)
    for (const episode of title.episodes.filter((e) => e.season === season.season && e.playable))
      setWatched(store, profile, season.titleId, watched, episode.id)
  } else fail(404, 'Item not found.')
  return userDataFor(context, ref)
}

const unlikedTaste = (signal: RecommendationSignal): Taste =>
  signal === 'dislike' || signal === 'hide' ? signal : 'none'

function markFavorite(context: CompatContext, ref: NativeRef, favorite: boolean) {
  if (ref.kind !== 'movie' && ref.kind !== 'series')
    fail(400, 'Lantern favourites apply to movies and series only.')
  const { store, profile } = context
  titleRow(store, profile, ref.nativeId)
  if (favorite) setTaste(store, profile, ref.nativeId, 'like')
  else
    setTaste(store, profile, ref.nativeId, (current) =>
      current.liked ? unlikedTaste(current.recommendationSignal) : null,
    )
  return userDataFor(context, ref)
}

function usersList(context: CompatContext) {
  const { store, config, ids, profile } = context
  let administrator = false
  try {
    requireManager(store, profile, true)
    administrator = profile.accountId !== 'demo-household'
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
  }
  if (!administrator) return [userDto(store, config, ids, profile, context.row.last_seen_at)]
  return store
    .all(
      `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record
       FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE a.disabled=0 AND p.disabled=0 AND a.id<>'demo-household' ORDER BY a.created_at,p.rowid LIMIT 1000`,
    )
    .map((row) => {
      const ageLimit =
        row.account_age_limit == null
          ? row.age_limit
          : row.age_limit == null
            ? row.account_age_limit
            : Math.min(row.age_limit, row.account_age_limit)
      const listed: Profile = {
        id: row.id,
        accountId: row.account_id,
        accountName: row.account_name,
        name: row.name,
        avatar: row.avatar,
        ageLimit,
        canRequest: !!(row.can_request && row.account_can_request),
        canRecord: !!(row.can_record && row.account_can_record),
        locked: !!row.pin,
        isManager: !!row.is_manager,
      }
      return userDto(store, config, ids, listed)
    })
}

function playbackRequest(query: Query, body: Row): PlaybackRequest {
  const number = (name: string) => {
    const value = field(body, name) ?? query.text(name)
    if (value == null || value === '') return null
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : fail(400, `${name} must be a number.`)
  }
  const bool = (name: string) => {
    const value = field(body, name) ?? query.text(name)
    return value === false || value === 'false'
      ? false
      : value === true || value === 'true'
        ? true
        : undefined
  }
  const profile = parseDeviceProfile(field(body, 'DeviceProfile'))
  return {
    mediaSourceId:
      (field(body, 'MediaSourceId') as string | undefined) ?? query.text('mediaSourceId'),
    audioStreamIndex: number('AudioStreamIndex'),
    subtitleStreamIndex: number('SubtitleStreamIndex'),
    maxStreamingBitrate: number('MaxStreamingBitrate'),
    startTimeTicks: number('StartTimeTicks'),
    enableDirectPlay: bool('EnableDirectPlay'),
    enableTranscoding: bool('EnableTranscoding'),
    deviceProfile: profile,
  }
}

function storedProfile(context: CompatContext) {
  try {
    return parseDeviceProfile(JSON.parse(context.row.capabilities).DeviceProfile)
  } catch {
    return null
  }
}

function livePlayTag(store: Store, tag: string | null) {
  const session = tag?.toLowerCase() ?? null
  return session && plays(store).has(session) ? session : null
}

function capabilityContext(
  route: Route,
  playSessionId: string | null,
): { context: CompatContext; play: ReturnType<typeof playForRequest> | null } {
  const token = requestToken(route.request, route.url)
  if (token) {
    const context = auth(route)
    return { context, play: playSessionId ? playForRequest(context, playSessionId) : null }
  }
  const play = playSessionId ? plays(route.store).get(playSessionId.toLowerCase()) : undefined
  if (!play) return fail(401, 'Sign in to continue.')
  const context = contextForDevice(route.store, route.config, route.ids, play.device)
  return { context, play: playForRequest(context, play.id) }
}

async function images(route: Route, itemId: string, type: string) {
  const slot =
    type === 'primary' ? 'poster' : type === 'backdrop' || type === 'thumb' ? 'backdrop' : null
  if (!slot) return fail(404, 'Image not found.')
  const tag = route.query.text('tag')
  let context: CompatContext
  if (requestToken(route.request, route.url)) context = auth(route)
  else {
    if (!tag || !/^[a-f0-9]{56}$/.test(tag)) return fail(401, 'Sign in to continue.')
    const row = route.store.one<{ device_token: string }>(
      'SELECT device_token FROM jellyfin_compat_devices WHERE key_id=?',
      tag.slice(0, 32),
    )
    if (!row) return fail(401, 'Sign in to continue.')
    context = contextForDevice(route.store, route.config, route.ids, row.device_token)
  }
  const ref = context.ids.require(itemId, ['movie', 'series', 'episode', 'person'])
  if (ref.kind === 'episode' || ref.kind === 'person')
    return migratedImage(route, context, ref, slot, tag)
  const sha =
    currentArtwork(route.store, context.profile, ref.nativeId, slot) ??
    fail(404, 'Image not found.')
  const compatId = context.ids.id(ref.kind, ref.nativeId)
  if (
    tag &&
    !(
      tag.slice(0, 32) === context.row.key_id &&
      verifyImageTag(route.store, context.row.key_id, tag, compatId, slot, sha)
    )
  )
    return fail(404, 'Image not found.')
  return embeddableAcrossOrigins(
    routeArtwork(
      route.store,
      context.profile,
      route.method,
      `artwork/${ref.nativeId}/${slot}/${sha.slice(0, 32)}`,
      route.request,
    )!,
  )
}

function migratedImage(
  route: Route,
  context: CompatContext,
  ref: NativeRef,
  slot: string,
  tag: string | null,
) {
  if (slot !== 'poster') return fail(404, 'Image not found.')
  const art =
    ref.kind === 'episode' ? episodeStill(context, ref.nativeId) : personArt(context, ref.nativeId)
  if (!art) return fail(404, 'Image not found.')
  const compatId = context.ids.id(ref.kind, ref.nativeId)
  if (
    tag &&
    !(
      tag.slice(0, 32) === context.row.key_id &&
      verifyImageTag(route.store, context.row.key_id, tag, compatId, art.slot, art.sha)
    )
  )
    return fail(404, 'Image not found.')
  return embeddableAcrossOrigins(
    routeJellyfinMigrationMedia(
      route.store,
      context.profile,
      route.method,
      art.path,
      route.request,
    ) ?? fail(404, 'Image not found.'),
  )
}

function episodeStill(context: CompatContext, episodeId: string) {
  const episode = scopedEpisode(context, episodeId)
  const sha = seasonStills(context.store, episode.title_id)(episode.season, episodeId)?.still
  return sha ? { slot: 'still', sha, path: stillArtPath(episodeId, sha) } : null
}

function personArt(context: CompatContext, nativeId: string) {
  const person = parsePersonNativeId(nativeId)
  const art = person ? personArtPath(context, person) : null
  return art ? { slot: 'person', ...art } : null
}

const BITRATE_TEST_DEFAULT = 102400
const BITRATE_TEST_MAX = 10485760

function bitrateTest(query: Query) {
  const size = query.number('size') ?? BITRATE_TEST_DEFAULT
  if (!Number.isSafeInteger(size) || size < 1 || size > BITRATE_TEST_MAX)
    fail(400, `Size must be between 1 and ${BITRATE_TEST_MAX} bytes.`)
  return new Response(randomBytes(size), {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(size),
      'Cache-Control': 'no-store',
    },
  })
}

function embeddableAcrossOrigins(response: Response) {
  const headers = new Headers(response.headers)
  headers.set('Cross-Origin-Resource-Policy', 'cross-origin')
  return new Response(response.body, { status: response.status, headers })
}

async function dispatch(route: Route): Promise<Response> {
  const { store, config, ids, request, url, method, parts, lower, query, basePath } = route
  const p = parts.map((s) => s.toLowerCase())
  const is = (m: string | string[], pattern: RegExp) =>
    (Array.isArray(m) ? m : [m]).includes(method) && pattern.test(lower)

  if (is('GET', /^system\/info\/public$/)) return json(publicSystemInfo(config, url, basePath))
  if (is(['GET', 'POST'], /^system\/ping$/)) return json(config.serverName)
  if (is('GET', /^branding\/configuration$/))
    return json({ LoginDisclaimer: null, CustomCss: '', SplashscreenEnabled: false })
  if (is('GET', /^branding\/css(\.css)?$/))
    return new Response('', { headers: { 'Content-Type': 'text/css' } })
  if (is('GET', /^users\/public$/)) return json([])
  if (is('POST', /^users\/authenticatebyname$/)) {
    const body = await readBody(request)
    const client = clientInfo(request, url)
    return authenticateByName(
      store,
      field(body, 'Username'),
      field(body, 'Pw'),
      client,
      (issued) => {
        const context = contextForDevice(store, config, ids, issued.device)
        return json({
          User: userDto(store, config, ids, context.profile, Date.now()),
          SessionInfo: sessionDto(context),
          AccessToken: issued.raw,
          ServerId: config.serverId,
        })
      },
    )
  }
  if (is('GET', /^quickconnect\/enabled$/)) return json(config.quickConnect)
  if (is(['GET', 'POST'], /^quickconnect\/initiate$/))
    return json(initiateQuickConnect(store, config, clientInfo(request, url)))
  if (is('GET', /^quickconnect\/connect$/)) {
    limitAttempts(store, 'jellyfin-quick-connect-poll', 600)
    return json(quickConnectState(store, query.text('secret')))
  }
  if (is('POST', /^users\/authenticatewithquickconnect$/)) {
    const body = await readBody(request)
    const issued = authenticateWithQuickConnect(
      store,
      field(body, 'Secret'),
      clientInfo(request, url),
    )
    const context = contextForDevice(store, config, ids, issued.device)
    return json({
      User: userDto(store, config, ids, context.profile, Date.now()),
      SessionInfo: sessionDto(context),
      AccessToken: issued.raw,
      ServerId: config.serverId,
    })
  }
  if (is('GET', /^quickconnect\/authorize$/)) {
    if (!config.quickConnect) fail(401, 'Quick Connect is disabled on this server.')
    if (requestToken(request, url)) fail(405, 'Approve Quick Connect requests from Lantern.')
    const profile = nativeCookieProfile(store, request, url) ?? fail(401, 'Sign in to continue.')
    return json(previewQuickConnect(store, profile, query.text('code')))
  }
  if (is('POST', /^quickconnect\/authorize$/)) {
    if (!config.quickConnect) fail(401, 'Quick Connect is disabled on this server.')
    const token = requestToken(request, url)
    const profile = token ? auth(route).profile : nativeCookieProfile(store, request, url)
    if (!profile) fail(401, 'Sign in to continue.')
    const userId = query.text('userId')
    if (userId && normalizeGuid(userId) !== ids.id('user', profile!.id))
      fail(403, 'This sign-in cannot authorize another user.')
    const binding = request.headers.get('X-Lantern-Quick-Connect')
    if (!token && !binding) fail(409, 'Look up this code again before approving it.')
    return json(authorizeQuickConnect(store, profile!, query.text('code'), binding))
  }
  if (method === 'GET' || method === 'HEAD') {
    const image = /^items\/([^/]+)\/images\/([a-z]+)(\/\d+)?$/.exec(lower)
    if (image) return images(route, parts[1], image[2])
    const stream = /^videos\/([^/]+)\/stream(\.[a-z0-9]+)?$/.exec(lower)
    if (stream) {
      const { context, play } = capabilityContext(
        route,
        query.text('playSessionId') || livePlayTag(route.store, query.text('tag')),
      )
      const itemId = normalizeGuid(parts[1]) ?? fail(404, 'Item not found.')
      const source = query.text('mediaSourceId')
      const chosen =
        play ??
        latestPlay(context, itemId, source) ??
        fail(404, 'Request playback information first.')
      if (chosen.compatItemId !== itemId)
        fail(404, 'This playback session belongs to another item.')
      if (source && !playsMediaSource(chosen, source))
        fail(404, 'This media source does not belong to the item.')
      if (chosen.mode !== 'direct')
        fail(400, 'This playback session is transcoded. Use its TranscodingUrl.')
      return playResource(context, chosen, 'original', request)
    }
    const hls =
      /^videos\/([^/]+)\/lantern\/([a-f0-9]{32})\/(master\.m3u8|level\/\d+\.m3u8|segment\/\d+\/\d+\.ts)$/.exec(
        lower,
      )
    if (hls) {
      const { context, play } = capabilityContext(route, hls[2])
      if (play!.compatItemId !== normalizeGuid(parts[1]))
        fail(404, 'This playback session belongs to another item.')
      return playResource(context, play!, hls[3], request)
    }
    const subtitle =
      /^videos\/([^/]+)\/([^/]+)\/subtitles\/(\d+)(\/\d+)?\/stream\.([a-z0-9]+)$/.exec(lower)
    if (subtitle) {
      if (subtitle[5] !== 'vtt' && subtitle[5] !== 'js')
        fail(400, 'Lantern serves subtitles as WebVTT or JSON track events only.')
      const { context, play } = capabilityContext(route, query.text('playSessionId'))
      const itemId = normalizeGuid(parts[1]) ?? fail(404, 'Item not found.')
      const chosen =
        play ??
        latestPlay(context, itemId, parts[2]) ??
        fail(404, 'Request playback information first.')
      if (chosen.compatItemId !== itemId || !playsMediaSource(chosen, parts[2]))
        fail(404, 'This subtitle belongs to another media source.')
      const captions = await subtitleResource(context, chosen, Number(subtitle[3]), request)
      return subtitle[5] === 'js' ? subtitleTrackEvents(context, chosen, captions) : captions
    }
  }
  if (UNSUPPORTED.some((pattern) => pattern.test(lower)))
    return problem(501, 'Lantern’s Jellyfin-compatible API does not provide this feature.')

  const context = auth(route)
  const fields = query.list('fields').map((f) => f.toLowerCase())
  requireSelf(context, query.text('userId'))
  if (
    p[0] === 'users' &&
    p[1] &&
    !['me', 'authenticatebyname', 'public'].includes(p[1]) &&
    normalizeGuid(p[1])
  )
    requireSelf(context, parts[1])

  if (is('GET', /^search\/hints$/)) return json(searchHints(context, query))
  if (is('GET', /^items\/counts$/)) return json(itemCounts(context))
  if (is('GET', /^items\/filters$/)) return json(itemFilters(context, query, false))
  if (is('GET', /^items\/filters2$/)) return json(itemFilters(context, query, true))
  if (is('GET', /^genres$/)) return json(genres(context, query))
  if (method === 'GET' && /^genres\/[^/]+$/.test(lower)) return json(genreDetail(context, parts[1]))
  if (method === 'GET' && /^(?:users\/[^/]+\/)?items\/[^/]+\/similar$/.test(lower))
    return json(similarItems(context, parts.at(-2)!, query))
  const theme = /^(?:users\/[^/]+\/)?items\/[^/]+\/theme(media|songs|videos)$/.exec(lower)
  if (method === 'GET' && theme) return json(themeMedia(context, parts.at(-2)!, theme[1]))
  if (is('GET', /^(?:userviews|users\/[^/]+)\/groupingoptions$/)) return json(groupingOptions())
  const localization = /^localization\/(options|countries|cultures|parentalratings)$/.exec(lower)
  if (method === 'GET' && localization) return json(localizationOptions(localization[1]))
  if (is('GET', /^system\/info$/)) return json(systemInfo(config, url, basePath))
  if (is('GET', /^system\/endpoint$/)) return json({ IsLocal: false, IsInNetwork: false })
  if (is('GET', /^playback\/bitratetest$/)) return bitrateTest(query)
  if (is('GET', /^users\/me$/) || is('GET', /^users\/[0-9a-f-]{32,36}$/))
    return json(userDto(store, config, ids, context.profile, context.row.last_seen_at))
  if (is('GET', /^users$/)) return json(usersList(context))
  if (is('POST', /^sessions\/logout$/)) {
    stopDevicePlays(store, context.profile, context.device)
    logout(store, context)
    return empty()
  }
  if (is('GET', /^sessions$/)) return json([sessionDto(context)])
  if (is('POST', /^sessions\/capabilities(\/full)?$/)) {
    const body = lower.endsWith('/full') ? await readBody(request) : {}
    const media = field(body, 'PlayableMediaTypes')
    const capabilities = {
      PlayableMediaTypes: Array.isArray(media)
        ? media.filter((value): value is string => typeof value === 'string').slice(0, 20)
        : query.list('playableMediaTypes').slice(0, 20),
      DeviceProfile: parseDeviceProfile(field(body, 'DeviceProfile')),
    }
    const current = afterBody(route, context)
    store.run(
      'UPDATE jellyfin_compat_devices SET capabilities=? WHERE device_token=?',
      JSON.stringify(capabilities),
      current.device,
    )
    return empty()
  }
  if (is('GET', /^auth\/keys$/)) return json(listApiKeys(store, context))
  if (is('POST', /^auth\/keys$/)) {
    createApiKey(store, context, query.text('app'))
    return empty()
  }
  if (method === 'DELETE' && p[0] === 'auth' && p[1] === 'keys' && parts[2]) {
    revokeApiKey(store, context, parts[2])
    return empty()
  }
  if (
    is('GET', /^library\/mediafolders$/) ||
    is('GET', /^userviews$/) ||
    is('GET', /^users\/[^/]+\/views$/)
  ) {
    const views =
      lower === 'library/mediafolders'
        ? libraryViews(context)
        : [...libraryViews(context), ...organisationViews(context)]
    return json({ Items: views, TotalRecordCount: views.length, StartIndex: 0 })
  }
  if (is('GET', /^(users\/[^/]+\/)?items\/latest$/))
    return json(onlyOtherMediaTypes(query) ? [] : latest(context, query))
  if (is('GET', /^(useritems|users\/[^/]+\/items)\/resume$/))
    return json(onlyOtherMediaTypes(query) ? emptyPage(query) : resume(context, query))
  if (is('GET', /^shows\/nextup$/)) return json(nextUp(context, query))
  if (is('GET', /^(users\/[^/]+\/)?items$/))
    return json(
      onlyOtherMediaTypes(query) ? emptyPage(query) : queryItems(context, itemQuery(query), fields),
    )
  const detail = /^(?:users\/[^/]+\/)?items\/([^/]+)$/.exec(lower)
  if (method === 'GET' && detail) {
    const direct = ids.resolve(detail[1], [
      'movie',
      'series',
      'season',
      'episode',
      'library',
      'view',
      'playlist',
      'collection',
      'genre',
    ])
    const owner = direct ? null : versionOwner(context, detail[1])
    if (owner) return json(versionDetail(context, owner, normalizeGuid(detail[1])!))
    const ref = direct ?? fail(404, 'Item not found.')
    if (ref.kind === 'genre') return json(genreDetail(context, ref.nativeId))
    if (ref.kind === 'playlist') return json(playlistDetail(context, ref.nativeId))
    if (ref.kind === 'collection') return json(collectionDetail(context, ref.nativeId))
    if (ref.kind === 'view')
      return json(
        organisationViews(context).find((v) => v.Id === ids.id('view', ref.nativeId)) ??
          fail(404, 'Item not found.'),
      )
    return json(
      withCredits(
        context,
        withMediaSources(
          context,
          itemFor(context, ref),
          ref,
          fields.length ? fields : ['mediasources'],
        ),
        ref,
      ),
    )
  }
  if (
    method === 'GET' &&
    /^(?:users\/[^/]+\/)?items\/[^/]+\/(intros|localtrailers|specialfeatures)$/.test(lower)
  ) {
    itemFor(context, ids.require(parts.at(-2), ['movie', 'series', 'season', 'episode']))
    return json(lower.endsWith('intros') ? { Items: [], TotalRecordCount: 0, StartIndex: 0 } : [])
  }
  if (method === 'GET' && /^mediasegments\/[^/]+$/.test(lower)) {
    itemFor(context, ids.require(parts[1], ['movie', 'episode']))
    return json({ Items: [], TotalRecordCount: 0, StartIndex: 0 })
  }
  const seasons = /^shows\/([^/]+)\/seasons$/.exec(lower)
  if (method === 'GET' && seasons) {
    const ref = ids.require(seasons[1], ['series'])
    const { row, title } = seriesDetail(context, ref.nativeId)
    const items = seasonListing(context, row, title)
    return json({ Items: items, TotalRecordCount: items.length, StartIndex: 0 })
  }
  const episodes = /^shows\/([^/]+)\/episodes$/.exec(lower)
  if (method === 'GET' && episodes) {
    const ref = ids.require(episodes[1], ['series'])
    const { row, title } = seriesDetail(context, ref.nativeId)
    const seasonId = query.text('seasonId')
    const season = seasonId
      ? nativeSeason(ids.require(seasonId, ['season']).nativeId)
      : query.number('season') != null
        ? { titleId: ref.nativeId, season: query.number('season')! }
        : null
    if (season && season.titleId !== ref.nativeId)
      fail(400, 'This season belongs to another series.')
    const listed = episodeQueue(
      episodeListing(context, row, title, season?.season ?? null),
      normalizeGuid(query.text('startItemId')),
      normalizeGuid(query.text('adjacentTo')),
    )
    const items = listed.map((item) => withEpisodeSources(context, item, fields))
    return json(
      pageOf(items, { startIndex: query.number('startIndex') ?? 0, limit: query.number('limit') }),
    )
  }
  const playlistItems = /^playlists\/([^/]+)\/items$/.exec(lower)
  if (method === 'GET' && playlistItems)
    return json(
      pageOf(
        playlistEntries(context, ids.require(playlistItems[1], ['playlist']).nativeId).map((item) =>
          withPlayableSources(context, item, fields),
        ),
        { startIndex: query.number('startIndex') ?? 0, limit: query.number('limit') },
      ),
    )
  if (p[0] === 'playlists')
    return problem(501, 'Lantern’s Jellyfin-compatible API does not change playlists.')
  const info = /^items\/([^/]+)\/playbackinfo$/.exec(lower)
  if (info && (method === 'GET' || method === 'POST')) {
    const ref =
      ids.resolve(info[1], ['movie', 'episode']) ??
      versionOwner(context, info[1]) ??
      fail(404, 'Item not found.')
    const body = method === 'POST' ? await readBody(request) : {}
    const current = afterBody(route, context)
    requireSelf(current, (field(body, 'UserId') as string | undefined) ?? null)
    if (route.countedRateFamily !== 'jellyfin-playback')
      limitAttempts(store, `jellyfin-playback:${current.device}`, 30)
    const input = playbackRequest(query, body)
    input.deviceProfile ??= storedProfile(current)
    return json(
      await playbackInfo(current, ref as PlayableRef, input, normalizeGuid(info[1]) ?? undefined),
    )
  }
  const report = /^sessions\/playing(\/progress|\/stopped|\/ping)?$/.exec(lower)
  if (method === 'POST' && report) {
    const body =
      report[1] === '/ping'
        ? { PlaySessionId: query.text('playSessionId') }
        : await readBody(request)
    const phase =
      report[1] === '/progress'
        ? 'progress'
        : report[1] === '/stopped'
          ? 'stop'
          : report[1] === '/ping'
            ? 'ping'
            : 'start'
    await reportPlayback(afterBody(route, context), phase, {
      PlaySessionId: field(body, 'PlaySessionId'),
      ItemId: field(body, 'ItemId'),
      MediaSourceId: field(body, 'MediaSourceId'),
      PositionTicks: field(body, 'PositionTicks'),
    })
    return empty()
  }
  if (method === 'DELETE' && lower === 'videos/activeencodings') {
    const play = playForRequest(context, query.text('playSessionId'))
    retirePlay(store, context.profile, play)
    return empty()
  }
  const played = /^(?:userplayeditems|users\/[^/]+\/playeditems)\/([^/]+)$/.exec(lower)
  if (played && (method === 'POST' || method === 'DELETE'))
    return json(
      markPlayed(
        context,
        ids.require(played[1], ['movie', 'series', 'season', 'episode']),
        method === 'POST',
      ),
    )
  const favorite = /^(?:userfavoriteitems|users\/[^/]+\/favoriteitems)\/([^/]+)$/.exec(lower)
  if (favorite && (method === 'POST' || method === 'DELETE'))
    return json(
      markFavorite(
        context,
        ids.require(favorite[1], ['movie', 'series', 'season', 'episode']),
        method === 'POST',
      ),
    )
  const preferences = /^displaypreferences\/([^/]+)$/.exec(lower)
  if (preferences && method === 'GET')
    return json(displayPreferences(context, parts[1], query.text('client') ?? context.row.client))
  if (preferences && method === 'POST') {
    const body = await readBody(request)
    const current = afterBody(route, context)
    saveDisplayPreferences(current, parts[1], query.text('client') ?? current.row.client, body)
    return empty()
  }
  if (method === 'DELETE' || method === 'POST')
    return problem(501, 'Lantern’s Jellyfin-compatible API does not provide this feature.')
  return problem(404, 'Not found.')
}

function displayPreferences(context: CompatContext, preferenceId: string, client: string) {
  const stored = context.store.one<{ value: string }>(
    'SELECT value FROM jellyfin_compat_display_preferences WHERE profile_id=? AND preference_id=? AND client=?',
    context.profile.id,
    preferenceId.slice(0, 100),
    client.slice(0, 100),
  )
  if (stored) return JSON.parse(stored.value)
  return {
    Id: preferenceId,
    SortBy: 'SortName',
    RememberIndexing: false,
    PrimaryImageHeight: 250,
    PrimaryImageWidth: 250,
    CustomPrefs: {},
    ScrollDirection: 'Horizontal',
    ShowBackdrop: true,
    RememberSorting: false,
    SortOrder: 'Ascending',
    ShowSidebar: false,
    Client: client,
  }
}

function saveDisplayPreferences(
  context: CompatContext,
  preferenceId: string,
  client: string,
  body: Row,
) {
  const value = JSON.stringify({ ...body, Id: preferenceId, Client: client })
  if (value.length > 65536) fail(413, 'Request too large.')
  context.store.run(
    `INSERT INTO jellyfin_compat_display_preferences (profile_id,preference_id,client,value,updated_at) VALUES (?,?,?,?,?)
     ON CONFLICT(profile_id,preference_id,client) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
    context.profile.id,
    preferenceId.slice(0, 100),
    client.slice(0, 100),
    value,
    Date.now(),
  )
}

function withCors(response: Response) {
  const headers = new Headers(response.headers)
  for (const [key, value] of Object.entries(CORS_HEADERS)) headers.set(key, value)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

export function compatEnabled(store: Store) {
  try {
    return compatConfig(store) !== null
  } catch {
    return true
  }
}

export async function handleJellyfinRequest(
  store: Store,
  request: Request,
  basePath = '',
  countedRateFamily?: string,
): Promise<Response> {
  let config: JellyfinCompatConfig | null
  try {
    config = compatConfig(store)
  } catch (error) {
    return withCors(
      problem(
        error instanceof HttpError ? error.status : 503,
        'The Jellyfin-compatible API is misconfigured.',
      ),
    )
  }
  if (!config)
    return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain' } })
  if (request.method === 'OPTIONS') return withCors(empty())
  const url = new URL(request.url)
  let path = url.pathname
  if (basePath) {
    if (path.toLowerCase() !== basePath && !path.toLowerCase().startsWith(`${basePath}/`))
      return withCors(problem(404, 'Not found.'))
    path = path.slice(basePath.length)
  }
  let parts: string[]
  try {
    parts = path.split('/').filter(Boolean).map(decodeURIComponent)
  } catch {
    return withCors(problem(400, 'Invalid URL.'))
  }
  if (parts.some((part) => part.includes('/') || part === '..' || part === '.'))
    return withCors(problem(400, 'Invalid URL.'))
  try {
    ensureCompatSchema(store)
    const ids = new CompatIds(store, config)
    const response = await dispatch({
      store,
      config,
      ids,
      request,
      url,
      method: request.method === 'HEAD' ? 'GET' : request.method,
      parts,
      lower: parts.join('/').toLowerCase(),
      query: new Query(url),
      basePath,
      countedRateFamily,
    })
    if (response.ok) ids.persistCheckedUsers()
    if (request.method === 'HEAD' && response.body) {
      await response.body.cancel()
      return withCors(new Response(null, { status: response.status, headers: response.headers }))
    }
    return withCors(response)
  } catch (error) {
    if (error instanceof HttpError) return withCors(problem(error.status, error.message))
    console.error(
      'Lantern Jellyfin-compatible request failed:',
      error instanceof Error ? error.name : 'Unknown error',
    )
    return withCors(problem(500, 'Lantern could not complete this request.'))
  }
}
