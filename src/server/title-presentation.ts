import type {
  DiscoveryItem,
  PresentationPerson,
  Profile,
  SeasonPresentation,
  TitlePresentation,
} from '../lib/types.ts'
import { fail, HttpError, type Row, type Store } from './store.ts'
import { titleRow } from './domain.ts'
import { checkpoint } from './execution.ts'
import {
  certification,
  identityLookup,
  image,
  provider,
  providerMatcher,
  text,
  unmatchedLibrary,
} from './metadata.ts'
import { attachedSeries } from './metadata-attachment.ts'
import {
  migratedSeasonPresentation,
  migratedTitlePresentation,
} from './jellyfin-migration-presentation.ts'
import {
  exactIdentities,
  titleIdentity,
  untilNextWrite,
  type TitleIdentity,
} from './title-identity.ts'

type Json = Record<string, any>
type Gate = { active: number; waiting: (() => void)[]; failedUntil: Map<string, number> }

const ACTIVE_READS = 4
const WAITING_READS = 24
const FAILURE_PAUSE_MS = 30000
const RELATED_LIMIT = 20
const CAST_LIMIT = 20
const PROVIDER_SEASONS_PER_REQUEST = 3
const UNAVAILABLE = 'Cast, details and suggestions are unavailable right now.'
const gates = new WeakMap<Store, Gate>()

function gateFor(store: Store) {
  let gate = gates.get(store)
  if (!gate) gates.set(store, (gate = { active: 0, waiting: [], failedUntil: new Map() }))
  return gate
}

function holds(check: () => unknown) {
  try {
    return !!check()
  } catch {
    return false
  }
}

const paused = (gate: Gate, path: string) => (gate.failedUntil.get(path) ?? 0) > Date.now()

type Read = { data: Json } | { failed: HttpError }

async function boundedRead(
  store: Store,
  path: string,
  stillAuthorised: () => boolean,
  query: Record<string, string> = {},
): Promise<Read> {
  const gate = gateFor(store)
  if (paused(gate, path)) return { failed: new HttpError(503, UNAVAILABLE) }
  if (gate.active >= ACTIVE_READS) {
    if (gate.waiting.length >= WAITING_READS)
      return { failed: new HttpError(503, 'The metadata provider is busy. Try again shortly.') }
    await new Promise<void>((resume) => gate.waiting.push(resume))
  } else gate.active++
  try {
    if (paused(gate, path)) return { failed: new HttpError(503, UNAVAILABLE) }
    return { data: await provider(store, path, query) }
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    if (holds(() => (checkpoint(store), stillAuthorised()))) {
      if (gate.failedUntil.size >= 200)
        gate.failedUntil.delete(gate.failedUntil.keys().next().value!)
      gate.failedUntil.set(path, Date.now() + FAILURE_PAUSE_MS)
    }
    return { failed: error }
  } finally {
    const next = gate.waiting.shift()
    if (next) next()
    else gate.active--
  }
}

const names = (values: unknown, key: string, limit: number) =>
  (Array.isArray(values) ? values : [])
    .map((value: Json) => text(value?.[key], 200))
    .filter(Boolean)
    .filter((value, index, all) => all.indexOf(value) === index)
    .slice(0, limit)

const positive = (value: unknown) =>
  Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : null

function people(data: Json, kind: 'movie' | 'series') {
  const cast: PresentationPerson[] = (Array.isArray(data.credits?.cast) ? data.credits.cast : [])
    .filter((person: Json) => text(person?.name, 200))
    .slice(0, CAST_LIMIT)
    .map((person: Json) => ({
      name: text(person.name, 200),
      role: text(person.character, 200),
      image: image(person.profile_path, 'w185'),
    }))
  const crewSource =
    kind === 'series'
      ? (Array.isArray(data.created_by) ? data.created_by : []).map((person: Json) => ({
          ...person,
          job: 'Creator',
        }))
      : (Array.isArray(data.credits?.crew) ? data.credits.crew : []).filter((person: Json) =>
          ['Director', 'Screenplay', 'Writer'].includes(person?.job),
        )
  const seen = new Set<string>()
  const crew: PresentationPerson[] = []
  for (const person of crewSource as Json[]) {
    const name = text(person?.name, 200)
    const role = person.job === 'Screenplay' ? 'Writer' : text(person.job, 40)
    if (!name || seen.has(`${role}:${name}`)) continue
    seen.add(`${role}:${name}`)
    crew.push({ name, role, image: image(person.profile_path, 'w185') })
    if (crew.length >= 8) break
  }
  return { cast, crew }
}

function facts(store: Store, data: Json, kind: 'movie' | 'series') {
  const country = store.options.metadataCountry || 'PT'
  const rating = certification(data, kind, country)
  return {
    overview: text(data.overview),
    tagline: text(data.tagline, 500),
    genres: names(data.genres, 'name', 10),
    released: /^\d{4}-\d{2}-\d{2}$/.test(text(data.release_date || data.first_air_date, 10))
      ? text(data.release_date || data.first_air_date, 10)
      : '',
    lastAired:
      kind === 'series' && /^\d{4}-\d{2}-\d{2}$/.test(text(data.last_air_date, 10))
        ? text(data.last_air_date, 10)
        : '',
    runtime:
      kind === 'movie'
        ? positive(data.runtime)
        : positive(Array.isArray(data.episode_run_time) ? data.episode_run_time[0] : null),
    seasons: kind === 'series' ? positive(data.number_of_seasons) : null,
    episodes: kind === 'series' ? positive(data.number_of_episodes) : null,
    status: text(data.status, 100),
    originalName: text(data.original_title || data.original_name, 300),
    originalLanguage: text(data.original_language, 20),
    languages: names(data.spoken_languages, 'english_name', 6),
    countries: names(data.production_countries, 'name', 6),
    studios: names(data.production_companies, 'name', 6),
    networks: kind === 'series' ? names(data.networks, 'name', 4) : [],
    certification: rating.label,
    certificationCountry: country,
    backdrop: image(data.backdrop_path, 'w1280'),
  }
}

function related(store: Store, profile: Profile, title: Row, identity: TitleIdentity, data: Json) {
  const index = untilNextWrite(store, 'exact-identities', () => exactIdentities(store))
  const unmatched = untilNextWrite(store, `unmatched-library:${profile.ageLimit ?? 'all'}`, () =>
    unmatchedLibrary(store, profile),
  )
  const match = providerMatcher(store, profile, identityLookup(store, index), unmatched, {
    backdrop: true,
  })
  const media = identity.kind === 'movie' ? 'movie' : 'tv'
  const items: DiscoveryItem[] = []
  const rows = Array.isArray(data.recommendations?.results) ? data.recommendations.results : []
  for (const row of rows.slice(0, 40)) {
    const item = match(row, row?.media_type ?? media)
    if (
      !item ||
      item.titleId === title.id ||
      (item.kind === identity.kind && item.providerId === identity.providerId) ||
      items.some((other) => other.kind === item.kind && other.providerId === item.providerId)
    )
      continue
    items.push(item)
    if (items.length >= RELATED_LIMIT) break
  }
  return items
}

function withoutProvider(
  state: TitlePresentation['state'],
  identity: TitleIdentity | null,
  message = '',
): TitlePresentation {
  return { state, identity, message, facts: null, cast: [], crew: [], related: [] }
}

function sameIdentity(a: TitleIdentity | null, b: TitleIdentity | null) {
  return !!a && !!b && a.kind === b.kind && a.providerId === b.providerId
}

export async function titlePresentation(
  store: Store,
  fresh: () => Profile,
  titleId: string,
): Promise<TitlePresentation> {
  const title = titleRow(store, fresh(), titleId)
  const identity = titleIdentity(store, title)
  if (identity?.source !== 'linked' && migratedTitlePresentation(store, title)) {
    const related = identity ? await recommendationsOnly(store, fresh, titleId, identity) : []
    const current = titleRow(store, fresh(), titleId)
    const confirmed = titleIdentity(store, current)
    const migrated =
      confirmed?.source === 'linked' ? null : migratedTitlePresentation(store, current)
    if (migrated)
      return {
        ...migrated,
        related:
          identity && confirmed?.source === identity.source && sameIdentity(identity, confirmed)
            ? related
            : [],
      }
  }
  const provided = await providerTitlePresentation(store, fresh, titleId)
  if (provided.state === 'ready') return provided
  return migratedTitlePresentation(store, titleRow(store, fresh(), titleId)) ?? provided
}

async function recommendationsOnly(
  store: Store,
  fresh: () => Profile,
  titleId: string,
  identity: TitleIdentity,
) {
  if (!store.options.metadataToken) return []
  const read = await boundedRead(
    store,
    `${identity.kind === 'movie' ? 'movie' : 'tv'}/${identity.providerId}/recommendations`,
    () => sameIdentity(identity, titleIdentity(store, titleRow(store, fresh(), titleId))),
  )
  checkpoint(store)
  const profile = fresh()
  const title = titleRow(store, profile, titleId)
  if (!('data' in read) || !sameIdentity(identity, titleIdentity(store, title))) return []
  return related(store, profile, title, identity, { recommendations: read.data })
}

async function providerTitlePresentation(
  store: Store,
  fresh: () => Profile,
  titleId: string,
): Promise<TitlePresentation> {
  const identity = titleIdentity(store, titleRow(store, fresh(), titleId))
  if (!identity) return withoutProvider('unidentified', null)
  if (!store.options.metadataToken)
    return withoutProvider('unavailable', identity, 'The metadata provider is not configured.')
  const path = `${identity.kind === 'movie' ? 'movie' : 'tv'}/${identity.providerId}`
  const read = await boundedRead(
    store,
    path,
    () => sameIdentity(identity, titleIdentity(store, titleRow(store, fresh(), titleId))),
    {
      append_to_response: `credits,recommendations,${identity.kind === 'movie' ? 'release_dates' : 'content_ratings'}`,
    },
  )
  checkpoint(store)
  const profile = fresh()
  const title = titleRow(store, profile, titleId)
  const confirmed = titleIdentity(store, title)
  if (!sameIdentity(identity, confirmed))
    return confirmed
      ? withoutProvider('unavailable', confirmed, UNAVAILABLE)
      : withoutProvider('unidentified', null)
  if (!('data' in read) || read.data.id !== identity.providerId)
    return withoutProvider('unavailable', identity, UNAVAILABLE)
  const data = read.data
  return {
    state: 'ready',
    identity,
    message: '',
    facts: facts(store, data, identity.kind),
    ...people(data, identity.kind),
    related: related(store, profile, title, identity, data),
  }
}

function attachmentProvider(store: Store, titleId: string) {
  return attachedSeries(store, titleId)
    ? Number(
        store.one('SELECT provider_id FROM metadata_attachments WHERE title_id=?', titleId)
          ?.provider_id ?? 0,
      )
    : 0
}

function reviewedEpisodes(store: Store, titleId: string, season: number) {
  return store.all(
    `SELECT a.provider_season,a.provider_episode,e.id episode_id FROM metadata_attachment_episodes a
     JOIN episodes e ON e.id=a.episode_id AND e.title_id=a.title_id
     WHERE a.title_id=? AND e.season=? AND a.episode_id IS NOT NULL
     ORDER BY e.number`,
    titleId,
    season,
  )
}

export async function seasonPresentation(
  store: Store,
  fresh: () => Profile,
  titleId: string,
  season: number,
): Promise<SeasonPresentation> {
  const title = titleRow(store, fresh(), titleId)
  if (title.kind === 'series' && !attachmentProvider(store, titleId)) {
    const migrated = migratedSeasonPresentation(store, titleId, season)
    if (migrated) return migrated
  }
  const provided = await providerSeasonPresentation(store, fresh, titleId, season)
  if (provided.state === 'ready') return provided
  titleRow(store, fresh(), titleId)
  return migratedSeasonPresentation(store, titleId, season) ?? provided
}

async function providerSeasonPresentation(
  store: Store,
  fresh: () => Profile,
  titleId: string,
  season: number,
): Promise<SeasonPresentation> {
  const title = titleRow(store, fresh(), titleId)
  if (title.kind !== 'series') return fail(404, 'Only series have seasons.')
  const identity = titleIdentity(store, title)
  if (!identity) return { state: 'unidentified', episodes: [] }
  const attached = attachmentProvider(store, titleId)
  if (attached !== identity.providerId) return { state: 'unmapped', episodes: [] }
  const mapped = reviewedEpisodes(store, titleId, season)
  const providerSeasons = [...new Set(mapped.map((row) => Number(row.provider_season)))]
  if (!mapped.length || providerSeasons.length > PROVIDER_SEASONS_PER_REQUEST)
    return { state: 'unmapped', episodes: [] }
  if (!store.options.metadataToken) return { state: 'unavailable', episodes: [] }
  const stillMapped = () => {
    const again = titleRow(store, fresh(), titleId)
    return (
      sameIdentity(identity, titleIdentity(store, again)) &&
      attachmentProvider(store, titleId) === identity.providerId
    )
  }
  const seasons = new Map<number, Json>()
  let failed = false
  for (const number of providerSeasons) {
    const read = await boundedRead(store, `tv/${identity.providerId}/season/${number}`, stillMapped)
    checkpoint(store)
    if (!stillMapped()) return { state: 'unmapped', episodes: [] }
    if (!('data' in read)) {
      failed = true
      break
    }
    seasons.set(number, read.data)
  }
  if (failed) return { state: 'unavailable', episodes: [] }
  const episodes: SeasonPresentation['episodes'] = []
  for (const row of reviewedEpisodes(store, titleId, season)) {
    const data = seasons.get(Number(row.provider_season))
    if (!data || data.season_number !== Number(row.provider_season)) continue
    const episode = (Array.isArray(data.episodes) ? data.episodes : []).find(
      (candidate: Json) => candidate?.episode_number === Number(row.provider_episode),
    )
    if (!episode) continue
    episodes.push({
      episodeId: String(row.episode_id),
      name: text(episode.name, 300),
      overview: text(episode.overview, 2000),
      still: image(episode.still_path, 'w500'),
      runtime: positive(episode.runtime),
    })
  }
  return { state: episodes.length ? 'ready' : 'unmapped', episodes }
}
