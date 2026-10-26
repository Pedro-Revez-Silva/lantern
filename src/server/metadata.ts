import type { Discovery, DiscoveryItem, Profile, TitleMetadata } from '../lib/types.ts'
import { id, fail, HttpError, Store } from './store.ts'
import { requireManager, titleDto, titleRow, visible } from './domain.ts'
import { checkpoint, executionSignal } from './execution.ts'

type Kind = 'movie' | 'series'
type Json = Record<string, any>
const caches = new WeakMap<Store, Map<string, { expires: number; value: Promise<Json> }>>()
const route = (kind: Kind) => (kind === 'movie' ? 'movie' : 'tv')
const text = (value: unknown, max = 4000) => (typeof value === 'string' ? value.slice(0, max) : '')
const year = (value: unknown) => Number(text(value).slice(0, 4)) || 0
const image = (path: unknown, size = 'w342') =>
  typeof path === 'string' && /^\/[a-zA-Z0-9_.-]+$/.test(path)
    ? `https://image.tmdb.org/t/p/${size}${path}`
    : ''

async function provider(store: Store, path: string, query: Record<string, string> = {}) {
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

function certification(details: Json, kind: Kind, country: string) {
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
  const results: DiscoveryItem[] = []
  for (const row of Array.isArray(data.results) ? data.results.slice(0, 40) : []) {
    const media = row.media_type || (source !== 'multi' ? source : '')
    if (
      !['movie', 'tv'].includes(media) ||
      row.adult === true ||
      !Number.isSafeInteger(row.id) ||
      row.id < 1
    )
      continue
    const itemKind: Kind = media === 'movie' ? 'movie' : 'series'
    const linked = store.one(
      'SELECT t.* FROM title_metadata m JOIN titles t ON t.id=m.title_id WHERE m.kind=? AND m.provider_id=?',
      itemKind,
      row.id,
    )
    if (profile.ageLimit != null && (!linked || !visible(profile, linked))) continue
    const name = text(row.title || row.name, 300)
    if (!name) continue
    results.push({
      providerId: row.id,
      kind: itemKind,
      name,
      year: year(row.release_date || row.first_air_date),
      overview: text(row.overview),
      poster: image(row.poster_path),
      titleId: linked?.id ?? null,
    })
  }
  return {
    configured: true,
    page,
    pages: Math.min(50, Math.max(1, Number(data.total_pages) || 1)),
    results,
    restricted: profile.ageLimit != null,
  }
}

function seasons(details: Json) {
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
    if (!Number.isInteger(ep.episode_number) || ep.episode_number < 1) continue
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
    (store.one('SELECT title_id FROM title_overrides WHERE title_id=?', existing.id) ||
      (!prior && existing.age_rating != null))
  const age = locked ? existing!.age_rating : rating.age
  if (!visible(profile, { age_rating: age }))
    return fail(404, 'This title is not classified for this profile.')
  const name = text(data.title || data.name, 300)
  if (!name) return fail(502, 'The provider returned incomplete title metadata.')
  const titleId = existing?.id || id()
  const seasonRows = kind === 'series' ? seasons(data) : []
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
  const details: TitleMetadata = {
    providerId,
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
      /^[\w-]{11}$/.test(v.key),
  )
  if (trailer) details.trailer = `https://www.youtube.com/watch?v=${trailer.key}`
  const genres = (Array.isArray(data.genres) ? data.genres : [])
    .slice(0, 20)
    .map((g: Json) => text(g.name, 100))
    .filter(Boolean)
  const externalIds = {
    ...(existing ? JSON.parse(existing.external_ids) : {}),
    tmdb: providerId,
    ...(data.external_ids?.imdb_id ? { imdb: text(data.external_ids.imdb_id, 30) } : {}),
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
    store.run(
      `INSERT INTO titles (id,name,kind,year,overview,genres,age_rating,duration,poster,backdrop,external_ids) VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,year=excluded.year,overview=excluded.overview,genres=excluded.genres,age_rating=excluded.age_rating,duration=excluded.duration,poster=excluded.poster,backdrop=excluded.backdrop,external_ids=excluded.external_ids`,
      titleId,
      name,
      kind,
      year(data.release_date || data.first_air_date),
      text(data.overview),
      JSON.stringify(genres),
      age,
      Math.max(0, Math.min(1440, Number(data.runtime) || 0)) * 60,
      image(data.poster_path),
      image(data.backdrop_path, 'w1280'),
      JSON.stringify(externalIds),
    )
    if (locked) store.run('INSERT OR IGNORE INTO title_overrides (title_id) VALUES (?)', titleId)
    store.run(
      `INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,?,?,?)
      ON CONFLICT(title_id) DO UPDATE SET details=excluded.details,updated_at=CURRENT_TIMESTAMP`,
      titleId,
      providerId,
      kind,
      JSON.stringify(details),
    )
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
  if (!metadata || !season) return fail(404, 'This season does not have a provider mapping.')
  const data = await provider(store, `tv/${metadata.provider_id}/season/${number}`)
  checkpoint(store)
  titleRow(store, profile, titleId)
  store.transaction(() => writeEpisodes(store, titleId, number, data))
  return titleDto(store, profile, titleRow(store, profile, titleId))
}
