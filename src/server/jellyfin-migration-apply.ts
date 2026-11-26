import type { Profile } from '../lib/types.ts'
import {
  JELLYFIN_MIGRATION_LIMITS as LIMITS,
  type MigrationOptions,
  type UnclassifiedReason,
} from '../lib/jellyfin-migration.ts'
import { METADATA_SOURCES_LIMITS } from '../lib/metadata-sources.ts'
import { Store, digest, fail, id, type Row } from './store.ts'
import { visible } from './domain.ts'
import { mediaPath } from './media-paths.ts'
import { attachedSeries } from './metadata-attachment.ts'
import { artworkStoreBytes, publishArtwork, type CheckedImage } from './artwork-store.ts'
import {
  bindExternalIdentity,
  lookupExternalIdentity,
  seasonNativeId,
} from './external-identities.ts'
import { ensureSegmentSchema, segmentManaged } from './episode-segments.ts'
import { partsManaged } from './episode-parts-store.ts'
import { upgradeManagedItem } from './acquisition-upgrade-defaults.ts'
import type { SourceItem } from './jellyfin-migration-source.ts'
import { sourceClassification } from './jellyfin-migration-classification.ts'
import { effectiveAge, profileRow } from './jellyfin-migration-users.ts'
import { titleLibraryHidden } from './library-access.ts'
import type { SubtitlePlan } from './jellyfin-migration-match.ts'

export const MIGRATION_ART_SOURCE = 'jellyfin-migration'
const SCAN_OVERVIEW =
  'Discovered in your media library. Metadata and age classification can be added by the administrator.'
const canon = (value: unknown) => digest(JSON.stringify(value))

export type Facts = {
  tagline: string
  originalName: string
  premiere: string | null
  endDate: string | null
  studios: string[]
  countries: string[]
  officialRating: string
  communityRating: number | null
  criticRating: number | null
  status: string
  cast: { name: string; role: string; person?: string | null; photo?: string | null }[]
  crew: { name: string; role: string }[]
}

export const CAST_PHOTOS_PER_TITLE = 20

export function factsOf(item: SourceItem): Facts {
  return {
    tagline: item.tagline,
    originalName: item.originalTitle,
    premiere: item.premiere,
    endDate: item.endDate,
    studios: item.studios,
    countries: item.countries,
    officialRating: item.officialRating,
    communityRating: item.communityRating,
    criticRating: item.criticRating,
    status: item.status,
    cast: item.people
      .filter((p) => p.type === 'Actor' || p.type === 'GuestStar')
      .map((p, index) => ({
        name: p.name,
        role: p.role,
        person: p.id,
        photo: p.id && index < CAST_PHOTOS_PER_TITLE ? p.image : null,
      })),
    crew: item.people
      .filter((p) => p.type !== 'Actor' && p.type !== 'GuestStar')
      .map((p) => ({ name: p.name, role: p.type })),
  }
}

const hasFacts = (f: Facts) =>
  !!(
    f.tagline ||
    f.originalName ||
    f.premiere ||
    f.studios.length ||
    f.officialRating ||
    f.communityRating !== null ||
    f.cast.length ||
    f.crew.length
  )

type Provider = 'tmdb' | 'imdb' | 'tvdb'
export type TitlePlan = {
  details: { name?: string; year?: number; overview?: string; genres?: string[] }
  kept: string[]
  art: { poster?: string; backdrop?: string }
  facts: Facts | null
  providers: { provider: Provider; value: string }[]
  providerConflicts: Provider[]
  tmdb: 'record' | 'already' | 'conflict' | 'none'
  classification: { label: string; age: number | null; reason: UnclassifiedReason | null } | null
  unclassified: { label: string; reason: UnclassifiedReason } | null
}

const provenance = (store: Store, titleId: string, field: string) =>
  store.one('SELECT * FROM jellyfin_migration_fields WHERE title_id=? AND field=?', titleId, field)

function writable(store: Store, title: Row, field: string, current: unknown, empty: boolean) {
  const prior = provenance(store, title.id, field)
  return prior ? prior.value_digest === canon(current) : empty
}

const tmdbAuthoritative = (store: Store, title: Row) =>
  !!store.one('SELECT 1 FROM title_metadata WHERE title_id=?', title.id) ||
  externalIds(title).tmdb != null ||
  !!attachedSeries(store, title.id)

function externalIds(title: Row): Record<string, unknown> {
  try {
    const value = JSON.parse(title.external_ids || '{}')
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

function tmdbState(
  store: Store,
  serverId: string,
  item: SourceItem,
  title: Row,
): TitlePlan['tmdb'] {
  const value = item.providerIds.tmdb
  if (!value) return 'none'
  const providerId = Number(value)
  const kind = title.kind as 'movie' | 'series'
  const linked = store.one('SELECT provider_id FROM title_metadata WHERE title_id=?', title.id)
  if (linked) return linked.provider_id === providerId ? 'already' : 'conflict'
  const explicit = externalIds(title).tmdb
  if (explicit != null && String(explicit) !== value) return 'conflict'
  const recorded = store.one(
    "SELECT * FROM metadata_source_identities WHERE source='jellyfin' AND server_id=? AND item_id=? AND provider='tmdb'",
    serverId,
    item.id,
  )
  if (recorded)
    return recorded.provider_id === providerId && recorded.title_id === title.id
      ? 'already'
      : 'conflict'
  if (
    store.one(
      "SELECT 1 FROM metadata_source_identities WHERE title_id=? AND provider='tmdb' AND provider_id<>?",
      title.id,
      providerId,
    )
  )
    return 'conflict'
  if (
    store.one(
      "SELECT 1 FROM metadata_source_identities WHERE title_id=? AND provider='tmdb' AND provider_id=?",
      title.id,
      providerId,
    )
  )
    return 'already'
  const elsewhere =
    store.one(
      'SELECT 1 FROM title_metadata WHERE kind=? AND provider_id=? AND title_id<>?',
      kind,
      providerId,
      title.id,
    ) ??
    store.one(
      "SELECT 1 FROM metadata_source_identities WHERE kind=? AND provider='tmdb' AND provider_id=? AND title_id<>?",
      kind,
      providerId,
      title.id,
    ) ??
    store.one(
      "SELECT 1 FROM titles WHERE kind=? AND id<>? AND json_valid(external_ids) AND CAST(json_extract(external_ids,'$.tmdb') AS TEXT)=?",
      kind,
      title.id,
      value,
    )
  return elsewhere ? 'conflict' : 'record'
}

export function planTitle(
  store: Store,
  serverId: string,
  item: SourceItem,
  title: Row,
  options: MigrationOptions,
  grouped: boolean,
): TitlePlan {
  const plan: TitlePlan = {
    details: {},
    kept: [],
    art: {},
    facts: null,
    providers: [],
    providerConflicts: [],
    tmdb: 'none',
    classification: null,
    unclassified: null,
  }
  if (grouped) return plan
  const authoritative = tmdbAuthoritative(store, title)
  if (options.classification) planClassification(store, item, title, authoritative, plan)
  if (options.details) {
    if (item.overview && item.overview !== title.overview) {
      if (
        !authoritative &&
        writable(
          store,
          title,
          'overview',
          title.overview,
          !title.overview || title.overview === SCAN_OVERVIEW,
        )
      )
        plan.details.overview = item.overview
      else plan.kept.push('overview')
    }
    const genres = JSON.parse(title.genres || '[]') as string[]
    if (item.genres.length && JSON.stringify(item.genres) !== JSON.stringify(genres)) {
      if (!authoritative && writable(store, title, 'genres', genres, genres.length === 0))
        plan.details.genres = item.genres
      else plan.kept.push('genres')
    }
    const renames =
      item.name && (item.name !== title.name || (item.year !== null && item.year !== title.year))
    if (renames) {
      const scanDerived = String(title.id).startsWith('library-')
      const nameOwned = writable(store, title, 'name', [title.name, title.year], scanDerived)
      const year = item.year ?? title.year
      const clash = store.one(
        'SELECT 1 FROM titles WHERE kind=? AND id<>? AND name=? AND year=?',
        title.kind,
        title.id,
        item.name,
        year,
      )
      if (!authoritative && nameOwned && !clash) {
        plan.details.name = item.name
        plan.details.year = year
      } else plan.kept.push('name')
    }
  }
  if (options.artwork)
    for (const slot of ['poster', 'backdrop'] as const) {
      const tag = item[slot]
      if (!tag) continue
      const owned = provenance(store, title.id, slot)
      const current = String(title[slot] ?? '')
      if (owned && owned.value_digest === canon(current)) {
        if (owned.item_id !== item.id || !current.length || ownedTag(store, title.id, slot) !== tag)
          plan.art[slot] = tag
      } else if (!current) plan.art[slot] = tag
      else plan.kept.push(slot)
    }
  if (options.people) {
    const facts = factsOf(item)
    const existing = store.one(
      'SELECT facts FROM jellyfin_migration_title_facts WHERE title_id=?',
      title.id,
    )
    if (hasFacts(facts) && (!existing || existing.facts !== JSON.stringify(facts)))
      plan.facts = facts
  }
  if (options.providerIds) {
    const native = externalIds(title)
    for (const provider of ['tmdb', 'imdb', 'tvdb'] as const) {
      const value = item.providerIds[provider]
      if (!value) continue
      const explicit = native[provider]
      const elsewhere = store.one(
        `SELECT 1 FROM jellyfin_migration_provider_ids p JOIN titles t ON t.id=p.title_id
         WHERE p.provider=? AND p.value=? AND p.title_id<>? AND t.kind=?`,
        provider,
        value,
        title.id,
        title.kind,
      )
      if ((explicit != null && String(explicit) !== value) || elsewhere)
        plan.providerConflicts.push(provider)
      else if (
        store.one(
          'SELECT value FROM jellyfin_migration_provider_ids WHERE title_id=? AND provider=?',
          title.id,
          provider,
        )?.value !== value
      )
        plan.providers.push({ provider, value })
    }
    plan.tmdb = tmdbState(store, serverId, item, title)
  }
  return plan
}

function ownedTag(store: Store, titleId: string, slot: 'poster' | 'backdrop') {
  return store
    .one(
      `SELECT a.change_id FROM title_artwork a WHERE a.title_id=? AND a.slot=? AND a.source=?`,
      titleId,
      slot,
      MIGRATION_ART_SOURCE,
    )
    ?.change_id?.split(':')[1]
}

export const classificationCountry = (store: Store) =>
  (store.options.metadataCountry || 'PT').toUpperCase()

function planClassification(
  store: Store,
  item: SourceItem,
  title: Row,
  authoritative: boolean,
  plan: TitlePlan,
) {
  const rating = item.officialRating
  const source = rating
    ? sourceClassification(rating, classificationCountry(store))
    : ({ age: null, reason: 'missing' } as const)
  const locked = !!store.one('SELECT 1 FROM title_overrides WHERE title_id=?', title.id)
  const current = title.age_rating ?? null
  const owned = !authoritative && !locked && writable(store, title, 'age_rating', current, false)
  if (source.age === null) {
    if (owned && current !== null)
      plan.classification = { label: rating, age: null, reason: source.reason }
    else if (current === null && rating)
      plan.unclassified = { label: rating, reason: source.reason }
    return
  }
  if (current === source.age) return
  if (!authoritative && !locked && writable(store, title, 'age_rating', current, current === null))
    plan.classification = { label: rating, age: source.age, reason: null }
  else plan.kept.push('classification')
}

export const planChanges = (plan: TitlePlan) =>
  !!plan.classification ||
  Object.keys(plan.details).length > 0 ||
  Object.keys(plan.art).length > 0 ||
  !!plan.facts ||
  plan.providers.length > 0 ||
  plan.tmdb === 'record'

function recordField(
  store: Store,
  titleId: string,
  field: string,
  value: unknown,
  serverId: string,
  itemId: string,
  migrationId: string,
  now: number,
) {
  store.run(
    `INSERT INTO jellyfin_migration_fields (title_id,field,server_id,item_id,value_digest,migration_id,at) VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(title_id,field) DO UPDATE SET server_id=excluded.server_id,item_id=excluded.item_id,
       value_digest=excluded.value_digest,migration_id=excluded.migration_id,at=excluded.at`,
    titleId,
    field,
    serverId,
    itemId,
    canon(value),
    migrationId,
    now,
  )
}

export function applyTitle(
  store: Store,
  migration: Row,
  actor: Profile,
  item: SourceItem,
  titleId: string,
  options: MigrationOptions,
  grouped: boolean,
  images: Partial<Record<'poster' | 'backdrop', CheckedImage>>,
  now: number,
) {
  const serverId = migration.server_id as string
  const title = store.one('SELECT * FROM titles WHERE id=?', titleId)
  if (!title) return { applied: false, reason: 'This Lantern title no longer exists.' }
  const kind = title.kind as 'movie' | 'series'
  bindExternalIdentity(store, {
    source: 'jellyfin',
    serverId,
    kind,
    externalId: item.id,
    nativeId: titleId,
  })
  const plan = planTitle(store, serverId, item, title, options, grouped)
  const before: Record<string, unknown> = {},
    after: Record<string, unknown> = {}
  const next = {
    name: title.name,
    year: title.year,
    overview: title.overview,
    genres: title.genres,
  }
  if (plan.details.overview !== undefined) {
    before.overview = title.overview
    after.overview = next.overview = plan.details.overview
  }
  if (plan.details.genres) {
    before.genres = JSON.parse(title.genres)
    after.genres = plan.details.genres
    next.genres = JSON.stringify(plan.details.genres)
  }
  if (plan.details.name !== undefined) {
    before.name = [title.name, title.year]
    next.name = plan.details.name
    next.year = plan.details.year ?? title.year
    after.name = [next.name, next.year]
  }
  const changeId = id()
  const art: Record<string, string> = {}
  const incoming = Object.entries(plan.art).reduce(
    (sum, [slot]) => sum + (images[slot as 'poster' | 'backdrop']?.bytes.length ?? 0),
    0,
  )
  if (incoming && artworkStoreBytes(store) + incoming > METADATA_SOURCES_LIMITS.storeBytes)
    fail(507, 'Lantern’s imported artwork storage is full. Nothing in this batch was changed.')
  for (const slot of ['poster', 'backdrop'] as const) {
    const tag = plan.art[slot]
    const image = images[slot]
    if (!tag || !image) continue
    before[slot] = title[slot]
    art[slot] = publishArtwork(store, {
      titleId,
      slot,
      image,
      source: MIGRATION_ART_SOURCE,
      server: serverId,
      item: item.id,
      changeId: `${changeId}:${tag}`,
      at: now,
    })
    after[slot] = art[slot]
  }
  store.run(
    'UPDATE titles SET name=?,year=?,overview=?,genres=?,poster=?,backdrop=? WHERE id=?',
    next.name,
    next.year,
    next.overview,
    next.genres,
    art.poster ?? title.poster,
    art.backdrop ?? title.backdrop,
    titleId,
  )
  if (plan.classification) {
    before.ageRating = title.age_rating ?? null
    after.ageRating = plan.classification.age
    store.run('UPDATE titles SET age_rating=? WHERE id=?', plan.classification.age, titleId)
  }
  const record = (field: string, value: unknown) =>
    recordField(store, titleId, field, value, serverId, item.id, migration.id, now)
  if (plan.details.overview !== undefined) record('overview', next.overview)
  if (plan.details.genres) record('genres', plan.details.genres)
  if (plan.details.name !== undefined) record('name', [next.name, next.year])
  if (plan.classification) record('age_rating', plan.classification.age)
  for (const [slot, url] of Object.entries(art)) record(slot, url)
  if (plan.facts) {
    store.run(
      `INSERT INTO jellyfin_migration_title_facts (title_id,server_id,item_id,facts,migration_id,at) VALUES (?,?,?,?,?,?)
       ON CONFLICT(title_id) DO UPDATE SET server_id=excluded.server_id,item_id=excluded.item_id,facts=excluded.facts,
         migration_id=excluded.migration_id,at=excluded.at`,
      titleId,
      serverId,
      item.id,
      JSON.stringify(plan.facts),
      migration.id,
      now,
    )
    after.facts = true
  }
  for (const p of plan.providers) {
    store.run(
      `INSERT INTO jellyfin_migration_provider_ids (title_id,provider,value,server_id,item_id,migration_id,at) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(title_id,provider) DO UPDATE SET value=excluded.value,server_id=excluded.server_id,item_id=excluded.item_id,
         migration_id=excluded.migration_id,at=excluded.at`,
      titleId,
      p.provider,
      p.value,
      serverId,
      item.id,
      migration.id,
      now,
    )
    after[`provider:${p.provider}`] = p.value
  }
  if (plan.tmdb === 'record') {
    store.run(
      `INSERT INTO metadata_source_identities (source,server_id,item_id,kind,provider,provider_id,title_id,review_id,change_id,actor_id,at)
       VALUES ('jellyfin',?,?,?,'tmdb',?,?,?,?,?,?)`,
      serverId,
      item.id,
      kind,
      Number(item.providerIds.tmdb),
      titleId,
      migration.id,
      changeId,
      actor.id,
      now,
    )
    after.identity = Number(item.providerIds.tmdb)
  }
  if (Object.keys(after).length)
    store.run(
      'INSERT INTO jellyfin_migration_changes (id,migration_id,title_id,item_id,fields,before,after,actor_id,at) VALUES (?,?,?,?,?,?,?,?,?)',
      changeId,
      migration.id,
      titleId,
      item.id,
      JSON.stringify(Object.keys(after)),
      JSON.stringify(before),
      JSON.stringify(after),
      actor.id,
      now,
    )
  return {
    applied: true,
    reason: plan.kept.length ? `Kept Lantern’s ${plan.kept.join(', ')}.` : null,
  }
}

export function bindFile(store: Store, serverId: string, item: SourceItem, fileId: string) {
  if (item.mediaSourceId)
    bindExternalIdentity(store, {
      source: 'jellyfin',
      serverId,
      kind: 'media-source',
      externalId: item.mediaSourceId,
      nativeId: fileId,
    })
}

export function applyEpisode(
  store: Store,
  migration: Row,
  item: SourceItem,
  episodeId: string,
  seasonNative: string | null,
  still: CheckedImage | null,
  options: MigrationOptions,
  now: number,
) {
  const serverId = migration.server_id as string
  const episode = store.one('SELECT * FROM episodes WHERE id=?', episodeId)
  if (!episode) return { applied: false, reason: 'This Lantern episode no longer exists.' }
  bindExternalIdentity(store, {
    source: 'jellyfin',
    serverId,
    kind: 'episode',
    externalId: item.id,
    nativeId: episodeId,
  })
  if (
    item.seasonId &&
    seasonNative &&
    seasonNative === seasonNativeId(episode.title_id, episode.season)
  ) {
    const bound = lookupExternalIdentity(store, {
      source: 'jellyfin',
      serverId,
      kind: 'season',
      externalId: item.seasonId,
    })
    if (!bound || bound.nativeId === seasonNative)
      bindExternalIdentity(store, {
        source: 'jellyfin',
        serverId,
        kind: 'season',
        externalId: item.seasonId,
        nativeId: seasonNative,
      })
  }
  if (options.details || options.people) {
    const facts = {
      name: item.name,
      overview: item.overview,
      runtimeTicks: item.runtimeTicks,
      premiere: item.premiere,
      sourceSeason: item.season,
      sourceEpisode: item.episode,
      sourceEpisodeEnd: item.episodeEnd,
      displayOrder: item.displayOrder,
    }
    store.run(
      `INSERT INTO jellyfin_migration_episode_facts (episode_id,server_id,item_id,facts,migration_id,at) VALUES (?,?,?,?,?,?)
       ON CONFLICT(episode_id) DO UPDATE SET server_id=excluded.server_id,item_id=excluded.item_id,facts=excluded.facts,
         migration_id=excluded.migration_id,at=excluded.at`,
      episodeId,
      serverId,
      item.id,
      JSON.stringify(facts),
      migration.id,
      now,
    )
  }
  if (still && options.artwork) {
    const used = Number(
      store.one(
        'SELECT COALESCE(SUM(size),0) n FROM jellyfin_migration_episode_art WHERE episode_id<>?',
        episodeId,
      )!.n,
    )
    if (used + still.bytes.length <= LIMITS.stillsBytes)
      store.run(
        `INSERT INTO jellyfin_migration_episode_art (episode_id,sha256,mime,width,height,size,bytes,server_id,item_id,tag,migration_id,at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(episode_id) DO UPDATE SET sha256=excluded.sha256,mime=excluded.mime,width=excluded.width,height=excluded.height,
           size=excluded.size,bytes=excluded.bytes,server_id=excluded.server_id,item_id=excluded.item_id,tag=excluded.tag,
           migration_id=excluded.migration_id,at=excluded.at`,
        episodeId,
        still.sha256,
        still.mime,
        still.width,
        still.height,
        still.bytes.length,
        still.bytes,
        serverId,
        item.id,
        item.poster ?? '',
        migration.id,
        now,
      )
  }
  return { applied: true, reason: null }
}

export type FetchedSubtitle = { index: number; bytes: Uint8Array }

export function validSubtitleText(bytes: Uint8Array, format: 'srt' | 'vtt') {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^﻿/, '')
  } catch {
    return null
  }
  if (!text.trim() || text.includes('\0')) return null
  if (format === 'vtt' && !/^WEBVTT(?:[ \t].*)?(?:\r?\n|$)/.test(text)) return null
  if (!/\d{2}:\d{2}(?::\d{2})?[.,]\d{3}\s*-->\s*\d{2}:\d{2}(?::\d{2})?[.,]\d{3}/.test(text))
    return null
  return text
}

export function applySubtitles(
  store: Store,
  migration: Row,
  item: SourceItem,
  fileId: string,
  plans: { index: number; plan: SubtitlePlan }[],
  copies: Map<number, Uint8Array>,
  now: number,
) {
  const serverId = migration.server_id as string
  const result = { local: 0, copied: 0, refused: 0 }
  for (const { index, plan } of plans) {
    if (plan.state !== 'local' && plan.state !== 'copy') continue
    const exists = store.one(
      'SELECT 1 FROM jellyfin_migration_subtitles WHERE file_id=? AND server_id=? AND item_id=? AND stream_index=?',
      fileId,
      serverId,
      item.id,
      index,
    )
    if (plan.state === 'local') {
      let readable = false
      try {
        readable = mediaPath(store, plan.path) === plan.path
      } catch {
        readable = false
      }
      if (!readable) {
        result.refused++
        continue
      }
      if (!exists)
        store.run(
          `INSERT INTO jellyfin_migration_subtitles (id,file_id,origin,path,format,language,label,forced,server_id,item_id,stream_index,migration_id,at)
           VALUES (?,?,'local',?,?,?,?,?,?,?,?,?,?)`,
          id(),
          fileId,
          plan.path,
          plan.format,
          plan.language,
          plan.label,
          item.subtitles.find((s) => s.index === index)?.forced ? 1 : 0,
          serverId,
          item.id,
          index,
          migration.id,
          now,
        )
      result.local++
      continue
    }
    const bytes = copies.get(index)
    if (!bytes || !validSubtitleText(bytes, plan.format)) {
      result.refused++
      continue
    }
    const sha256 = digest(Buffer.from(bytes).toString('binary'))
    if (exists)
      store.run(
        "UPDATE jellyfin_migration_subtitles SET bytes=?,sha256=?,migration_id=?,at=? WHERE file_id=? AND server_id=? AND item_id=? AND stream_index=? AND origin='copied'",
        bytes,
        sha256,
        migration.id,
        now,
        fileId,
        serverId,
        item.id,
        index,
      )
    else
      store.run(
        `INSERT INTO jellyfin_migration_subtitles (id,file_id,origin,format,language,label,forced,sha256,bytes,server_id,item_id,stream_index,migration_id,at)
         VALUES (?,?,'copied',?,?,?,?,?,?,?,?,?,?,?)`,
        id(),
        fileId,
        plan.format,
        plan.language,
        plan.label,
        item.subtitles.find((s) => s.index === index)?.forced ? 1 : 0,
        sha256,
        bytes,
        serverId,
        item.id,
        index,
        migration.id,
        now,
      )
    result.copied++
  }
  return result
}

const sqlTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ')
const nativeTime = (value: string) => Date.parse(`${String(value).replace(' ', 'T')}Z`)

export type StateTarget = { titleId: string; itemId: string; episodeId: string | null }
export type StateEntry = {
  sourceUserId: string
  played: boolean
  positionTicks: number
  playCount: number
  favorite: boolean
  lastPlayedAt: string | null
  runtimeTicks: number | null
  type: SourceItem['type']
}
export type StateOutcome = {
  kind: 'progress' | 'favorite'
  status: 'applied' | 'already' | 'kept' | 'skipped'
  reason: string
}

function nativeDuration(store: Store, target: StateTarget) {
  const row = target.episodeId
    ? store.one(
        'SELECT MAX(duration) d FROM files WHERE episode_id=? AND present=1',
        target.episodeId,
      )
    : store.one(
        'SELECT MAX(duration) d FROM files WHERE title_id=? AND episode_id IS NULL AND present=1',
        target.titleId,
      )
  return (
    Number(row?.d) ||
    (target.episodeId
      ? 0
      : Number(store.one('SELECT duration FROM titles WHERE id=?', target.titleId)?.duration) || 0)
  )
}

export function personStateRefusal(store: Store, profileId: string, titleId: string) {
  const profile = profileRow(store, profileId)
  const title = store.one('SELECT * FROM titles WHERE id=?', titleId)
  if (!profile || profile.disabled || profile.account_disabled)
    return 'The Lantern profile for this person is no longer available.'
  if (!title) return 'This Lantern title no longer exists.'
  if (!visible({ ageLimit: effectiveAge(profile) } as Profile, title))
    return 'The profile’s age limit hides this title.'
  if (titleLibraryHidden(store, { id: profileId } as Profile, title.id))
    return 'This person cannot see the library this title is in.'
  return null
}

export function applyState(
  store: Store,
  migration: Row,
  profileId: string,
  entry: StateEntry,
  target: StateTarget,
  options: MigrationOptions,
  now: number,
): StateOutcome[] {
  const serverId = migration.server_id as string
  const outcomes: StateOutcome[] = []
  const refuse = (reason: string) => {
    if (entry.type !== 'Series' && (entry.played || entry.positionTicks > 0))
      outcomes.push({ kind: 'progress', status: 'skipped', reason })
    if (entry.favorite) outcomes.push({ kind: 'favorite', status: 'skipped', reason })
    return outcomes
  }
  const refusal = personStateRefusal(store, profileId, target.titleId)
  if (refusal) return refuse(refusal)
  const provenanceOf = (kind: 'progress' | 'favorite') =>
    store.one(
      'SELECT * FROM jellyfin_migration_state WHERE profile_id=? AND server_id=? AND source_user_id=? AND item_id=? AND kind=?',
      profileId,
      serverId,
      entry.sourceUserId,
      target.itemId,
      kind,
    )
  const record = (
    kind: 'progress' | 'favorite',
    values: { position?: number; duration?: number; completed?: boolean },
  ) =>
    store.run(
      `INSERT INTO jellyfin_migration_state (profile_id,server_id,source_user_id,item_id,kind,title_id,position,duration,completed,play_count,source_last_played_at,migration_id,applied_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(profile_id,server_id,source_user_id,item_id,kind) DO UPDATE SET title_id=excluded.title_id,position=excluded.position,
         duration=excluded.duration,completed=excluded.completed,play_count=excluded.play_count,
         source_last_played_at=excluded.source_last_played_at,migration_id=excluded.migration_id,applied_at=excluded.applied_at`,
      profileId,
      serverId,
      entry.sourceUserId,
      target.itemId,
      kind,
      target.titleId,
      values.position ?? null,
      values.duration ?? null,
      values.completed === undefined ? null : values.completed ? 1 : 0,
      entry.playCount,
      entry.lastPlayedAt,
      migration.id,
      now,
    )
  const wantsProgress = entry.type !== 'Series' && (entry.played || entry.positionTicks > 0)
  if (wantsProgress && !options.viewing)
    outcomes.push({ kind: 'progress', status: 'skipped', reason: 'Viewing state was not chosen.' })
  else if (wantsProgress) {
    ensureSegmentSchema(store)
    const ranged =
      !!target.episodeId &&
      (segmentManaged(store, target.episodeId) || partsManaged(store, target.episodeId))
    const runtime = entry.runtimeTicks ? entry.runtimeTicks / 10_000_000 : 0
    const duration = ranged
      ? nativeDuration(store, target)
      : runtime || nativeDuration(store, target)
    const position = entry.positionTicks / 10_000_000
    const push = (status: StateOutcome['status'], reason: string) =>
      outcomes.push({ kind: 'progress', status, reason })
    if (!entry.played && ranged)
      push(
        'skipped',
        'This episode plays from a reviewed part of a file, so a partial position cannot be placed.',
      )
    else if (!entry.played && upgradeManagedItem(store, target.titleId, target.itemId))
      push(
        'skipped',
        'This item has a reviewed version upgrade; a partial position cannot be assigned to a version.',
      )
    else if (!entry.played && duration <= 0)
      push('skipped', 'The runtime is unknown, so the resume position cannot be placed.')
    else if (!entry.played && position > duration + 1)
      push('skipped', 'The resume position is beyond the Lantern runtime.')
    else {
      const apply = entry.played
        ? { position: duration, duration, completed: true }
        : { position: Math.min(position, duration), duration, completed: false }
      const native = store.one(
        'SELECT * FROM progress WHERE profile_id=? AND item_id=?',
        profileId,
        target.itemId,
      )
      const earlier = provenanceOf('progress')
      const same =
        !!native &&
        !!native.completed === apply.completed &&
        (apply.completed || Math.abs(native.position - apply.position) < 1)
      const importOwned =
        !!native &&
        !!earlier &&
        native.activity_order === 0 &&
        !!native.completed === !!earlier.completed &&
        Math.abs(native.position - earlier.position) < 0.5
      const sourceTime = entry.lastPlayedAt ? Date.parse(entry.lastPlayedAt) : null
      const write = () => {
        store.run(
          `INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed,activity_order,updated_at) VALUES (?,?,?,?,?,?,0,?)
           ON CONFLICT(profile_id,item_id) DO UPDATE SET position=excluded.position,duration=excluded.duration,
             completed=excluded.completed,activity_order=0,updated_at=excluded.updated_at`,
          profileId,
          target.itemId,
          target.titleId,
          apply.position,
          apply.duration,
          apply.completed ? 1 : 0,
          sqlTime(sourceTime ?? now),
        )
        record('progress', apply)
      }
      if (!native) {
        write()
        push('applied', apply.completed ? 'Marked watched.' : 'Resume position set.')
      } else if (same) {
        if (!earlier) record('progress', apply)
        push('already', 'Lantern already has this state.')
      } else if (importOwned) {
        if (
          entry.lastPlayedAt &&
          (!earlier!.source_last_played_at || entry.lastPlayedAt > earlier!.source_last_played_at)
        ) {
          write()
          push('applied', 'Updated state imported earlier with newer Jellyfin state.')
        } else push('already', 'An earlier migration set this and Jellyfin is not newer.')
      } else if (
        options.replaceOlderNative &&
        sourceTime !== null &&
        sourceTime > nativeTime(native.updated_at)
      ) {
        write()
        push('applied', 'Replaced older Lantern state with newer Jellyfin state.')
      } else push('kept', 'Lantern has different or newer state for this profile. It is kept.')
    }
  }
  if (entry.favorite) {
    if (!options.favourites)
      outcomes.push({ kind: 'favorite', status: 'skipped', reason: 'Favourites were not chosen.' })
    else if (entry.type === 'Episode')
      outcomes.push({
        kind: 'favorite',
        status: 'skipped',
        reason: 'Lantern keeps favourites per title, so episode favourites are not imported.',
      })
    else if (
      store.one(
        'SELECT 1 FROM favorites WHERE profile_id=? AND title_id=?',
        profileId,
        target.titleId,
      )
    ) {
      if (!provenanceOf('favorite')) record('favorite', {})
      outcomes.push({ kind: 'favorite', status: 'already', reason: 'Already a favourite.' })
    } else if (provenanceOf('favorite'))
      outcomes.push({
        kind: 'favorite',
        status: 'kept',
        reason:
          'This favourite was removed in Lantern after an earlier migration. It stays removed.',
      })
    else {
      store.run(
        'INSERT INTO favorites (profile_id,title_id) VALUES (?,?)',
        profileId,
        target.titleId,
      )
      record('favorite', {})
      outcomes.push({ kind: 'favorite', status: 'applied', reason: 'Added to favourites.' })
    }
  }
  return outcomes
}
