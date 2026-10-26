import { realpathSync, statSync, accessSync, constants } from 'node:fs'
import { relative, isAbsolute } from 'node:path'
import type { Store } from './store.ts'
import { fail } from './store.ts'
// File playback/import accepts containers, not nested playlists or concat scripts.
export const LOCAL_MEDIA_FORMATS = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mpegts,avi'
export const inside = (root: string, path: string) => {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)
}
export const mediaRoots = (store: Store) =>
  [
    store.options.mediaRoot,
    store.options.downloadRoot,
    store.options.demo ? store.options.demoRoot : undefined,
  ].filter((r): r is string => !!r)
/** Catalogue readiness and every stream use the same physical-root authorization. */
export function mediaPath(store: Store, path: string) {
  let actual: string
  try {
    actual = realpathSync(path)
    if (!statSync(actual).isFile()) throw new Error()
    accessSync(actual, constants.R_OK)
  } catch {
    return fail(404, 'The media file is no longer available. Rescan the library.')
  }
  for (const root of mediaRoots(store)) {
    try {
      if (inside(realpathSync(root), actual)) return actual
    } catch {
      /* An offline root grants no access. */
    }
  }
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
