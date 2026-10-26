import { Store, id, fail } from './store.ts'
import { LiveCache, TransportOutput } from './tv-transport.ts'
import type { TvPlayback, TvTuners } from '../lib/types.ts'
export type LiveIdentity = { channel: string; source: string; profile: string; device: string }
type Slot = {
  key: string
  channel: string
  viewers: Set<string>
  transport?: TransportOutput
  controller: AbortController
  closing?: Promise<void>
}
export type LiveSession = {
  id: string
  identity: LiveIdentity
  slot: Slot
  last: number
  check: () => void
  implicit: boolean
}
class LiveManager {
  sessions = new Map<string, LiveSession>()
  slots = new Map<string, Slot>()
  cache: LiveCache | null = null
  timer: ReturnType<typeof setInterval>
  private store: Store
  constructor(store: Store) {
    this.store = store
    this.timer = setInterval(() => this.sweep(), 1000)
    this.timer.unref()
    store.disposers.add(() => {
      clearInterval(this.timer)
      for (const s of [...this.sessions.values()]) this.release(s.id)
      if (!this.slots.size) this.cache?.close()
    })
  }
  get limit() {
    return Math.max(1, Math.min(16, Math.floor(this.store.options.iptvTuners || 2)))
  }
  sweep() {
    for (const s of [...this.sessions.values()]) {
      try {
        if (Date.now() - s.last > 45000 || this.store.closed) throw Error()
        s.check()
      } catch {
        this.release(s.id)
      }
    }
  }
  claim(identity: LiveIdentity, check: () => void, implicit = false) {
    this.sweep()
    check()
    for (const s of implicit ? this.sessions.values() : [])
      if (
        s.implicit &&
        Object.keys(identity).every(
          (k) => s.identity[k as keyof LiveIdentity] === identity[k as keyof LiveIdentity],
        )
      ) {
        s.last = Date.now()
        return s
      }
    if (this.sessions.size >= 256) fail(503, 'Too many live viewers are connected.')
    const key = identity.source + ':' + identity.channel
    let slot = this.slots.get(key)
    if (slot?.closing) fail(503, 'This channel is stopping. Retry shortly.')
    if (!slot) {
      if (this.slots.size >= this.limit)
        fail(409, 'All live TV tuners are busy. Stop another channel and retry.')
      slot = {
        key,
        channel: identity.channel,
        viewers: new Set(),
        controller: new AbortController(),
      }
      this.slots.set(key, slot)
    }
    const s: LiveSession = { id: id(), identity, slot, last: Date.now(), check, implicit }
    this.sessions.set(s.id, s)
    slot.viewers.add(s.id)
    return s
  }
  use(token: string, identity: LiveIdentity) {
    const s =
      this.sessions.get(token) ?? fail(410, 'This live session has expired. Reload the channel.')
    if (Date.now() - s.last > 45000) {
      this.release(s.id)
      fail(410, 'This live session has expired. Reload the channel.')
    }
    if (
      Object.keys(identity).some(
        (k) => s.identity[k as keyof LiveIdentity] !== identity[k as keyof LiveIdentity],
      )
    )
      fail(403, 'This live session belongs to another viewer or source.')
    try {
      s.check()
    } catch (e) {
      this.release(s.id)
      throw e
    }
    s.last = Date.now()
    return s
  }
  release(token: string) {
    const s = this.sessions.get(token)
    if (!s) return
    this.sessions.delete(token)
    s.slot.viewers.delete(token)
    const slot = s.slot
    if (!slot.viewers.size && !slot.closing) {
      slot.controller.abort()
      if (!slot.transport) {
        this.slots.delete(slot.key)
        return
      }
      slot.closing = (async () => {
        try {
          await slot.transport?.close()
        } finally {
          this.slots.delete(slot.key)
          if (this.store.closed) this.cache?.close()
        }
      })()
      slot.closing.catch(() => {})
    }
  }
  async retry(identity: LiveIdentity) {
    const slot = this.slots.get(identity.source + ':' + identity.channel)
    if (!slot?.transport || (!slot.transport.error && slot.transport.status !== 'ended')) return
    for (const token of [...slot.viewers]) this.release(token)
    await slot.closing
  }
  transport(s: LiveSession, fetchSource: (signal: AbortSignal) => Promise<Response>) {
    if (!s.slot.transport) {
      this.cache ??= new LiveCache(this.store)
      s.slot.transport = new TransportOutput(this.cache, s.slot.controller, fetchSource)
    }
    return s.slot.transport
  }
  stats(): TvTuners {
    this.sweep()
    return {
      limit: this.limit,
      used: this.slots.size,
      viewers: this.sessions.size,
      cacheBytes: this.cache
        ? [...this.slots.values()].reduce((n, s) => n + (s.transport?.bytes ?? 0), 0)
        : 0,
      cacheLimit: this.cache?.maximum ?? this.store.options.iptvCacheBytes ?? 512 * 1048576,
      channels: [...this.slots.values()].map((s) => ({
        id: s.channel,
        name:
          this.store.one('SELECT name FROM tv_channels WHERE id=?', s.channel)?.name ??
          'Unavailable channel',
        viewers: s.viewers.size,
        mode: s.transport ? 'native' : 'provider',
        state: s.closing ? 'stopping' : (s.transport?.status ?? 'connected'),
      })),
    }
  }
}
const managers = new WeakMap<Store, LiveManager>()
export function liveManager(store: Store) {
  let m = managers.get(store)
  if (!m) {
    m = new LiveManager(store)
    managers.set(store, m)
  }
  return m
}
export const liveDto = (s: LiveSession): TvPlayback => ({
  id: s.id,
  channelId: s.identity.channel,
  streamUrl: `/api/tv/stream/${encodeURIComponent(s.identity.channel)}?profile=${encodeURIComponent(s.identity.profile)}&session=${s.id}`,
  leaseSeconds: 45,
})
export async function settleLiveStreams(store: Store) {
  const manager = managers.get(store)
  if (manager) await Promise.allSettled([...manager.slots.values()].map((s) => s.closing))
}
