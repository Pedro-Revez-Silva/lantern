import type { Discovery, DiscoveryItem, Profile, TitleMetadata } from '../lib/types.ts'
import { id, fail, HttpError, Store } from './store.ts'
import { libraryState, requireManager, titleDto, titleRow, visible } from './domain.ts'
import { checkpoint, executionSignal } from './execution.ts'
import {
  exactIdentities,
  explicitlyLinked,
  identitiesRecorded,
  preferredTitle,
} from './title-identity.ts'
import { attachedSeries, ATTACHED_SEASON_MESSAGE } from './metadata-attachment.ts'
import { tvdbIdentity } from './arr-series-identity.ts'
import { metadataMoved } from './metadata-owner.ts'

type Kind = 'movie' | 'series'
type Json = Record<string, any>
const caches = new WeakMap<Store, Map<string, { expires: number; value: Promise<Json> }>>()
const route = (kind: Kind) => (kind === 'movie' ? 'movie' : 'tv')
export const text = (value: unknown, max = 4000) =>
  typeof value === 'string' ? value.slice(0, max) : ''
export const year = (value: unknown) => Number(text(value).slice(0, 4)) || 0
export const image = (path: unknown, size = 'w342') =>
  typeof path === 'string' && /^\/[a-zA-Z0-9_.-]+$/.test(path)
    ? `https://image.tmdb.org/t/p/${size}${path}`
    : ''

export async function provider(store: Store, path: string, query: Record<string, string> = {}) {
  if (store.options.nativeMetadata) return fail(503, metadataMoved)
  if (!store.options.metadataToken)
    return fail(503, 'Movie and series discovery is not configured.')
  let cache = caches.get(store)
  if (!cache) caches.set(store, (cache = new Map()))
  const params = new URLSearchParams({ language: store.options.metadataLanguage || 'en', ...query })
  const key = `${path}?${params}`
  const existing = cache.get(key)
  if (existing && existing.expires > Date.now()) return existing.value
  if (cache.size >= 150) cache.delete(cache.keys().next().value!)
  const value = (async () => {
    try {
      const base = store.options.metadataBaseUrl || 'https://api.themoviedb.org/3/'
      const response = await fetch(new URL(`${path}?${params}`, base), {
        headers: {
          Authorization: `Bearer ${store.options.metadataToken}`,
          Accept: 'application/json',
        },
        redirect: 'error',
        signal: executionSignal(store, 12000),
      })
      if (!response.ok) {
        await response.body?.cancel()
        if (response.status === 404)
          return fail(404, 'This title is no longer available from the metadata provider.')
        if (response.status === 429)
          return fail(503, 'The metadata provider is busy. Try again shortly.')
        return fail(
          502,
          'The metadata provider could not complete this request. Check the server configuration.',
        )
      }
      const reader = response.body?.getReader()
      if (!reader) return fail(502, 'The metadata provider returned an empty response.')
      const chunks: Uint8Array[] = []
      let length = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        length += value.length
        if (length > 3000000) {
          await reader.cancel()
          return fail(502, 'The metadata response is too large.')
        }
        chunks.push(value)
      }
      const result = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (!result || typeof result !== 'object' || Array.isArray(result))
        throw new Error('Invalid metadata')
      return result as Json
    } catch (error) {
      if (error instanceof HttpError) throw error
      return fail(502, 'The metadata provider could not be reached. Try again later.')
    }
  })()
  cache.set(key, { expires: Date.now() + 300000, value })
  try {
    return await value
  } catch (e) {
    cache.delete(key)
    throw e
  }
}

export function certification(details: Json, kind: Kind, country: string) {
  const values: string[] =
    kind === 'movie'
      ? (
          details.release_dates?.results?.find((r: Json) => r.iso_3166_1 === country)
            ?.release_dates ?? []
        ).map((r: Json) => text(r.certification, 20))
      : (details.content_ratings?.results ?? [])
          .filter((r: Json) => r.iso_3166_1 === country)
          .map((r: Json) => text(r.rating, 20))
  // Only explicit local certifications are classification evidence; genres/adult=false are not.
  const numeric = values
    .map((v) => ({ label: v, match: /^(?:M\/|M|TV-)?(\d{1,2})(?:\+|$)/.exec(v) }))
    .filter((v) => v.match && Number(v.match[1]) <= 21)
    .sort((a, b) => Number(b.match![1]) - Number(a.match![1]))
  return { label: numeric[0]?.label ?? null, age: numeric[0] ? Number(numeric[0].match![1]) : null }
}

export async function discover(
  store: Store,
  profile: Profile,
  query: URLSearchParams,
): Promise<Discovery> {
  const page = Math.min(50, Math.max(1, Math.floor(Number(query.get('page')) || 1)))
  if (!store.options.metadataToken)
    return { configured: false, page, pages: 0, results: [], restricted: profile.ageLimit != null }
  const q = (query.get('q') || '').trim().slice(0, 160)
  const kind = query.get('kind')
  const missingOnly = query.get('scope') === 'missing'
  const unmatched = unmatchedLibrary(store, profile)
  const linkedTitles = identityLookup(store)
  const source = kind === 'movie' || kind === 'series' ? route(kind) : 'multi'
  const data = await provider(
    store,
    q ? `search/${source}` : `trending/${source === 'multi' ? 'all' : source}/week`,
    {
      page: String(page),
      include_adult: 'false',
      ...(q ? { query: q } : {}),
    },
  )
  const match = providerMatcher(store, profile, linkedTitles, unmatched)
  const results: DiscoveryItem[] = []
  for (const row of Array.isArray(data.results) ? data.results.slice(0, 40) : []) {
    const item = match(row, row.media_type || (source !== 'multi' ? source : ''))
    if (!item || (missingOnly && item.library && item.library !== 'none')) continue
    results.push(item)
  }
  return {
    configured: true,
    page,
    pages: Math.min(50, Math.max(1, Number(data.total_pages) || 1)),
    results,
    restricted: profile.ageLimit != null,
    unlinkedLibrary:
      kind === 'movie' || kind === 'series' ? unmatched[kind] : unmatched.movie + unmatched.series,
  }
}

export function providerMatcher(
  store: Store,
  profile: Profile,
  linkedTitles: (kind: Kind, providerId: number) => Json[],
  unmatched: Record<Kind, number>,
  options: { backdrop?: boolean } = {},
) {
  return (row: Json, media: unknown): DiscoveryItem | null => {
    if (
      (media !== 'movie' && media !== 'tv') ||
      row.adult === true ||
      !Number.isSafeInteger(row.id) ||
      row.id < 1
    )
      return null
    const itemKind: Kind = media === 'movie' ? 'movie' : 'series'
    const linked = linkedTitles(itemKind, row.id).filter((title) => visible(profile, title))
    if (profile.ageLimit != null && !linked.length) return null
    const requestedIds = new Set(
      linked
        .filter(
          (title) =>
            !!store.one(
              'SELECT 1 FROM interests WHERE profile_id=? AND title_id=? AND withdrawn=0',
              profile.id,
              title.id,
            ),
        )
        .map((title) => title.id),
    )
    const states = linked.map((title) => ({
      title,
      library: libraryState(store, title, profile),
    }))
    const library = !states.length
      ? unmatched[itemKind]
        ? null
        : 'none'
      : states.some((state) => state.library === 'complete')
        ? 'complete'
        : states.some((state) => state.library === 'partial')
          ? 'partial'
          : 'none'
    const name = text(row.title || row.name, 300)
    if (!name) return null
    const chosen = states
      .map((state) => ({
        row: state.title,
        owned: state.library !== 'none',
        requested: requestedIds.has(state.title.id),
      }))
      .sort(preferredTitle)[0]
    const backdrop = options.backdrop ? image(row.backdrop_path, 'w780') : ''
    return {
      providerId: row.id,
      kind: itemKind,
      name,
      year: year(row.release_date || row.first_air_date),
      overview: text(row.overview),
      poster: image(row.poster_path),
      ...(backdrop ? { backdrop } : {}),
      titleId: chosen?.row.id ?? null,
      library,
      requested: requestedIds.size > 0,
    }
  }
}

export function identityLookup(store: Store, index = exactIdentities(store)) {
  return (kind: Kind, providerId: number) => {
    const ids = [...(index.get(`${kind}:${providerId}`) ?? [])].sort()
    return ids.length
      ? store
          .all(
            `SELECT * FROM titles WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id`,
            ...ids,
          )
          .filter((title) => title.kind === kind)
      : []
  }
}

export function unmatchedLibrary(store: Store, profile: Profile) {
  const recorded = identitiesRecorded(store)
  const counts = { movie: 0, series: 0 }
  for (const title of store.all(
    `SELECT t.* FROM titles t WHERE EXISTS (SELECT 1 FROM files f WHERE f.title_id=t.id)
     AND NOT ${explicitlyLinked}
     ${recorded ? 'AND t.id NOT IN (SELECT title_id FROM metadata_source_identities)' : ''}`,
  ))
    if (visible(profile, title)) counts[title.kind as Kind]++
  return counts
}

export function seasons(details: Json) {
  return (Array.isArray(details.seasons) ? details.seasons : [])
    .slice(0, 101)
    .filter(
      (s: Json) =>
        Number.isInteger(s.season_number) &&
        s.season_number >= 0 &&
        s.season_number <= 999 &&
        Number.isInteger(s.episode_count) &&
        s.episode_count >= 0,
    )
}
function writeEpisodes(store: Store, titleId: string, number: number, data: Json) {
  if (data.season_number !== number || !Array.isArray(data.episodes))
    return fail(502, 'The provider returned unexpected season metadata.')
  for (const ep of data.episodes.slice(0, 1000)) {
    if (!Number.isSafeInteger(ep.episode_number) || ep.episode_number < 1) continue
    store.run(
      `INSERT INTO episodes (id,title_id,season,number,name) VALUES (?,?,?,?,?)
      ON CONFLICT(title_id,season,number) DO UPDATE SET name=excluded.name`,
      id(),
      titleId,
      number,
      ep.episode_number,
      text(ep.name, 300) || `Episode ${ep.episode_number}`,
    )
  }
  store.run('UPDATE title_seasons SET loaded=1 WHERE title_id=? AND number=?', titleId, number)
}

/** Bounded provider title facts shared by import, refresh and reviewed attachment. */
export function providerDetails(data: Json, kind: Kind, country: string) {
  const rating = certification(data, kind, country)
  const details: TitleMetadata = {
    providerId: data.id,
    originalName: text(data.original_title || data.original_name, 300),
    originalLanguage: text(data.original_language, 20),
    certification: rating.label,
    certificationCountry: country,
    tagline: text(data.tagline, 500),
    status: text(data.status, 100),
    cast: (Array.isArray(data.credits?.cast) ? data.credits.cast : [])
      .slice(0, 20)
      .map((c: Json) => ({ name: text(c.name, 200), character: text(c.character, 200) })),
    directors: [
      ...new Set<string>(
        (Array.isArray(data.credits?.crew) ? data.credits.crew : [])
          .filter((c: Json) => c.job === 'Director')
          .map((c: Json) => text(c.name, 200)),
      ),
    ].slice(0, 10),
    trailer: null,
    refreshedAt: new Date().toISOString(),
  }
  const trailer = data.videos?.results?.find(
    (v: Json) =>
      v.site === 'YouTube' &&
      v.type === 'Trailer' &&
      v.official === true &&
      typeof v.key === 'string' &&
      /^[\w-]{11}$/.test(v.key),
  )
  if (trailer) details.trailer = `https://www.youtube.com/watch?v=${trailer.key}`
  const genres = (Array.isArray(data.genres) ? data.genres : [])
    .slice(0, 20)
    .map((g: Json) => text(g.name, 100))
    .filter(Boolean)
  const imdb = data.external_ids?.imdb_id ? text(data.external_ids.imdb_id, 30) : ''
  return { rating, details, genres, imdb }
}

export function confirmedJellyfinFields(store: Store, titleId: string): Set<string> {
  if (
    !store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='metadata_source_changes'")
  )
    return new Set()
  return new Set(
    store
      .all(
        `SELECT DISTINCT f.value AS field FROM metadata_source_changes c, json_each(c.fields) f
       WHERE c.title_id=? AND c.source='jellyfin' AND f.type='text'`,
        titleId,
      )
      .map((row) => row.field as string),
  )
}

export async function importMetadata(
  store: Store,
  profile: Profile,
  kind: Kind,
  providerId: number,
  targetId?: string,
) {
  if (targetId) requireManager(store, profile, true)
  const linked = store.one(
    'SELECT title_id FROM title_metadata WHERE kind=? AND provider_id=?',
    kind,
    providerId,
  )
  if (linked && targetId && linked.title_id !== targetId)
    return fail(409, 'This provider identity is already linked to another native title.')
  const existing = targetId
    ? titleRow(store, profile, targetId)
    : linked
      ? titleRow(store, profile, linked.title_id)
      : null
  if (existing && existing.kind !== kind)
    return fail(400, 'Choose a provider title with the same media type.')
  const prior = existing && store.one('SELECT * FROM title_metadata WHERE title_id=?', existing.id)
  if (prior && prior.provider_id !== providerId)
    return fail(
      409,
      'Changing an established provider identity requires a separate matching review.',
    )
  // A reviewed attachment (src/server/metadata-attachment.ts) keeps the native
  // name, year, classification and episode list; refresh updates title facts only.
  const reviewed = !!prior && attachedSeries(store, existing!.id)
  const data = await provider(store, `${route(kind)}/${providerId}`, {
    append_to_response:
      kind === 'movie'
        ? 'credits,release_dates,videos,external_ids'
        : 'credits,content_ratings,videos,external_ids',
  })
  if (data.id !== providerId || data.adult === true)
    return fail(404, 'This title is not available.')
  const country = store.options.metadataCountry || 'PT'
  const rating = certification(data, kind, country)
  const locked =
    existing &&
    (reviewed ||
      store.one('SELECT title_id FROM title_overrides WHERE title_id=?', existing.id) ||
      (!prior && existing.age_rating != null))
  const age = locked ? existing!.age_rating : rating.age
  if (!visible(profile, { age_rating: age }))
    return fail(404, 'This title is not classified for this profile.')
  const name = text(data.title || data.name, 300)
  if (!name) return fail(502, 'The provider returned incomplete title metadata.')
  const titleId = existing?.id || id()
  const seasonRows = kind === 'series' && !reviewed ? seasons(data) : []
  // Existing local numbering is never rewritten from provider numbering without an explicit mapping.
  const hasLocalEpisodes =
    !!existing && !prior && !!store.one('SELECT id FROM episodes WHERE title_id=? LIMIT 1', titleId)
  if (hasLocalEpisodes)
    return fail(
      409,
      'This series already has local episode numbering. A scene/broadcast mapping is required before linking metadata.',
    )
  const firstSeason = seasonRows.find((s: Json) => s.season_number > 0 && s.episode_count > 0)
  const episodeData =
    firstSeason && !existing
      ? await provider(store, `tv/${providerId}/season/${firstSeason.season_number}`)
      : null
  const { details, genres, imdb } = providerDetails(data, kind, country)
  const externalIds = {
    ...(existing ? JSON.parse(existing.external_ids) : {}),
    tmdb: providerId,
    ...(imdb ? { imdb } : {}),
    ...tvdbIdentity(existing ? JSON.parse(existing.external_ids) : {}, kind, data),
  }
  const concurrent = store.one(
    'SELECT title_id FROM title_metadata WHERE kind=? AND provider_id=?',
    kind,
    providerId,
  )
  if (concurrent && concurrent.title_id !== titleId) {
    if (targetId)
      return fail(409, 'This provider identity is already linked to another native title.')
    return titleDto(store, profile, titleRow(store, profile, concurrent.title_id))
  }
  const established = store.one(
    'SELECT kind,provider_id FROM title_metadata WHERE title_id=?',
    titleId,
  )
  if (established && (established.kind !== kind || established.provider_id !== providerId))
    return fail(
      409,
      'Another metadata identity was linked while this request was running. Refresh and review the match.',
    )
  store.transaction(() => {
    const current = existing && titleRow(store, profile, titleId)
    const currentReviewed = current && attachedSeries(store, titleId)
    const confirmed = current ? confirmedJellyfinFields(store, titleId) : new Set<string>()
    const choose = (field: string, fromProvider: string | number) =>
      current && (currentReviewed || confirmed.has(field)) ? current[field] : fromProvider
    store.run(
      `INSERT INTO titles (id,name,kind,year,overview,genres,age_rating,duration,poster,backdrop,external_ids) VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,year=excluded.year,overview=excluded.overview,genres=excluded.genres,age_rating=CASE WHEN EXISTS (SELECT 1 FROM title_overrides WHERE title_id=titles.id)
        THEN titles.age_rating ELSE excluded.age_rating END,duration=excluded.duration,poster=excluded.poster,backdrop=excluded.backdrop,external_ids=excluded.external_ids`,
      titleId,
      choose('name', name),
      kind,
      choose('year', year(data.release_date || data.first_air_date)),
      choose('overview', text(data.overview)),
      choose('genres', JSON.stringify(genres)),
      currentReviewed ? current.age_rating : age,
      choose('duration', Math.max(0, Math.min(1440, Number(data.runtime) || 0)) * 60),
      choose('poster', image(data.poster_path)),
      choose('backdrop', image(data.backdrop_path, 'w1280')),
      JSON.stringify(externalIds),
    )
    if (locked && !currentReviewed)
      store.run('INSERT OR IGNORE INTO title_overrides (title_id) VALUES (?)', titleId)
    store.run(
      `INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,?,?,?)
      ON CONFLICT(title_id) DO UPDATE SET details=excluded.details,updated_at=CURRENT_TIMESTAMP`,
      titleId,
      providerId,
      kind,
      JSON.stringify(details),
    )
    if (currentReviewed) return
    for (const s of seasonRows)
      store.run(
        `INSERT INTO title_seasons (title_id,number,name,episode_count) VALUES (?,?,?,?)
      ON CONFLICT(title_id,number) DO UPDATE SET name=excluded.name,episode_count=excluded.episode_count`,
        titleId,
        s.season_number,
        text(s.name, 200) || `Season ${s.season_number}`,
        s.episode_count,
      )
    if (episodeData) writeEpisodes(store, titleId, firstSeason.season_number, episodeData)
  })
  return titleDto(store, profile, titleRow(store, profile, titleId))
}

export async function loadSeason(store: Store, profile: Profile, titleId: string, number: number) {
  titleRow(store, profile, titleId)
  const metadata = store.one(
    'SELECT provider_id FROM title_metadata WHERE title_id=? AND kind=?',
    titleId,
    'series',
  )
  const season = store.one(
    'SELECT * FROM title_seasons WHERE title_id=? AND number=?',
    titleId,
    number,
  )
  // Provider season numbers never write native episodes of a reviewed attachment.
  if (metadata && attachedSeries(store, titleId)) return fail(409, ATTACHED_SEASON_MESSAGE)
  if (!metadata || !season) return fail(404, 'This season does not have a provider mapping.')
  const data = await provider(store, `tv/${metadata.provider_id}/season/${number}`)
  checkpoint(store)
  titleRow(store, profile, titleId)
  if (attachedSeries(store, titleId)) return fail(409, ATTACHED_SEASON_MESSAGE)
  store.transaction(() => writeEpisodes(store, titleId, number, data))
  return titleDto(store, profile, titleRow(store, profile, titleId))
}
