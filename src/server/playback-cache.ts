import { mkdir, readdir, readFile, writeFile, lstat, rename, unlink } from 'node:fs/promises'
import { realpathSync, createReadStream, constants, openSync } from 'node:fs'
import { resolve } from 'node:path'
import { Readable } from 'node:stream'
import { inside, mediaRoots } from './media-paths.ts'
import { Store, id, fail, HttpError } from './store.ts'
import { acquireMediaClaim, type MediaClaim, type MediaClaimResource } from './media-claims.ts'
import { openFileBody, type FileBodyHooks } from './media-file-reader.ts'

type Entry = { path: string; size: number; bytes: number; touched: number; readers: number }
export const PLAYBACK_QUEUE_LIMIT = 16
/** Configured concurrent media processing slots (pure; reads options only). */
export function playbackSlotLimit(store: Store) {
  const configured = store.options.playbackConcurrency
  return Number.isFinite(configured) ? Math.max(1, Math.min(4, Math.floor(configured!))) : 2
}
/**
 * Source ownership of one shared build, independent of whichever session
 * created it: `resources` are claimed from before slot queuing until the
 * process and its output were cleaned up or published; `verify` checks the
 * current physical source/binding (never a creator's session) after the slot
 * wait and before publication.
 */
export type CacheSourceOwner = { resources: MediaClaimResource[]; verify: () => void }
type Subscriber = { check?: () => void; refuse: (error: unknown) => void }
type Work = {
  promise: Promise<Entry>
  controller: AbortController
  waiters: number
  subscribers: Set<Subscriber>
}
export class PlaybackCache {
  readonly root: string
  readonly maximum: number
  private ready: Promise<void>
  private entries = new Map<string, Entry>()
  private work = new Map<string, Work>()
  private active = 0
  private queue: { resolve: () => void; reject: (e: Error) => void; signal: AbortSignal }[] = []
  private reserved = 0
  private orphanBytes = 0
  private allocation: Promise<unknown> = Promise.resolve()
  private closed = false
  hits = 0
  renders = 0
  private store: Store
  constructor(store: Store) {
    this.store = store
    this.root = resolve(store.options.playbackCacheRoot || '.data/playback-cache')
    const maximum = store.options.playbackCacheBytes
    this.maximum =
      Number.isFinite(maximum) && maximum! > 0 ? Math.max(65536, maximum!) : 2 * 1024 ** 3
    this.ready = this.initialize()
    this.ready.catch(() => {})
    store.disposers.add(() => {
      this.closed = true
      for (const w of this.work.values()) w.controller.abort()
      for (const q of this.queue) q.reject(new Error('Closed'))
      this.queue = []
    })
  }
  private safe() {
    const actual = realpathSync(this.root)
    for (const source of [
      ...mediaRoots(this.store),
      ...(this.store.options.recordingsRoot ? [this.store.options.recordingsRoot] : []),
    ]) {
      let physical: string
      try {
        physical = realpathSync(source)
      } catch {
        physical = resolve(source)
      }
      if (inside(physical, actual) || inside(actual, physical))
        fail(503, 'Playback cache must be separate from every media root.')
    }
  }
  private async initialize() {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    this.safe()
    const marker = resolve(this.root, '.lantern-playback-cache-v1')
    const files = await readdir(this.root)
    if (!files.includes('.lantern-playback-cache-v1')) {
      if (files.length)
        fail(503, 'Choose an empty playback cache directory or an existing Lantern cache.')
      await writeFile(marker, 'lantern-playback-cache-v1\n', { mode: 0o600, flag: 'wx' })
    } else if ((await readFile(marker, 'utf8')) !== 'lantern-playback-cache-v1\n')
      fail(503, 'Playback cache ownership could not be verified.')
    for (const name of files) {
      if (/^\.part-[a-f0-9]{32}\.(?:ts|vtt|mp4|sup)$/.test(name)) {
        const path = resolve(this.root, name),
          info = await lstat(path)
        if (info.isFile() && !info.isSymbolicLink()) {
          // Recent partials may belong to an encoder from another process. Count
          // their allocated bytes; only reclaim abandoned day-old outputs.
          if (Date.now() - info.mtimeMs > 86400000) await unlink(path)
          else this.orphanBytes += info.blocks * 512
        }
        continue
      }
      if (!/^[a-f0-9]{64}\.(?:ts|vtt|mp4|sup)$/.test(name)) continue
      const path = resolve(this.root, name),
        info = await lstat(path)
      if (!info.isFile() || info.isSymbolicLink()) continue
      this.entries.set(name, {
        path,
        size: info.size,
        bytes: info.blocks * 512,
        touched: info.mtimeMs,
        readers: 0,
      })
    }
    await this.evict(0)
  }
  private async evict(required: number) {
    this.safe()
    let used = this.orphanBytes + [...this.entries.values()].reduce((n, e) => n + e.bytes, 0)
    for (const [key, entry] of [...this.entries].sort((a, b) => a[1].touched - b[1].touched)) {
      if (used + this.reserved + required <= this.maximum) break
      if (entry.readers || this.work.has(key)) continue
      try {
        await unlink(entry.path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
          fail(503, 'Playback cache space could not be reclaimed.')
      }
      this.entries.delete(key)
      used -= entry.bytes
    }
    if (used + this.reserved + required > this.maximum)
      fail(503, 'Playback cache is busy. Try a lower quality or retry shortly.')
  }
  private async slot(signal: AbortSignal) {
    if (signal.aborted || this.closed) throw new HttpError(499, 'Playback request was cancelled.')
    const limit = playbackSlotLimit(this.store)
    if (this.active < limit) {
      this.active++
      return
    }
    if (this.queue.length >= PLAYBACK_QUEUE_LIMIT)
      fail(503, 'The playback encoder queue is full. Retry shortly.')
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        this.queue = this.queue.filter((q) => q !== entry)
        reject(new HttpError(499, 'Playback request was cancelled.'))
      }
      const entry = {
        resolve: () => {
          signal.removeEventListener('abort', abort)
          resolve()
        },
        reject: (e: Error) => {
          signal.removeEventListener('abort', abort)
          reject(e)
        },
        signal,
      }
      signal.addEventListener('abort', abort, { once: true })
      this.queue.push(entry)
    })
  }
  private release() {
    this.active--
    while (this.queue.length) {
      const next = this.queue.shift()!
      if (next.signal.aborted) {
        next.reject(new HttpError(499, 'Playback request was cancelled.'))
        continue
      }
      this.active++
      next.resolve()
      break
    }
  }
  /**
   * `check` is this subscriber's own fresh access check. It runs before
   * joining and again for every current subscriber when the shared work is
   * admitted to a slot: a refused subscriber leaves alone, and the work starts
   * only while one valid subscriber remains. The caller rechecks on return.
   */
  async get(
    hash: string,
    extension: 'ts' | 'vtt' | 'mp4' | 'sup',
    estimate: number,
    build: (path: string, signal: AbortSignal) => Promise<void>,
    signal?: AbortSignal,
    owner?: CacheSourceOwner,
    check?: () => void,
  ) {
    await this.ready
    this.safe()
    if (!/^[a-f0-9]{64}$/.test(hash)) fail(400, 'Invalid playback cache identity.')
    const key = `${hash}.${extension}`,
      entry = this.entries.get(key)
    if (entry) {
      entry.readers++
      try {
        const info = await lstat(entry.path)
        if (info.isFile() && !info.isSymbolicLink() && info.size === entry.size) {
          entry.touched = Date.now()
          this.hits++
          return entry
        }
      } catch {}
      entry.readers--
      this.entries.delete(key)
    }
    check?.()
    let work = this.work.get(key)
    if (!work) {
      // Claimed before queuing for a slot, outside any write transaction.
      const claim: MediaClaim | null = owner
        ? acquireMediaClaim(this.store, 'cache', owner.resources)
        : null
      const controller = new AbortController(),
        partial = resolve(this.root, `.part-${id()}.${extension}`),
        buildSignal = claim ? AbortSignal.any([controller.signal, claim.signal]) : controller.signal
      const holder: { work?: Work } = {}
      const promise = (async () => {
        let slot = false,
          reservation = false
        try {
          await this.slot(buildSignal)
          slot = true
          // The slot may have waited: each subscriber's own access, then the source.
          for (const subscriber of [...(holder.work?.subscribers ?? [])])
            if (subscriber.check)
              try {
                subscriber.check()
              } catch (error) {
                subscriber.refuse(error)
              }
          if (buildSignal.aborted) throw new HttpError(499, 'Playback request was cancelled.')
          claim?.check()
          owner?.verify()
          const allocation = this.allocation.then(async () => {
            await this.evict(estimate)
            this.reserved += estimate
            reservation = true
          })
          this.allocation = allocation.catch(() => {})
          await allocation
          await build(partial, buildSignal)
          const info = await lstat(partial)
          if (!info.isFile() || info.isSymbolicLink() || !info.size || info.blocks * 512 > estimate)
            fail(503, 'The generated playback segment exceeded its cache allowance.')
          if (buildSignal.aborted) throw new HttpError(499, 'Playback request was cancelled.')
          claim?.check()
          owner?.verify()
          const path = resolve(this.root, key)
          await rename(partial, path)
          const result = {
            path,
            size: info.size,
            bytes: info.blocks * 512,
            touched: Date.now(),
            readers: 0,
          }
          this.entries.set(key, result)
          this.renders++
          return result
        } finally {
          if (reservation) this.reserved -= estimate
          await unlink(partial).catch(() => {})
          if (slot) this.release()
          const tracked = this.work.get(key)
          if (tracked?.controller === controller && tracked.waiters === 0) this.work.delete(key)
          // Only after the process and its output were cleaned up or published.
          claim?.release()
        }
      })()
      work = { promise, controller, waiters: 0, subscribers: new Set() }
      holder.work = work
      this.work.set(key, work)
    }
    const current = work
    current.waiters++
    let aborted = false
    const cancel = () => {
      if (aborted) return
      aborted = true
      current.waiters--
      current.subscribers.delete(subscriber)
      if (current.waiters === 0) current.controller.abort()
    }
    let refuse!: (error: unknown) => void
    const refused = new Promise<never>((_, reject) => {
      refuse = reject
    })
    refused.catch(() => {})
    const subscriber: Subscriber = {
      check,
      refuse(error) {
        cancel()
        refuse(error)
      },
    }
    current.subscribers.add(subscriber)
    let listener: (() => void) | undefined
    try {
      if (signal?.aborted) {
        cancel()
        return fail(499, 'Playback request was cancelled.')
      }
      if (signal) {
        listener = () => subscriber.refuse(new HttpError(499, 'Playback request was cancelled.'))
        signal.addEventListener('abort', listener, { once: true })
      }
      const result = await Promise.race([current.promise, refused])
      result.readers++
      return result
    } finally {
      if (listener) signal?.removeEventListener('abort', listener)
      current.subscribers.delete(subscriber)
      if (!aborted) current.waiters--
      if (current.waiters === 0 && this.work.get(key) === current) this.work.delete(key)
    }
  }
  /**
   * A demand-driven body of one held entry: bounded reads, `check` after every
   * wait and before each chunk, and `closed` (with the entry's reader count)
   * only after the descriptor really closed. HEAD opens nothing.
   */
  async body(
    entry: Entry,
    head: boolean,
    signal: AbortSignal,
    check: () => void,
    hooks: FileBodyHooks = {},
  ) {
    entry.touched = Date.now()
    let closed = false
    const done = () => {
      if (closed) return
      closed = true
      entry.readers--
      hooks.closed?.()
    }
    if (head) {
      done()
      return null
    }
    return openFileBody(
      entry.path,
      null,
      signal,
      () => {
        check()
      },
      null,
      { delivered: hooks.delivered, closed: done },
    )
  }
  stream(entry: Entry, head: boolean) {
    entry.touched = Date.now()
    if (head) {
      entry.readers--
      return null
    }
    let fd: number
    try {
      fd = openSync(entry.path, constants.O_RDONLY | constants.O_NOFOLLOW)
    } catch (error) {
      entry.readers--
      throw error
    }
    const stream = createReadStream(entry.path, { fd, autoClose: true })
    stream.once('close', () => {
      entry.readers--
    })
    return Readable.toWeb(stream) as ReadableStream
  }
  releaseEntry(entry: Entry) {
    entry.readers--
  }
  async worker(signal: AbortSignal) {
    await this.slot(signal)
    return () => this.release()
  }
  /** In-memory aggregate for operational metrics. No filesystem access or state change. */
  aggregate() {
    let allocated = this.orphanBytes
    for (const entry of this.entries.values()) allocated += entry.bytes
    return {
      active: this.active,
      queued: this.queue.length,
      allocatedBytes: allocated,
      reservedBytes: this.reserved,
      maximum: this.maximum,
      files: this.entries.size,
      hits: this.hits,
      renders: this.renders,
    }
  }
  stats() {
    return {
      bytes: this.orphanBytes + [...this.entries.values()].reduce((n, e) => n + e.bytes, 0),
      maximum: this.maximum,
      files: this.entries.size,
      active: this.active,
      queued: this.queue.length,
      hits: this.hits,
      renders: this.renders,
    }
  }
}
