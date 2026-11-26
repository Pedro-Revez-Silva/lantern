// Browser-safe helpers for the Samsung TV Library search, filters and sorting.
// They only describe criteria, build the existing `GET /api/catalogue` query
// and validate the replies of `GET /api/catalogue` and `GET
// /api/catalogue/facets`. The server stays authoritative for matching, order,
// availability, watch state, title access and age limits: nothing here
// filters, sorts or recomputes results. See docs/tizen-library.md.
import type { Title } from '../../src/lib/types.ts'

export type LibraryKind = 'all' | 'movie' | 'series'
export type LibraryWatched = 'all' | 'watched' | 'unwatched' | 'progress'
export type LibrarySort = 'newest' | 'oldest' | 'name'

/** Everything the Library sends with `GET catalogue`. Empty strings mean "any". */
export type LibraryCriteria = {
  q: string
  kind: LibraryKind
  available: boolean
  favorite: boolean
  watched: LibraryWatched
  genre: string
  /** A release year from the facets, as its decimal digits. */
  year: string
  /** A configured library ID from the facets, with the name it was listed under. */
  sourceLibrary: string
  sourceLibraryName: string
  /** `library=true`: titles with any catalogued file row, including missing files. */
  catalogued: boolean
  sort: LibrarySort
}

export const defaultCriteria = (): LibraryCriteria => ({
  q: '',
  kind: 'all',
  available: false,
  favorite: false,
  watched: 'all',
  genre: '',
  year: '',
  sourceLibrary: '',
  sourceLibraryName: '',
  catalogued: false,
  sort: 'newest',
})

/** Longest search sent; longer input is cut, never silently replaced. */
export const SEARCH_MAX = 200

export const kindChoices = [
  ['all', 'Films and series'],
  ['movie', 'Films only'],
  ['series', 'Series only'],
] as const satisfies readonly (readonly [LibraryKind, string])[]

export const watchedChoices = [
  ['all', 'Any viewing state'],
  ['unwatched', 'Not marked watched'],
  ['progress', 'In progress'],
  ['watched', 'Marked watched'],
] as const satisfies readonly (readonly [LibraryWatched, string])[]

export const sortChoices = [
  ['newest', 'Newest release year first'],
  ['oldest', 'Oldest release year first'],
  ['name', 'Title A–Z'],
] as const satisfies readonly (readonly [LibrarySort, string])[]

const label = <T extends string>(choices: readonly (readonly [T, string])[], value: T) =>
  choices.find(([id]) => id === value)?.[1] ?? value

export const kindLabel = (value: LibraryKind) => label(kindChoices, value)
export const watchedLabel = (value: LibraryWatched) => label(watchedChoices, value)
export const sortLabel = (value: LibrarySort) => label(sortChoices, value)
export const availableLabel = (on: boolean) => (on ? 'Media on this server' : 'Any availability')
export const favoriteLabel = (on: boolean) => (on ? 'Favourites only' : 'Any title')
export const cataloguedLabel = (on: boolean) =>
  on ? 'Has a catalogued file' : 'With or without files'

/** The explanations shown beside each criterion on the filters page. */
export const criterionHints = {
  kind: 'Films, series or both.',
  available:
    'Media on this server means Lantern can find a film’s file, or at least one episode file, right now. It does not check decoding, audio or subtitle languages.',
  favorite: 'Titles this profile marked as a favourite.',
  watched:
    'Marked watched means the film, or every known episode, is recorded as watched. Not marked watched includes titles you started or partly watched. In progress means a saved position part-way through.',
  genre: 'Genres this profile can see in the library.',
  year: 'Release years this profile can see in the library.',
  sourceLibrary:
    'Configured media libraries that hold present files of titles this profile can see.',
  catalogued:
    'Has a catalogued file keeps titles with any file Lantern has catalogued, including files it can no longer find. It is not the same as media on this server.',
  sort: 'Newest and oldest follow the release year, not when a title was added.',
} as const

/** Criteria other than the search text and the sort that narrow the results. */
export const filtersActive = (c: LibraryCriteria) =>
  c.kind !== 'all' ||
  c.available ||
  c.favorite ||
  c.watched !== 'all' ||
  !!c.genre ||
  !!c.year ||
  !!c.sourceLibrary ||
  c.catalogued

/** True when nothing differs from the default Library. */
export const isDefault = (c: LibraryCriteria) =>
  !c.q && !filtersActive(c) && c.sort === defaultCriteria().sort

/**
 * The `GET catalogue` path for these criteria. Only fields that differ from
 * the server defaults are sent, so the default Library is the plain
 * `catalogue` request it always was. Values go through URLSearchParams.
 */
export function catalogueQuery(c: LibraryCriteria) {
  const params = new URLSearchParams()
  const q = c.q.trim()
  if (q) params.set('q', q)
  if (c.kind !== 'all') params.set('kind', c.kind)
  if (c.available) params.set('available', 'true')
  if (c.favorite) params.set('favorite', 'true')
  if (c.watched !== 'all') params.set('watched', c.watched)
  if (c.genre) params.set('genre', c.genre)
  if (c.year) params.set('year', c.year)
  if (c.sourceLibrary) params.set('sourceLibrary', c.sourceLibrary)
  if (c.catalogued) params.set('library', 'true')
  if (c.sort !== 'newest') params.set('sort', c.sort)
  const query = params.toString()
  return query ? `catalogue?${query}` : 'catalogue'
}

/** The applied criteria in words, in the order of the filters page. */
export function criteriaSummary(c: LibraryCriteria) {
  const parts: string[] = []
  if (c.q.trim()) parts.push(`Search “${c.q.trim()}”`)
  parts.push(kindLabel(c.kind))
  if (c.available) parts.push(availableLabel(true))
  if (c.favorite) parts.push(favoriteLabel(true))
  if (c.watched !== 'all') parts.push(watchedLabel(c.watched))
  if (c.genre) parts.push(`Genre: ${c.genre}`)
  if (c.year) parts.push(`Released in ${c.year}`)
  if (c.sourceLibrary) parts.push(`Media library: ${c.sourceLibraryName || c.sourceLibrary}`)
  if (c.catalogued) parts.push(cataloguedLabel(true))
  parts.push(sortLabel(c.sort))
  return parts.join(' · ')
}

export type LibraryFacet = { id: string; name: string; kind: string; available: boolean }
export type LibraryFacets = { genres: string[]; years: number[]; libraries: LibraryFacet[] }

const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim()

/**
 * The facets reply, or `null` when it is not readable. One unreadable genre,
 * year or library makes the whole reply unreadable: choices are never shown
 * from a partial list. Only IDs, names, kinds and online state are kept.
 */
export function parseFacets(value: unknown): LibraryFacets | null {
  if (!value || typeof value !== 'object') return null
  const data = value as Record<string, unknown>
  const { genres, years } = data
  const libraries = data.libraries ?? []
  if (!Array.isArray(genres) || !genres.every(text)) return null
  if (
    !Array.isArray(years) ||
    !years.every((year) => typeof year === 'number' && Number.isInteger(year) && year > 0)
  )
    return null
  if (!Array.isArray(libraries)) return null
  const listed: LibraryFacet[] = []
  for (const entry of libraries) {
    if (!entry || typeof entry !== 'object') return null
    const library = entry as Record<string, unknown>
    if (!text(library.id) || !text(library.name)) return null
    listed.push({
      id: library.id,
      name: library.name,
      kind: typeof library.kind === 'string' ? library.kind : '',
      available: library.available !== false,
    })
  }
  return { genres: [...genres], years: [...years], libraries: listed }
}

/** Enough of a title to name it, caption it and open its details. */
const readable = (value: unknown): value is Title => {
  if (!value || typeof value !== 'object') return false
  const title = value as Partial<Title>
  return (
    typeof title.id === 'string' &&
    !!title.id &&
    typeof title.name === 'string' &&
    (title.kind === 'movie' || title.kind === 'series') &&
    typeof title.year === 'number'
  )
}

/**
 * The catalogue reply in server order, or `null` when it is not a readable
 * list. One unreadable entry makes the whole reply unreadable: it is never
 * shown as a shorter or empty list.
 */
export function parseTitles(value: unknown): Title[] | null {
  if (!Array.isArray(value) || !value.every(readable)) return null
  return value as Title[]
}

export const resultCount = (n: number) => `${n} ${n === 1 ? 'title' : 'titles'}`

/** A selected genre, year or library that the latest facets no longer list. */
export const NO_LONGER_LISTED = 'no longer listed'
