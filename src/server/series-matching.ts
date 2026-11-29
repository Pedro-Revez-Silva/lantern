import { basename, extname } from 'node:path'
import { Store, digest, fail, id, type Row } from './store.ts'
import type { SeriesSource, SeriesMatch } from '../lib/types.ts'
import {
  coordinateLabel,
  recognizeCoordinate,
  type SourceCoordinate,
} from '../lib/source-coordinates.ts'
import {
  coordinateAliases,
  coordinateHistory,
  coordinateTargetConflict,
  coordinateTargets,
  mapSourceCoordinate,
} from './source-coordinates.ts'

export const SERIES_WARNING =
  'Confirm the requested season scope. Scene/broadcast numbers require explicit file-to-episode mapping after download.'
type Numbering =
  | { kind: 'episode'; season: number; number: number }
  | { kind: 'seasons'; seasons: number[] }
  | { kind: 'unknown'; reason: string }
/**
 * Every numbering a source name can carry. `coordinate` is ONE absolute or
 * date coordinate (docs/source-coordinate-aliases.md) that only an explicit
 * reviewed alias can map. `unknown` with `coordinate: true` saw absolute/date
 * evidence that is ambiguous, so the name must not be treated as a film.
 */
export type SourceNumbering =
  | { kind: 'episode'; season: number; number: number }
  | { kind: 'seasons'; seasons: number[] }
  | { kind: 'coordinate'; coordinate: SourceCoordinate; index: number }
  | { kind: 'unknown'; reason: string; coordinate?: true }
const MIXED = 'Absolute or date numbering mixed with season/episode markers needs review.'
const ANOTHER_EPISODE =
  /^(?:[^\p{L}\p{N}]*E[^\p{L}\p{N}]*\p{N}|[^\p{L}\p{N}]*[\-\u2010-\u2015\u2212][^\p{L}\p{N}]*\p{N})/iu
const SEASON_MARKER = /(?:^|[^a-z0-9])(?:S\d{1,3}|Season[ ._-]+\d{1,3})(?=$|[^a-z0-9])/i
/**
 * Legacy season/episode/pack interpretation. Absolute and date coordinates are
 * `unknown` here: they never imply a season or episode number.
 */
export function sourceNumbers(name: string): Numbering {
  const numbers = classifySourceNumbering(name)
  if (numbers.kind === 'coordinate')
    return {
      kind: 'unknown',
      reason: 'Absolute and date numbering needs a reviewed source alias.',
    }
  if (numbers.kind === 'unknown') return { kind: 'unknown', reason: numbers.reason }
  return numbers
}
export function classifySourceNumbering(name: string): SourceNumbering {
  const coordinate = recognizeCoordinate(name)
  const mixed = coordinate.kind !== 'none'
  const episodes = [
    ...name.matchAll(
      /(?:^|[^a-z0-9])(?:S(\d{1,3})[ ._-]*E(\d{1,4})|(\d{1,3})x(\d{1,4}))(?=$|[^0-9])/gi,
    ),
  ]
  if (episodes.length) {
    if (mixed) return { kind: 'unknown', reason: MIXED, coordinate: true }
    const match = episodes[0],
      tail = name.slice(match.index! + match[0].length)
    if (episodes.length !== 1 || ANOTHER_EPISODE.test(tail))
      return {
        kind: 'unknown',
        reason: 'Combined or ambiguous episode numbers need an explicit media/segment review.',
      }
    if (SEASON_MARKER.test(`${name.slice(0, match.index)} ${tail}`))
      return {
        kind: 'unknown',
        reason: 'An episode named with additional season markers needs review.',
      }
    return {
      kind: 'episode',
      season: Number(match[1] ?? match[3]),
      number: Number(match[2] ?? match[4]),
    }
  }
  const ranges = [...name.matchAll(/(?:^|[^a-z0-9])S(\d{1,3})\s*-\s*S?(\d{1,3})(?=$|[^a-z0-9])/gi)]
  if (ranges.length) {
    if (mixed) return { kind: 'unknown', reason: MIXED, coordinate: true }
    if (ranges.length !== 1)
      return { kind: 'unknown', reason: 'Multiple season ranges need review.' }
    const from = Number(ranges[0][1]),
      to = Number(ranges[0][2])
    const extra =
      name.slice(0, ranges[0].index) + name.slice(ranges[0].index! + ranges[0][0].length)
    if (/(?:^|[^a-z0-9])(?:S\d+|Season[ ._-]+\d+)/i.test(extra))
      return {
        kind: 'unknown',
        reason: 'A season range with additional season markers needs review.',
      }
    if (to < from || to - from > 50)
      return { kind: 'unknown', reason: 'The season range is ambiguous or too broad.' }
    return { kind: 'seasons', seasons: Array.from({ length: to - from + 1 }, (_, i) => from + i) }
  }
  const seasons = [
    ...name.matchAll(/(?:^|[^a-z0-9])(?:S(\d{1,3})|Season[ ._-]+(\d{1,3}))(?=$|[^a-z0-9])/gi),
  ].map((m) => Number(m[1] ?? m[2]))
  if (seasons.length && mixed) return { kind: 'unknown', reason: MIXED, coordinate: true }
  if (seasons.length)
    return { kind: 'seasons', seasons: [...new Set(seasons)].sort((a, b) => a - b) }
  if (coordinate.kind === 'coordinate')
    return { kind: 'coordinate', coordinate: coordinate.coordinate, index: coordinate.index }
  if (coordinate.kind === 'ambiguous')
    return { kind: 'unknown', reason: coordinate.reason, coordinate: true }
  return {
    kind: 'unknown',
    reason:
      'An explicit source season/episode marker is required; dates and absolute numbering need review.',
  }
}
export function matchingSignature(store: Store, titleId: string) {
  return digest(
    JSON.stringify(
      store.all('SELECT id,revision FROM series_sources WHERE title_id=? ORDER BY id', titleId),
    ),
  )
}
export function seriesSources(store: Store, titleId: string): SeriesSource[] {
  return store
    .all(
      'SELECT * FROM series_sources WHERE title_id=? ORDER BY kind,indexer_id,release_group',
      titleId,
    )
    .map((s) => ({
      id: s.id,
      kind: s.kind,
      indexerId: s.indexer_id,
      group: s.release_group,
      name: s.name,
      mode: s.mode,
      evidence: s.evidence,
      revision: s.revision,
      aliases: store.all(
        'SELECT season,number,episode_id episodeId,evidence FROM episode_aliases WHERE source_id=? ORDER BY season,number',
        s.id,
      ) as SeriesSource['aliases'],
      seasons: store.all(
        'SELECT season,episode_count episodeCount,evidence FROM series_source_seasons WHERE source_id=? ORDER BY season',
        s.id,
      ) as SeriesSource['seasons'],
      coordinates: coordinateAliases(store, s.id),
    }))
}
export function matchingContext(store: Store, titleId: string) {
  return {
    sources: seriesSources(store, titleId),
    audit: store.all(
      'SELECT action,details,created_at createdAt FROM series_matching_audit WHERE title_id=? ORDER BY rowid DESC LIMIT 30',
      titleId,
    ),
    coordinateHistory: coordinateHistory(store, titleId),
  }
}
function sourceRow(store: Store, titleId: string, sourceId: string) {
  return (
    store.one('SELECT * FROM series_sources WHERE title_id=? AND id=?', titleId, sourceId) ??
    fail(404, 'This series source is unavailable.')
  )
}
function audit(
  store: Store,
  titleId: string,
  sourceId: string,
  actorId: string,
  action: string,
  details: Record<string, unknown>,
) {
  store.run(
    'INSERT INTO series_matching_audit (id,title_id,source_id,actor_id,action,details) VALUES (?,?,?,?,?,?)',
    id(),
    titleId,
    sourceId,
    actorId,
    action,
    JSON.stringify({
      ...details,
      revision: store.one('SELECT revision FROM series_sources WHERE id=?', sourceId)!.revision,
    }),
  )
}
export function saveSeriesSource(
  store: Store,
  title: Row,
  actorId: string,
  input: {
    kind: 'library' | 'prowlarr'
    indexerId: number
    group: string
    name: string
    mode: SeriesSource['mode']
    evidence: string
  },
) {
  if (title.kind !== 'series') fail(400, 'Numbering sources belong to a series.')
  const group = input.group.toLowerCase(),
    indexer = input.kind === 'library' ? 0 : input.indexerId
  if (input.kind === 'prowlarr' && indexer < 1) fail(400, 'Choose a Prowlarr indexer ID.')
  store.transaction(() => {
    const previous = store.one(
        'SELECT * FROM series_sources WHERE title_id=? AND kind=? AND indexer_id=? AND release_group=?',
        title.id,
        input.kind,
        indexer,
        group,
      ),
      sourceId = previous?.id ?? id()
    store.run(
      `INSERT INTO series_sources (id,title_id,kind,indexer_id,release_group,name,mode,evidence,revision,actor_id) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(title_id,kind,indexer_id,release_group) DO UPDATE SET name=excluded.name,mode=excluded.mode,evidence=excluded.evidence,revision=excluded.revision,actor_id=excluded.actor_id,updated_at=CURRENT_TIMESTAMP`,
      sourceId,
      title.id,
      input.kind,
      indexer,
      group,
      input.name,
      input.mode,
      input.evidence,
      id(),
      actorId,
    )
    audit(store, title.id, sourceId, actorId, 'source-rule', {
      previous: previous ?? null,
      current: input,
    })
  })
  return matchingContext(store, title.id)
}
export function saveEpisodeAlias(
  store: Store,
  titleId: string,
  actorId: string,
  input: {
    sourceId: string
    season: number
    number: number
    episodeId: string | null
    evidence: string
  },
) {
  store.transaction(() => {
    sourceRow(store, titleId, input.sourceId)
    if (
      input.episodeId &&
      !store.one('SELECT id FROM episodes WHERE id=? AND title_id=?', input.episodeId, titleId)
    )
      fail(400, 'Choose an existing native episode of this series.')
    if (
      input.episodeId &&
      store.one(
        'SELECT source_id FROM episode_aliases WHERE source_id=? AND episode_id=? AND (season<>? OR number<>?)',
        input.sourceId,
        input.episodeId,
        input.season,
        input.number,
      )
    )
      fail(
        409,
        'Another source coordinate already maps to this native episode. Combined or split episodes need segment review.',
      )
    const coordinate = input.episodeId
      ? coordinateTargetConflict(store, input.sourceId, input.episodeId)
      : null
    if (coordinate)
      fail(
        409,
        `${coordinate} of this source already maps to this native episode. Combined or split episodes need segment review.`,
      )
    const previous = store.one(
      'SELECT * FROM episode_aliases WHERE source_id=? AND season=? AND number=?',
      input.sourceId,
      input.season,
      input.number,
    )
    store.run(
      'INSERT INTO episode_aliases VALUES (?,?,?,?,?) ON CONFLICT(source_id,season,number) DO UPDATE SET episode_id=excluded.episode_id,evidence=excluded.evidence',
      input.sourceId,
      input.season,
      input.number,
      input.episodeId,
      input.evidence,
    )
    store.run(
      'UPDATE series_sources SET revision=?,actor_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?',
      id(),
      actorId,
      input.sourceId,
    )
    audit(store, titleId, input.sourceId, actorId, 'episode-alias', {
      previous: previous ?? null,
      current: input,
    })
  })
  return matchingContext(store, titleId)
}
export function saveSourceSeason(
  store: Store,
  titleId: string,
  actorId: string,
  input: { sourceId: string; season: number; episodeCount: number; evidence: string },
) {
  store.transaction(() => {
    sourceRow(store, titleId, input.sourceId)
    const previous = store.one(
      'SELECT * FROM series_source_seasons WHERE source_id=? AND season=?',
      input.sourceId,
      input.season,
    )
    store.run(
      'INSERT INTO series_source_seasons VALUES (?,?,?,?) ON CONFLICT(source_id,season) DO UPDATE SET episode_count=excluded.episode_count,evidence=excluded.evidence',
      input.sourceId,
      input.season,
      input.episodeCount,
      input.evidence,
    )
    store.run(
      'UPDATE series_sources SET revision=?,actor_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?',
      id(),
      actorId,
      input.sourceId,
    )
    audit(store, titleId, input.sourceId, actorId, 'source-season', {
      previous: previous ?? null,
      current: input,
    })
  })
  return matchingContext(store, titleId)
}
export function findSeriesSource(
  store: Store,
  titleId: string,
  kind: 'library' | 'prowlarr',
  indexerId: number,
  name: string,
) {
  const label = name
    .replace(/\.(?:mkv|mp4|m4v|webm|mov)$/i, '')
    .replace(/(?:\[[^\]]*\])+$/g, '')
    .trim()
    .toLowerCase()
  return store
    .all(
      `SELECT * FROM series_sources WHERE title_id=? AND kind=? AND indexer_id=? ORDER BY length(release_group) DESC`,
      titleId,
      kind,
      indexerId,
    )
    .find((source) => !source.release_group || label.endsWith(`-${source.release_group}`))
}
/**
 * A NEW library file named by one absolute/date coordinate binds only to an
 * existing episode of exactly one existing series whose library source has an
 * explicit reviewed alias for it. The series is found by its exact name (and
 * year, when the text before the coordinate has one); a coordinate's own date
 * is never a title year. Never creates titles or episodes.
 */
export function matchLibraryCoordinate(
  store: Store,
  filename: string,
  numbers: Extract<SourceNumbering, { kind: 'coordinate' }>,
) {
  let prefix = filename
    .slice(0, numbers.index)
    .replace(/^(?:\s*\[[^\]]*\])+/, '')
    .replace(/[._]/g, ' ')
  const yearMatch = /(?:^|[ (-])((?:19|20)\d{2})\)?\s*$/.exec(prefix)
  const year = yearMatch ? Number(yearMatch[1]) : 0
  if (yearMatch) prefix = prefix.slice(0, yearMatch.index)
  const name = prefix
    .replace(/[\s(-]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase()
  if (!name) return null
  const titles = store
    .all("SELECT id,name,year FROM titles WHERE kind='series'")
    .filter((t) => String(t.name).toLocaleLowerCase() === name && (!year || t.year === year))
  if (titles.length !== 1) return null
  const source = findSeriesSource(store, titles[0].id, 'library', 0, filename)
  if (!source || source.mode === 'review') return null
  const alias = mapSourceCoordinate(store, source, numbers.coordinate)
  if (!alias) return null
  return {
    title: titles[0],
    source,
    episode: alias.episode,
    coordinate: numbers.coordinate,
    evidence: alias.evidence,
  }
}
export function mapSourceEpisode(
  store: Store,
  source: Row,
  season: number,
  number: number,
): Row | null {
  if (source.mode === 'review') return null
  const alias = store.one(
    'SELECT episode_id FROM episode_aliases WHERE source_id=? AND season=? AND number=?',
    source.id,
    season,
    number,
  )
  if (alias)
    return alias.episode_id
      ? (store.one(
          'SELECT * FROM episodes WHERE id=? AND title_id=?',
          alias.episode_id,
          source.title_id,
        ) ?? null)
      : null
  if (source.mode !== 'native') return null
  return (
    store.one(
      'SELECT * FROM episodes WHERE title_id=? AND season=? AND number=?',
      source.title_id,
      season,
      number,
    ) ?? null
  )
}
export function seriesReleaseMatch(
  store: Store,
  titleId: string,
  release: Row,
  seasons: number[] | null,
): SeriesMatch {
  const title = store.one('SELECT name FROM titles WHERE id=?', titleId)!,
    metadata = store.one('SELECT details FROM title_metadata WHERE title_id=?', titleId)
  const normal = (value: string) =>
    value
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '')
  const identities = [title.name, metadata ? JSON.parse(metadata.details).originalName : '']
    .filter(Boolean)
    .map(normal)
  let label = String(release.title)
  for (let end = 1; end <= label.length; end++)
    if (identities.includes(normal(label.slice(0, end)))) {
      label = label.slice(end)
      break
    }
  const source = findSeriesSource(
      store,
      titleId,
      'prowlarr',
      release.indexerId,
      String(release.title),
    ),
    numbers = classifySourceNumbering(label)
  const result: SeriesMatch = {
    sourceId: source?.id ?? null,
    revision: source?.revision ?? null,
    sourceName: source?.name ?? 'Unreviewed source',
    automatic: false,
    message: 'Choose a numbering rule for this source before automatic acquisition.',
    nativeSeasons: [],
    episodeIds: [],
    sourceSeasons: [],
  }
  if (!source || source.mode === 'review') return result
  if (numbers.kind === 'unknown') return { ...result, message: numbers.reason }
  const mapped: Row[] = []
  if (numbers.kind === 'coordinate') {
    // Only an explicit reviewed alias maps an absolute/date coordinate, in any mode.
    result.sourceCoordinate = numbers.coordinate
    const alias = mapSourceCoordinate(store, source, numbers.coordinate)
    if (!alias)
      return {
        ...result,
        message: `${coordinateLabel(numbers.coordinate)} has no reviewed native mapping for this source.`,
      }
    mapped.push(alias.episode)
  } else if (numbers.kind === 'episode') {
    result.sourceSeasons = [numbers.season]
    const episode = mapSourceEpisode(store, source, numbers.season, numbers.number)
    if (!episode)
      return { ...result, message: 'The source episode has no reviewed native mapping.' }
    mapped.push(episode)
  } else {
    result.sourceSeasons = numbers.seasons
    for (const season of numbers.seasons) {
      const declared = store.one(
        'SELECT episode_count FROM series_source_seasons WHERE source_id=? AND season=?',
        source.id,
        season,
      )
      const expected =
        declared?.episode_count ??
        (source.mode === 'native'
          ? store.one(
              'SELECT episode_count FROM title_seasons WHERE title_id=? AND number=?',
              titleId,
              season,
            )?.episode_count
          : 0)
      if (!expected || expected > 500)
        return {
          ...result,
          message:
            'Declare complete source-season coverage before acquiring this pack automatically.',
        }
      for (let number = 1; number <= expected; number++) {
        const episode = mapSourceEpisode(store, source, season, number)
        if (!episode)
          return {
            ...result,
            message:
              'The season pack has unmapped or unloaded episodes. Complete its native metadata and source aliases first.',
          }
        mapped.push(episode)
      }
    }
  }
  result.episodeIds = mapped.map((e) => e.id)
  result.nativeSeasons = [...new Set<number>(mapped.map((e) => e.season))].sort((a, b) => a - b)
  if (new Set(result.episodeIds).size !== mapped.length)
    return {
      ...result,
      message:
        'Multiple source episodes map to one native episode. Combined/split editions need review.',
    }
  if (seasons && result.nativeSeasons.some((s) => !seasons.includes(s)))
    return {
      ...result,
      message: 'This release includes native seasons outside the approved request scope.',
    }
  return {
    ...result,
    automatic: true,
    message: `Reviewed ${source.name} numbering maps this release to native season${result.nativeSeasons.length === 1 ? '' : 's'} ${result.nativeSeasons.join(', ')}.`,
  }
}
export function matchDownloadedEpisode(store: Store, titleId: string, release: Row, name: string) {
  const source = findSeriesSource(
      store,
      titleId,
      'prowlarr',
      release.indexerId,
      String(release.title),
    ),
    filename = basename(name.replaceAll('\\', '/'), extname(name)),
    numbers = classifySourceNumbering(filename)
  if (!source || source.mode === 'review')
    return { episodeId: null, message: 'This source needs a reviewed numbering rule.' }
  if (numbers.kind === 'coordinate') {
    const alias = mapSourceCoordinate(store, source, numbers.coordinate),
      episode = alias?.episode
    return {
      episodeId: episode?.id ?? null,
      sourceId: source.id,
      sourceRevision: source.revision,
      // An absolute/date coordinate has no source season/episode; none is invented.
      sourceSeason: null,
      sourceEpisode: null,
      sourceCoordinate: numbers.coordinate,
      nativeSeason: episode?.season ?? null,
      nativeEpisode: episode?.number ?? null,
      message: episode
        ? `${source.name}: ${coordinateLabel(numbers.coordinate)} → native S${episode.season}E${episode.number}.`
        : `${coordinateLabel(numbers.coordinate)} has no reviewed native mapping for this source.`,
    }
  }
  if (numbers.kind !== 'episode')
    return {
      episodeId: null,
      message:
        numbers.kind === 'unknown'
          ? numbers.reason
          : 'Choose an explicit native episode for this media file.',
    }
  const episode = mapSourceEpisode(store, source, numbers.season, numbers.number)
  return {
    episodeId: episode?.id ?? null,
    sourceId: source.id,
    sourceRevision: source.revision,
    sourceSeason: numbers.season as number | null,
    sourceEpisode: numbers.number as number | null,
    sourceCoordinate: null as SourceCoordinate | null,
    nativeSeason: episode?.season ?? null,
    nativeEpisode: episode?.number ?? null,
    message: episode
      ? `${source.name}: S${numbers.season}E${numbers.number} → native S${episode.season}E${episode.number}.`
      : 'This source episode has no reviewed native mapping.',
  }
}
export function sourceQueries(
  store: Store,
  title: Row,
  missing: { id: string; season: number; number: number }[],
) {
  const queries: { query: string; indexerId: number }[] = []
  for (const source of seriesSources(store, title.id).filter(
    (s) => s.kind === 'prowlarr' && s.mode !== 'review',
  )) {
    const episode = missing.find(
      (e) => source.mode === 'native' || source.aliases.some((a) => a.episodeId === e.id),
    )
    if (!episode) continue
    const season = source.aliases.find((a) => a.episodeId === episode.id)?.season ?? episode.season
    const query =
      `${title.original_name || title.name} ${title.year || ''} S${String(season).padStart(2, '0')}`.trim()
    if (!queries.some((q) => q.query === query && q.indexerId === source.indexerId))
      queries.push({ query, indexerId: source.indexerId })
  }
  // Explicit absolute/date aliases search their own source coordinate, never a native season.
  for (const source of seriesSources(store, title.id).filter(
    (s) => s.kind === 'prowlarr' && s.mode !== 'review',
  )) {
    const targets = coordinateTargets(store, source.id)
    const episode = missing.find((e) => targets.some((t) => t.episode_id === e.id))
    if (!episode) continue
    const target = targets.find((t) => t.episode_id === episode.id)!
    const coordinate =
      target.scheme === 'absolute'
        ? target.coordinate.padStart(2, '0')
        : target.coordinate.replaceAll('-', ' ')
    const query = `${title.original_name || title.name} ${title.year || ''} ${coordinate}`
      .replace(/\s+/g, ' ')
      .trim()
    if (!queries.some((q) => q.query === query && q.indexerId === source.indexerId))
      queries.push({ query, indexerId: source.indexerId })
  }
  return queries.slice(0, 20)
}
