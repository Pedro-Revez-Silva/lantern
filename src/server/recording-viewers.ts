import { acquireMediaClaim, type MediaClaim } from './media-claims.ts'
import {
  ARCHIVE_MEDIA_SCOPE as RECORDING_ARCHIVE_SCOPE,
  recordingMediaScope as recordingViewerResource,
} from './archive-claims.ts'
import { fail, id, type Store } from './store.ts'
import type { Profile } from '../lib/types.ts'
import type { RecordingViewer } from '../lib/recording-viewers.ts'

export const RECORDING_VIEWER_TTL = 60000
export { RECORDING_ARCHIVE_SCOPE, recordingViewerResource }
const TOKEN = /^[a-f0-9]{32}$/
type Entry = {
  id: string
  recording: string
  profile: string
  account: string
  device: string
  expires: number
  claim: MediaClaim
  controller: AbortController
  reads: number
  closed: boolean
  releaseAllowed: boolean
  delivered: boolean
  finished: boolean
  detach: () => void
  settled: Promise<void>
  finish: () => void
}
type Registry = {
  entries: Map<string, Entry>
  legacy: Entry | null
  legacyOwners: Set<Entry>
  strict: boolean
}
export type RecordingRead = {
  signal: AbortSignal
  check: () => void
  delivered: () => void
  done: () => void
}
const registries = new WeakMap<Store, Registry>()

function registry(store: Store) {
  if (store.closed) fail(499, 'The server is stopping.')
  const prior = registries.get(store)
  if (prior) return prior
  const value: Registry = {
    entries: new Map(),
    legacy: null,
    legacyOwners: new Set(),
    strict: false,
  }
  const timer = setInterval(() => {
    for (const entry of value.entries.values()) {
      if (entry.expires <= Date.now() || entry.claim.signal.aborted) end(value, entry)
    }
  }, 500)
  timer.unref()
  store.disposers.add(() => {
    clearInterval(timer)
  })
  registries.set(store, value)
  return value
}

function settle(r: Registry, e: Entry) {
  if (!e.closed || e.reads || e.finished) return
  if (e.releaseAllowed) {
    e.finished = true
    e.detach()
    e.claim.release()
    r.entries.delete(e.id)
    r.legacyOwners.delete(e)
    if (r.legacy === e) r.legacy = null
    e.finish()
  }
}

function end(r: Registry, e: Entry) {
  if (!e.closed) {
    e.closed = true
    e.controller.abort()
  }
  settle(r, e)
}

function create(
  store: Store,
  r: Registry,
  p: Profile,
  device: string,
  recording: string,
  legacy: boolean,
) {
  const claim = acquireMediaClaim(store, 'playback', [
    legacy ? RECORDING_ARCHIVE_SCOPE : recordingViewerResource(recording),
  ])
  let resolve!: () => void
  const settled = new Promise<void>((done) => {
    resolve = done
  })
  const e: Entry = {
    id: id(),
    recording,
    profile: p.id,
    account: p.accountId,
    device,
    expires: legacy ? Infinity : Date.now() + RECORDING_VIEWER_TTL,
    claim,
    controller: new AbortController(),
    reads: 0,
    closed: false,
    releaseAllowed: !legacy,
    delivered: false,
    finished: false,
    detach() {},
    settled,
    finish: resolve,
  }
  const lost = () => end(r, e)
  // This callback is removed on verified closure; keep resolve separate from
  // the signal callback so closing an entry never recursively ends it.
  claim.signal.addEventListener('abort', lost, { once: true })
  e.detach = () => {
    claim.signal.removeEventListener('abort', lost)
  }
  if (legacy) r.legacyOwners.add(e)
  return e
}

function check(r: Registry, e: Entry) {
  if (e.closed || e.expires <= Date.now()) {
    end(r, e)
    fail(410, 'This recording viewer expired. Open the recording again.')
  }
  try {
    e.claim.check()
  } catch (error) {
    end(r, e)
    throw error
  }
}
function matches(e: Entry, p: Profile, device: string, recording: string) {
  return (
    e.profile === p.id &&
    e.account === p.accountId &&
    e.device === device &&
    e.recording === recording
  )
}
function viewer(r: Registry, p: Profile, device: string, recording: string, token: string) {
  const e = r.entries.get(token)
  if (!e || !matches(e, p, device, recording))
    fail(410, 'This recording viewer is unavailable. Open the recording again.')
  check(r, e!)
  return e!
}
function dto(e: Entry): RecordingViewer {
  return {
    protocol: 1,
    id: e.id,
    recordingId: e.recording,
    profileId: e.profile,
    expiresAt: e.expires,
    heartbeatSeconds: 15,
    masterUrl: `/api/recordings/${encodeURIComponent(e.recording)}/master.m3u8?${new URLSearchParams({ profile: e.profile, viewer: e.id })}`,
  }
}

/** Verify access before and after the cross-connection claim acquisition. */
export function openRecordingViewer(
  store: Store,
  fresh: () => Profile,
  device: string,
  recording: string,
  verify: () => void,
): RecordingViewer {
  verify()
  const p = fresh(),
    r = registry(store)
  for (const e of r.entries.values()) if (e.expires <= Date.now()) end(r, e)
  if (
    r.entries.size >= 256 ||
    [...r.entries.values()].filter((e) => e.device === device).length >= 8
  )
    fail(429, 'Close another recording player before opening this one.')
  const e = create(store, r, p, device, recording, false)
  try {
    verify()
    const now = fresh()
    if (now.id !== p.id || now.accountId !== p.accountId) fail(409, 'The active profile changed.')
    e.claim.check()
    r.entries.set(e.id, e)
    return dto(e)
  } catch (error) {
    end(r, e)
    throw error
  }
}

/** Clients renew even while paused; this writes no progress or viewing history. */
export function renewRecordingViewer(
  store: Store,
  fresh: () => Profile,
  device: string,
  recording: string,
  token: string,
  verify: () => void,
) {
  verify()
  const r = registry(store),
    e = viewer(r, fresh(), device, recording, token)
  e.claim.renew()
  verify()
  e.expires = Date.now() + RECORDING_VIEWER_TTL
  return dto(e)
}

/** A wrong/old token never closes another viewer; repeat closes are harmless. */
export async function closeRecordingViewer(
  store: Store,
  p: Profile,
  device: string,
  recording: string,
  token: string,
) {
  const r = registries.get(store),
    e = r?.entries.get(token)
  if (r && e && matches(e, p, device, recording)) {
    end(r, e)
    await e.settled
  }
  return { closed: true as const }
}

/**
 * A missing token keeps compatibility, but is unknown viewer lifetime, not an
 * idle recording. One conservative archive-wide fence covers all legacy reads.
 */
export function borrowRecordingViewer(
  store: Store,
  p: Profile,
  device: string,
  recording: string,
  token: string | null,
  verify: () => void,
  head = false,
): RecordingRead {
  verify()
  const r = registry(store)
  let e: Entry
  if (token !== null) {
    if (!TOKEN.test(token)) fail(400, 'Invalid recording viewer.')
    e = viewer(r, p, device, recording, token)
  } else {
    if (r.strict)
      fail(409, 'Update Lantern on this device before playing recordings during media maintenance.')
    if (head) e = create(store, r, p, device, recording, false)
    else {
      // A fresh authorized request may start new work after a lost owner. Its
      // predecessor stays protective and is drained separately at cutover.
      e = r.legacy && !r.legacy.closed ? r.legacy : create(store, r, p, device, recording, true)
      r.legacy = e
    }
    check(r, e)
  }
  e.reads++
  let done = false
  return {
    signal: e.controller.signal,
    check() {
      try {
        verify()
        check(r, e)
      } catch (error) {
        // The legacy fence represents unknown lifetimes across devices. One
        // reader losing access must not stop other authorized legacy viewers.
        if (token !== null || head) end(r, e)
        throw error
      }
    },
    delivered() {
      e.delivered = true
    },
    done() {
      if (done) return
      done = true
      e.reads--
      if (token === null && !e.reads && !e.delivered) {
        e.releaseAllowed = true
        end(r, e)
      } else if (head && token === null) end(r, e)
      else settle(r, e)
    },
  }
}

/**
 * Internal migration primitive for a future reviewed policy, never an HTTP
 * switch. Refuse subsequent legacy reads before draining and releasing known
 * local legacy work. Crashed/foreign claims still require reconciliation.
 */
export async function requireRecordingViewerLeases(store: Store) {
  const r = registry(store)
  r.strict = true
  const owners = [...r.legacyOwners]
  for (const e of owners) {
    e.releaseAllowed = true
    end(r, e)
  }
  await Promise.all(owners.map((e) => e.settled))
}

/** Per-pull access/lifetime checks and a held read ticket until EOF or cancel. */
export function recordingViewerBody(read: RecordingRead, value: Buffer | string, request: Request) {
  const bytes = typeof value === 'string' ? Buffer.from(value) : value
  const signal = AbortSignal.any([read.signal, request.signal])
  let offset = 0,
    closed = false
  let controller: ReadableStreamDefaultController<Uint8Array>
  const finish = () => {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', abort)
    read.done()
  }
  const abort = () => {
    if (closed) return
    controller.error(new Error('This recording viewer stopped. Open the recording again.'))
    finish()
  }
  return new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller = c
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
      },
      pull(c) {
        if (closed) return
        try {
          read.check()
          if (offset < bytes.length) {
            const end = Math.min(bytes.length, offset + 65536)
            read.delivered()
            c.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset + offset, end - offset))
            offset = end
          }
          if (offset === bytes.length) {
            c.close()
            finish()
          }
        } catch (error) {
          c.error(error)
          finish()
        }
      },
      cancel() {
        finish()
      },
    },
    { highWaterMark: 0 },
  )
}
