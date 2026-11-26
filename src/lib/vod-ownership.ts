import type { PlaybackSession } from './types'

// Browser-safe client side of VOD source-lifetime ownership, shared by the
// web player and the Samsung TV app (docs/playback-ownership.md). Nothing here
// records progress or viewing history; it only keeps an open player's
// server-side lifetime explicit, playing or paused.

/** How this client must treat a started session, from the server's offer. */
export type VodOwnershipMode = 'legacy' | 'tracked' | 'unsupported'
const OFFER = { protocol: 1, state: 'offered', heartbeatSeconds: 15 } as const
const TRACKED = { protocol: 1, state: 'tracked', heartbeatSeconds: 15 } as const
const exactly = (value: unknown, expected: Record<string, unknown>) =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === Object.keys(expected).length &&
  Object.entries(expected).every(([key, v]) => (value as Record<string, unknown>)[key] === v)

/**
 * Only an omitted field selects the older-server path. An explicit null, an
 * unknown protocol, a malformed or an already-tracked start offer is refused.
 */
export function vodOwnershipMode(session: unknown): VodOwnershipMode {
  if (!session || typeof session !== 'object') return 'unsupported'
  if (!Object.prototype.hasOwnProperty.call(session, 'mediaOwnership')) return 'legacy'
  return exactly((session as { mediaOwnership?: unknown }).mediaOwnership, OFFER)
    ? 'tracked'
    : 'unsupported'
}
export const VOD_OWNERSHIP_UNSUPPORTED =
  'This title needs a newer version of Lantern on this device. Update or reload Lantern, then try again.'
export const VOD_OWNERSHIP_LOST =
  'Playback stopped because Lantern could not confirm this player is still open. Retry to continue from the same position.'
export const VOD_OWNERSHIP_INVALID =
  'Playback stopped because the server sent an unexpected playback response. Retry to continue.'

export class VodOwnershipError extends Error {
  readonly status?: number
  constructor(message: string, status?: number) {
    super(message)
    this.status = status
  }
}
const TOKEN = /^[a-f0-9]{32}$/
/** API paths (relative to `/api/`). Ownership and heartbeat take no query and a strict `{}`. */
export const vodOwnershipPaths = {
  confirm: (session: string) => `playback/${session}/ownership`,
  heartbeat: (session: string) => `playback/${session}/heartbeat`,
  stop: (session: string) => `playback/${session}/stop`,
}
const resourceOf = (mode: PlaybackSession['mode']) =>
  mode === 'adaptive' ? 'master.m3u8' : mode === 'remux' ? 'remux.mp4' : 'original'

/**
 * The only media URLs a tracked session may open: same origin, this exact
 * session id, its mode's resource and the captured profile. Returns the
 * problem, or null when every URL is the one this client builds itself.
 */
export function vodSessionUrlProblem(session: PlaybackSession, profile: string): string | null {
  if (!TOKEN.test(session.id)) return VOD_OWNERSHIP_INVALID
  const query = `?profile=${encodeURIComponent(profile)}`,
    base = `/api/playback/${session.id}/`
  if (session.url !== `${base}${resourceOf(session.mode)}${query}`) return VOD_OWNERSHIP_INVALID
  for (const track of session.subtitles ?? [])
    if (track.url !== null && track.url !== `${base}subtitle/${track.index}.vtt${query}`)
      return VOD_OWNERSHIP_INVALID
  for (const sidecar of session.sidecars ?? [])
    if (
      !/^[a-zA-Z0-9_-]{1,64}$/.test(sidecar.id) ||
      sidecar.url !== `${base}sidecar/${sidecar.id}.vtt${query}`
    )
      return VOD_OWNERSHIP_INVALID
  return null
}
/** Canonical JSON with sorted keys, so property order never matters. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(',')}}`
  return JSON.stringify(value) ?? 'undefined'
}
const identity = (value: Record<string, unknown>) => {
  const { mediaOwnership: _ownership, expiresAt: _expiry, ...rest } = value
  return canonical(rest)
}

/**
 * Verifies an ownership or heartbeat answer: the same exact session (file,
 * version, range, mode, backend, audio, captions, start, levels, URLs and
 * capability state), now tracked, with a numeric server-clock expiry that is
 * never compared with this device's clock.
 */
export function checkOwnedSession(
  expected: PlaybackSession,
  value: unknown,
  profile: string,
): PlaybackSession {
  const v = value && typeof value === 'object' && !Array.isArray(value) ? value : null
  if (
    !v ||
    identity(v as Record<string, unknown>) !==
      identity(expected as unknown as Record<string, unknown>) ||
    !exactly((v as { mediaOwnership?: unknown }).mediaOwnership, TRACKED) ||
    typeof (v as { expiresAt?: unknown }).expiresAt !== 'number' ||
    !Number.isFinite((v as { expiresAt: number }).expiresAt) ||
    (v as { expiresAt: number }).expiresAt <= 0 ||
    vodSessionUrlProblem(v as PlaybackSession, profile)
  )
    throw new VodOwnershipError(VOD_OWNERSHIP_INVALID)
  return v as PlaybackSession
}

/** Sends one strict `{}` POST for the captured profile; no query, retry or profile swap. */
export type VodOwnershipSend = (path: string) => Promise<unknown>

/**
 * The ownership of one playback attempt. `confirm` at most once, before any
 * media opens; `close` is idempotent and stops renewal (the caller sends the
 * playback stop after its local teardown). A confirmation answered after
 * `close` resolves null and is never opened. Heartbeats renew every 15 s
 * whether the picture plays or is paused, never overlap, and stop at the
 * first refused, malformed or lost answer with one report.
 */
export class VodOwnershipLease {
  session: PlaybackSession
  private state: 'new' | 'confirming' | 'tracked' | 'closed' = 'new'
  private timer: ReturnType<typeof setInterval> | null = null
  private renewing = false
  readonly profile: string
  private readonly send: VodOwnershipSend
  constructor(offered: PlaybackSession, profile: string, send: VodOwnershipSend) {
    this.session = offered
    this.profile = profile
    this.send = send
  }
  get closed() {
    return this.state === 'closed'
  }
  async confirm(): Promise<PlaybackSession | null> {
    if (this.state !== 'new') throw new Error('Playback ownership is confirmed once per attempt.')
    if (
      vodOwnershipMode(this.session) !== 'tracked' ||
      vodSessionUrlProblem(this.session, this.profile)
    ) {
      this.state = 'closed'
      throw new VodOwnershipError(VOD_OWNERSHIP_INVALID)
    }
    this.state = 'confirming'
    let value: unknown
    try {
      value = await this.send(vodOwnershipPaths.confirm(this.session.id))
    } catch (error) {
      if (this.closed) return null
      this.state = 'closed'
      throw new VodOwnershipError(
        (error as Error)?.message || VOD_OWNERSHIP_LOST,
        (error as { status?: number }).status,
      )
    }
    if (this.closed) return null
    try {
      this.session = checkOwnedSession(this.session, value, this.profile)
    } catch (error) {
      this.state = 'closed'
      throw error
    }
    this.state = 'tracked'
    return this.session
  }
  /** Start renewing. `failed` runs at most once, never after `close`. */
  heartbeats(failed: (error: VodOwnershipError) => void) {
    if (this.state !== 'tracked' || this.timer) return
    const expected = this.session
    this.timer = setInterval(() => {
      if (this.renewing || this.closed) return
      this.renewing = true
      void this.send(vodOwnershipPaths.heartbeat(expected.id))
        .then((value) => {
          if (this.closed) return
          this.session = checkOwnedSession(expected, value, this.profile)
        })
        .catch((error) => {
          if (this.closed || !this.timer) return
          this.stopTimer()
          failed(
            error instanceof VodOwnershipError
              ? error
              : new VodOwnershipError(
                  (error as Error)?.message || VOD_OWNERSHIP_LOST,
                  (error as { status?: number }).status,
                ),
          )
        })
        .finally(() => {
          this.renewing = false
        })
    }, expected.mediaOwnership!.heartbeatSeconds * 1000)
  }
  close() {
    this.stopTimer()
    this.state = 'closed'
  }
  private stopTimer() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}
