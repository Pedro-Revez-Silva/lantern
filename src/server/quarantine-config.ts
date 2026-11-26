/** Operator-only filesystem descriptors; no paths leave the server. */
import { lstat, realpath, open, type FileHandle } from 'node:fs/promises'
import { constants } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { Store, digest, fail } from './store.ts'
import {
  resolveLibraries,
  configuredLibraryPaths,
  configuredQuarantinePaths,
  contains,
} from './library-sources.ts'

export type QuarantineConfiguration = {
  libraryId: string
  name: string
  root: string
  sourceRoot: string
  helper: string
  source: { device: string; inode: string }
  destination: { device: string; inode: string }
  protectedRoots: string[]
  digest: string
  /** Persistent journal binding: roots and their identities only (no mount IDs or helper). */
  identity: string
}

/** Linux's own descriptor metadata; no client-selected proc path or file contents. */
async function mountId(file: FileHandle) {
  const info = await open(`/proc/self/fdinfo/${file.fd}`, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const data = Buffer.alloc(4097),
      read = await info.read(data, 0, data.length, 0)
    if (read.bytesRead > 4096) fail(503, 'Recovery mount identity is unavailable.')
    const values = Array.from(
      data
        .subarray(0, read.bytesRead)
        .toString()
        .matchAll(/^mnt_id:\s*(\d+)$/gm),
    )
    if (values.length !== 1) fail(503, 'Recovery mount identity is unavailable.')
    return values[0][1]
  } finally {
    await info.close()
  }
}

export async function quarantineConfiguration(
  store: Store,
  libraryId: string,
): Promise<QuarantineConfiguration> {
  const config = resolveLibraries(store)
  if (config.error) fail(503, 'Library configuration must be repaired before recovery actions.')
  const library =
    config.libraries.find((l) => l.id === libraryId) ??
    fail(404, 'Library recovery is unavailable.')
  if (!library.quarantine)
    fail(409, 'This library is read-only for Lantern. Configure private recovery storage first.')
  if (library.problem || !library.online || !library.physical)
    fail(409, 'This library is unavailable now. Existing media is preserved.')
  const root = resolve(library.quarantine!),
    sourceRoot = library.physical!
  try {
    if (configuredQuarantinePaths(store).filter((path) => resolve(path) === root).length !== 1)
      fail(503, 'Each library requires its own private recovery storage.')
    const [source, destination] = await Promise.all([
      lstat(sourceRoot, { bigint: true }),
      lstat(root, { bigint: true }),
    ])
    if (
      !source.isDirectory() ||
      !destination.isDirectory() ||
      source.isSymbolicLink() ||
      destination.isSymbolicLink() ||
      destination.mode & 0o077n ||
      source.dev !== destination.dev ||
      (await realpath(sourceRoot)) !== sourceRoot ||
      (await realpath(root)) !== root
    )
      fail(
        503,
        'Recovery storage requires a private directory on the library filesystem, without symlinks.',
      )
    const descriptors: FileHandle[] = []
    try {
      const a = await open(
        sourceRoot,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      )
      descriptors.push(a)
      const b = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      descriptors.push(b)
      const [sa, sb] = await Promise.all([a.stat({ bigint: true }), b.stat({ bigint: true })])
      if (
        sa.dev !== source.dev ||
        sa.ino !== source.ino ||
        sb.dev !== destination.dev ||
        sb.ino !== destination.ino ||
        (await mountId(a)) !== (await mountId(b))
      )
        fail(
          503,
          'Recovery storage must use the same mount as the library, not separate bind mounts.',
        )
    } finally {
      const closed = await Promise.allSettled(descriptors.map((descriptor) => descriptor.close()))
      const failed = closed.find((result) => result.status === 'rejected')
      if (failed?.status === 'rejected') throw failed.reason
    }
    const roots = [
      ...configuredLibraryPaths(store),
      ...configuredQuarantinePaths(store).filter((p) => resolve(p) !== root),
      store.options.downloadRoot,
      store.options.demoRoot,
      store.options.playbackCacheRoot || '.data/playback-cache',
      store.options.iptvCacheRoot || '.data/iptv-cache',
      store.options.recordingsRoot,
      store.options.recordingEditsRoot,
    ]
      .filter((p): p is string => !!p)
      .map((p) => resolve(p))
    for (const entry of roots) {
      const physical = await realpath(entry).catch(() => entry)
      if (contains(root, physical) || contains(physical, root))
        fail(
          503,
          'Recovery storage must be separate from all library, downloader, archive and cache roots.',
        )
    }
    const helper = store.options.mediaFilesystemHelper || '/usr/local/libexec/lantern-media-fs'
    if (!isAbsolute(helper) || helper.includes('\0'))
      fail(503, 'The trusted file-move helper is unavailable.')
    const value = {
      libraryId,
      name: library.name,
      root,
      sourceRoot,
      helper,
      source: { device: String(source.dev), inode: String(source.ino) },
      destination: { device: String(destination.dev), inode: String(destination.ino) },
      protectedRoots: roots,
    }
    return {
      ...value,
      digest: digest(JSON.stringify(value)),
      identity: digest(
        JSON.stringify({
          libraryId,
          root,
          sourceRoot,
          source: value.source,
          destination: value.destination,
        }),
      ),
    }
  } catch (error) {
    if (error && typeof error === 'object' && 'status' in error) throw error
    return fail(503, 'Recovery storage is unavailable. Existing media and evidence are preserved.')
  }
}
