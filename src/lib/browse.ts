export const BROWSE_PAGE_SIZE = 48
const MAX_PAGE = Math.floor(1_000_000 / BROWSE_PAGE_SIZE) + 1
const MAX_TEXT = 200
const MAX_FACET = 120
const MAX_PLACES = 24

export const browseKinds = ['all', 'movie', 'series'] as const
export const browseWatched = ['all', 'unwatched', 'progress', 'watched'] as const
export const browseSorts = ['newest', 'oldest', 'name'] as const
export const titleOrigins = ['home', 'browse', 'discover', 'list'] as const

export type BrowseKind = (typeof browseKinds)[number]
export type BrowseWatched = (typeof browseWatched)[number]
export type BrowseSort = (typeof browseSorts)[number]
export type TitleOrigin = (typeof titleOrigins)[number]

export type BrowseSearch = {
  q?: string
  kind?: Exclude<BrowseKind, 'all'>
  genre?: string
  year?: number
  source?: string
  available?: true
  favorite?: true
  watched?: Exclude<BrowseWatched, 'all'>
  sort?: Exclude<BrowseSort, 'newest'>
  page?: number
}
export type BrowseState = {
  q: string
  kind: BrowseKind
  genre: string
  year: number | null
  source: string
  available: boolean
  favorite: boolean
  watched: BrowseWatched
  sort: BrowseSort
  page: number
}
export type TitleSearch = { from?: TitleOrigin }

const oneOf = <T extends string>(values: readonly T[], value: unknown): T | undefined =>
  typeof value === 'string' && (values as readonly string[]).includes(value)
    ? (value as T)
    : undefined
const text = (value: unknown, limit: number) =>
  typeof value === 'string' && value.length > 0 ? value.slice(0, limit) : undefined
const flag = (value: unknown) => (value === true || value === 'true' ? true : undefined)
const whole = (value: unknown, minimum: number, maximum: number) => {
  const number =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^[0-9]{1,7}$/.test(value)
        ? Number(value)
        : NaN
  return Number.isInteger(number) && number >= minimum && number <= maximum ? number : undefined
}

export function validateBrowseSearch(raw: Record<string, unknown>): BrowseSearch {
  const kind = oneOf(browseKinds, raw.kind)
  const watched = oneOf(browseWatched, raw.watched)
  const sort = oneOf(browseSorts, raw.sort)
  const page = whole(raw.page, 1, MAX_PAGE)
  const search: BrowseSearch = {
    q: text(raw.q, MAX_TEXT),
    kind: kind === 'all' ? undefined : kind,
    genre: text(raw.genre, MAX_FACET),
    year: whole(raw.year, 1, 9999),
    source: text(raw.source, MAX_FACET),
    available: flag(raw.available),
    favorite: flag(raw.favorite),
    watched: watched === 'all' ? undefined : watched,
    sort: sort === 'newest' ? undefined : sort,
    page: page === 1 ? undefined : page,
  }
  return Object.fromEntries(
    Object.entries(search).filter(([, value]) => value !== undefined),
  ) as BrowseSearch
}

export function browseState(search: BrowseSearch): BrowseState {
  return {
    q: search.q ?? '',
    kind: search.kind ?? 'all',
    genre: search.genre ?? '',
    year: search.year ?? null,
    source: search.source ?? '',
    available: search.available ?? false,
    favorite: search.favorite ?? false,
    watched: search.watched ?? 'all',
    sort: search.sort ?? 'newest',
    page: search.page ?? 1,
  }
}

export function browseSearch(state: BrowseState): BrowseSearch {
  return validateBrowseSearch({ ...state, year: state.year ?? undefined })
}

export function secondaryFilterCount(state: BrowseState) {
  return [
    state.genre,
    state.year != null,
    state.source,
    state.available,
    state.favorite,
    state.watched !== 'all',
  ].filter(Boolean).length
}

export function withoutSecondaryFilters(state: BrowseState): BrowseState {
  return {
    ...state,
    genre: '',
    year: null,
    source: '',
    available: false,
    favorite: false,
    watched: 'all',
    page: 1,
  }
}

export type CatalogueScope = 'library' | 'search' | 'missing'

export function isSearching(state: BrowseState) {
  return state.q.trim() !== ''
}

export function discoverScope(state: BrowseState): CatalogueScope {
  return isSearching(state) ? 'search' : 'missing'
}

export function catalogueRequestPath(state: BrowseState, scope: CatalogueScope) {
  const params = new URLSearchParams({
    q: scope === 'missing' ? '' : state.q,
    kind: state.kind,
    available: String(state.available),
    genre: state.genre,
    liked: String(state.favorite),
    watched: state.watched,
    sort: state.sort,
    year: state.year == null ? '' : String(state.year),
    library: scope === 'library' ? 'true' : scope === 'missing' ? 'missing' : 'any',
    sourceLibrary: state.source,
  })
  return `catalogue/page?${params}&offset=${(state.page - 1) * BROWSE_PAGE_SIZE}&limit=${BROWSE_PAGE_SIZE}`
}

export function validateTitleSearch(raw: Record<string, unknown>): TitleSearch {
  const from = oneOf(titleOrigins, raw.from)
  return from ? { from } : {}
}

export const originPaths: Record<TitleOrigin, string> = {
  home: '/',
  browse: '/browse',
  discover: '/discover',
  list: '/list',
}
export const originLabels: Record<TitleOrigin, string> = {
  home: 'Home',
  browse: 'Library',
  discover: 'Discover',
  list: 'Watch later',
}

export function safeOriginHref(origin: TitleOrigin, href: string | null | undefined) {
  if (!href || !href.startsWith('/') || href.startsWith('//')) return originPaths[origin]
  const url = new URL(href, 'http://lantern.invalid')
  return url.origin === 'http://lantern.invalid' && url.pathname === originPaths[origin]
    ? url.pathname + url.search
    : originPaths[origin]
}

export type Place = {
  href: string
  titleId: string
  occurrence: number
  scrollY: number
  historyIndex: number | null
  historyKey: string | null
  provider?: { query: string; page: number }
}
let journeys = 0
const places = new Map<string, Place>()
const journeyOf = new Map<string, string>()
const armed = new Set<string>()
const placeKey = (profileId: string, origin: TitleOrigin) => `${profileId}\u0000${origin}`

export function rememberPlace(profileId: string, origin: TitleOrigin, place: Place) {
  const key = placeKey(profileId, origin)
  places.delete(key)
  places.set(key, { ...place, href: safeOriginHref(origin, place.href) })
  journeyOf.set(key, `${Date.now().toString(36)}-${++journeys}`)
  armed.add(key)
  while (places.size > MAX_PLACES) {
    const oldest = places.keys().next().value!
    places.delete(oldest)
    journeyOf.delete(oldest)
    armed.delete(oldest)
  }
}

export function placeFor(profileId: string, origin: TitleOrigin) {
  return places.get(placeKey(profileId, origin)) ?? null
}

export function pendingPlace(
  profileId: string,
  origin: TitleOrigin,
  href: string,
  historyKey: string | null,
) {
  const key = placeKey(profileId, origin)
  const place = places.get(key)
  return place &&
    armed.has(key) &&
    place.href === href &&
    place.historyKey != null &&
    place.historyKey === historyKey
    ? place
    : null
}

export function followedFrom(state: unknown) {
  const value = (state as { followedFrom?: unknown } | null)?.followedFrom
  return typeof value === 'string' && value ? value : null
}

export function placeOfEntry(
  profileId: string,
  origin: TitleOrigin,
  titleId: string,
  state: unknown,
) {
  const key = placeKey(profileId, origin)
  const place = places.get(key)
  const journey = journeyOf.get(key)
  if (!place || !journey) return null
  const followed = followedFrom(state) === journey
  const index = historyEntry(state).index
  const steps = place.historyIndex != null && index != null ? index - place.historyIndex : 0
  if (followed) return { place, journey, steps: steps >= 1 ? steps : 0 }
  return place.titleId === titleId ? { place, journey, steps: steps === 1 ? 1 : 0 } : null
}

export function armPlace(
  profileId: string,
  origin: TitleOrigin,
  titleId: string,
  state: unknown = null,
) {
  if (placeOfEntry(profileId, origin, titleId, state)) armed.add(placeKey(profileId, origin))
}

export function followReplacedEntry(
  profileId: string,
  origin: TitleOrigin,
  replacedKey: string | null,
  next: { href: string; historyKey: string | null },
) {
  const place = places.get(placeKey(profileId, origin))
  if (!place || replacedKey == null || place.historyKey !== replacedKey) return
  place.href = safeOriginHref(origin, next.href)
  place.historyKey = next.historyKey
}

export function takePlace(
  profileId: string,
  origin: TitleOrigin,
  href: string,
  historyKey: string | null,
  accept: (place: Place) => boolean = () => true,
) {
  const key = placeKey(profileId, origin)
  const place = places.get(key)
  if (
    !place ||
    !armed.has(key) ||
    place.href !== href ||
    place.historyKey == null ||
    place.historyKey !== historyKey ||
    !accept(place)
  )
    return null
  armed.delete(key)
  return place
}

export function historyEntry(state: unknown) {
  const entry = state as { __TSR_index?: unknown; __TSR_key?: unknown; key?: unknown } | null
  const key = entry?.__TSR_key ?? entry?.key
  return {
    index: typeof entry?.__TSR_index === 'number' ? entry.__TSR_index : null,
    key: typeof key === 'string' && key ? key : null,
  }
}

export function forgetPlaces() {
  places.clear()
  journeyOf.clear()
  armed.clear()
}
