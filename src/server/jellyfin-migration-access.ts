import type { Store, Row } from './store.ts'
import type { JellyfinMapping } from './jellyfin-source.ts'
import { inside } from './media-paths.ts'
import { resolveLibraries } from './library-sources.ts'
import type {
  LibraryAssociation,
  LibraryScopePlan,
  RatingTranslation,
  UserDecision,
} from '../lib/jellyfin-migration.ts'

export const HIGHEST_NATIVE_AGE = 21
const UNRATED_TITLE_KINDS = ['Movie', 'Series']

export function translateRating(user: Row): RatingTranslation {
  if (user.rating_invalid)
    return {
      kind: 'untranslatable',
      age: null,
      reason: 'Jellyfin returned a rating limit Lantern cannot read.',
    }
  const blocked = (JSON.parse(user.block_unrated || '[]') as string[]).filter((kind) =>
    UNRATED_TITLE_KINDS.includes(kind),
  )
  const blocksAllUnrated = UNRATED_TITLE_KINDS.every((kind) => blocked.includes(kind))
  const score = user.max_rating as number | null
  if (score == null) {
    if (!blocked.length) return { kind: 'none', age: null, reason: null }
    return {
      kind: blocksAllUnrated ? 'age' : 'stricter',
      age: HIGHEST_NATIVE_AGE,
      reason: blocksAllUnrated
        ? 'Jellyfin hid unrated films and series. Lantern hides unclassified titles with its highest age limit.'
        : 'Jellyfin hid some unrated items. Lantern hides every unclassified title, which is stricter.',
    }
  }
  if (score < 0 || score > HIGHEST_NATIVE_AGE)
    return {
      kind: 'untranslatable',
      age: null,
      reason: `Jellyfin's rating level ${score} (adult, banned or unknown) has no Lantern age limit.`,
    }
  if (user.max_sub_rating != null)
    return {
      kind: 'stricter',
      age: Math.max(0, score - 1),
      reason: `Jellyfin allowed only part of rating level ${score}. Lantern cannot split a level, so it allows ages up to ${Math.max(0, score - 1)}.`,
    }
  return {
    kind: 'age',
    age: score,
    reason: blocksAllUnrated
      ? null
      : `Jellyfin also allowed unrated items; Lantern allows ages up to ${score} and hides unclassified titles.`,
  }
}

type SourceLibraryRow = { library_id: string; name: string; locations: string }

function overlaps(mapping: JellyfinMapping, library: SourceLibraryRow) {
  if (mapping.jellyfinLibrary === library.library_id) return true
  const locations = JSON.parse(library.locations) as string[]
  return locations.some(
    (location) =>
      location === mapping.remote ||
      inside(mapping.remote, location) ||
      inside(location, mapping.remote),
  )
}

export function libraryAssociations(
  store: Store,
  migrationId: string,
  mappings: JellyfinMapping[],
): LibraryAssociation[] {
  const sources = store.all<SourceLibraryRow>(
    'SELECT library_id,name,locations FROM jellyfin_migration_libraries WHERE migration_id=? ORDER BY name,library_id',
    migrationId,
  )
  return sources.map((source) => ({
    sourceRef: source.library_id,
    sourceName: source.name,
    nativeLibraries: mappings
      .filter((mapping) => overlaps(mapping, source))
      .map((mapping) => ({ id: mapping.library, name: mapping.name })),
  }))
}

export function planLibraryScope(
  store: Store,
  migrationId: string,
  mappings: JellyfinMapping[],
  user: Row,
  decision: UserDecision,
): LibraryScopePlan {
  const native = resolveLibraries(store).libraries
  const nameOf = (id: string) => native.find((library) => library.id === id)?.name ?? id
  const broaden = decision.kind !== 'skip' && decision.libraries === 'broaden'
  if (user.all_libraries && user.policy_known)
    return {
      mode: 'unrestricted',
      outcome: 'unrestricted',
      libraries: [],
      narrowed: [],
      unknownSources: 0,
    }
  const sources = store.all<SourceLibraryRow>(
    'SELECT library_id,name,locations FROM jellyfin_migration_libraries WHERE migration_id=?',
    migrationId,
  )
  const known = new Set(sources.map((source) => source.library_id))
  const permitted = new Set<string>(
    user.policy_known
      ? (JSON.parse(user.libraries || '[]') as string[]).filter((id) => known.has(id))
      : [],
  )
  const unknownSources = user.policy_known
    ? (JSON.parse(user.libraries || '[]') as string[]).filter((id) => !known.has(id)).length
    : 0
  const granted: string[] = []
  const narrowed: { id: string; name: string; sharedWith: string[] }[] = []
  for (const mapping of mappings) {
    const covering = sources.filter((source) => overlaps(mapping, source))
    if (!covering.length) continue
    const allowed = covering.filter((source) => permitted.has(source.library_id))
    if (allowed.length === covering.length) granted.push(mapping.library)
    else if (allowed.length)
      narrowed.push({
        id: mapping.library,
        name: nameOf(mapping.library),
        sharedWith: covering
          .filter((source) => !permitted.has(source.library_id))
          .map((source) => source.name),
      })
  }
  granted.sort((a, b) => a.localeCompare(b))
  if (broaden)
    return { mode: 'unrestricted', outcome: 'broadened', libraries: [], narrowed, unknownSources }
  return {
    mode: 'scoped',
    outcome: !user.policy_known
      ? 'unknown-policy'
      : narrowed.length
        ? 'narrowed'
        : granted.length
          ? 'preserved'
          : 'deny-all',
    libraries: granted,
    narrowed,
    unknownSources,
  }
}
