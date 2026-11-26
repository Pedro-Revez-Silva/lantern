import { realpathSync, statSync } from 'node:fs'
import { dirname, extname, isAbsolute, normalize, relative } from 'node:path'
import type { Profile } from '../lib/types.ts'
import { acquisitionPolicy, audioLanguageMatches } from './acquisition-policy.ts'
import type { RadarrMovieFile } from './arr-client.ts'
import { activeNativeWork, submissionEvent } from './arr-store.ts'
import type { ObservedRoot } from './arr-targets.ts'
import {
  catalogueIdentity,
  recordCatalogueIdentity,
  type CatalogueIdentity,
} from './catalogue-identities.ts'
import { assertNotPartsMember, PARTS_IMPORT_REFUSAL } from './episode-parts-store.ts'
import { assertUnclaimed } from './episode-segments.ts'
import { inspectImportedMedia } from './import-inspection.ts'
import { ensureLibrarySchema, resolveLibraries, type ResolvedLibrary } from './library-sources.ts'
import {
  currentMapping,
  remoteInside,
  remoteKey,
  usableLibrary,
  type ArrMedia,
} from './arr-paths.ts'
import { acquireMediaClaim } from './media-claims.ts'
import { mediaPath } from './media-paths.ts'
import { resolutionHeight } from './media-quality.ts'
import { digest, fail, HttpError, type Row, type Store } from './store.ts'

export type BridgeResult =
  | { state: 'available'; fileId: string; message: string }
  | { state: 'waiting'; message: string }
  | { state: 'review'; message: string }
  | { state: 'nonconforming'; message: string }

const MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
}

const COMBINED =
  'This file is a registered combined episode source, so Lantern did not catalogue it as a film.'

export const inside = (root: string, path: string) => {
  const rel = relative(root, path)
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel)
}

export const libraryFileId = (path: string) => `file-${digest(path).slice(0, 24)}`

export function sameDirectory(path: string, device: string | null, inode: string | null) {
  try {
    const info = statSync(realpathSync(path), { bigint: true })
    return String(info.dev) === device && String(info.ino) === inode
  } catch {
    return false
  }
}

export function located(root: ObservedRoot, file: { path: string }) {
  const reported = file.path
  if (!isAbsolute(reported) || reported.includes('\0') || normalize(reported) !== reported)
    return null
  if (!remoteInside(remoteKey(root.path), reported)) return null
  return reported
}

export function localCandidate(
  store: Store,
  submission: Row,
  root: ObservedRoot,
  reported: string,
  media: ArrMedia = 'movies',
) {
  const app = media === 'series' ? 'Sonarr' : 'Radarr'
  if (!root.mapping) {
    if (!sameDirectory(root.path, root.device, root.inode))
      return {
        problem: `The ${app} root folder no longer resolves to the reviewed Lantern library folder. Review the ${app} route again.`,
      }
    return { path: reported }
  }
  const current = currentMapping(store, submission.target_id, root.mapping.arrRoot)
  if (current.map?.revision !== root.mapping.revision)
    return {
      problem: `The ${app} path mapping changed since the route was reviewed. Nothing was catalogued; review the ${app} route again.`,
    }
  const library = usableLibrary(store, root.mapping.libraryId, media)
  if (!library) return { problem: 'The mapped Lantern library is unavailable.' }
  return { path: `${library.physical}${reported.slice(remoteKey(root.path).length)}` }
}

export function reviewedRootCurrent(store: Store, submission: Row) {
  return rootStillReviewed(store, submission, JSON.parse(submission.translation).root)
}

export function rootStillReviewed(
  store: Store,
  submission: Row,
  root: ObservedRoot,
  media: ArrMedia = 'movies',
) {
  const library = usableLibrary(store, root.libraryId ?? '', media)
  if (!library || !sameDirectory(library.physical!, root.device, root.inode)) return false
  if (!root.mapping) return true
  return (
    currentMapping(store, submission.target_id, root.mapping.arrRoot).map?.revision ===
    root.mapping.revision
  )
}

type Source = { label: string; radarrFileId: number | null }

export async function bridgeMovieFile(
  store: Store,
  actor: Profile,
  title: Row,
  submission: Row,
  root: ObservedRoot,
  file: RadarrMovieFile,
): Promise<BridgeResult> {
  const reported = located(root, file)
  if (!reported)
    return {
      state: 'review',
      message:
        'Radarr reports this film’s file outside the reviewed root folder. Lantern did not catalogue it.',
    }
  const candidate = localCandidate(store, submission, root, reported)
  if ('problem' in candidate) return { state: 'review', message: candidate.problem! }
  const library = resolveLibraries(store).libraries.find((l) => l.id === root.libraryId)
  const rootReviewed = () => rootStillReviewed(store, submission, root)
  if (!library || !rootReviewed())
    return {
      state: 'review',
      message: 'The Lantern library for this Radarr root folder is unavailable or changed.',
    }
  let actual: string
  try {
    actual = realpathSync(candidate.path)
  } catch {
    return {
      state: 'waiting',
      message: 'Radarr reports a file Lantern cannot see in its library yet.',
    }
  }
  if (!inside(library.physical!, actual))
    return {
      state: 'review',
      message: 'Radarr’s file resolves outside the Lantern library. Lantern did not catalogue it.',
    }
  const info = statSync(actual, { bigint: true })
  if (!info.isFile() || info.size !== BigInt(file.size))
    return {
      state: 'waiting',
      message: 'The file in Lantern’s library does not match the size Radarr reports yet.',
    }
  return proveLocalFile(store, actor, title, submission, actual, library, rootReviewed, {
    label: 'Radarr’s file',
    radarrFileId: file.id,
  })
}

export async function proveCataloguedFile(
  store: Store,
  actor: Profile,
  title: Row,
  submission: Row,
): Promise<BridgeResult> {
  const rows = store.all(
    'SELECT * FROM files WHERE title_id=? AND episode_id IS NULL AND present=1',
    title.id,
  )
  if (rows.length !== 1)
    return {
      state: 'review',
      message:
        'This film has several catalogued files. Lantern cannot tell which one fulfils the request; review them before it is counted as fulfilled.',
    }
  let actual: string
  try {
    actual = realpathSync(rows[0].path)
  } catch {
    return { state: 'waiting', message: 'The catalogued file for this film is not readable now.' }
  }
  const library = resolveLibraries(store).libraries.find(
    (l) => !!l.physical && l.online && !l.problem && inside(l.physical, actual),
  )
  if (!library)
    return {
      state: 'review',
      message: 'The catalogued file for this film is not inside an available Lantern library.',
    }
  const identity = statSync(library.physical!, { bigint: true })
  const rootReviewed = () =>
    sameDirectory(library.physical!, String(identity.dev), String(identity.ino))
  return proveLocalFile(store, actor, title, submission, actual, library, rootReviewed, {
    label: 'The catalogued file',
    radarrFileId: null,
  })
}

function folderRefusal(
  store: Store,
  title: Row,
  actual: string,
  episodeId: string | null = null,
): string | null {
  try {
    mediaPath(store, actual)
    assertUnclaimed(store, actual, COMBINED, 409)
    assertNotPartsMember(store, actual, PARTS_IMPORT_REFUSAL, 409)
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    return error.message
  }
  const bound = store.all('SELECT * FROM files WHERE path=?', actual)
  if (
    bound.length > 1 ||
    (bound[0] && (bound[0].title_id !== title.id || (bound[0].episode_id ?? null) !== episodeId))
  )
    return episodeId
      ? 'Lantern’s library already catalogues this file under another title or episode. Correct the file binding before Lantern links it to this request.'
      : 'Lantern’s library already catalogues this file under another title. Correct the file binding before Lantern links it to this request.'
  if (episodeId) {
    const versions = store.all(
      'SELECT path FROM files WHERE episode_id=? AND present=1 AND path<>?',
      episodeId,
      actual,
    )
    return versions.length
      ? 'This episode already has another Lantern version. Sonarr would manage its folder, so Lantern did not link this file.'
      : null
  }
  const siblings = store
    .all('SELECT path FROM files WHERE title_id=? AND present=1 AND path<>?', title.id, actual)
    .filter((f) => inside(dirname(actual), f.path) || dirname(f.path) === dirname(actual))
  if (siblings.length)
    return 'This film’s folder also holds other Lantern versions. Radarr would manage that folder, so Lantern did not link its file.'
  return null
}

export type ProofTarget = {
  episodeId: string | null
  label: string
  owned: () => string | null
  commit: (proof: {
    fileId: string
    observed: CatalogueIdentity
    height: number
    policy: string
  }) => string
}

function proveLocalFile(
  store: Store,
  actor: Profile,
  title: Row,
  submission: Row,
  actual: string,
  library: ResolvedLibrary,
  rootReviewed: () => boolean,
  source: Source,
): Promise<BridgeResult> {
  return proveLocalTarget(store, title, actual, library, rootReviewed, {
    episodeId: null,
    label: source.label,
    owned: () =>
      store.one('SELECT id FROM arr_submissions WHERE id=? AND resolved_at IS NULL', submission.id)
        ? null
        : 'This film was released from Radarr routing while Lantern was reading the file.',
    commit: ({ fileId, observed, height, policy }) => {
      const message = `Lantern found ${source.label === 'Radarr’s file' ? 'Radarr’s file' : 'the film’s file'} in its own library, read it and checked its resolution and audio. The film is available.`
      store.run(
        "UPDATE arr_submissions SET state='available',file_id=?,proof=?,proof_policy=?,progress=NULL,message=?,updated_at=? WHERE id=? AND resolved_at IS NULL",
        fileId,
        JSON.stringify(observed),
        policy,
        message,
        Date.now(),
        submission.id,
      )
      submissionEvent(store, submission.id, 'available', message, {
        fileId,
        radarrFileId: source.radarrFileId,
        height,
        policy,
      })
      return message
    },
  })
}

export async function proveLocalTarget(
  store: Store,
  title: Row,
  actual: string,
  library: ResolvedLibrary,
  rootReviewed: () => boolean,
  target: ProofTarget,
): Promise<BridgeResult> {
  const source = { label: target.label }
  const mime = MIME[extname(actual).toLowerCase()]
  if (!mime)
    return {
      state: 'review',
      message: `${source.label} is not a video format Lantern catalogues.`,
    }
  const refused = folderRefusal(store, title, actual, target.episodeId)
  if (refused) return { state: 'review', message: refused }
  ensureLibrarySchema(store)
  const bound = store.one('SELECT id FROM files WHERE path=?', actual)
  const fileId = bound?.id ?? libraryFileId(actual)
  const observed = catalogueIdentity(actual)
  const owner = acquireMediaClaim(store, 'import', [
    {
      kind: 'file',
      id: fileId,
      libraryId: library.id,
      device: observed.device,
      inode: observed.inode,
    },
  ])
  try {
    const media = await inspectImportedMedia(store, actual, owner)
    const conformance = conforms(store, title, media, source.label)
    if (conformance) return { state: 'nonconforming', message: conformance }
    const streams: Row[] = media.streams
    const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)!
    const duration = Number(media.format?.duration) || Number(video.duration)
    const height = resolutionHeight(Number(video.width), Number(video.height))
    const policy = acquisitionPolicy(store, title)
    return store.transaction(() => {
      owner.check()
      const released = target.owned()
      if (released) fail(409, released)
      const native = activeNativeWork(
        store,
        title.id,
        title.kind === 'series' ? 'sonarr' : 'radarr',
      )
      if (native) fail(409, native)
      if (!rootReviewed())
        fail(409, 'The reviewed library folder changed while Lantern was reading the file.')
      if (JSON.stringify(catalogueIdentity(actual)) !== JSON.stringify(observed))
        fail(409, 'The file changed while Lantern was reading it. Lantern will check it again.')
      if (
        acquisitionPolicy(store, store.one('SELECT * FROM titles WHERE id=?', title.id)!)
          .signature !== policy.signature
      )
        fail(
          409,
          `The ${title.kind === 'series' ? 'series’' : 'film’s'} acquisition policy changed while Lantern was reading the file.`,
        )
      const again = folderRefusal(store, title, actual, target.episodeId)
      if (again) fail(409, again)
      const now = store.all('SELECT * FROM files WHERE path=?', actual)
      if (now.length > 1 || (now[0] && now[0].id !== fileId))
        fail(409, 'Lantern’s library catalogued this file differently while it was being read.')
      if (now[0]) store.run('UPDATE files SET present=1 WHERE id=?', fileId)
      else
        store.run(
          `INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,present,source,library_id) VALUES (?,?,?,?,?,?,?,1,'library',?)`,
          fileId,
          title.id,
          target.episodeId,
          actual,
          mime,
          duration,
          `${height}p`,
          library.id,
        )
      recordCatalogueIdentity(store, fileId, observed)
      const message = target.commit({ fileId, observed, height, policy: policy.signature })
      return { state: 'available' as const, fileId, message }
    })
  } catch (error) {
    if (error instanceof HttpError && error.status === 409)
      return {
        state: 'waiting',
        message: rootReviewed()
          ? error.message
          : 'The reviewed library folder changed while Lantern was reading the file.',
      }
    throw error
  } finally {
    owner.release()
  }
}

function conforms(store: Store, title: Row, media: Row, label: string): string | null {
  const policy = acquisitionPolicy(store, title)
  const streams: Row[] = Array.isArray(media.streams) ? media.streams : []
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  const duration = Number(media.format?.duration) || Number(video?.duration)
  if (!video || !(duration > 0) || !(Number(video.width) > 0) || !(Number(video.height) > 0))
    return `${label} has no valid video stream, duration or dimensions. Lantern did not count it.`
  const height = resolutionHeight(Number(video.width), Number(video.height))
  if (height < policy.minHeight || (policy.maxHeight != null && height > policy.maxHeight))
    return `${label} is ${height}p, outside this ${title.kind === 'series' ? 'series’' : 'film’s'} resolution policy. Lantern did not count it.`
  if (policy.audio === 'blocked') return policy.reasons.join(' ')
  const tags = streams
    .filter((s) => s.codec_type === 'audio')
    .map((s) => String(s.tags?.language || '').toLowerCase())
  if (!tags.length) return `${label} has no audio stream. Lantern did not count it.`
  const proven =
    policy.audio === 'pt-PT'
      ? tags.some((t) => t === 'pt-pt' || t === 'pt_pt')
      : audioLanguageMatches(tags, policy.originalLanguage)
  if (!proven)
    return policy.audio === 'pt-PT'
      ? `${label} does not show Portugal Portuguese audio. Lantern did not count it; verify the file before linking it.`
      : `${label} does not show ${policy.originalLanguage.toUpperCase()} audio. Lantern did not count it; verify the file before linking it.`
  return null
}
