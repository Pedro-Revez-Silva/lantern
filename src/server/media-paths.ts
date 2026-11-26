import { realpathSync, statSync, accessSync, constants, type BigIntStats } from 'node:fs'
import { relative, isAbsolute } from 'node:path'
import type { Store } from './store.ts'
import { fail } from './store.ts'
import { lifecycleFileUnavailable } from './media-availability.ts'
import {
  authorizedLibraryRoots,
  configuredLibraryPaths,
  configuredQuarantinePaths,
  deniedMediaRoots,
} from './library-sources.ts'
// File playback/import accepts containers, not nested playlists or concat scripts.
export const LOCAL_MEDIA_FORMATS = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mpegts,avi'
export const inside = (root: string, path: string) => {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)
}
/**
 * Every source folder caches, live buffers and recordings must stay separate
 * from: all configured libraries (including offline or invalid ones), the
 * downloader payload root and demo media.
 */
export const mediaRoots = (store: Store) =>
  [
    ...configuredLibraryPaths(store),
    ...configuredQuarantinePaths(store),
    store.options.downloadRoot,
    store.options.demo ? store.options.demoRoot : undefined,
  ].filter((r): r is string => !!r)
/** Physical roots that grant read access; offline and invalid libraries grant none. */
function readableRoots(store: Store) {
  const roots = [...authorizedLibraryRoots(store)]
  for (const root of [
    store.options.downloadRoot,
    store.options.demo ? store.options.demoRoot : undefined,
  ]) {
    if (!root) continue
    try {
      roots.push(realpathSync(root))
    } catch {
      /* An offline root grants no access. */
    }
  }
  return roots
}
/** Catalogue readiness and every stream use the same physical-root authorization. */
export function mediaPath(store: Store, path: string) {
  let actual: string
  let info: BigIntStats
  try {
    if (typeof path !== 'string' || !isAbsolute(path)) throw new Error()
    actual = realpathSync(path)
    info = statSync(actual, { bigint: true })
    if (!info.isFile()) throw new Error()
    accessSync(actual, constants.R_OK)
  } catch {
    return fail(404, 'The media file is no longer available. Rescan the library.')
  }
  // Cache, live-buffer and recording internals are never catalogue media, even
  // when a legacy library folder happens to contain them.
  if (deniedMediaRoots(store).some((root) => inside(root, actual)))
    return fail(403, 'The file is outside the configured library.')
  if (
    lifecycleFileUnavailable(store, {
      path: actual,
      device: String(info.dev),
      inode: String(info.ino),
    })
  )
    return fail(404, 'The media file is unavailable while its retention review is unresolved.')
  for (const root of readableRoots(store)) if (inside(root, actual)) return actual
  return fail(403, 'The file is outside the configured library.')
}
export function readableMedia(store: Store, path: string) {
  try {
    mediaPath(store, path)
    return true
  } catch {
    return false
  }
}
