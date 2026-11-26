// Samsung's documented AVPlay state machine. Keep the native boundary injectable
// so lifecycle, cancellation and credential handling can be tested without a TV.
export type Track = { type: string; index: number; extra_info: string }
export type AvPlay = {
  open(url: string): void
  close(): void
  stop(): void
  play(): void
  pause(): void
  getState(): string
  getDuration(): number
  getCurrentTime(): number
  setDisplayRect(x: number, y: number, width: number, height: number): void
  setDisplayMethod(method: string): void
  setStreamingProperty(name: string, value: string): void
  setListener(listener: {
    oncurrentplaytime?: (milliseconds: number) => void
    onstreamcompleted?: () => void
    onbufferingstart?: () => void
    onbufferingcomplete?: () => void
    onerror?: (error: string) => void
    onerrormsg?: (error: string, message: string) => void
    onsubtitlechange?: (duration: number, text: string) => void
  }): void
  prepareAsync(success: () => void, failure: (error: unknown) => void): void
  seekTo(milliseconds: number, success?: () => void, failure?: (error: unknown) => void): void
  setSilentSubtitle(silent: boolean): void
  getTotalTrackInfo(): Track[]
  getCurrentStreamInfo(): Track[]
  setSelectTrack(type: string, index: number): void
}
export function serverOrigin(value: string) {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('Use a valid Lantern server origin.')
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  )
    throw new Error(
      'Use the Lantern server origin, such as https://lantern.example, without credentials or a path.',
    )
  return url.origin
}
export class SamsungPlayer {
  private mediaTimeOffset = 0
  private generation = 0
  private cancel: (() => void) | null = null
  private errorTimer: ReturnType<typeof setTimeout> | null = null
  private api: AvPlay
  private origin: string
  private setScreenSaver: (enabled: boolean) => void
  constructor(api: AvPlay, origin: string, setScreenSaver: (enabled: boolean) => void = () => {}) {
    this.api = api
    this.origin = origin
    this.setScreenSaver = setScreenSaver
  }
  private screenSaver(enabled: boolean) {
    try {
      this.setScreenSaver(enabled)
    } catch {
      /* Firmware support is checked on the device. */
    }
  }
  async open(options: {
    url: string
    token: string
    position: number
    mediaTimeOffset?: number
    live?: boolean
    width?: number
    height?: number
    onTime: (seconds: number) => void
    onEnded: () => void
    /** `code` is AVPlay's own error event type when it reported a string. */
    onError: (message: string, code?: string, detail?: string) => void
    onBuffer: (waiting: boolean) => void
    onSubtitle: (text: string, duration: number) => void
  }) {
    const url = new URL(options.url, this.origin)
    if (
      url.origin !== serverOrigin(this.origin) ||
      !url.pathname.startsWith('/api/') ||
      !/^[a-f0-9]{64}$/.test(options.token)
    )
      throw new Error('The TV can only play authenticated media from its paired Lantern server.')
    this.close()
    const mediaTimeOffset = options.mediaTimeOffset ?? 0
    if (!Number.isFinite(mediaTimeOffset) || mediaTimeOffset < 0 || mediaTimeOffset > 0.1)
      throw new Error('The server supplied an invalid playback clock.')
    this.mediaTimeOffset = mediaTimeOffset
    const generation = this.generation
    const current = () => this.generation === generation
    let reportedError = false
    const reportError = (error: string, detail?: string) => {
      if (!current() || reportedError) return
      reportedError = true
      if (this.errorTimer) clearTimeout(this.errorTimer)
      this.errorTimer = null
      options.onError(
        'The TV could not play this stream. Retry Auto or a lower quality.',
        typeof error === 'string' && /^PLAYER_ERROR_[A-Z_]{1,40}$/.test(error) ? error : undefined,
        typeof detail === 'string' && detail.length <= 4096 ? detail : undefined,
      )
    }
    try {
      this.api.open(url.href)
      // This is the TV's own newly paired device credential, never a password or
      // a cookie read from the user's browser. Do not put it into URLs or logs.
      this.api.setStreamingProperty('COOKIE', `lantern_device=${options.token}`)
      if (url.pathname.endsWith('.m3u8') || /\/tv\/.*\.m3u8/.test(url.pathname))
        this.api.setStreamingProperty('ADAPTIVE_INFO', 'STARTBITRATE=LOWEST')
      this.api.setDisplayRect(0, 0, options.width ?? 1920, options.height ?? 1080)
      this.api.setDisplayMethod('PLAYER_DISPLAY_MODE_LETTER_BOX')
      this.api.setListener({
        oncurrentplaytime: (ms) => {
          if (current()) options.onTime(Math.max(0, ms / 1000 - mediaTimeOffset))
        },
        onstreamcompleted: () => {
          if (current()) options.onEnded()
        },
        onbufferingstart: () => {
          if (current()) options.onBuffer(true)
        },
        onbufferingcomplete: () => {
          if (current()) options.onBuffer(false)
        },
        onerror: (error) => {
          if (!current() || reportedError || this.errorTimer) return
          // Firmware may send the generic event before its detailed callback.
          // A missing/late detail remains an ordinary failure, never evidence.
          if (error === 'PLAYER_ERROR_NOT_SUPPORTED_FORMAT')
            this.errorTimer = setTimeout(() => reportError(error), 100)
          else reportError(error)
        },
        onerrormsg: (error, detail) => reportError(error, detail),
        onsubtitlechange: (duration, text) => {
          if (current()) options.onSubtitle(text, duration)
        },
      })
      if (!options.live && options.position + mediaTimeOffset > 0)
        this.api.seekTo(Math.round((options.position + mediaTimeOffset) * 1000))
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error('The TV could not prepare this stream within 60 seconds.')),
          60000,
        )
        const finish = (error?: Error) => {
          clearTimeout(timeout)
          if (current()) this.cancel = null
          error ? reject(error) : resolve()
        }
        this.cancel = () => finish(new Error('Playback preparation was cancelled.'))
        this.api.prepareAsync(
          () => {
            if (!current()) return
            try {
              this.api.setSilentSubtitle(true)
              this.api.play()
              this.screenSaver(false)
              finish()
            } catch {
              finish(new Error('The TV could not start this stream.'))
            }
          },
          () => finish(new Error('The TV could not prepare this stream.')),
        )
      })
    } catch (e) {
      if (current()) this.close()
      throw e
    }
  }
  get position() {
    return Math.max(0, this.api.getCurrentTime() / 1000 - this.mediaTimeOffset)
  }
  get duration() {
    return Math.max(0, this.api.getDuration() / 1000 - this.mediaTimeOffset)
  }
  get tracks() {
    try {
      return this.api.getTotalTrackInfo()
    } catch {
      return []
    }
  }
  get currentTracks() {
    try {
      return this.api.getCurrentStreamInfo()
    } catch {
      return []
    }
  }
  pause() {
    if (this.api.getState() === 'PLAYING') {
      this.api.pause()
      this.screenSaver(true)
    }
  }
  play() {
    if (this.api.getState() === 'PAUSED') {
      this.api.play()
      this.screenSaver(false)
    }
  }
  toggle() {
    this.api.getState() === 'PLAYING' ? this.pause() : this.play()
  }
  seek(seconds: number) {
    if (!['PLAYING', 'PAUSED'].includes(this.api.getState())) return
    const duration = this.duration
    if (duration > 0)
      this.api.seekTo(
        Math.round((Math.max(0, Math.min(duration - 0.1, seconds)) + this.mediaTimeOffset) * 1000),
      )
  }
  selectTrack(type: 'AUDIO' | 'TEXT', index: number) {
    const state = this.api.getState()
    if (type === 'AUDIO' && state === 'PAUSED')
      throw new Error('Resume playback before changing audio.')
    if (state !== 'PLAYING' && !(type === 'TEXT' && state === 'PAUSED'))
      throw new Error('Start playback before choosing a track.')
    if (!this.tracks.some((t) => t.type === type && t.index === index))
      throw new Error('This track is no longer available.')
    this.api.setSelectTrack(type, index)
    if (type === 'TEXT') this.api.setSilentSubtitle(false)
  }
  hideNativeSubtitles() {
    this.api.setSilentSubtitle(true)
  }
  close() {
    this.generation++
    if (this.errorTimer) clearTimeout(this.errorTimer)
    this.errorTimer = null
    this.mediaTimeOffset = 0
    this.cancel?.()
    this.cancel = null
    try {
      if (['READY', 'PLAYING', 'PAUSED'].includes(this.api.getState())) this.api.stop()
    } catch {}
    try {
      this.api.close()
    } catch {}
    this.screenSaver(true)
  }
}
export type Cue = { start: number; end: number; text: string }
export function parseVtt(text: string): Cue[] {
  const seconds = (time: string) => time.split(':').reduce((n, part) => n * 60 + Number(part), 0)
  return text
    .replace(/\r/g, '')
    .split(/\n\n+/)
    .flatMap((block) => {
      const lines = block.split('\n'),
        index = lines.findIndex((line) => line.includes(' --> '))
      if (index < 0 || /^(NOTE|STYLE|REGION)(?:\s|$)/.test(lines[0])) return []
      const match =
        /^(\d{2}:\d{2}(?::\d{2})?\.\d{3}) --> (\d{2}:\d{2}(?::\d{2})?\.\d{3})(?:\s|$)/.exec(
          lines[index],
        )
      if (!match) return []
      const start = seconds(match[1]),
        end = seconds(match[2])
      return end > start
        ? [
            {
              start,
              end,
              text: lines
                .slice(index + 1)
                .join('\n')
                .replace(/<[^>]*>/g, ''),
            },
          ]
        : []
    })
}
