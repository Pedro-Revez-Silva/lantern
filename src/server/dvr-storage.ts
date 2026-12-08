import { mkdir, open, readdir, readFile, link, unlink, lstat, statfs } from 'node:fs/promises'
import { realpathSync, existsSync, constants } from 'node:fs'
import { resolve, join } from 'node:path'
import { Store, id, digest, fail, HttpError } from './store.ts'
import { mediaRoots, inside } from './media-paths.ts'
import { acquireMediaClaim, withMediaClaim, type MediaClaim } from './media-claims.ts'
import { archiveAssetScope } from './archive-claims.ts'

/** Owned private layout of reviewed recording purge (recording-purge-fs.ts). */
const LIFECYCLE = 'lifecycle'
const LIFECYCLE_MARKER = '.lantern-recording-purge-v1'
/** Bounded wait of a publisher whose exact asset a reviewed purge batch holds. */
export const PURGE_HOLD_WAIT_MS = 60000
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT'
/**
 * True only while a reviewed recording purge (evidence in recording_purge_claims)
 * holds this exact asset. A publisher then waits for that batch to settle and
 * republishes the same bytes afterwards instead of failing its capture or trim.
 */
function purgeHoldsAsset(store: Store, hash: string) {
  if (
    !store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recording_purge_claims'")
  )
    return false
  return !!store.one(
    `SELECT 1 FROM media_claim_resources r JOIN media_claims c ON c.id=r.claim_id
     JOIN recording_purge_claims p ON p.claim_id=c.id AND p.owner=c.owner
     WHERE c.kind='lifecycle' AND r.scope='asset' AND r.target_id=? LIMIT 1`,
    hash,
  )
}

/** A durable asset pin spanning publication through its reference transaction. */
export type HeldRecordingAsset = Pick<MediaClaim, 'check' | 'release'> & { hash: string }

export class RecordingStorage {
  root: string
  maximum: number
  private store: Store
  private ready: Promise<void>
  private writes: Promise<unknown> = Promise.resolve()
  private used: number | null = null
  constructor(store: Store) {
    this.store = store
    this.root = resolve(
      store.options.recordingsRoot ||
        fail(409, 'An administrator must configure recording storage first.'),
    )
    this.maximum =
      Number.isFinite(store.options.recordingsBytes) && store.options.recordingsBytes! > 0
        ? store.options.recordingsBytes!
        : 20 * 1024 ** 3
    this.ready = this.initialize()
    this.ready.catch(() => {})
  }
  safe() {
    const actual = realpathSync(this.root)
    for (const source of [
      ...mediaRoots(this.store),
      resolve(this.store.options.playbackCacheRoot || '.data/playback-cache'),
      resolve(this.store.options.iptvCacheRoot || '.data/iptv-cache'),
    ]) {
      const physical = existsSync(source) ? realpathSync(source) : resolve(source)
      if (inside(physical, actual) || inside(actual, physical))
        fail(503, 'Recordings must be separate from the library, payloads and playback caches.')
    }
    return actual
  }
  private async initialize() {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    this.safe()
    const owner = join(this.root, '.owner'),
      files = await readdir(this.root)
    let identity = this.store.one(
      "SELECT value FROM settings WHERE key='recording_storage_id'",
    )?.value
    if (!identity) {
      identity = id()
      this.store.run("INSERT INTO settings VALUES ('recording_storage_id',?)", identity)
    }
    const marker = JSON.stringify({ format: 'lantern-recordings-v1', id: identity }) + '\n'
    if (!files.includes('.owner')) {
      if (files.length) fail(503, 'Choose an empty directory for recording storage.')
      await this.writeExclusive(owner, Buffer.from(marker))
    }
    const info = await lstat(owner)
    if (!info.isFile() || info.isSymbolicLink() || (await readFile(owner, 'utf8')) !== marker)
      fail(503, 'This recording archive belongs to another database or has unknown ownership.')
    if (files.some((n) => !['.owner', 'assets', 'staging', LIFECYCLE].includes(n)))
      fail(503, 'The recording archive contains foreign files.')
    if (files.includes(LIFECYCLE)) {
      const stat = await lstat(join(this.root, LIFECYCLE))
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mode & 0o077)
        fail(503, 'The recording archive contains foreign files.')
    }
    for (const name of ['assets', 'staging']) {
      const path = join(this.root, name)
      await mkdir(path, { recursive: true, mode: 0o700 })
      const stat = await lstat(path)
      if (!stat.isDirectory() || stat.isSymbolicLink())
        fail(503, 'Recording storage directories must not be symlinks.')
    }
  }
  private async writeExclusive(path: string, data: Buffer) {
    const file = await open(path, 'wx', 0o600)
    try {
      await file.writeFile(data)
      await file.sync()
    } finally {
      await file.close()
    }
  }
  async usage() {
    await this.ready
    this.safe()
    if (this.used != null) return { used: this.used, maximum: this.maximum }
    let size = 0
    const seen = new Set<string>()
    // Physical alias dedup across assets, staging and private purge storage.
    // A name that another process just published, moved or removed is skipped.
    const count = async (path: string, kind: 'file' | 'directory') => {
      let info
      try {
        info = await lstat(path)
      } catch (e) {
        if (missing(e)) return false
        throw e
      }
      if (info.isSymbolicLink() || (kind === 'file' ? !info.isFile() : !info.isDirectory()))
        fail(503, 'Recording archive entries must be regular files.')
      if (kind === 'directory') {
        if (info.mode & 0o077) fail(503, 'Unexpected data in the recording archive.')
        return true
      }
      const identity = `${info.dev}:${info.ino}`
      if (!seen.has(identity)) {
        size += info.blocks * 512
        seen.add(identity)
      }
      return true
    }
    const list = async (path: string) => {
      try {
        return await readdir(path)
      } catch (e) {
        if (missing(e)) return []
        throw e
      }
    }
    for (const dir of ['assets', 'staging'])
      for (const name of await readdir(join(this.root, dir))) {
        if (!(dir === 'assets' ? /^[a-f0-9]{64}\.bin$/ : /^[a-f0-9]{32}\.part$/).test(name))
          fail(503, 'Unexpected data in the recording archive.')
        await count(join(this.root, dir, name), 'file')
      }
    // Only the exact structure recording-purge-fs.ts creates; staged and held
    // bytes stay charged until a verified removal actually unlinks them.
    const lifecycle = join(this.root, LIFECYCLE)
    if (await count(lifecycle, 'directory')) {
      for (const name of await list(lifecycle)) {
        const path = join(lifecycle, name)
        if (name === LIFECYCLE_MARKER) await count(path, 'file')
        else if (name === 'journal' && (await count(path, 'directory'))) {
          for (const entry of await list(path))
            if (!/^[a-f0-9]{32}\.jsonl$/.test(entry))
              fail(503, 'Unexpected data in the recording archive.')
            else await count(join(path, entry), 'file')
        } else if (name === 'items' && (await count(path, 'directory'))) {
          for (const operation of await list(path)) {
            if (!/^[a-f0-9]{32}$/.test(operation))
              fail(503, 'Unexpected data in the recording archive.')
            if (!(await count(join(path, operation), 'directory'))) continue
            for (const item of await list(join(path, operation))) {
              const directory = join(path, operation, item)
              if (!/^[a-f0-9]{32}$/.test(item))
                fail(503, 'Unexpected data in the recording archive.')
              if (!(await count(directory, 'directory'))) continue
              for (const entry of await list(directory)) {
                if (entry === 'main') await count(join(directory, entry), 'file')
                else if (/^\.hold-[a-z0-9-]{1,80}$/.test(entry)) {
                  if (!(await count(join(directory, entry), 'directory'))) continue
                  for (const held of await list(join(directory, entry)))
                    if (held !== 'entry') fail(503, 'Unexpected data in the recording archive.')
                    else await count(join(directory, entry, held), 'file')
                } else fail(503, 'Unexpected data in the recording archive.')
              }
            }
          }
        } else fail(503, 'Unexpected data in the recording archive.')
      }
    }
    this.used = size
    return { used: size, maximum: this.maximum }
  }
  /** After an actual removal: recount from the filesystem on the next use. */
  invalidateUsage() {
    this.used = null
  }
  async put(data: Buffer) {
    if (data.length > 24 * 1048576) fail(502, 'A recording fragment exceeds 24 MB.')
    const hash = digest(data.toString('base64'))
    return withMediaClaim(this.store, 'capture', [archiveAssetScope(hash)], (claim) =>
      this.write(data, hash, claim.check),
    )
  }
  /** Keep the asset protected until the caller commits (or abandons) its reference. */
  async putHeld(data: Buffer, kind: 'capture' | 'trim'): Promise<HeldRecordingAsset> {
    if (data.length > 24 * 1048576) fail(502, 'A recording fragment exceeds 24 MB.')
    const hash = digest(data.toString('base64')),
      claim = await this.holdAsset(kind, hash)
    try {
      await this.write(data, hash, claim.check)
      claim.check()
      return { hash, check: claim.check, release: claim.release }
    } catch (error) {
      claim.release()
      throw error
    }
  }
  /**
   * Positive asset ownership for publication. A reviewed purge batch holding
   * this exact hash is waited out (bounded); its removal settles first and the
   * bytes are then republished. Every other conflict refuses as before.
   */
  private async holdAsset(kind: 'capture' | 'trim', hash: string) {
    const deadline = Date.now() + PURGE_HOLD_WAIT_MS
    for (let delay = 25; ; delay = Math.min(delay * 2, 400)) {
      try {
        return acquireMediaClaim(this.store, kind, [archiveAssetScope(hash)])
      } catch (error) {
        if (
          !(error instanceof HttpError) ||
          error.status !== 409 ||
          this.store.closed ||
          Date.now() + delay > deadline ||
          !purgeHoldsAsset(this.store, hash)
        )
          throw error
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, delay))
    }
  }
  private write(data: Buffer, hash: string, check: () => void) {
    const operation = this.writes.then(async () => {
      await this.ready
      check()
      this.safe()
      const path = join(this.root, 'assets', hash + '.bin')
      try {
        const prior = await this.get(hash)
        check()
        if (!prior.equals(data)) fail(503, 'A recording asset has conflicting contents.')
        return hash
      } catch (e) {
        if (!(e instanceof HttpError) || e.status !== 404) throw e
      }
      const usage = await this.usage(),
        free = await statfs(this.root)
      check()
      if (
        usage.used + Math.ceil(data.length / 4096) * 4096 > this.maximum ||
        free.bavail * free.bsize < data.length + 64 * 1048576
      )
        fail(507, 'Recording storage is full. Existing recordings are preserved.')
      const temp = join(this.root, 'staging', id() + '.part')
      const reserved = Math.ceil(data.length / 4096) * 4096
      this.used = usage.used + reserved
      await this.writeExclusive(temp, data)
      try {
        check()
      } catch (error) {
        try {
          await unlink(temp)
        } catch (cleanupError) {
          if (!missing(cleanupError)) throw cleanupError
        } finally {
          this.invalidateUsage()
        }
        throw error
      }
      try {
        await link(temp, path)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
        const prior = await this.get(hash)
        if (!prior.equals(data)) fail(503, 'A recording asset has conflicting contents.')
      }
      await unlink(temp)
      const info = await lstat(path)
      this.used += info.blocks * 512 - reserved
      check()
      return hash
    })
    this.writes = operation.catch(() => {})
    return operation
  }
  /** Stored size of one published asset, without reading it (dvr-edits budgeting). */
  async size(hash: string) {
    await this.ready
    this.safe()
    if (!/^[a-f0-9]{64}$/.test(hash)) fail(404, 'Recording asset unavailable.')
    try {
      const info = await lstat(join(this.root, 'assets', hash + '.bin'))
      if (!info.isFile() || info.isSymbolicLink()) fail(503, 'Recording asset is invalid.')
      return info.size
    } catch (e) {
      if (e instanceof HttpError) throw e
      return fail(404, 'Recording media is missing. Its history is retained.')
    }
  }
  async get(hash: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) fail(404, 'Recording asset unavailable.')
    // This protects the file read, not a complete viewer session or watch time.
    return withMediaClaim(this.store, 'playback', [archiveAssetScope(hash)], async (claim) => {
      const data = await this.read(hash)
      claim.check()
      return data
    })
  }
  private async read(hash: string) {
    await this.ready
    this.safe()
    if (!/^[a-f0-9]{64}$/.test(hash)) fail(404, 'Recording asset unavailable.')
    let file
    try {
      file = await open(
        join(this.root, 'assets', hash + '.bin'),
        constants.O_RDONLY | constants.O_NOFOLLOW,
      )
      const info = await file.stat()
      if (!info.isFile() || info.size > 24 * 1048576) fail(503, 'Recording asset is invalid.')
      return await file.readFile()
    } catch (e) {
      if (e instanceof HttpError) throw e
      return fail(404, 'Recording media is missing. Its history is retained.')
    } finally {
      await file?.close()
    }
  }
}
const archives = new WeakMap<Store, RecordingStorage>()
export function recordingStorage(store: Store) {
  let s = archives.get(store)
  if (!s) {
    s = new RecordingStorage(store)
    archives.set(store, s)
  }
  return s
}
