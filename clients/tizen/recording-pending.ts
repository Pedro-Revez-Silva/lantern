/**
 * Samsung unconfirmed-write records for recording media management
 * (docs/recording-retention-samsung.md). Every effectful management request
 * is recorded here BEFORE it is sent, bound to the exact server origin,
 * account, profile, path and body. A lost, unreadable or crossed answer leaves
 * the record in place across navigation, profile switches and app reloads;
 * only that exact request's own status or an identical explicit retry may
 * settle it (or the administrator explicitly stops tracking it). Nothing is
 * ever resent automatically.
 *
 * Storage is the TV's established secure key manager (the same API as
 * credentials.ts) under a separate alias. Records hold only server ids,
 * revisions, digests and short labels — never credentials, titles of other
 * profiles or media facts. Two slots with a sequence number make each write
 * crash-safe: the newer slot is written before the older one is removed.
 * When the key manager is missing or unreadable, new writes are refused
 * before anything is sent; nothing pretends to survive a reload.
 */
import type { KeyManager } from './credentials.ts'

export const PENDING_LIMIT = 12
const SLOTS = ['lantern.tv.recording-pending.v1.a', 'lantern.tv.recording-pending.v1.b'] as const
const HEX32 = /^[a-f0-9]{32}$/
const PROFILE = /^[A-Za-z0-9_-]{1,64}$/
const PATH =
  /^manage\/recording-(?:lifecycle\/(?:policy-previews|hide-previews|recovery-previews)|retention\/(?:policy-previews|review-previews))\/[a-f0-9]{32}\/confirm$|^manage\/recording-retention\/proposals\/[a-f0-9]{32}\/dismiss$/
export type PendingKind =
  | 'lifecycle-policy'
  | 'lifecycle-hide'
  | 'lifecycle-recover'
  | 'retention-policy'
  | 'retention-hide'
  | 'retention-dismiss'
const KINDS: PendingKind[] = [
  'lifecycle-policy',
  'lifecycle-hide',
  'lifecycle-recover',
  'retention-policy',
  'retention-hide',
  'retention-dismiss',
]
export type PendingActor = { origin: string; account: string; profile: string }
export type PendingEntry = PendingActor & {
  /** Local record id. */
  id: string
  kind: PendingKind
  /** Exact API path and body as sent; a retry resends them byte for byte. */
  path: string
  body: string
  /** The review (or proposal, for a dismissal) the request names. */
  target: string
  /** Settings action ('enable'|'disable'|'configure'), or null for media decisions. */
  action: 'enable' | 'disable' | 'configure' | null
  /** Exact recording ids the request names (sorted); empty for settings. */
  items: string[]
  /** The recording page a reviewed hide/recovery belongs to, if any. */
  recording: string | null
  createdAt: number
}
type Stored = { version: 1; seq: number; entries: PendingEntry[] }

export class PendingRefused extends Error {}
export const PENDING_UNAVAILABLE =
  'This TV cannot store a record of this change, so it would not know the outcome after a lost reply or a restart. Nothing was sent. Use Lantern on the web for this change.'
export const PENDING_UNREADABLE =
  'This TV’s record of unconfirmed changes is unreadable, so it cannot tell whether an earlier change is still unconfirmed. Nothing was sent.'
export const PENDING_FULL =
  'Too many changes on this TV are still unconfirmed. Resolve or stop tracking some before sending another. Nothing was sent.'
export const PENDING_SAVE_FAILED =
  'This TV could not save a record of this change before sending it. Nothing was sent.'

const own = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key)
function validEntry(e: unknown): e is PendingEntry {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return false
  const v = e as Record<string, unknown>
  const keys = [
    'id',
    'origin',
    'account',
    'profile',
    'kind',
    'path',
    'body',
    'target',
    'action',
    'items',
    'recording',
    'createdAt',
  ]
  if (Object.keys(v).length !== keys.length || !keys.every((k) => own(v, k))) return false
  if (
    typeof v.id !== 'string' ||
    !HEX32.test(v.id) ||
    typeof v.origin !== 'string' ||
    !/^https?:\/\/[^/\s]{1,253}$/.test(v.origin) ||
    typeof v.account !== 'string' ||
    !PROFILE.test(v.account) ||
    typeof v.profile !== 'string' ||
    !PROFILE.test(v.profile) ||
    !KINDS.includes(v.kind as PendingKind) ||
    typeof v.path !== 'string' ||
    !PATH.test(v.path) ||
    typeof v.body !== 'string' ||
    v.body.length > 4096 ||
    typeof v.target !== 'string' ||
    !HEX32.test(v.target) ||
    !v.path.includes(`/${v.target}/`) ||
    !(
      v.action === null ||
      v.action === 'enable' ||
      v.action === 'disable' ||
      v.action === 'configure'
    ) ||
    !Array.isArray(v.items) ||
    v.items.length > 64 ||
    !v.items.every((i) => typeof i === 'string' && HEX32.test(i)) ||
    !(v.recording === null || (typeof v.recording === 'string' && HEX32.test(v.recording))) ||
    !Number.isSafeInteger(v.createdAt) ||
    (v.createdAt as number) <= 0
  )
    return false
  try {
    const body = JSON.parse(v.body)
    return !!body && typeof body === 'object' && !Array.isArray(body)
  } catch {
    return false
  }
}
function parse(raw: string): Stored | null {
  const value = JSON.parse(raw) as Stored
  if (
    !value ||
    typeof value !== 'object' ||
    Object.keys(value).length !== 3 ||
    value.version !== 1 ||
    !Number.isSafeInteger(value.seq) ||
    value.seq < 1 ||
    !Array.isArray(value.entries) ||
    value.entries.length > PENDING_LIMIT ||
    !value.entries.every(validEntry) ||
    new Set(value.entries.map((e) => e.id)).size !== value.entries.length
  )
    return null
  return value
}
export const newPendingId = () => {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}
const sameActor = (e: PendingActor, a: PendingActor) =>
  e.origin === a.origin && e.account === a.account && e.profile === a.profile

export class PendingStore {
  private api?: KeyManager
  private loaded = false
  private broken = false
  private seq = 0
  private slot: 0 | 1 | null = null
  private entries: PendingEntry[] = []
  private chain: Promise<unknown> = Promise.resolve()
  constructor(api?: KeyManager) {
    this.api = api
  }
  get available() {
    try {
      return (
        !!this.api &&
        ['getData', 'removeData', 'saveData'].every(
          (method) => typeof this.api![method as keyof KeyManager] === 'function',
        )
      )
    } catch {
      return false
    }
  }
  /** Reads both slots once; an unreadable newest record makes the store refuse writes. */
  private load() {
    if (this.loaded) return
    this.loaded = true
    if (!this.available) return
    let best: { seq: number; slot: 0 | 1; value: Stored } | null = null
    for (const slot of [0, 1] as const) {
      let raw: string
      try {
        raw = this.api!.getData({ name: SLOTS[slot] }, null)
      } catch (e) {
        if ((e as { name?: string }).name === 'NotFoundError') continue
        this.broken = true
        continue
      }
      let value: Stored | null = null
      try {
        value = parse(raw)
      } catch {
        value = null
      }
      if (!value) {
        this.broken = true
        continue
      }
      if (!best || value.seq > best.seq) best = { seq: value.seq, slot, value }
    }
    if (best) {
      this.seq = best.seq
      this.slot = best.slot
      this.entries = best.value.entries
    }
  }
  /** `ok`, or why nothing may be recorded (and therefore nothing may be sent). */
  state(): 'ok' | 'unavailable' | 'unreadable' {
    this.load()
    if (!this.available) return 'unavailable'
    return this.broken ? 'unreadable' : 'ok'
  }
  /** Only this exact actor's records are ever shown or retried. */
  list(actor: PendingActor) {
    this.load()
    return this.entries.filter((e) => sameActor(e, actor))
  }
  get(id: string) {
    this.load()
    return this.entries.find((e) => e.id === id) ?? null
  }
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = this.chain.then(work)
    this.chain = result.catch(() => {})
    return result
  }
  private async write(entries: PendingEntry[]) {
    const next = (this.slot === 0 ? 1 : 0) as 0 | 1
    const record: Stored = { version: 1, seq: this.seq + 1, entries }
    try {
      this.api!.removeData({ name: SLOTS[next] })
    } catch (e) {
      if ((e as { name?: string }).name !== 'NotFoundError') throw e
    }
    await new Promise<void>((resolve, reject) =>
      this.api!.saveData(SLOTS[next], JSON.stringify(record), null, resolve, reject),
    )
    // The new slot is durable; only now does the older one stop mattering.
    const old = this.slot
    this.seq = record.seq
    this.slot = next
    this.entries = entries
    if (old !== null)
      try {
        this.api!.removeData({ name: SLOTS[old] })
      } catch {
        /* The older slot has a lower sequence number and is ignored. */
      }
  }
  /** Records an exact request before it is sent; refuses (throws) instead of evicting. */
  add(entry: PendingEntry) {
    return this.serialize(async () => {
      const state = this.state()
      if (state === 'unavailable') throw new PendingRefused(PENDING_UNAVAILABLE)
      if (state === 'unreadable') throw new PendingRefused(PENDING_UNREADABLE)
      if (!validEntry(entry)) throw new PendingRefused(PENDING_SAVE_FAILED)
      if (this.entries.some((e) => e.id === entry.id)) return
      if (this.entries.length >= PENDING_LIMIT) throw new PendingRefused(PENDING_FULL)
      try {
        await this.write([...this.entries, entry])
      } catch {
        throw new PendingRefused(PENDING_SAVE_FAILED)
      }
    })
  }
  /**
   * Settles one record (a definite answer for exactly this request, or an
   * explicit stop-tracking choice). A failed write keeps the record: it stays
   * unknown, never silently settled.
   */
  settle(id: string) {
    return this.serialize(async () => {
      this.load()
      if (!this.entries.some((e) => e.id === id)) return true
      if (this.state() !== 'ok') return false
      try {
        await this.write(this.entries.filter((e) => e.id !== id))
        return true
      } catch {
        return false
      }
    })
  }
  /**
   * Discards unreadable portions after an acknowledgement. Every readable
   * record in the newest valid slot is saved first, including other actors'
   * records. Their exact retries must survive this recovery and any save fault.
   */
  discardUnreadable() {
    return this.serialize(async () => {
      if (this.state() !== 'unreadable') return false
      try {
        await this.write([...this.entries])
      } catch {
        return false
      }
      for (const name of SLOTS)
        if (name !== SLOTS[this.slot!])
          try {
            this.api!.removeData({ name })
          } catch (e) {
            if ((e as { name?: string }).name !== 'NotFoundError') return false
          }
      this.broken = false
      return true
    })
  }
}
