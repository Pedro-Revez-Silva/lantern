import type { SQLInputValue } from 'node:sqlite'
import { titleRow } from '../domain.ts'
import { compareNames } from '../name-order.ts'
import { episodeLibraryScopeSql, libraryScopeInlineSql, titleScopeSql } from '../library-access.ts'
import { jellyfinMigrationSchemaPresent } from '../jellyfin-migration-store.ts'
import { consolidatedTitleSql } from '../title-consolidation.ts'
import { fail, type Row, type Store } from '../store.ts'
import type { CompatContext } from './auth.ts'
import { seasonStills } from './facts.ts'
import type { NativeRef } from './ids.ts'
import {
  TICKS,
  boundedPage,
  imageTag,
  nativeSeason,
  ownedTitleSql,
  seriesDetail,
  titleItems,
  visibleArgs,
  visibleSql,
} from './items.ts'

export type CompatQuery = {
  text(name: string): string | null
  list(name: string): string[]
  number(name: string): number | null
  bool(name: string): boolean | null
}

function fileSources(store: Store) {
  return store.options.demo
    ? "f.source IN ('library','download','demo')"
    : "f.source IN ('library','download')"
}

function visibleTitleRows(
  context: CompatContext,
  kinds: ('movie' | 'series')[],
  options: { libraryId?: string; titleId?: string; searchTerm?: string } = {},
) {
  const { store, profile } = context
  const where = [
    `t.kind IN (${kinds.map(() => '?').join(',')})`,
    visibleSql(),
    options.libraryId
      ? `${consolidatedTitleSql(store)} AND EXISTS (SELECT 1 FROM files f WHERE f.title_id=t.id AND f.present=1 AND f.library_id=? AND ${fileSources(store)} AND ${libraryScopeInlineSql(store, profile, 'f')})`
      : ownedTitleSql(store, 't', profile),
  ]
  const args: SQLInputValue[] = [...kinds, ...visibleArgs(profile)]
  if (options.libraryId) args.push(options.libraryId)
  if (options.titleId) {
    where.push('t.id=?')
    args.push(options.titleId)
  }
  if (options.searchTerm) {
    where.push("t.name LIKE ? ESCAPE '\\'")
    args.push(`%${options.searchTerm.slice(0, 100).replace(/[\\%_]/g, (c) => `\\${c}`)}%`)
  }
  return store.all<Row>(
    `SELECT t.*,m.provider_id tmdb_id,m.details tmdb_details FROM titles t LEFT JOIN title_metadata m ON m.title_id=t.id AND m.kind=t.kind WHERE ${where.join(' AND ')}`,
    ...args,
  )
}

function onlyOtherMediaTypes(query: CompatQuery) {
  const types = query.list('mediaTypes').map((type) => type.toLowerCase())
  return types.length > 0 && !types.includes('video')
}

function escapeTerm(term: string) {
  return term.slice(0, 100).replace(/[\\%_]/g, (c) => `\\${c}`)
}

function parseGenres(value: unknown): string[] {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value || '[]') : value
    return Array.isArray(parsed)
      ? parsed.filter((name): name is string => typeof name === 'string' && name !== '')
      : []
  } catch {
    return []
  }
}

function officialRating(row: Row) {
  try {
    const certification = JSON.parse(row.tmdb_details || '{}').certification
    if (typeof certification === 'string' && certification) return certification.slice(0, 20)
  } catch {}
  return row.age_rating == null ? '' : String(row.age_rating)
}

function titleKinds(query: CompatQuery): ('movie' | 'series')[] {
  const include = query.list('includeItemTypes').map((type) => type.toLowerCase())
  const exclude = new Set(query.list('excludeItemTypes').map((type) => type.toLowerCase()))
  const wanted: ('movie' | 'series')[] = []
  if ((!include.length || include.includes('movie')) && !exclude.has('movie')) wanted.push('movie')
  if ((!include.length || include.includes('series')) && !exclude.has('series'))
    wanted.push('series')
  return wanted
}

function filterTitleRows(context: CompatContext, query: CompatQuery) {
  const kinds = titleKinds(query)
  if (!kinds.length) return []
  const parentId = query.text('parentId')
  const parent = parentId ? context.ids.require(parentId, ['library', 'series', 'season']) : null
  const options: { libraryId?: string; titleId?: string } = {}
  if (parent?.kind === 'library') options.libraryId = parent.nativeId
  else if (parent?.kind === 'series') options.titleId = parent.nativeId
  else if (parent?.kind === 'season') options.titleId = nativeSeason(parent.nativeId).titleId
  query.bool('recursive')
  return visibleTitleRows(context, kinds, options)
}

function titleFacets(context: CompatContext, rows: Row[]) {
  const genres = new Set<string>()
  const ratings = new Set<string>()
  const years = new Set<number>()
  const studios = new Set<string>()
  for (const row of rows) {
    for (const genre of parseGenres(row.genres)) genres.add(genre)
    const rating = officialRating(row)
    if (rating) ratings.add(rating)
    if (row.year != null) {
      const year = Number(row.year)
      if (Number.isFinite(year) && year > 0 && Number.isInteger(year)) years.add(year)
    }
  }
  const { store } = context
  const hasFacts = !!store.one(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='jellyfin_migration_title_facts'",
  )
  if (rows.length && jellyfinMigrationSchemaPresent(store) && hasFacts) {
    const ids = rows.map((row) => String(row.id))
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500)
      for (const row of store.all<{ facts: string }>(
        `SELECT facts FROM jellyfin_migration_title_facts WHERE title_id IN (${chunk.map(() => '?').join(',')})`,
        ...chunk,
      )) {
        try {
          const facts = JSON.parse(row.facts)
          if (!Array.isArray(facts?.studios)) continue
          for (const name of facts.studios) if (typeof name === 'string' && name) studios.add(name)
        } catch {}
      }
    }
  }
  return {
    genres: [...genres].sort(compareNames),
    ratings: [...ratings].sort(compareNames),
    years: [...years].sort((a, b) => a - b),
    studios: [...studios].sort(compareNames),
  }
}

export function searchHints(context: CompatContext, query: CompatQuery) {
  if (onlyOtherMediaTypes(query)) return { SearchHints: [], TotalRecordCount: 0 }
  const start = Math.max(0, Math.min(Math.trunc(query.number('startIndex') ?? 0), 1_000_000))
  const rawLimit = query.number('limit')
  const limitValue = rawLimit ?? 50
  if (rawLimit != null && (limitValue < 0 || limitValue > 1000))
    fail(400, 'Limit must be between 0 and 1000.')
  const limit = Math.trunc(limitValue)
  const includes = query.list('includeItemTypes').map((type) => type.toLowerCase())
  const excludes = new Set(query.list('excludeItemTypes').map((type) => type.toLowerCase()))
  const wanted = ['movie', 'series', 'episode'].filter(
    (kind) => (!includes.length || includes.includes(kind)) && !excludes.has(kind),
  )
  const parentId = query.text('parentId')
  const parent = parentId ? context.ids.require(parentId, ['library', 'series', 'season']) : null
  const term = query.text('searchTerm')
  const { store, profile } = context
  const candidates: {
    name: string
    nativeId: string
    kind: 'movie' | 'series' | 'episode'
    row: Row
  }[] = []
  const titleKindsWanted = wanted.filter(
    (kind): kind is 'movie' | 'series' => kind === 'movie' || kind === 'series',
  )
  if (titleKindsWanted.length && parent?.kind !== 'season') {
    const options: { libraryId?: string; titleId?: string; searchTerm?: string } = {}
    if (parent?.kind === 'library') options.libraryId = parent.nativeId
    if (parent?.kind === 'series') options.titleId = parent.nativeId
    if (term) options.searchTerm = term
    for (const row of visibleTitleRows(context, titleKindsWanted, options))
      candidates.push({
        name: String(row.name),
        nativeId: String(row.id),
        kind: row.kind as 'movie' | 'series',
        row,
      })
  }
  if (wanted.includes('episode')) {
    const scope = titleScopeSql(store, profile, 't')
    let sql = `SELECT e.id,e.title_id,e.season,e.number,e.name,t.name series_name,t.year,MAX(f.duration) duration
      FROM episodes e JOIN titles t ON t.id=e.title_id
      JOIN files f ON f.episode_id=e.id AND f.present=1 AND ${fileSources(store)} AND ${libraryScopeInlineSql(store, profile, 'f')}
      WHERE t.kind='series' AND ${visibleSql()} AND ${scope.sql}`
    const args: SQLInputValue[] = [...visibleArgs(profile), ...scope.params]
    if (term) {
      sql += " AND e.name LIKE ? ESCAPE '\\'"
      args.push(`%${escapeTerm(term)}%`)
    }
    if (parent?.kind === 'library') {
      sql += ' AND f.library_id=?'
      args.push(parent.nativeId)
    } else if (parent?.kind === 'series') {
      sql += ' AND e.title_id=?'
      args.push(parent.nativeId)
    } else if (parent?.kind === 'season') {
      const season = nativeSeason(parent.nativeId)
      sql += ' AND e.title_id=? AND e.season=?'
      args.push(season.titleId, season.season)
    }
    sql += ' GROUP BY e.id'
    for (const row of store.all<Row>(sql, ...args))
      candidates.push({
        name: String(row.name),
        nativeId: String(row.id),
        kind: 'episode',
        row,
      })
  }
  candidates.sort(
    (a, b) =>
      compareNames(a.name, b.name) ||
      (a.nativeId < b.nativeId ? -1 : a.nativeId > b.nativeId ? 1 : 0),
  )
  const total = candidates.length
  const paged = candidates.slice(start, start + limit)
  const pagedTitleRows = paged
    .filter((candidate) => candidate.kind !== 'episode')
    .map((candidate) => candidate.row)
  const titleMap = new Map<string, Row>()
  if (pagedTitleRows.length) {
    const items = titleItems(context, pagedTitleRows)
    pagedTitleRows.forEach((row, index) => titleMap.set(String(row.id), items[index]))
  }
  let hasEpisodeMetadata: boolean | null = null
  const hints = paged.map((candidate) => {
    if (candidate.kind !== 'episode') {
      const item = titleMap.get(candidate.nativeId)!
      const hint: Row = {
        ItemId: item.Id,
        Id: item.Id,
        Name: item.Name,
        Type: item.Type,
        MediaType: 'Video',
        Artists: [],
      }
      if (item.ProductionYear) hint.ProductionYear = item.ProductionYear
      const runtime = (item as Row).RunTimeTicks
      if (item.Type === 'Movie' && runtime != null) hint.RunTimeTicks = runtime
      const primary = (item.ImageTags as Row | undefined)?.Primary
      if (typeof primary === 'string' && primary) hint.PrimaryImageTag = primary
      const backdrop = (item.BackdropImageTags as unknown[] | undefined)?.[0]
      if (typeof backdrop === 'string' && backdrop) hint.BackdropImageTag = backdrop
      return hint
    }
    const row = candidate.row
    const season = Number(row.season)
    const episodeId = String(row.id)
    if (hasEpisodeMetadata == null)
      hasEpisodeMetadata =
        !!store.one(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='jellyfin_migration_episode_facts'",
        ) &&
        !!store.one(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='jellyfin_migration_episode_art'",
        )
    const still = hasEpisodeMetadata
      ? seasonStills(store, String(row.title_id))(season, episodeId)
      : undefined
    const id = context.ids.id('episode', episodeId)
    const seriesId = context.ids.id('series', String(row.title_id))
    const hint: Row = {
      ItemId: id,
      Id: id,
      Name: still?.name || String(row.name),
      Type: 'Episode',
      MediaType: 'Video',
      Artists: [],
      Series: row.series_name,
      SeriesId: seriesId,
      ParentIndexNumber: season,
      IndexNumber: Number(row.number),
    }
    if (row.year) hint.ProductionYear = row.year
    const duration = Number(row.duration) || 0
    if (duration > 0) hint.RunTimeTicks = Math.round(duration * TICKS)
    if (still?.still) hint.PrimaryImageTag = imageTag(context, id, 'still', still.still)
    return hint
  })
  return { SearchHints: hints, TotalRecordCount: total }
}

export function itemCounts(context: CompatContext) {
  const { store, profile } = context
  const movies = visibleTitleRows(context, ['movie']).length
  const series = visibleTitleRows(context, ['series']).length
  const scope = titleScopeSql(store, profile, 't')
  const episodes = store.one<{ n: number }>(
    `SELECT COUNT(*) n FROM episodes e JOIN titles t ON t.id=e.title_id
     WHERE t.kind='series' AND ${visibleSql()} AND ${scope.sql}
     AND EXISTS (SELECT 1 FROM files f WHERE f.episode_id=e.id AND f.present=1 AND ${fileSources(store)} AND ${libraryScopeInlineSql(store, profile, 'f')})`,
    ...visibleArgs(profile),
    ...scope.params,
  )!.n
  const boxSets = store.one<{ n: number }>(
    'SELECT COUNT(*) n FROM collections WHERE profile_id=? AND archived_at IS NULL',
    profile.id,
  )!.n
  return {
    MovieCount: movies,
    SeriesCount: series,
    EpisodeCount: episodes,
    ArtistCount: 0,
    ProgramCount: 0,
    TrailerCount: 0,
    SongCount: 0,
    AlbumCount: 0,
    MusicVideoCount: 0,
    BoxSetCount: boxSets,
    BookCount: 0,
    ItemCount: movies + series + episodes + boxSets,
  }
}

export function itemFilters(context: CompatContext, query: CompatQuery, second: boolean) {
  const rows = filterTitleRows(context, query)
  const facets = titleFacets(context, rows)
  if (!second)
    return {
      Genres: facets.genres,
      Tags: [],
      OfficialRatings: facets.ratings,
      Years: facets.years,
    }
  return {
    Genres: facets.genres.map((name) => ({ Name: name, Id: context.ids.id('genre', name) })),
    Studios: facets.studios.map((name) => ({ Name: name, Id: context.ids.id('studio', name) })),
    Tags: [],
    OfficialRatings: facets.ratings,
  }
}

function genreDto(context: CompatContext, name: string) {
  return {
    Name: name,
    ServerId: context.config.serverId,
    Id: context.ids.id('genre', name),
    Type: 'Genre',
    ChannelId: null,
  }
}

export function genres(context: CompatContext, query: CompatQuery) {
  const rows = filterTitleRows(context, query)
  const set = new Set<string>()
  for (const row of rows) for (const genre of parseGenres(row.genres)) set.add(genre)
  let names = [...set].sort(compareNames)
  const term = query.text('searchTerm')
  if (term) {
    const needle = term.toLowerCase()
    names = names.filter((name) => name.toLowerCase().includes(needle))
  }
  const directions = query.list('sortOrder').map((direction) => direction.toLowerCase())
  if (directions.length && directions[0].startsWith('desc')) names.reverse()
  const { start, limit } = boundedPage({
    startIndex: query.number('startIndex') ?? 0,
    limit: query.number('limit'),
  })
  return {
    Items: names.slice(start, start + limit).map((name) => genreDto(context, name)),
    TotalRecordCount: names.length,
    StartIndex: start,
  }
}

export function genreDetail(context: CompatContext, name: string) {
  const rows = visibleTitleRows(context, ['movie', 'series'])
  const names = new Set<string>()
  for (const row of rows) for (const genre of parseGenres(row.genres)) names.add(genre)
  const canonical = [...names]
    .sort(compareNames)
    .find((genre) => genre.toLowerCase() === name.toLowerCase())
  if (!canonical) return fail(404, 'Item not found.')
  return genreDto(context, canonical)
}

export function similarItems(context: CompatContext, id: string, query: CompatQuery) {
  const start = Math.max(0, Math.min(Math.trunc(query.number('startIndex') ?? 0), 1_000_000))
  const rawLimit = query.number('limit')
  const limitValue = rawLimit ?? 12
  if (limitValue < 0) fail(400, 'Limit must be between 0 and 100.')
  const limit = Math.min(Math.trunc(limitValue), 100)
  const ref = context.ids.require(id, ['movie', 'series'])
  if (ref.kind !== 'movie' && ref.kind !== 'series') return fail(404, 'Item not found.')
  const target = titleRow(context.store, context.profile, ref.nativeId)
  if (target.kind !== ref.kind) return fail(404, 'Item not found.')
  const targetGenres = parseGenres(target.genres)
  if (!targetGenres.length) return { Items: [], TotalRecordCount: 0, StartIndex: start }
  const targetSet = new Set(targetGenres.map((genre) => genre.toLowerCase()))
  const rows = visibleTitleRows(context, [ref.kind])
  const matches: { row: Row; shared: number; name: string; id: string }[] = []
  for (const row of rows) {
    if (row.id === ref.nativeId) continue
    const seen = new Set<string>()
    let shared = 0
    for (const genre of parseGenres(row.genres)) {
      const key = genre.toLowerCase()
      if (targetSet.has(key) && !seen.has(key)) {
        seen.add(key)
        shared++
      }
    }
    if (shared > 0) matches.push({ row, shared, name: String(row.name), id: String(row.id) })
  }
  matches.sort(
    (a, b) =>
      b.shared - a.shared ||
      compareNames(a.name, b.name) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )
  const pageRows = matches.slice(start, start + limit).map((match) => match.row)
  return {
    Items: titleItems(context, pageRows),
    TotalRecordCount: matches.length,
    StartIndex: start,
  }
}

function verifyVisibleItem(context: CompatContext, ref: NativeRef) {
  const { store, profile } = context
  if (ref.kind === 'movie' || ref.kind === 'series') {
    const row = titleRow(store, profile, ref.nativeId)
    if (row.kind !== ref.kind) fail(404, 'Item not found.')
    return
  }
  if (ref.kind === 'season') {
    const season = nativeSeason(ref.nativeId)
    const { title } = seriesDetail(context, season.titleId)
    if (!title.episodes.some((e) => e.season === season.season && !!e.playable))
      fail(404, 'Item not found.')
    return
  }
  if (ref.kind === 'episode') {
    const episode =
      store.one<{ title_id: string }>(
        `SELECT e.title_id FROM episodes e WHERE e.id=? AND ${episodeLibraryScopeSql(store, profile, 'e.id')}`,
        ref.nativeId,
      ) ?? fail(404, 'Item not found.')
    seriesDetail(context, episode.title_id)
    return
  }
  fail(404, 'Item not found.')
}

export function themeMedia(context: CompatContext, id: string, kind: string) {
  const ref = context.ids.require(id, ['movie', 'series', 'season', 'episode'])
  verifyVisibleItem(context, ref)
  const ownerId = context.ids.id('user', context.profile.id)
  const emptyResult = () => ({
    Items: [],
    TotalRecordCount: 0,
    StartIndex: 0,
    OwnerId: ownerId,
  })
  if (kind === 'media')
    return {
      ThemeVideosResult: emptyResult(),
      ThemeSongsResult: emptyResult(),
      SoundtrackSongsResult: emptyResult(),
    }
  return emptyResult()
}

export function groupingOptions() {
  return []
}

const LOCALIZATION: Record<string, Row[]> = {
  options: [
    { Name: 'English', Value: 'en-US' },
    { Name: 'Português (Portugal)', Value: 'pt-PT' },
  ],
  countries: [
    {
      Name: 'United States',
      DisplayName: 'United States',
      TwoLetterISORegionName: 'US',
      ThreeLetterISORegionName: 'USA',
    },
    {
      Name: 'Portugal',
      DisplayName: 'Portugal',
      TwoLetterISORegionName: 'PT',
      ThreeLetterISORegionName: 'PRT',
    },
  ],
  cultures: [
    {
      Name: 'en-US',
      DisplayName: 'English (United States)',
      TwoLetterISOLanguageName: 'en',
      ThreeLetterISOLanguageName: 'eng',
      ThreeLetterISOLanguageNames: ['eng'],
    },
    {
      Name: 'pt-PT',
      DisplayName: 'Portuguese (Portugal)',
      TwoLetterISOLanguageName: 'pt',
      ThreeLetterISOLanguageName: 'por',
      ThreeLetterISOLanguageNames: ['por'],
    },
  ],
  parentalratings: [
    { Name: 'G', Value: 1 },
    { Name: 'PG', Value: 2 },
    { Name: 'PG-13', Value: 3 },
    { Name: 'R', Value: 4 },
    { Name: 'NC-17', Value: 5 },
  ],
}

export function localizationOptions(key: string) {
  return LOCALIZATION[key] ?? []
}
