import {
  migratedSeasonPresentation,
  migratedTitlePresentation,
  migratedTitleRatings,
} from '../jellyfin-migration-presentation.ts'
import type { Row, Store } from '../store.ts'
import type { CompatContext } from './auth.ts'

export const PEOPLE_LIMIT = 50
const CREW_LIMIT = 20
const PERSON_ART = /^\/api\/jellyfin-migration\/person-art\/[^/]+\/([a-f0-9]{32})\/([a-f0-9]{32})$/
const STILL_ART = /^\/api\/jellyfin-migration\/episode-art\/[^/]+\/([a-f0-9]{32})$/

export type PersonRef = { titleId: string; key: string }

export const personNativeId = (titleId: string, key: string) => JSON.stringify([titleId, key])

export function parsePersonNativeId(value: string): PersonRef | null {
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) &&
      parsed.length === 2 &&
      parsed.every((part) => typeof part === 'string')
      ? { titleId: parsed[0], key: parsed[1] }
      : null
  } catch {
    return null
  }
}

export function titleRatings(store: Store, rows: Row[]) {
  const ratings = migratedTitleRatings(
    store,
    rows.map((r) => r.id as string),
  )
  return (titleId: string) => {
    const rating = ratings.get(titleId)
    return {
      CommunityRating: rating?.communityRating ?? undefined,
      CriticRating: rating?.criticRating ?? undefined,
    }
  }
}

export function titleCredits(
  context: CompatContext,
  row: Row,
  sign: (itemId: string, slot: string, sha: string) => string,
) {
  const presentation = migratedTitlePresentation(context.store, row)
  if (!presentation?.facts) return {}
  const people = [
    ...presentation.cast.map((person, index) => {
      const art = PERSON_ART.exec(person.image)
      const key = art ? `person:${art[1]}` : `cast:${index}`
      const id = context.ids.id('person', personNativeId(row.id, key))
      return {
        Name: person.name,
        Id: id,
        Role: person.role,
        Type: 'Actor',
        PrimaryImageTag: art ? sign(id, 'person', art[2]) : undefined,
      }
    }),
    ...presentation.crew.slice(0, CREW_LIMIT).map((person, index) => ({
      Name: person.name,
      Id: context.ids.id('person', personNativeId(row.id, `crew:${index}`)),
      Role: '',
      Type: person.role,
    })),
  ].slice(0, PEOPLE_LIMIT)
  return {
    People: people,
    Studios: presentation.facts.studios.map((name) => ({
      Name: name,
      Id: context.ids.id('studio', name),
    })),
    Taglines: presentation.facts.tagline ? [presentation.facts.tagline] : [],
  }
}

export function personArtPath(context: CompatContext, person: PersonRef) {
  const title = context.store.one('SELECT * FROM titles WHERE id=?', person.titleId)
  const presentation = title ? migratedTitlePresentation(context.store, title) : null
  const personId = person.key.startsWith('person:') ? person.key.slice('person:'.length) : null
  const image = presentation?.cast
    .map((p) => PERSON_ART.exec(p.image))
    .find((art) => art && art[1] === personId)
  return image
    ? {
        path: `jellyfin-migration/person-art/${encodeURIComponent(person.titleId)}/${image[1]}/${image[2]}`,
        sha: image[2],
      }
    : null
}

export function seasonStills(store: Store, titleId: string) {
  const cache = new Map<
    number,
    Map<string, { name: string; still: string | null; overview: string }>
  >()
  return (season: number, episodeId: string) => {
    let episodes = cache.get(season)
    if (!episodes) {
      const presentation = migratedSeasonPresentation(store, titleId, season)
      episodes = new Map(
        (presentation?.episodes ?? []).map((e) => [
          e.episodeId,
          { name: e.name, still: STILL_ART.exec(e.still)?.[1] ?? null, overview: e.overview },
        ]),
      )
      cache.set(season, episodes)
    }
    return episodes.get(episodeId) ?? null
  }
}

export const stillArtPath = (episodeId: string, sha: string) =>
  `jellyfin-migration/episode-art/${encodeURIComponent(episodeId)}/${sha}`
