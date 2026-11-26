/** A viewer lifetime, not proof that any part of a recording was watched. */
export type RecordingViewer = {
  protocol: 1
  id: string
  recordingId: string
  profileId: string
  expiresAt: number
  heartbeatSeconds: 15
  masterUrl: string
}

// Browser-safe client side of the recording viewer protocol, shared by the
// web player and the Samsung TV app. See docs/recording-viewers.md. Nothing
// here records progress or viewing history; it only keeps a player's
// server-side lifetime explicit so a future cleanup policy can see it.

/** How this client must open a recording, from the server's advertisement. */
export type RecordingViewerMode = 'legacy' | 'tracked' | 'unsupported'
/** An older server omits the field; an unknown advertised protocol never falls back. */
export function recordingViewerMode(recording: { viewerProtocol?: unknown }): RecordingViewerMode {
  const value = recording.viewerProtocol
  if (value === undefined) return 'legacy'
  return value === 1 ? 'tracked' : 'unsupported'
}
export const RECORDING_VIEWER_UNSUPPORTED =
  'This recording needs a newer version of Lantern on this device. Update or reload Lantern, then try again.'
export const RECORDING_VIEWER_LOST =
  'Playback stopped because Lantern could not confirm this player is still open. Retry to continue from the same position.'
export const RECORDING_VIEWER_INVALID =
  'Playback stopped because the server sent an unexpected recording player response. Retry to continue.'

export class RecordingViewerError extends Error {
  /** HTTP status of a refusal, when the server refused. */
  readonly status?: number
  constructor(message: string, status?: number) {
    super(message)
    this.status = status
  }
}
const TOKEN = /^[a-f0-9]{32}$/
const base = (recording: string) => `recordings/${encodeURIComponent(recording)}/viewer`
/** API paths (relative to `/api/`) for one recording viewer. These routes take no query. */
export const recordingViewerPaths = {
  open: (recording: string) => base(recording),
  heartbeat: (recording: string, viewer: string) => `${base(recording)}/${viewer}/heartbeat`,
  close: (recording: string, viewer: string) => `${base(recording)}/${viewer}`,
}
/** The compatible untracked master for a server that does not advertise a protocol. */
export const legacyRecordingMaster = (recording: string, profile: string) =>
  `/api/recordings/${recording}/master.m3u8?profile=${profile}`
/** The only master URL a client opens for a viewer: same origin, exact recording, profile and viewer. */
export const trustedRecordingMaster = (recording: string, profile: string, viewer: string) =>
  `/api/recordings/${encodeURIComponent(recording)}/master.m3u8?${new URLSearchParams({ profile, viewer })}`

/**
 * Verify a start/heartbeat receipt against the exact recording and profile
 * this playback asked for (and, for a heartbeat, the same viewer). Returns a
 * copy whose `masterUrl` the client built itself; a returned URL that differs
 * in any way is refused rather than followed.
 */
export function checkRecordingViewer(
  value: unknown,
  recording: string,
  profile: string,
  viewer?: string,
): RecordingViewer {
  const v = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const id = typeof v.id === 'string' && TOKEN.test(v.id) ? v.id : null
  if (
    v.protocol !== 1 ||
    !id ||
    (viewer !== undefined && id !== viewer) ||
    v.recordingId !== recording ||
    v.profileId !== profile ||
    typeof v.expiresAt !== 'number' ||
    !Number.isFinite(v.expiresAt) ||
    v.expiresAt <= 0 ||
    v.heartbeatSeconds !== 15 ||
    v.masterUrl !== trustedRecordingMaster(recording, profile, id)
  )
    throw new RecordingViewerError(RECORDING_VIEWER_INVALID)
  return {
    protocol: 1,
    id,
    recordingId: recording,
    profileId: profile,
    expiresAt: v.expiresAt,
    heartbeatSeconds: 15,
    masterUrl: trustedRecordingMaster(recording, profile, id),
  }
}

/**
 * Sends one JSON `{}` request for the captured profile. Implementations must
 * not add query parameters, retry, or swap the profile.
 */
export type RecordingViewerSend = (path: string, method: 'POST' | 'DELETE') => Promise<unknown>

/**
 * One viewer grant for one playback attempt. `open` at most once; `close` is
 * idempotent and is the only way to end it. A grant that arrives after
 * `close` is closed instead of returned. Heartbeats renew every 15 s whether
 * the picture plays or is paused; one failure stops renewal and reports once
 * (no automatic write retry). `expiresAt` is the server's clock and is never
 * compared with this device's clock.
 */
export class RecordingViewerLease {
  viewer: RecordingViewer | null = null
  private state: 'new' | 'opening' | 'open' | 'closed' = 'new'
  private timer: ReturnType<typeof setInterval> | null = null
  private renewing = false
  private closing: Promise<void> | null = null
  private sent: Promise<void>[] = []
  readonly recording: string
  readonly profile: string
  private readonly send: RecordingViewerSend
  constructor(recording: string, profile: string, send: RecordingViewerSend) {
    this.recording = recording
    this.profile = profile
    this.send = send
  }
  get closed() {
    return this.state === 'closed'
  }
  /** Resolves null when this lease was closed while the start was in flight. */
  async open(): Promise<RecordingViewer | null> {
    if (this.state !== 'new') throw new Error('A recording viewer lease opens once.')
    this.state = 'opening'
    let value: unknown
    try {
      value = await this.send(recordingViewerPaths.open(this.recording), 'POST')
    } catch (error) {
      if (this.closed) return null
      this.state = 'closed'
      const status = (error as { status?: number }).status
      throw new RecordingViewerError((error as Error).message || RECORDING_VIEWER_LOST, status)
    }
    // Any well-formed token the server issued for this exact path belongs to
    // this attempt; close it when the attempt is gone or the receipt is wrong.
    const token = (value as { id?: unknown } | null)?.id
    const issued = typeof token === 'string' && TOKEN.test(token) ? token : null
    let receipt: RecordingViewer
    try {
      receipt = checkRecordingViewer(value, this.recording, this.profile)
    } catch (error) {
      const wasClosed = this.closed
      this.state = 'closed'
      if (issued) this.closeToken(issued)
      if (wasClosed) return null
      throw error
    }
    if (this.closed) {
      this.closeToken(receipt.id)
      return null
    }
    this.state = 'open'
    this.viewer = receipt
    return receipt
  }
  /** Start renewing. `failed` runs at most once, never after `close`. */
  heartbeats(failed: (error: RecordingViewerError) => void) {
    const viewer = this.viewer
    if (this.state !== 'open' || !viewer || this.timer) return
    this.timer = setInterval(() => {
      if (this.renewing || this.closed) return
      this.renewing = true
      void this.send(recordingViewerPaths.heartbeat(this.recording, viewer.id), 'POST')
        .then((value) => {
          if (this.closed) return
          this.viewer = checkRecordingViewer(value, this.recording, this.profile, viewer.id)
        })
        .catch((error) => {
          if (this.closed || !this.timer) return
          this.stopTimer()
          failed(
            error instanceof RecordingViewerError
              ? error
              : new RecordingViewerError(
                  (error as Error)?.message || RECORDING_VIEWER_LOST,
                  (error as { status?: number }).status,
                ),
          )
        })
        .finally(() => {
          this.renewing = false
        })
    }, viewer.heartbeatSeconds * 1000)
  }
  /**
   * Stop renewing without closing: the viewer stays protected (until its
   * server expiry) while the attempt's captured final progress saves drain.
   * A renewal failure after this is not reported; `close` still ends it.
   */
  stopRenewal() {
    this.stopTimer()
  }
  /**
   * Stop renewing and close the grant with the original profile. Call after
   * local playback teardown. Never awaited by navigation; the returned promise
   * settles when the single best-effort request does. Refusals are ignored:
   * the server's expiry is the fallback.
   */
  close(): Promise<void> {
    this.stopTimer()
    if (this.closing) return this.closing
    const viewer = this.viewer
    this.state = 'closed'
    this.closing = viewer ? this.closeToken(viewer.id) : Promise.resolve()
    return this.closing
  }
  /** Settles once every close sent by this lease (including a late grant's) has been answered. */
  get settled(): Promise<void> {
    return Promise.all(this.sent).then(() => {})
  }
  private closeToken(token: string) {
    const sent = this.send(recordingViewerPaths.close(this.recording, token), 'DELETE').then(
      () => {},
      () => {},
    )
    this.sent.push(sent)
    return sent
  }
  private stopTimer() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}
