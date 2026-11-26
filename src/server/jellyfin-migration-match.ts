import { basename, extname } from 'node:path'
import type { Store, Row } from './store.ts'
import { primaryLanguageCode } from '../lib/language-code.ts'
import type { ItemMatch } from '../lib/jellyfin-migration.ts'
import { mapJellyfinPath, type JellyfinMapping } from './jellyfin-source.ts'
import { currentIdentity } from './metadata-sources.ts'
import { lookupExternalIdentity } from './external-identities.ts'
import {
  subtitleFormat,
  type SourceItem,
  type SourceSubtitle,
} from './jellyfin-migration-source.ts'

export type ItemKind = 'movie' | 'series' | 'episode'
export const kindOf = (type: SourceItem['type']): ItemKind =>
  type === 'Movie' ? 'movie' : type === 'Series' ? 'series' : 'episode'

export type Matched = {
  match: ItemMatch
  reason: string | null
  fileId: string | null
  titleId: string | null
  episodeId: string | null
  identity: { path: string; device: string; inode: string; size: string; mtime: string } | null
}

const none = (match: ItemMatch, reason: string): Matched => ({
  match,
  reason,
  fileId: null,
  titleId: null,
  episodeId: null,
  identity: null,
})

export const REASONS = {
  invalid: 'Jellyfin’s answer for this item was incomplete.',
  outside: 'Jellyfin keeps this file outside the folders mapped to the chosen Lantern libraries.',
  uncatalogued:
    'Lantern has not catalogued a file at this exact path. Scan the library, then start again.',
  duplicateRows: 'Several Lantern records use this file. Resolve them before migrating it.',
  kind: 'Lantern catalogues this file differently (film or episode). Nothing is guessed.',
  combined:
    'Lantern keeps this file as several episodes. Lantern will not guess where each one starts.',
  multiEpisode:
    'Jellyfin treats this file as several episodes. Lantern will not guess where each one starts.',
  boundElsewhere: 'This Jellyfin item was linked earlier to a different Lantern record.',
  sourceElsewhere: 'This Jellyfin file entry was linked earlier to a different Lantern file.',
  metadataElsewhere: 'An earlier metadata import linked this Jellyfin item to another title.',
  noEpisodes: 'None of this series’ episodes match Lantern files.',
  spansTitles:
    'This series’ episodes belong to several Lantern series. Consolidate them after reviewing which files each one holds; Lantern never merges titles by name.',
  grouped:
    'Several Jellyfin items match this Lantern title. Their links are kept, but none of their details replace each other.',
  pending: 'Waiting for its episodes.',
} as const

const filesAt = (store: Store, path: string, library: string) =>
  store.all(
    `SELECT f.id,f.title_id,f.episode_id,t.kind FROM files f JOIN titles t ON t.id=f.title_id
     WHERE f.path=? AND f.present=1 AND f.source='library' AND f.library_id=?`,
    path,
    library,
  )

function priorMetadataLink(store: Store, serverId: string, itemId: string) {
  return store.one(
    "SELECT title_id FROM metadata_source_links WHERE source='jellyfin' AND server_id=? AND item_id=?",
    serverId,
    itemId,
  )
}

export async function matchFileItem(
  store: Store,
  serverId: string,
  mapping: JellyfinMapping,
  item: SourceItem,
): Promise<Matched> {
  if (!item.valid) return none('unmatched', REASONS.invalid)
  const local = mapJellyfinPath(mapping, item.path)
  if (!local) return none('outside', REASONS.outside)
  const rows = filesAt(store, local, mapping.library)
  if (!rows.length) return none('unmatched', REASONS.uncatalogued)
  if (rows.length > 1) return none('conflict', REASONS.duplicateRows)
  const [row] = rows
  if (item.type === 'Movie' && (row.kind !== 'movie' || row.episode_id))
    return none('review', REASONS.kind)
  if (item.type === 'Episode') {
    if (row.kind !== 'series') return none('review', REASONS.kind)
    if (!row.episode_id) return none('review', REASONS.combined)
    if (item.episode !== null && item.episodeEnd !== null && item.episodeEnd > item.episode)
      return none('review', REASONS.multiEpisode)
  }
  const kind = kindOf(item.type)
  const nativeId = kind === 'movie' ? row.title_id : row.episode_id
  const bound = lookupExternalIdentity(store, {
    source: 'jellyfin',
    serverId,
    kind,
    externalId: item.id,
  })
  if (bound && bound.nativeId !== nativeId) return none('conflict', REASONS.boundElsewhere)
  if (item.mediaSourceId) {
    const source = lookupExternalIdentity(store, {
      source: 'jellyfin',
      serverId,
      kind: 'media-source',
      externalId: item.mediaSourceId,
    })
    if (source && source.nativeId !== row.id) return none('conflict', REASONS.sourceElsewhere)
  }
  if (kind === 'movie') {
    const link = priorMetadataLink(store, serverId, item.id)
    if (link && link.title_id !== row.title_id) return none('conflict', REASONS.metadataElsewhere)
  }
  const checked = await currentIdentity(store, local, mapping.library)
  if ('refusal' in checked)
    return none(checked.refusal === 'changed' ? 'changed' : 'unavailable', checked.reason)
  return {
    match: 'exact',
    reason: null,
    fileId: row.id,
    titleId: row.title_id,
    episodeId: row.episode_id ?? null,
    identity: { path: local, ...checked.identity },
  }
}

export function matchSeries(
  store: Store,
  serverId: string,
  item: SourceItem,
  episodeTitles: string[],
): Matched {
  if (!item.valid) return none('unmatched', REASONS.invalid)
  const titles = [...new Set(episodeTitles)]
  if (!titles.length) return none('unmatched', REASONS.noEpisodes)
  if (titles.length > 1) return none('conflict', REASONS.spansTitles)
  const [titleId] = titles
  const bound = lookupExternalIdentity(store, {
    source: 'jellyfin',
    serverId,
    kind: 'series',
    externalId: item.id,
  })
  if (bound && bound.nativeId !== titleId) return none('conflict', REASONS.boundElsewhere)
  const link = priorMetadataLink(store, serverId, item.id)
  if (link && link.title_id !== titleId) return none('conflict', REASONS.metadataElsewhere)
  return { match: 'exact', reason: null, fileId: null, titleId, episodeId: null, identity: null }
}

export type SubtitlePlan =
  | { state: 'embedded' }
  | { state: 'native' }
  | { state: 'unsupported'; reason: string }
  | { state: 'local'; path: string; format: 'srt' | 'vtt'; language: string; label: string }
  | { state: 'copy'; format: 'srt' | 'vtt'; language: string; label: string }

const REGION = /(?:^|[._ \-[(])(pt)[-_](pt|br)(?=$|[._ \-\])])/i

export function subtitleLanguage(stream: SourceSubtitle) {
  const hint = `${stream.path ? basename(stream.path) : ''} ${stream.title}`
  const region = REGION.exec(hint)
  if (region) return region[2].toLowerCase() === 'pt' ? 'pt-PT' : 'pt-BR'
  if (!stream.language) return 'und'
  return primaryLanguageCode(stream.language)
}

const LABELS: Record<string, string> = {
  'pt-PT': 'Português (Portugal)',
  'pt-BR': 'Português (Brasil)',
  pt: 'Português',
  en: 'English',
  und: 'Unknown language',
}

export function subtitleLabel(language: string, stream: SourceSubtitle) {
  const base = LABELS[language] ?? (stream.title || language)
  return `${base}${stream.forced ? ' · forced' : ''} · from Jellyfin`
}

export function planSubtitle(
  store: Store,
  mapping: JellyfinMapping,
  fileId: string,
  stream: SourceSubtitle,
  source: { serverId: string; itemId: string },
): SubtitlePlan {
  if (!stream.external) return { state: 'embedded' }
  if (
    store.one(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='jellyfin_migration_subtitles'",
    ) &&
    store.one(
      'SELECT 1 FROM jellyfin_migration_subtitles WHERE file_id=? AND server_id=? AND item_id=? AND stream_index=?',
      fileId,
      source.serverId,
      source.itemId,
      stream.index,
    )
  )
    return { state: 'native' }
  const language = subtitleLanguage(stream)
  const label = subtitleLabel(language, stream)
  const local = mapJellyfinPath(mapping, stream.path)
  if (local) {
    if (store.one('SELECT 1 FROM subtitles WHERE file_id=? AND path=?', fileId, local))
      return { state: 'native' }
    const extension = extname(local).slice(1).toLowerCase()
    if (extension !== 'srt' && extension !== 'vtt')
      return {
        state: 'unsupported',
        reason: `Lantern plays SRT and WebVTT subtitles; this file is ${extension.toUpperCase() || 'of an unknown type'}.`,
      }
    return { state: 'local', path: local, format: extension, language, label }
  }
  const format = subtitleFormat(stream.codec)
  if (!format)
    return {
      state: 'unsupported',
      reason: `Jellyfin keeps this ${stream.codec.toUpperCase() || 'unknown'} subtitle in its own storage; Lantern copies only SRT and WebVTT text subtitles.`,
    }
  return { state: 'copy', format, language, label }
}

export function stagedItem(row: Row) {
  return JSON.parse(row.snapshot) as SourceItem
}
