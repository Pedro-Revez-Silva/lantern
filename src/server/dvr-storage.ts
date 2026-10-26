import { mkdir, open, readdir, readFile, link, unlink, lstat, statfs } from 'node:fs/promises'
import { realpathSync, existsSync, constants } from 'node:fs'
import { resolve, join } from 'node:path'
import { Store, id, digest, fail, HttpError } from './store.ts'
import { mediaRoots, inside } from './media-paths.ts'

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
    if (files.some((n) => !['.owner', 'assets', 'staging'].includes(n)))
      fail(503, 'The recording archive contains foreign files.')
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
    for (const dir of ['assets', 'staging'])
      for (const name of await readdir(join(this.root, dir))) {
        if (!(dir === 'assets' ? /^[a-f0-9]{64}\.bin$/ : /^[a-f0-9]{32}\.part$/).test(name))
          fail(503, 'Unexpected data in the recording archive.')
        const info = await lstat(join(this.root, dir, name))
        if (!info.isFile() || info.isSymbolicLink())
          fail(503, 'Recording archive entries must be regular files.')
        const identity = `${info.dev}:${info.ino}`
        if (!seen.has(identity)) {
          size += info.blocks * 512
          seen.add(identity)
        }
      }
    this.used = size
    return { used: size, maximum: this.maximum }
  }
  async put(data: Buffer) {
    if (data.length > 24 * 1048576) fail(502, 'A recording fragment exceeds 24 MB.')
    const hash = digest(data.toString('base64'))
    const operation = this.writes.then(async () => {
      await this.ready
      this.safe()
      const path = join(this.root, 'assets', hash + '.bin')
      try {
        const prior = await this.get(hash)
        if (!prior.equals(data)) fail(503, 'A recording asset has conflicting contents.')
        return hash
      } catch (e) {
        if (!(e instanceof HttpError) || e.status !== 404) throw e
      }
      const usage = await this.usage(),
        free = await statfs(this.root)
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
        await link(temp, path)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
        const prior = await this.get(hash)
        if (!prior.equals(data)) fail(503, 'A recording asset has conflicting contents.')
      }
      await unlink(temp)
      const info = await lstat(path)
      this.used += info.blocks * 512 - reserved
      return hash
    })
    this.writes = operation.catch(() => {})
    return operation
  }
  async get(hash: string) {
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
