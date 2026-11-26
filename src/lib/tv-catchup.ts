/**
 * Client contract for provider catch-up protocol 1 (docs/provider-catchup.md),
 * shared by the web and Samsung apps. Pure: no I/O.
 */
import type { TvCatchupLease, TvCatchupPage, TvCatchupProgramme } from './types'

export const CATCHUP_PROTOCOL = 1
export const CATCHUP_HEARTBEAT_MS = 15000
export const CATCHUP_UNVERIFIED =
  'Lantern cannot verify that the provider’s archive matches this programme. Times are as the provider declares them.'
export const CATCHUP_INVALID_LEASE =
  'Lantern sent a catch-up session this app cannot verify, so nothing was played.'
export const CATCHUP_LOST =
  'This catch-up programme stopped because its session ended or is no longer allowed. Nothing more was played.'
export const CATCHUP_UPDATE =
  'This server offers catch-up in a version this app does not support. Update Lantern.'

const LEASE_KEYS = [
  'alignment',
  'channelId',
  'duration',
  'end',
  'heartbeatSeconds',
  'id',
  'leaseSeconds',
  'profileId',
  'programmeId',
  'protocol',
  'qualityCap',
  'start',
  'streamUrl',
].join()

/**
 * Exact echo check before any media is attached: protocol, identity, airing
 * times, the lease URL the app builds itself and fixed timing. Returns the
 * problem, or null when the reply is exactly what was asked for.
 */
export function catchupLeaseProblem(
  reply: unknown,
  expected: {
    channelId: string
    programme: Pick<TvCatchupProgramme, 'id' | 'start' | 'end'>
    profileId: string
    qualityCap?: number | null
  },
): string | null {
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return CATCHUP_INVALID_LEASE
  const lease = reply as Record<string, unknown>
  if (Object.keys(lease).sort().join() !== LEASE_KEYS) return CATCHUP_INVALID_LEASE
  if (lease.protocol !== CATCHUP_PROTOCOL) return CATCHUP_UPDATE
  const id = lease.id
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) return CATCHUP_INVALID_LEASE
  if (
    lease.channelId !== expected.channelId ||
    lease.programmeId !== expected.programme.id ||
    lease.profileId !== expected.profileId ||
    lease.start !== expected.programme.start ||
    lease.end !== expected.programme.end ||
    lease.leaseSeconds !== 45 ||
    lease.heartbeatSeconds !== 15 ||
    (lease.alignment !== 'verified' && lease.alignment !== 'provider') ||
    lease.qualityCap !== (expected.qualityCap ?? null) ||
    typeof lease.duration !== 'number' ||
    !Number.isFinite(lease.duration) ||
    lease.duration <= 0 ||
    lease.streamUrl !==
      `/api/tv/catchup/stream/${id}?profile=${encodeURIComponent(expected.profileId)}`
  )
    return CATCHUP_INVALID_LEASE
  return null
}
/** A renewal must echo the identical lease. */
export const sameLease = (a: TvCatchupLease, b: unknown) =>
  !!b && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b)
/** Is a catch-up list reply a protocol this client understands? */
export function catchupPageProblem(page: unknown, channelId: string): string | null {
  if (!page || typeof page !== 'object') return CATCHUP_UPDATE
  const p = page as TvCatchupPage
  if (p.protocol !== CATCHUP_PROTOCOL || p.status?.protocol !== CATCHUP_PROTOCOL)
    return CATCHUP_UPDATE
  if (p.channelId !== channelId || !Array.isArray(p.programmes)) return CATCHUP_UPDATE
  return null
}
export const catchupTime = (value: string) =>
  new Date(value).toLocaleString(undefined, {
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })
export const clockLabel = (seconds: number) => {
  const s = Math.max(0, Math.floor(seconds)),
    h = Math.floor(s / 3600),
    m = Math.floor((s % 3600) / 60),
    r = s % 60
  return h
    ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
    : `${m}:${String(r).padStart(2, '0')}`
}

/** One credentialed request for the captured profile (POST bodies are `{}`). */
export type CatchupSend = (
  path: string,
  method: 'POST' | 'DELETE',
  body?: unknown,
) => Promise<unknown>
export class CatchupError extends Error {
  readonly status?: number
  readonly code?: string
  constructor(message: string, status?: number, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}
/**
 * One catch-up attempt's lease lifetime for a client: opens once, verifies
 * the exact echo before anything is attached, renews every 15 s (playing or
 * paused) one request at a time, reports the first loss once and closes the
 * original lease exactly once. A grant that arrives after close() — Back, a
 * profile switch or hiding — is closed immediately and never returned.
 */
export class CatchupAttempt {
  lease: TvCatchupLease | null = null
  private state: 'new' | 'opening' | 'open' | 'closed' = 'new'
  private timer: ReturnType<typeof setInterval> | null = null
  private renewing = false
  private closes: Promise<void>[] = []
  readonly request: {
    channelId: string
    programme: Pick<TvCatchupProgramme, 'id' | 'start' | 'end'>
    profileId: string
  }
  private readonly send: CatchupSend
  constructor(request: CatchupAttempt['request'], send: CatchupSend) {
    this.request = request
    this.send = send
  }
  get closed() {
    return this.state === 'closed'
  }
  /** All closes sent so far have settled (bounded by the caller). */
  get settled() {
    return Promise.allSettled(this.closes).then(() => {})
  }
  async open(): Promise<TvCatchupLease | null> {
    if (this.state !== 'new') throw new Error('A catch-up attempt opens once.')
    this.state = 'opening'
    let reply: unknown
    try {
      reply = await this.send('tv/catchup/playback', 'POST', {
        channelId: this.request.channelId,
        programmeId: this.request.programme.id,
      })
    } catch (error) {
      if (this.closed) return null
      this.state = 'closed'
      const e = error as { message?: string; status?: number; code?: string }
      throw new CatchupError(e.message || CATCHUP_LOST, e.status, e.code)
    }
    const id = (reply as { id?: unknown } | null)?.id
    const issued = typeof id === 'string' && /^[a-f0-9]{32}$/.test(id) ? id : null
    const problem = catchupLeaseProblem(reply, this.request)
    if (problem || this.closed) {
      const late = this.closed
      this.state = 'closed'
      if (issued) this.closeId(issued)
      if (late) return null
      throw new CatchupError(problem!)
    }
    this.state = 'open'
    this.lease = reply as TvCatchupLease
    return this.lease
  }
  /** Renew until close(); `lost` runs at most once and never after close(). */
  heartbeats(lost: (error: CatchupError) => void) {
    const lease = this.lease
    if (this.state !== 'open' || !lease || this.timer) return
    this.timer = setInterval(() => {
      if (this.renewing || this.closed) return
      this.renewing = true
      void this.send(`tv/catchup/session/${lease.id}`, 'POST', {})
        .then((renewed) => {
          if (!this.closed && !sameLease(lease, renewed)) throw new CatchupError(CATCHUP_LOST)
        })
        .catch((error) => {
          if (this.closed || !this.timer) return
          this.stopTimer()
          const e = error as { message?: string; status?: number; code?: string }
          lost(
            error instanceof CatchupError
              ? error
              : new CatchupError(e.message || CATCHUP_LOST, e.status, e.code),
          )
        })
        .finally(() => {
          this.renewing = false
        })
    }, CATCHUP_HEARTBEAT_MS)
  }
  private stopTimer() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
  private closeId(id: string) {
    this.closes.push(
      this.send(`tv/catchup/session/${id}`, 'DELETE').then(
        () => {},
        () => {},
      ),
    )
  }
  /** Idempotent: the original lease is closed once, after the caller tore its player down. */
  close() {
    const was = this.state
    this.state = 'closed'
    this.stopTimer()
    if (was === 'open' && this.lease) this.closeId(this.lease.id)
    return this.settled
  }
}
