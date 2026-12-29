import { createHmac, timingSafeEqual } from 'node:crypto'
import type { SQLInputValue } from 'node:sqlite'
import { titleDto, titleRow } from '../domain.ts'
import { nameKey } from '../name-order.ts'
import { resolveLibraries, ensureLibrarySchema } from '../library-sources.ts'
import { allowedLibraryIds, libraryScopeInlineSql } from '../library-access.ts'
import { artworkSchemaPresent, artworkUrl } from '../artwork-store.ts'
import { parseSeasonNativeId, seasonNativeId } from '../external-identities.ts'
import { fail, type Row, type Store } from '../store.ts'
import type { Profile, Title } from '../../lib/types.ts'
import { signingKey } from './config.ts'
import type { CompatContext } from './auth.ts'
import { selectedResume } from './versions.ts'
import { consolidatedTitleSql } from '../title-consolidation.ts'
import { seasonStills, titleRatings } from './facts.ts'

export const TICKS = 10_000_000
export const MAX_PAGE = 20000
const MAX_EXPLICIT_LIMIT = 1000
const MAX_IDS = 200

export type ItemQuery = {
  parentId?: string | null
  includeTypes?: string[]
  excludeTypes?: string[]
  recursive?: boolean
  searchTerm?: string | null
  sortBy?: string[]
  sortOrder?: string[]
  startIndex?: number
  limit?: number | null
  ids?: string[] | null
  filters?: string[]
  isFavorite?: boolean | null
  isPlayed?: boolean | null
  years?: number[]
  genres?: string[]
  genreIds?: string[] | null
  studioIds?: string[] | null
  officialRatings?: string[] | null
}

export type ItemPage = { Items: Row[]; TotalRecordCount: number; StartIndex: number }

const iso = (value: unknown) => {
  if (value == null || value === '') return null
  const text = String(value)
  const parsed = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(' ', 'T')}Z`)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null
}

export const visibleSql = (alias = 't') =>
  `(? IS NULL OR (${alias}.age_rating IS NOT NULL AND ${alias}.age_rating<=?))`
export const visibleArgs = (profile: Profile): SQLInputValue[] => [
  profile.ageLimit,
  profile.ageLimit,
]

function sourceSql(store: Store, profile?: Profile) {
  const sources = store.options.demo
    ? "f.source IN ('library','download','demo')"
    : "f.source IN ('library','download')"
  return profile ? `${sources} AND ${libraryScopeInlineSql(store, profile)}` : sources
}

export function ownedTitleSql(store: Store, alias = 't', profile?: Profile) {
  return `${consolidatedTitleSql(store, alias)} AND EXISTS (SELECT 1 FROM files f WHERE f.title_id=${alias}.id AND f.present=1 AND ${sourceSql(store, profile)})`
}

export function imageTag(context: CompatContext, itemId: string, slot: string, sha: string) {
  const mac = createHmac('sha256', signingKey(context.store))
    .update(`${context.row.key_id}\0${itemId}\0${slot}\0${sha}`)
    .digest('hex')
    .slice(0, 24)
  return `${context.row.key_id}${mac}`
}

export function verifyImageTag(
  store: Store,
  keyId: string,
  tag: string,
  itemId: string,
  slot: string,
  sha: string,
) {
  const mac = createHmac('sha256', signingKey(store))
    .update(`${keyId}\0${itemId}\0${slot}\0${sha}`)
    .digest('hex')
    .slice(0, 24)
  const given = Buffer.from(tag.slice(32))
  return given.length === mac.length && timingSafeEqual(given, Buffer.from(mac))
}

function artworkFor(store: Store, titles: Row[]) {
  const map = new Map<string, { poster?: string; backdrop?: string }>()
  if (!titles.length || !artworkSchemaPresent(store)) return map
  const ids = titles.map((t) => t.id)
  for (const row of store.all(
    `SELECT title_id,slot,sha256 FROM title_artwork WHERE title_id IN (${ids.map(() => '?').join(',')})`,
    ...ids,
  )) {
    const title = titles.find((t) => t.id === row.title_id)!
    if (title[row.slot] !== artworkUrl(row.title_id, row.slot, row.sha256)) continue
    const entry = map.get(row.title_id) ?? {}
    entry[row.slot as 'poster' | 'backdrop'] = row.sha256
    map.set(row.title_id, entry)
  }
  return map
}

export function currentArtwork(
  store: Store,
  profile: Profile,
  titleId: string,
  slot: 'poster' | 'backdrop',
) {
  const title = titleRow(store, profile, titleId)
  if (!artworkSchemaPresent(store)) return null
  const row = store.one<{ sha256: string }>(
    'SELECT sha256 FROM title_artwork WHERE title_id=? AND slot=?',
    titleId,
    slot,
  )
  return row && title[slot] === artworkUrl(titleId, slot, row.sha256) ? row.sha256 : null
}

function providerIds(row: Row) {
  const ids: Record<string, string> = {}
  try {
    const external = JSON.parse(row.external_ids || '{}')
    for (const [key, name] of [
      ['tmdb', 'Tmdb'],
      ['imdb', 'Imdb'],
      ['tvdb', 'Tvdb'],
    ] as const)
      if (typeof external[key] === 'string' || typeof external[key] === 'number')
        ids[name] = String(external[key])
  } catch {}
  if (row.tmdb_id != null) ids.Tmdb = String(row.tmdb_id)
  return ids
}

function officialRating(row: Row) {
  try {
    const certification = JSON.parse(row.tmdb_details || '{}').certification
    if (typeof certification === 'string' && certification) return certification.slice(0, 20)
  } catch {}
  return row.age_rating == null ? null : String(row.age_rating)
}

type UserState = { position: number; duration: number; completed: number; updated_at: string }

function progressFor(store: Store, profile: Profile, itemIds: string[]) {
  const map = new Map<string, UserState>()
  for (let i = 0; i < itemIds.length; i += 500) {
    const chunk = itemIds.slice(i, i + 500)
    if (!chunk.length) continue
    for (const row of store.all<UserState & { item_id: string; title_id: string }>(
      `SELECT item_id,title_id,position,duration,completed,updated_at FROM progress WHERE profile_id=? AND item_id IN (${chunk.map(() => '?').join(',')})`,
      profile.id,
      ...chunk,
    ))
      map.set(row.item_id, selectedVersionState(store, profile, row))
  }
  return map
}

function selectedVersionState(
  store: Store,
  profile: Profile,
  row: UserState & { item_id: string; title_id: string },
): UserState {
  if (row.completed || !(row.position > 0)) return row
  const resume = selectedResume(
    store,
    profile,
    row.title_id,
    row.item_id === row.title_id ? null : row.item_id,
  )
  if (!resume) return row
  return {
    ...row,
    position: resume.completed ? 0 : resume.position,
    duration: resume.duration > 0 ? resume.duration : row.duration,
  }
}

function favoritesFor(store: Store, profile: Profile, titleIds: string[]) {
  const set = new Set<string>()
  for (let i = 0; i < titleIds.length; i += 500) {
    const chunk = titleIds.slice(i, i + 500)
    if (!chunk.length) continue
    for (const row of store.all<{ title_id: string }>(
      `SELECT title_id FROM favorites WHERE profile_id=? AND title_id IN (${chunk.map(() => '?').join(',')})
       UNION SELECT title_id FROM recommendation_feedback WHERE profile_id=? AND signal='like' AND title_id IN (${chunk.map(() => '?').join(',')})`,
      profile.id,
      ...chunk,
      profile.id,
      ...chunk,
    ))
      set.add(row.title_id)
  }
  return set
}

function seriesCounts(store: Store, profile: Profile, seriesIds: string[]) {
  const map = new Map<string, { episodes: number; played: number; seasons: number }>()
  for (let i = 0; i < seriesIds.length; i += 500) {
    const chunk = seriesIds.slice(i, i + 500)
    if (!chunk.length) continue
    for (const row of store.all(
      `SELECT e.title_id,COUNT(*) episodes,COUNT(DISTINCT e.season) seasons,
        SUM(CASE WHEN EXISTS (SELECT 1 FROM progress p WHERE p.profile_id=? AND p.item_id=e.id AND p.completed=1) THEN 1 ELSE 0 END) played
       FROM episodes e WHERE e.title_id IN (${chunk.map(() => '?').join(',')})
       AND EXISTS (SELECT 1 FROM files f WHERE f.episode_id=e.id AND f.present=1 AND ${sourceSql(store, profile)}) GROUP BY e.title_id`,
      profile.id,
      ...chunk,
    ))
      map.set(row.title_id, { episodes: row.episodes, played: row.played, seasons: row.seasons })
  }
  return map
}

export function userData(
  id: string,
  state: UserState | undefined,
  favorite: boolean,
  extra: Row = {},
) {
  const position = state && !state.completed ? Math.round(state.position * TICKS) : 0
  return {
    PlaybackPositionTicks: position,
    PlayCount: state?.completed ? 1 : 0,
    IsFavorite: favorite,
    Played: !!state?.completed,
    Key: id,
    ItemId: id,
    PlayedPercentage:
      state && !state.completed && state.duration > 0
        ? Math.min(100, (state.position / state.duration) * 100)
        : undefined,
    LastPlayedDate: state ? iso(state.updated_at) : undefined,
    ...extra,
  }
}

function baseTitle(context: CompatContext, row: Row) {
  return {
    Name: row.name,
    ServerId: context.config.serverId,
    Id: context.ids.id(row.kind === 'series' ? 'series' : 'movie', row.id),
    SortName: String(row.name).toLowerCase(),
    DateCreated: iso(row.created_at),
    CanDelete: false,
    CanDownload: false,
    ProductionYear: row.year || undefined,
    PremiereDate: row.year ? `${row.year}-01-01T00:00:00.0000000Z` : undefined,
    Overview: row.overview || undefined,
    Genres: JSON.parse(row.genres || '[]'),
    OfficialRating: officialRating(row) ?? undefined,
    ProviderIds: providerIds(row),
    PlayAccess: 'Full',
    LocationType: 'FileSystem',
    EnableMediaSourceDisplay: true,
  }
}

export function titleItems(context: CompatContext, rows: Row[], parentId?: string) {
  const { store, profile } = context
  const art = artworkFor(store, rows)
  const states = progressFor(
    store,
    profile,
    rows.filter((r) => r.kind === 'movie').map((r) => r.id),
  )
  const favorites = favoritesFor(
    store,
    profile,
    rows.map((r) => r.id),
  )
  const counts = seriesCounts(
    store,
    profile,
    rows.filter((r) => r.kind === 'series').map((r) => r.id),
  )
  const ratings = titleRatings(store, rows)
  return rows.map((row) => {
    const base = { ...baseTitle(context, row), ...ratings(row.id) }
    const images = art.get(row.id) ?? {}
    const imageTags: Record<string, string> = {}
    if (images.poster) imageTags.Primary = imageTag(context, base.Id, 'poster', images.poster)
    const backdrops = images.backdrop
      ? [imageTag(context, base.Id, 'backdrop', images.backdrop)]
      : []
    if (row.kind === 'series') {
      const count = counts.get(row.id) ?? { episodes: 0, played: 0, seasons: 0 }
      return {
        ...base,
        Type: 'Series',
        IsFolder: true,
        ParentId: parentId,
        ChildCount: count.seasons,
        RecursiveItemCount: count.episodes,
        ImageTags: imageTags,
        BackdropImageTags: backdrops,
        UserData: userData(base.Id, undefined, favorites.has(row.id), {
          UnplayedItemCount: count.episodes - count.played,
          Played: count.episodes > 0 && count.played === count.episodes,
          PlayCount: 0,
        }),
      }
    }
    return {
      ...base,
      Type: 'Movie',
      IsFolder: false,
      MediaType: 'Video',
      VideoType: 'VideoFile',
      ParentId: parentId,
      RunTimeTicks: row.duration > 0 ? Math.round(row.duration * TICKS) : undefined,
      ImageTags: imageTags,
      BackdropImageTags: backdrops,
      UserData: userData(base.Id, states.get(row.id), favorites.has(row.id)),
    }
  })
}

export function seasonItem(context: CompatContext, series: Row, title: Title, number: number) {
  const season = title.seasons.find((s) => s.number === number)
  const episodes = title.episodes.filter((e) => e.season === number && !!e.playable)
  const id = context.ids.id('season', seasonNativeId(series.id, number))
  const seriesId = context.ids.id('series', series.id)
  const played = episodes.filter((e) => e.completed).length
  return {
    Name: season?.name ?? (number === 0 ? 'Specials' : `Season ${number}`),
    ServerId: context.config.serverId,
    Id: id,
    Type: 'Season',
    IsFolder: true,
    IndexNumber: number,
    SeriesId: seriesId,
    SeriesName: series.name,
    ParentId: seriesId,
    LocationType: 'FileSystem',
    ChildCount: episodes.length,
    ImageTags: {},
    BackdropImageTags: [],
    UserData: userData(id, undefined, false, {
      UnplayedItemCount: episodes.length - played,
      Played: episodes.length > 0 && played === episodes.length,
    }),
  }
}

export function episodeItem(
  context: CompatContext,
  series: Row,
  title: Title,
  episodeId: string,
  states?: Map<string, UserState>,
  stills = seasonStills(context.store, series.id),
) {
  const episode = title.episodes.find((e) => e.id === episodeId) ?? fail(404, 'Item not found.')
  const migrated = stills(episode.season, episode.id)
  const id = context.ids.id('episode', episode.id)
  const seriesId = context.ids.id('series', series.id)
  const seasonId = context.ids.id('season', seasonNativeId(series.id, episode.season))
  const season = title.seasons.find((s) => s.number === episode.season)
  const state = states
    ? states.get(episode.id)
    : progressFor(context.store, context.profile, [episode.id]).get(episode.id)
  const playable = !!episode.playable
  return {
    Name: migrated?.name || episode.name,
    ServerId: context.config.serverId,
    Id: id,
    Type: 'Episode',
    IsFolder: false,
    MediaType: 'Video',
    VideoType: 'VideoFile',
    IndexNumber: episode.number,
    ParentIndexNumber: episode.season,
    SeriesId: seriesId,
    SeriesName: series.name,
    SeasonId: seasonId,
    SeasonName: season?.name ?? `Season ${episode.season}`,
    ParentId: seasonId,
    DateCreated: iso(series.created_at),
    RunTimeTicks: episode.duration > 0 ? Math.round(episode.duration * TICKS) : undefined,
    LocationType: playable ? 'FileSystem' : 'Virtual',
    PlayAccess: 'Full',
    CanDelete: false,
    CanDownload: false,
    HasSubtitles: episode.subtitles.length > 0,
    Overview: migrated?.overview || undefined,
    ProviderIds: {},
    ImageTags: migrated?.still ? { Primary: imageTag(context, id, 'still', migrated.still) } : {},
    BackdropImageTags: [],
    SeriesPrimaryImageTag: undefined,
    UserData: userData(id, state, false),
  }
}

export function seriesDetail(context: CompatContext, seriesId: string) {
  const row = titleRow(context.store, context.profile, seriesId)
  if (row.kind !== 'series') fail(404, 'Item not found.')
  return { row, title: titleDto(context.store, context.profile, row) }
}

export function libraryViews(context: CompatContext) {
  ensureLibrarySchema(context.store)
  const allowed = allowedLibraryIds(context.store, context.profile)
  return resolveLibraries(context.store)
    .libraries.filter(
      (library) =>
        library.online && !library.problem && (allowed === null || allowed.has(library.id)),
    )
    .map((library) => ({
      Name: library.name,
      ServerId: context.config.serverId,
      Id: context.ids.id('library', library.id),
      Type: 'CollectionFolder',
      CollectionType:
        library.kind === 'movies' ? 'movies' : library.kind === 'series' ? 'tvshows' : undefined,
      IsFolder: true,
      LocationType: 'FileSystem',
      ImageTags: {},
      BackdropImageTags: [],
      PlayAccess: 'Full',
      DisplayPreferencesId: context.ids.id('library', library.id),
    }))
}

export function scopedProgressSql(store: Store, profile: Profile) {
  const fileScope = libraryScopeInlineSql(store, profile)
  return fileScope === '1'
    ? '1'
    : `(p.item_id=t.id OR EXISTS (SELECT 1 FROM files f WHERE f.title_id=t.id
        AND f.episode_id=p.item_id AND f.present=1 AND ${fileScope}))`
}

const nameSortRegistered = new WeakSet<Store>()

function registerNameSort(store: Store) {
  if (nameSortRegistered.has(store)) return
  store.db.function('lantern_name', { deterministic: true }, (name, normalized) => {
    const text = Buffer.from(name as Uint8Array).toString()
    return Buffer.from(normalized ? nameKey(text) : text, 'utf16le').swap16()
  })
  nameSortRegistered.add(store)
}

const nameSortSql = (direction: string) => [
  `lantern_name(CAST(t.name AS BLOB), 1) ${direction}`,
  `lantern_name(CAST(t.name AS BLOB), 0) ${direction}`,
]

function sortSql(sortBy: string[], sortOrder: string[], progressScope: string) {
  const columns: string[] = []
  sortBy.forEach((name, index) => {
    const direction = /^desc/i.test(sortOrder[index] ?? sortOrder[0] ?? '') ? 'DESC' : 'ASC'
    const key = name.toLowerCase()
    const column =
      key === 'productionyear' || key === 'premieredate'
        ? 't.year'
        : key === 'datecreated' || key === 'datelastcontentadded'
          ? 't.created_at'
          : key === 'runtime'
            ? 't.duration'
            : key === 'dateplayed'
              ? `(SELECT MAX(p.activity_order) FROM progress p WHERE p.profile_id=? AND p.title_id=t.id AND ${progressScope})`
              : key === 'random'
                ? 'RANDOM()'
                : null
    columns.push(...(column ? [`${column} ${direction}`] : nameSortSql(direction)))
  })
  return columns.length ? columns : nameSortSql('ASC')
}

export function boundedPage(query: ItemQuery) {
  const start = Math.max(0, Math.min(Number(query.startIndex) || 0, 1_000_000))
  const explicit = query.limit != null && Number.isFinite(query.limit)
  if (explicit && (query.limit! < 0 || query.limit! > MAX_EXPLICIT_LIMIT))
    fail(400, `Limit must be between 0 and ${MAX_EXPLICIT_LIMIT}.`)
  return { start, limit: explicit ? Math.floor(query.limit!) : MAX_PAGE }
}

export function queryTitles(
  context: CompatContext,
  query: ItemQuery,
  scope: { libraryId?: string; kinds: ('movie' | 'series')[] },
): ItemPage {
  const { store, profile } = context
  const { start, limit } = boundedPage(query)
  if (!scope.kinds.length) return { Items: [], TotalRecordCount: 0, StartIndex: start }
  const where = [
    `t.kind IN (${scope.kinds.map(() => '?').join(',')})`,
    visibleSql(),
    scope.libraryId
      ? `${consolidatedTitleSql(store)} AND EXISTS (SELECT 1 FROM files f WHERE f.title_id=t.id AND f.present=1 AND f.library_id=? AND ${sourceSql(store, profile)})`
      : ownedTitleSql(store, 't', profile),
  ]
  const args: SQLInputValue[] = [...scope.kinds, ...visibleArgs(profile)]
  if (scope.libraryId) args.push(scope.libraryId)
  if (query.searchTerm) {
    where.push("t.name LIKE ? ESCAPE '\\'")
    args.push(`%${query.searchTerm.slice(0, 100).replace(/[\\%_]/g, (c) => `\\${c}`)}%`)
  }
  if (query.ids) {
    if (query.ids.length > MAX_IDS) fail(400, `Request at most ${MAX_IDS} ids at once.`)
    const native = query.ids
      .map((value) => context.ids.resolve(value))
      .filter((ref) => ref && (ref.kind === 'movie' || ref.kind === 'series'))
      .map((ref) => ref!.nativeId)
    if (!native.length) return { Items: [], TotalRecordCount: 0, StartIndex: start }
    where.push(`t.id IN (${native.map(() => '?').join(',')})`)
    args.push(...native)
  }
  const filters = new Set((query.filters ?? []).map((f) => f.toLowerCase()))
  if (query.isFavorite === true) filters.add('isfavorite')
  if (query.isPlayed === true) filters.add('isplayed')
  if (query.isPlayed === false) filters.add('isunplayed')
  if (filters.has('isfavorite')) {
    where.push(
      "(EXISTS (SELECT 1 FROM favorites fv WHERE fv.profile_id=? AND fv.title_id=t.id) OR EXISTS (SELECT 1 FROM recommendation_feedback rf WHERE rf.profile_id=? AND rf.title_id=t.id AND rf.signal='like'))",
    )
    args.push(profile.id, profile.id)
  }
  const played = `(CASE WHEN t.kind='movie' THEN EXISTS (SELECT 1 FROM progress p WHERE p.profile_id=? AND p.item_id=t.id AND p.completed=1)
    ELSE NOT EXISTS (SELECT 1 FROM episodes e WHERE e.title_id=t.id AND EXISTS (SELECT 1 FROM files f WHERE f.episode_id=e.id AND f.present=1 AND ${libraryScopeInlineSql(store, profile)})
      AND NOT EXISTS (SELECT 1 FROM progress p WHERE p.profile_id=? AND p.item_id=e.id AND p.completed=1)) END)`
  if (filters.has('isplayed')) {
    where.push(played)
    args.push(profile.id, profile.id)
  }
  if (filters.has('isunplayed')) {
    where.push(`NOT ${played}`)
    args.push(profile.id, profile.id)
  }
  const progressScope = scopedProgressSql(store, profile)
  if (filters.has('isresumable')) {
    where.push(
      `EXISTS (SELECT 1 FROM progress p WHERE p.profile_id=? AND p.title_id=t.id AND p.completed=0 AND p.position>0 AND ${progressScope})`,
    )
    args.push(profile.id)
  }
  if (query.years?.length) {
    where.push(`t.year IN (${query.years.map(() => '?').join(',')})`)
    args.push(...query.years)
  }
  for (const genre of query.genres ?? []) {
    where.push('EXISTS (SELECT 1 FROM json_each(t.genres) g WHERE g.value=? COLLATE NOCASE)')
    args.push(genre)
  }
  if (query.genreIds != null) {
    const names = context.ids.nativeNames(query.genreIds, 'genre')
    if (!names.length) where.push('0')
    else {
      const parts: string[] = []
      for (const name of names) {
        parts.push('EXISTS (SELECT 1 FROM json_each(t.genres) g WHERE g.value=? COLLATE NOCASE)')
        args.push(name)
      }
      where.push(`(${parts.join(' OR ')})`)
    }
  }
  if (query.studioIds != null) {
    let names = context.ids.nativeNames(query.studioIds, 'studio')
    if (names.length) {
      const hasFacts =
        !!store.one(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='jellyfin_migrations'",
        ) &&
        !!store.one(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='jellyfin_migration_title_facts'",
        )
      if (!hasFacts) names = []
    }
    if (!names.length) where.push('0')
    else {
      const parts: string[] = []
      for (const name of names) {
        parts.push(
          "EXISTS (SELECT 1 FROM jellyfin_migration_title_facts f, json_each(f.facts,'$.studios') st WHERE f.title_id=t.id AND st.value=?)",
        )
        args.push(name)
      }
      where.push(`(${parts.join(' OR ')})`)
    }
  }
  if (query.officialRatings != null) {
    const ratings = query.officialRatings
    if (!ratings.length) where.push('0')
    else {
      where.push(
        `COALESCE(NULLIF(substr(json_extract(m.details,'$.certification'),1,20),''), CASE WHEN t.age_rating IS NULL THEN '' ELSE CAST(t.age_rating AS TEXT) END) COLLATE NOCASE IN (${ratings.map(() => '?').join(',')})`,
      )
      args.push(...ratings)
    }
  }
  const clause = where.join(' AND ')
  const total = store.one<{ n: number }>(
    `SELECT COUNT(*) n FROM titles t LEFT JOIN title_metadata m ON m.title_id=t.id AND m.kind=t.kind WHERE ${clause}`,
    ...args,
  )!.n
  const order = sortSql(query.sortBy ?? [], query.sortOrder ?? [], progressScope)
  if (order.some((column) => column.startsWith('lantern_name('))) registerNameSort(store)
  const orderArgs = order.filter((o) => o.includes('p.profile_id=?')).map(() => profile.id)
  const rows = limit
    ? store.all(
        `SELECT t.*,m.provider_id tmdb_id,m.details tmdb_details FROM titles t LEFT JOIN title_metadata m ON m.title_id=t.id AND m.kind=t.kind
         WHERE ${clause} ORDER BY ${order.join(',')},t.rowid LIMIT ? OFFSET ?`,
        ...args,
        ...orderArgs,
        limit,
        start,
      )
    : []
  const parentId = scope.libraryId ? context.ids.id('library', scope.libraryId) : undefined
  return { Items: titleItems(context, rows, parentId), TotalRecordCount: total, StartIndex: start }
}

export function titleRowsByIds(store: Store, ids: string[]) {
  if (!ids.length) return []
  return store.all(
    `SELECT t.*,m.provider_id tmdb_id,m.details tmdb_details FROM titles t LEFT JOIN title_metadata m ON m.title_id=t.id AND m.kind=t.kind WHERE t.id IN (${ids.map(() => '?').join(',')})`,
    ...ids,
  )
}

export function episodeListing(
  context: CompatContext,
  series: Row,
  title: Title,
  season?: number | null,
) {
  const episodes = title.episodes.filter(
    (e) => !!e.playable && (season == null || e.season === season),
  )
  const states = progressFor(
    context.store,
    context.profile,
    episodes.map((e) => e.id),
  )
  const stills = seasonStills(context.store, series.id)
  return episodes.map((e) => episodeItem(context, series, title, e.id, states, stills))
}

export function seasonListing(context: CompatContext, series: Row, title: Title) {
  const numbers = [
    ...new Set(title.episodes.filter((e) => !!e.playable).map((e) => e.season)),
  ].sort((a, b) => a - b)
  return numbers.map((n) => seasonItem(context, series, title, n))
}

export function nativeSeason(nativeId: string) {
  return parseSeasonNativeId(nativeId) ?? fail(404, 'Item not found.')
}
