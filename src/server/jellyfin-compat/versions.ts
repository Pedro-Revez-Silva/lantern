import { mediaVersions } from '../media-versions.ts'
import { HttpError, fail, type Row, type Store } from '../store.ts'
import type { MediaVersion, MediaVersionList } from '../../lib/media-versions.ts'
import type { Profile } from '../../lib/types.ts'
import type { CompatContext } from './auth.ts'
import { normalizeGuid } from './config.ts'
import type { CompatIds } from './ids.ts'
import { TICKS } from './items.ts'

export type PlayableRef = { kind: 'movie' | 'episode'; nativeId: string }

export type VersionSource = {
  id: string
  versionId: string
  version: MediaVersion
}

export type ItemVersions = {
  ref: PlayableRef
  titleId: string
  episodeId: string | null
  compatItemId: string
  list: MediaVersionList
  sources: VersionSource[]
}

const MIME_CONTAINERS: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/x-m4v': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'video/x-matroska': 'mkv',
  'video/mp2t': 'ts',
  'video/x-msvideo': 'avi',
}

export function fileContainer(mime: unknown) {
  return MIME_CONTAINERS[String(mime)] ?? 'mkv'
}

export function mediaStream(fields: Row): Row {
  return {
    IsInterlaced: false,
    IsDefault: false,
    IsForced: false,
    IsHearingImpaired: false,
    IsExternal: false,
    IsTextSubtitleStream: false,
    SupportsExternalStream: false,
    ...fields,
  }
}

export function autoOnly(version: MediaVersion) {
  return !(version.allowedModes ?? ['auto', 'direct', 'remux']).includes('direct')
}

export function versionId(ids: CompatIds, version: MediaVersion) {
  return (version.sourceKind ?? 'file') === 'file'
    ? ids.id('media-source', version.fileId)
    : ids.id('media-version', version.versionKey!)
}

function nativeItem(store: Store, ref: PlayableRef) {
  if (ref.kind === 'movie') return { titleId: ref.nativeId, episodeId: null }
  const episode =
    store.one<{ title_id: string }>('SELECT title_id FROM episodes WHERE id=?', ref.nativeId) ??
    fail(404, 'Item not found.')
  return { titleId: episode.title_id, episodeId: ref.nativeId }
}

export function itemVersions(context: CompatContext, ref: PlayableRef): ItemVersions {
  const { titleId, episodeId } = nativeItem(context.store, ref)
  const list = mediaVersions(context.store, context.profile, titleId, episodeId)
  const compatItemId = context.ids.id(ref.kind, ref.nativeId)
  const ordered = [
    ...list.versions.filter((v) => v.selected),
    ...list.versions.filter((v) => !v.selected),
  ]
  const sources = ordered.map((version) => {
    const own = versionId(context.ids, version)
    return { id: version.selected ? compatItemId : own, versionId: own, version }
  })
  return { ref, titleId, episodeId, compatItemId, list, sources }
}

export function versionItem(item: ItemVersions, versionId: string): ItemVersions {
  const chosen = item.sources.find((s) => s.versionId === versionId) ?? fail(404, 'Item not found.')
  return {
    ...item,
    compatItemId: versionId,
    sources: [{ ...chosen, id: versionId }, ...item.sources.filter((s) => s !== chosen)],
  }
}

export function itemVersionsFor(context: CompatContext, ref: PlayableRef, requestedId: unknown) {
  const listed = itemVersions(context, ref)
  const id = normalizeGuid(requestedId)
  return id && id !== listed.compatItemId ? versionItem(listed, id) : listed
}

export function chooseSource(item: ItemVersions, requested: unknown): VersionSource {
  if (!item.sources.length) return fail(409, 'This item has no playable version.')
  if (requested == null || requested === '') return item.sources[0]
  const guid = normalizeGuid(requested)
  return (
    item.sources.find((s) => guid && (s.id === guid || s.versionId === guid)) ??
    fail(400, 'This media source does not belong to the item.')
  )
}

export function sourceListing(context: CompatContext, item: ItemVersions): Row[] {
  return item.sources.map(({ id, version }) => {
    const height = Number(/^(\d+)p$/.exec(version.resolution ?? '')?.[1]) || undefined
    const auto = autoOnly(version)
    const mime = auto
      ? null
      : context.store.one<{ mime: string }>('SELECT mime FROM files WHERE id=?', version.fileId)
          ?.mime
    return {
      Protocol: 'File',
      Id: id,
      Type: 'Default',
      Container: auto ? 'ts' : fileContainer(mime),
      Size: version.sizeBytes ?? undefined,
      Name: version.displayName,
      IsRemote: false,
      ETag: id,
      RunTimeTicks: version.duration > 0 ? Math.round(version.duration * TICKS) : undefined,
      ReadAtNativeFramerate: false,
      IgnoreDts: false,
      IgnoreIndex: false,
      GenPtsInput: false,
      SupportsDirectPlay: !auto,
      SupportsDirectStream: false,
      SupportsTranscoding: true,
      IsInfiniteStream: false,
      RequiresOpening: false,
      RequiresClosing: false,
      RequiresLooping: false,
      SupportsProbing: true,
      TranscodingSubProtocol: auto ? 'hls' : 'http',
      HasSegments: false,
      VideoType: 'VideoFile',
      MediaStreams: height
        ? [
            mediaStream({
              Type: 'Video',
              Index: 0,
              Height: height,
              Width: Math.round((height * 16) / 9),
              IsDefault: true,
            }),
          ]
        : [],
      MediaAttachments: [],
      RequiredHttpHeaders: {},
    }
  })
}

export function selectedResume(
  store: Store,
  profile: Profile,
  titleId: string,
  episodeId: string | null,
) {
  try {
    return mediaVersions(store, profile, titleId, episodeId).versions.find((v) => v.selected)
      ?.resume
  } catch (error) {
    if (error instanceof HttpError) return undefined
    throw error
  }
}

export function versionOwner(context: CompatContext, value: unknown): PlayableRef | null {
  const ref = context.ids.resolve(value, ['media-source', 'media-version'])
  if (!ref) return null
  const owner =
    ref.kind === 'media-source'
      ? context.store.one<{ title_id: string; episode_id: string | null }>(
          'SELECT title_id,episode_id FROM files WHERE id=?',
          ref.nativeId,
        )
      : versionKeyOwner(context.store, ref.nativeId)
  if (!owner) return null
  const playable: PlayableRef = owner.episode_id
    ? { kind: 'episode', nativeId: owner.episode_id }
    : { kind: 'movie', nativeId: owner.title_id }
  const guid = normalizeGuid(value)
  try {
    return itemVersions(context, playable).sources.some((s) => s.versionId === guid)
      ? playable
      : null
  } catch (error) {
    if (error instanceof HttpError) return null
    throw error
  }
}

function versionKeyOwner(store: Store, key: string) {
  const [kind, nativeId] = key.split(':')
  if (kind === 'segment')
    return store.one<{ title_id: string; episode_id: string | null }>(
      'SELECT title_id,episode_id FROM episode_file_segments WHERE id=?',
      nativeId,
    )
  if (kind === 'parts')
    return store.one<{ title_id: string; episode_id: string | null }>(
      'SELECT title_id,episode_id FROM episode_part_sets WHERE id=?',
      nativeId,
    )
  return null
}
