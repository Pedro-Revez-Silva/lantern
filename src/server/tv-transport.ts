import { spawn, type ChildProcess } from 'node:child_process'
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  lstatSync,
  realpathSync,
  rmSync,
  unlinkSync,
  existsSync,
  constants,
} from 'node:fs'
import { readFile, open, writeFile as writeFileAsync, rename, stat } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { once } from 'node:events'
import { Store, id, fail, HttpError, type Row } from './store.ts'
import { inside, mediaRoots } from './media-paths.ts'
import {
  copyPlan,
  copyMaster,
  copyAssumedBitrate,
  copyLimits,
  mediaSegments,
  ModeChanged,
  type CopyPlan,
  type LiveVideoMode,
} from './tv-remux.ts'
import { TimeshiftIndex, timeshiftLimits } from './tv-timeshift.ts'
import { ProgrammeFilter, ProgrammeStreamError, programmeMessages } from './tv-program-filter.ts'
import { unselectedProgrammeMessage } from '../lib/tv-program-selection.ts'
import { CacheLease } from './cache-lease.ts'

const marker = 'lantern-live-cache-v1\n'
const outputName = /^(?:master\.m3u8|stream\d+\.m3u8|seg\d+-\d+\.ts)(?:\.tmp)?$/
const clean = (dir: string) => {
  for (const name of readdirSync(dir)) {
    const file = join(dir, name),
      info = lstatSync(file)
    if (!info.isFile() || info.isSymbolicLink() || (name !== '.owner' && !outputName.test(name)))
      fail(503, 'The live cache contains unrecognised data. Choose another cache directory.')
  }
  if (readFileSync(join(dir, '.owner'), 'utf8') !== marker)
    fail(503, 'Live cache ownership could not be verified.')
  rmSync(dir, { recursive: true })
}
export class LiveCache {
  readonly root: string
  readonly maximum: number
  private lease: CacheLease | null = null
  private closed = false
  private reservations = new Map<string, number>()
  /** Last measured allocated bytes per reservation directory. */
  private measurements = new Map<string, number>()
  private store: Store
  constructor(store: Store) {
    this.store = store
    this.root = resolve(store.options.iptvCacheRoot || '.data/iptv-cache')
    this.maximum =
      Number.isFinite(store.options.iptvCacheBytes) && store.options.iptvCacheBytes! > 0
        ? Math.max(8 * 1048576, store.options.iptvCacheBytes!)
        : 512 * 1048576
    mkdirSync(this.root, { recursive: true, mode: 0o700 })
    this.safe()
    const files = readdirSync(this.root)
    if (!files.includes('.owner')) {
      if (files.length) fail(503, 'Choose an empty live cache directory.')
      try {
        writeFileSync(join(this.root, '.owner'), marker, { flag: 'wx', mode: 0o600 })
      } catch (error) {
        // A competing first opener may have written the same marker. Verify
        // it below, then let the exclusive lease decide admission.
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    const owner = lstatSync(join(this.root, '.owner'))
    if (
      !owner.isFile() ||
      owner.isSymbolicLink() ||
      owner.nlink !== 1 ||
      owner.size > 128 ||
      readFileSync(join(this.root, '.owner'), 'utf8') !== marker
    )
      fail(503, 'Live cache ownership could not be verified.')
    this.lease = new CacheLease(join(this.root, '.lock'))
    try {
      for (const name of readdirSync(this.root)) {
        if (name === '.owner' || name === '.lock') continue
        const dir = join(this.root, name),
          info = lstatSync(dir)
        if (!/^[a-f0-9]{32}$/.test(name) || !info.isDirectory() || info.isSymbolicLink())
          fail(503, 'The live cache contains unrecognised data.')
        clean(dir)
      }
    } catch (e) {
      this.close()
      throw e
    }
  }
  safe() {
    this.lease?.assertHeld()
    const actual = realpathSync(this.root)
    if (lstatSync(this.root).isSymbolicLink())
      fail(503, 'Use a physical live cache directory, not a symlink.')
    for (const root of [
      ...mediaRoots(this.store),
      ...(this.store.options.recordingsRoot ? [this.store.options.recordingsRoot] : []),
      resolve(this.store.options.playbackCacheRoot || '.data/playback-cache'),
    ]) {
      const physical = existsSync(root) ? realpathSync(root) : resolve(root)
      if (inside(physical, actual) || inside(actual, physical))
        fail(503, 'Live cache must be separate from media, downloads and movie playback cache.')
    }
  }
  allocate(bytes: number) {
    this.safe()
    if (
      this.closed ||
      [...this.reservations.values()].reduce((a, b) => a + b, 0) + bytes > this.maximum
    )
      fail(
        503,
        'The live cache is busy. Stop another channel or increase its configured allowance.',
      )
    const key = id(),
      dir = join(this.root, key)
    mkdirSync(dir, { mode: 0o700 })
    writeFileSync(join(dir, '.owner'), marker, { flag: 'wx', mode: 0o600 })
    this.reservations.set(key, bytes)
    return { dir, key }
  }
  /** In-memory admission budget held by live transports. No filesystem access. */
  get reservedBytes() {
    let total = 0
    for (const bytes of this.reservations.values()) total += bytes
    return total
  }
  bytes(dir?: string) {
    this.safe()
    let result = 0
    for (const key of dir ? [dir] : [...this.reservations.keys()].map((k) => join(this.root, k)))
      for (const name of readdirSync(key)) {
        if (name === '.owner') continue
        if (!outputName.test(name)) fail(503, 'Unexpected live cache output.')
        let info
        try {
          info = lstatSync(join(key, name))
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw e
        }
        if (!info.isFile() || info.isSymbolicLink()) fail(503, 'Live cache output is invalid.')
        result += info.blocks * 512
      }
    if (dir) this.measurements.set(dir, result)
    return result
  }
  /**
   * Sum of the latest per-directory measurements, without another scan. Used
   * by retained pipelines, whose directories are large; each pipeline still
   * re-measures its own directory against its allowance.
   */
  measured() {
    let total = 0
    for (const key of this.reservations.keys())
      total += this.measurements.get(join(this.root, key)) ?? 0
    return total
  }
  release(key: string) {
    this.safe()
    const dir = join(this.root, key)
    if (!this.reservations.has(key)) return
    clean(dir)
    this.reservations.delete(key)
    this.measurements.delete(dir)
    if (this.closed && this.reservations.size === 0) this.close()
  }
  close() {
    this.closed = true
    if (this.reservations.size) return
    this.lease?.close()
    this.lease = null
  }
}
function fraction(value: unknown) {
  const parts = String(value || '')
    .split('/')
    .map(Number)
  return parts.length === 2 ? parts[0] / parts[1] : parts[0]
}
export function language(value: unknown) {
  const v = String(value ?? 'und')
    .replace('_', '-')
    .toLowerCase()
  const aliases: Record<string, string> = {
    eng: 'en',
    por: 'pt',
    fra: 'fr',
    fre: 'fr',
    spa: 'es',
    deu: 'de',
    ger: 'de',
  }
  return aliases[v] ?? (/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(v) ? v : 'und')
}
function probe(data: Buffer, signal: AbortSignal) {
  return new Promise<Row>((resolveResult, reject) => {
    const p = spawn(
      'ffprobe',
      [
        '-v',
        'error',
        '-max_alloc',
        '67108864',
        '-protocol_whitelist',
        'pipe',
        '-f',
        'mpegts',
        '-probesize',
        '1048576',
        '-analyzeduration',
        '1000000',
        '-show_streams',
        '-show_programs',
        // Codec extradata carries the H.264 SPS used for truthful copy-mode CODECS.
        '-show_data',
        '-of',
        'json',
        '-i',
        'pipe:0',
      ],
      { stdio: ['pipe', 'pipe', 'ignore'] },
    )
    let output = '',
      error: Error | undefined
    const abort = () => {
      error = new HttpError(499, 'Live playback was cancelled.')
      p.kill('SIGKILL')
    }
    const timer = setTimeout(() => {
      error = new HttpError(503, 'The live channel could not be inspected.')
      p.kill('SIGKILL')
    }, 5000)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    p.stdout.on('data', (c) => {
      output += c
      if (output.length > 262144) {
        error = new HttpError(503, 'The channel has too many streams.')
        p.kill('SIGKILL')
      }
    })
    p.stdin.on('error', () => {})
    p.stdin.end(data)
    p.on('error', () => {
      error = new HttpError(503, 'FFprobe is required for raw TV playback.')
    })
    p.on('close', (code) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      if (error || code !== 0) {
        reject(error ?? new HttpError(502, 'This channel is not a usable MPEG transport stream.'))
        return
      }
      try {
        resolveResult(JSON.parse(output))
      } catch {
        reject(new HttpError(502, 'The live channel could not be inspected.'))
      }
    })
  })
}
const keyframeGap = () =>
  new HttpError(
    502,
    `The source keyframe interval exceeds ${copyLimits.maxSegmentSeconds} seconds, so it cannot be remuxed for live playback. Ask the server operator to use adaptive mode for this source.`,
  )
/** FFmpeg input stream reference: the probe index, or the exact PID of a selected programme. */
type StreamSpec = (stream: Row) => string
const byIndex: StreamSpec = (s) => `0:${s.index}`
const byPid: StreamSpec = (s) => `0:i:${Number(s.id)}`
/** The existing software transcode ladder (unchanged behaviour). */
function adaptiveSetup(selected: Row[], input: string[], spec: StreamSpec = byIndex) {
  const video = selected.find((s: Row) => s.codec_type === 'video'),
    audios = selected.filter((s: Row) => s.codec_type === 'audio').slice(0, 8)
  if (
    !video ||
    !Number.isInteger(video.height) ||
    video.height < 32 ||
    video.height > 4320 ||
    video.width > 8192
  )
    fail(502, 'This raw channel has no supported video dimensions.')
  const fps = fraction(video!.avg_frame_rate) || fraction(video!.r_frame_rate) || 25
  if (!Number.isFinite(fps) || fps < 1 || fps > 60)
    fail(502, 'This raw channel frame rate is unsupported.')
  const heights = [
    ...new Set([
      Math.floor(video!.height / 2) * 2,
      ...[720, 360, 180].filter((h) => h < video!.height),
    ]),
  ]
    .sort((a, b) => b - a)
    .slice(0, 3)
  const rates = heights.map((h) =>
    h > 2160
      ? 36000000
      : h > 1080
        ? 18000000
        : h > 720
          ? 6500000
          : h > 480
            ? 3500000
            : h > 360
              ? 1800000
              : h > 180
                ? 900000
                : 400000,
  )
  const bitrate = rates.reduce((a, b) => a + b, 0) + audios.length * 128000
  const allowance = Math.max(16 * 1048576, Math.ceil(((bitrate * 40) / 8) * 1.5))
  const args = [...input]
  args.splice(6, 0, '-filter_threads', '1', '-filter_complex_threads', '1')
  for (const _ of heights) args.push('-map', spec(video!))
  for (const a of audios) args.push('-map', spec(a))
  args.push(
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-threads:v',
    '2',
    '-pix_fmt',
    'yuv420p',
    '-sc_threshold',
    '0',
    '-flags',
    '+cgop',
  )
  for (let i = 0; i < heights.length; i++)
    args.push(
      `-filter:v:${i}`,
      `yadif=mode=send_frame:deint=interlaced,scale=-2:${heights[i]},setsar=1`,
      `-b:v:${i}`,
      String(rates[i]),
      `-maxrate:v:${i}`,
      String(rates[i]),
      `-bufsize:v:${i}`,
      String(rates[i] * 2),
      `-g:v:${i}`,
      String(Math.ceil(fps * 2)),
      `-keyint_min:v:${i}`,
      String(Math.ceil(fps * 2)),
      `-force_key_frames:v:${i}`,
      'expr:gte(t,n_forced*2)',
      `-r:v:${i}`,
      String(fps),
    )
  if (audios.length) args.push('-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '48000')
  const streams = heights.map((_, i) => `v:${i}${audios.length ? ',agroup:audio' : ''}`)
  for (let i = 0; i < audios.length; i++)
    streams.push(
      `a:${i},agroup:audio,language:${language(audios[i].tags?.language)}${i === 0 ? ',default:yes' : ''}`,
    )
  args.push(
    '-sn',
    '-dn',
    '-f',
    'hls',
    '-hls_time',
    '2',
    '-hls_list_size',
    '6',
    '-hls_delete_threshold',
    '2',
    '-hls_flags',
    'delete_segments+temp_file+independent_segments+program_date_time',
    '-var_stream_map',
    streams.join(' '),
    '-master_pl_name',
    'master.m3u8',
    '-hls_segment_filename',
  )
  return {
    args,
    allowance,
    bitrate,
    playlists: heights.length,
    renditions: heights.length + audios.length,
  }
}
export type TransportOptions = {
  /** Video mode this pipeline is built with. Defaults to the adaptive transcode ladder. */
  mode?: LiveVideoMode
  /** Current configured mode; re-read after every network/probe wait. */
  current?: () => LiveVideoMode
  /**
   * Opt-in pause/rewind retention in seconds, fixed for this pipeline's
   * reservation (0 or absent: FFmpeg deletes segments exactly as before).
   * `window` re-reads the current setting so a lowered, disabled or invalid
   * configuration shrinks retention without restarting the pipeline.
   */
  retain?: { seconds: number; window: () => number }
  /**
   * Explicit MPEG-TS programme selection (docs/tv-program-selection.md). The
   * provider body passes through a ProgrammeFilter before probing and
   * encoding; `current` re-reads the effective selection after every wait.
   */
  programme?: ProgrammeOption
}
export type ProgrammeOption = { programme: number; current: () => number | null }
/** Why a native pipeline has no pause buffer, when it has none. */
export type RetentionGap = 'off' | 'capacity' | null
export class TransportOutput {
  ready: Promise<void>
  readonly mode: LiveVideoMode
  /** Copy-mode source description once validated. */
  plan: CopyPlan | null = null
  status: 'starting' | 'live' | 'ended' | 'failed' = 'starting'
  error: HttpError | null = null
  private child: ChildProcess | null = null
  private allocation: { dir: string; key: string } | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  private closed = false
  private lastSegment = Date.now()
  private segments = ''
  private done: Promise<void> = Promise.resolve()
  private cache: LiveCache
  private controller: AbortController
  private current?: () => LiveVideoMode
  private retain?: TransportOptions['retain']
  /** Selected MPEG programme_number; null for unselected single-programme sources. */
  readonly programme: number | null
  private currentProgramme?: () => number | null
  /** In-memory segment index; present only while retention is active for this pipeline. */
  timeshift: TimeshiftIndex | null = null
  /** Set once allocation decided: why retention is unavailable for this pipeline. */
  retention: RetentionGap = null
  private allowance = 0
  constructor(
    cache: LiveCache,
    controller: AbortController,
    fetchSource: (signal: AbortSignal) => Promise<Response>,
    options: TransportOptions = {},
  ) {
    this.cache = cache
    this.controller = controller
    this.mode = options.mode ?? 'adaptive'
    this.current = options.current
    this.retain = options.retain?.seconds ? options.retain : undefined
    this.programme = options.programme?.programme ?? null
    this.currentProgramme = options.programme?.current
    if (!this.retain) this.retention = 'off'
    this.ready = this.start(fetchSource).catch((e) => {
      this.error =
        e instanceof HttpError
          ? e
          : new HttpError(502, 'The live channel stopped. Retry the stream.')
      this.status = 'failed'
      this.controller.abort()
      this.child?.kill('SIGKILL')
      throw this.error
    })
    this.ready.catch(() => {})
  }
  /** A configuration change must never be served by a pipeline built for another mode. */
  private assertMode() {
    if (this.current && this.current() !== this.mode) throw new ModeChanged()
    // Likewise a programme selection change or stale revision.
    if (this.currentProgramme && this.currentProgramme() !== this.programme)
      fail(409, 'The channel source changed. Reload the channel.')
  }
  private async start(fetchSource: (signal: AbortSignal) => Promise<Response>) {
    let headerTimer = setTimeout(() => this.controller.abort(), 10000)
    const response = await fetchSource(this.controller.signal).finally(() =>
      clearTimeout(headerTimer),
    )
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      fail(502, 'The channel source is unavailable.')
    }
    try {
      this.assertMode()
    } catch (e) {
      await response.body?.cancel().catch(() => {})
      throw e
    }
    this.reader = response.body!.getReader()
    const reader = this.reader,
      chunks: Uint8Array[] = [],
      // Selected programmes only: every byte reaching ffprobe/FFmpeg is filtered.
      filter = this.programme != null ? new ProgrammeFilter(this.programme) : null,
      take = (data: Uint8Array) => (filter ? filter.push(data) : data)
    let pending = reader.read(),
      bytes = 0
    const stalled = () => {
      this.error = new HttpError(502, 'The live channel stopped sending data.')
      this.controller.abort()
      this.child?.kill('SIGKILL')
    }
    let inputTimer = setTimeout(stalled, 12000)
    let expire!: () => void
    const elapsed = new Promise<null>((r) => (expire = () => r(null)))
    let prefixTimer: ReturnType<typeof setTimeout> | undefined
    try {
      const first = await pending
      const firstBytes = first.value ?? fail(502, 'The live channel is empty.')
      chunks.push(take(firstBytes))
      bytes += firstBytes.length
      pending = reader.read()
      prefixTimer = setTimeout(expire, 1200)
      while (bytes < 1048576) {
        const p = await Promise.race([pending, elapsed])
        if (!p) break
        if (p.done) {
          pending = Promise.resolve(p)
          break
        }
        chunks.push(take(p.value))
        bytes += p.value.length
        pending = reader.read()
      }
      // The selected programme must be bound by its PAT/PMT within the prefix.
      filter?.requireLocked()
    } catch (e) {
      void reader.cancel().catch(() => {})
      throw e
    } finally {
      clearTimeout(prefixTimer)
      clearTimeout(inputTimer)
    }
    const prefix = Buffer.concat(chunks),
      metadata = await probe(prefix, this.controller.signal)
    try {
      this.assertMode()
    } catch (e) {
      void reader.cancel().catch(() => {})
      throw e
    }
    const programmes = (metadata.programs ?? []).filter((p: Row) =>
      p.streams?.some((s: Row) => s.codec_type === 'video'),
    )
    if (programmes.length > 1) fail(502, unselectedProgrammeMessage)
    const selected = programmes[0]?.streams ?? metadata.streams ?? []
    if (filter) this.checkSelected(filter, metadata, programmes)
    const input = [
      '-hide_banner',
      '-v',
      'error',
      '-nostdin',
      '-max_alloc',
      '67108864',
      '-re',
      '-protocol_whitelist',
      'pipe',
      '-f',
      'mpegts',
      '-probesize',
      '1048576',
      '-analyzeduration',
      '1000000',
      '-fflags',
      '+genpts+discardcorrupt',
      '-i',
      'pipe:0',
    ]
    const spec = filter ? byPid : byIndex
    const setup =
      this.mode === 'copy'
        ? this.copySetup(selected, input, spec)
        : adaptiveSetup(selected, input, spec)
    const { args, playlists, renditions, bitrate } = setup
    let allowance = setup.allowance
    if (this.retain) {
      // The reservation covers the whole retained window for every rendition
      // (the full adaptive ladder and audio, or the copy source estimate). A
      // full cache keeps ordinary short live and reports the gap honestly.
      const extended = Math.max(
        allowance,
        Math.ceil(((bitrate * (40 + this.retain.seconds)) / 8) * 1.5),
      )
      try {
        this.allocation = this.cache.allocate(extended)
        allowance = extended
        this.timeshift = new TimeshiftIndex(renditions, this.retain.seconds, !this.plan)
        // Lantern prunes retained segments itself; FFmpeg must not delete them.
        const flags = args.indexOf('-hls_flags')
        args[flags + 1] = args[flags + 1].replace('delete_segments+', '')
      } catch (e) {
        if (!(e instanceof HttpError) || e.status !== 503 || extended === allowance) throw e
        this.retention = 'capacity'
      }
    }
    this.allocation ??= this.cache.allocate(allowance)
    this.allowance = allowance
    const { dir } = this.allocation
    args.push(join(dir, 'seg%v-%09d.ts'), join(dir, 'stream%v.m3u8'))
    if (this.controller.signal.aborted) fail(499, 'Live playback was cancelled.')
    const p = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] })
    this.child = p
    let failure: Error | undefined
    p.stdin.on('error', () => {})
    p.stderr.on('data', () => {})
    p.on('error', () => {
      failure = new HttpError(503, 'FFmpeg is required for raw TV playback.')
    })
    const abort = () => {
      p.kill('SIGKILL')
      void reader.cancel().catch(() => {})
    }
    this.controller.signal.addEventListener('abort', abort, { once: true })
    this.done = new Promise<void>((resolveDone) =>
      p.on('close', (code) => {
        this.controller.signal.removeEventListener('abort', abort)
        clearTimeout(inputTimer)
        if (this.timer) clearInterval(this.timer)
        this.timer = null
        this.status = code === 0 ? 'ended' : 'failed'
        if (code !== 0)
          this.error =
            failure instanceof HttpError
              ? failure
              : (this.error ?? new HttpError(502, 'The live encoder stopped. Retry the channel.'))
        void reader.cancel().catch(() => {})
        resolveDone()
      }),
    )
    const write = async (data: Uint8Array) => {
      if (!p.stdin.destroyed && !p.stdin.write(data))
        await once(p.stdin, 'drain', { signal: this.controller.signal })
    }
    void (async () => {
      try {
        await write(prefix)
        while (!this.closed && !this.controller.signal.aborted) {
          inputTimer = setTimeout(stalled, 12000)
          const part = await pending
          clearTimeout(inputTimer)
          if (part.done) break
          // A table change stops input before one more packet reaches FFmpeg.
          await write(take(part.value))
          pending = reader.read()
        }
        p.stdin.end()
      } catch (e) {
        if (e instanceof ProgrammeStreamError) {
          this.error = e
          this.controller.abort()
        }
        p.kill('SIGKILL')
      }
    })()
    let tick = 0
    this.timer = setInterval(() => {
      try {
        const index = this.timeshift
        if (index) this.maintain(index, dir)
        // Retained directories hold many files: their full byte scan runs every
        // 2 s instead of every tick, against the same allowance and global cap.
        if (!index || tick++ % 4 === 0) {
          const size = this.cache.bytes(dir)
          if (
            size > allowance ||
            (index ? this.cache.measured() : this.cache.bytes()) > this.cache.maximum * 0.95
          )
            throw new HttpError(
              503,
              'Live output reached its cache allowance. Stop another channel or increase the allowance.',
            )
        }
        const segments = index
          ? String(index.progress)
          : readdirSync(dir)
              .filter((n) => n.endsWith('.ts'))
              .sort()
              .join(',')
        if (segments !== this.segments) {
          this.segments = segments
          this.lastSegment = Date.now()
        }
        if (Date.now() - this.lastSegment > 25000)
          throw new HttpError(503, 'The live encoder cannot keep up with this channel.')
        if (this.plan && segments) {
          // Copy segments end at source keyframes, so a long cut means the
          // source stopped sending keyframes often enough for live playback.
          const playlist = join(dir, 'stream0.m3u8')
          if (
            existsSync(playlist) &&
            mediaSegments(readFileSync(playlist, 'utf8')).target > copyLimits.maxSegmentSeconds
          )
            throw keyframeGap()
        }
      } catch (e) {
        this.error =
          e instanceof HttpError
            ? e
            : new HttpError(503, 'Live cache output could not be maintained.')
        this.controller.abort()
      }
    }, 500)
    this.timer.unref()
    const deadline = Date.now() + 25000
    while (true) {
      if (this.closed || this.controller.signal.aborted)
        throw this.error ?? new HttpError(499, 'Live playback was cancelled.')
      if (this.status === 'failed') throw this.error!
      try {
        if (this.plan) {
          if (await this.publishCopyMaster(dir, playlists)) {
            this.assertMode()
            this.status = this.status === 'ended' ? 'ended' : 'live'
            return
          }
        } else {
          const master = await readFile(join(dir, 'master.m3u8'), 'utf8')
          if (
            master.includes('#EXT-X-STREAM-INF') &&
            Array.from({ length: playlists }, (_, i) => i).every((i) =>
              existsSync(join(dir, `stream${i}.m3u8`)),
            )
          ) {
            this.status = this.status === 'ended' ? 'ended' : 'live'
            return
          }
        }
      } catch (e) {
        if (e instanceof HttpError) throw e
      }
      if (Date.now() > deadline)
        fail(
          503,
          this.plan
            ? 'The source did not deliver complete keyframe intervals in time for source-quality playback.'
            : 'The live encoder did not produce a playable stream in time.',
        )
      await new Promise((r) => setTimeout(r, 50))
    }
  }
  /**
   * The filtered probe must describe exactly the bound programme: one PAT
   * entry with its number, a video stream, and only bound PIDs. Anything else
   * refuses; nothing falls back to another programme or to unselected input.
   */
  private checkSelected(filter: ProgrammeFilter, metadata: Row, programmes: Row[]) {
    const bound = new Set(filter.pids!.streams),
      listed = (metadata.programs ?? []) as Row[]
    if (listed.length !== 1 || Number(listed[0].program_num) !== this.programme)
      fail(502, programmeMessages.missing)
    for (const stream of [...(metadata.streams ?? []), ...(listed[0].streams ?? [])])
      if (!bound.has(Number(stream.id))) fail(502, programmeMessages.ambiguous)
    if (programmes.length !== 1)
      fail(
        502,
        'The selected programme has no supported video stream. Ask the server operator to review the programme selection.',
      )
  }
  /** Validate the source for copy mode and build the FFmpeg remux arguments. */
  private copySetup(selected: Row[], input: string[], spec: StreamSpec = byIndex) {
    const plan = copyPlan(selected, language)
    this.plan = plan
    const stream = (index: number) => selected.find((s) => s.index === index)!
    const args = [...input, '-map', spec(selected.find((s) => s.codec_type === 'video')!)]
    for (const a of plan.audios) args.push('-map', spec(stream(a.index)))
    // Stream copy: no decoder, filter, scaler or encoder is involved. FFmpeg
    // drops leading non-keyframes (no -copyinkf), so the first segment starts
    // at a source keyframe, and the HLS muxer only cuts video at keyframes, so
    // segment length follows the source keyframe cadence (hls_time is a
    // minimum target). Independent segments are not declared: an open-GOP
    // source may start a segment at a recovery point with leading pictures.
    args.push('-c', 'copy', '-sn', '-dn')
    const streams = [`v:0${plan.audios.length ? ',agroup:audio' : ''}`]
    plan.audios.forEach((_, i) => streams.push(`a:${i},agroup:audio`))
    args.push(
      '-f',
      'hls',
      '-hls_time',
      '2',
      '-hls_list_size',
      '6',
      '-hls_delete_threshold',
      '2',
      '-hls_flags',
      'delete_segments+temp_file+program_date_time',
      '-var_stream_map',
      streams.join(' '),
      '-hls_segment_filename',
    )
    const allowance = Math.max(
      16 * 1048576,
      Math.ceil((((copyAssumedBitrate(plan.height) + plan.audios.length * 512000) * 40) / 8) * 1.5),
    )
    const bitrate = copyAssumedBitrate(plan.height) + plan.audios.length * 512000
    const renditions = 1 + plan.audios.length
    return { args, allowance, bitrate, playlists: renditions, renditions }
  }
  /**
   * Index newly completed segments of every rendition and prune retention.
   * Runs on the existing 500 ms output timer; reads only this pipeline's own
   * playlists and deletes only exact indexed segment names in its directory.
   */
  private maintain(index: TimeshiftIndex, dir: string) {
    for (let i = 0; i < index.renditionCount; i++) {
      let text: string
      try {
        text = readFileSync(join(dir, `stream${i}.m3u8`), 'utf8')
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw e
      }
      index.observe(i, text, (name) => {
        try {
          const info = lstatSync(join(dir, name))
          return info.isFile() && !info.isSymbolicLink() ? info.blocks * 512 : null
        } catch {
          return null
        }
      })
    }
    if (this.status === 'failed' || this.error) index.interrupt('The live encoder stopped.')
    const window = Math.min(index.retainSeconds, Math.max(0, this.retain?.window() ?? 0))
    index.prune(window, Math.floor(this.allowance * timeshiftLimits.budgetFraction), (name) => {
      if (!/^seg\d+-\d+\.ts$/.test(name)) return
      try {
        unlinkSync(join(dir, name))
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      }
    })
  }
  /**
   * Lantern writes the copy-mode multivariant playlist itself, after the first
   * complete source keyframe interval, from measured segment sizes and the
   * validated source parameters. It is published once and kept stable.
   */
  private async publishCopyMaster(dir: string, playlists: number) {
    if (existsSync(join(dir, 'master.m3u8'))) return true
    const peaks: number[] = []
    for (let i = 0; i < playlists; i++) {
      let text: string
      try {
        text = await readFile(join(dir, `stream${i}.m3u8`), 'utf8')
      } catch {
        return false
      }
      const { segments, target } = mediaSegments(text)
      if (target > copyLimits.maxSegmentSeconds) throw keyframeGap()
      let peak = 0
      for (const segment of segments) {
        if (!/^seg\d+-\d+\.ts$/.test(segment.name)) fail(502, 'Unexpected live remux output.')
        try {
          const size = (await stat(join(dir, segment.name))).size
          peak = Math.max(peak, (size * 8) / Math.max(segment.duration, 0.5))
        } catch {}
      }
      if (!peak) return false
      peaks.push(Math.ceil(peak))
    }
    const tmp = join(dir, 'master.m3u8.tmp')
    await writeFileAsync(tmp, copyMaster(this.plan!, peaks[0], peaks.slice(1)), { mode: 0o600 })
    await rename(tmp, join(dir, 'master.m3u8'))
    return true
  }
  /**
   * Ordinary short live output, used by every live viewer and DVR capture.
   * With retention active, a segment older than FFmpeg's own short live set
   * is refused exactly as if FFmpeg had deleted it, whatever its name.
   */
  async resource(name: string) {
    await this.ready
    if (this.closed || this.error)
      throw this.error ?? new HttpError(410, 'This live stream has expired.')
    if (!outputName.test(name) || name.endsWith('.tmp')) fail(404, 'Unknown live resource.')
    if (this.timeshift && name.startsWith('seg') && !this.timeshift.live(name))
      fail(410, 'This live segment has expired. Reload the channel.')
    const data = await this.read(name)
    const variant = /^stream(\d+)\.m3u8$/.exec(name)
    if (this.timeshift && variant) this.timeshift.floorFrom(Number(variant[1]), data.toString())
    return data
  }
  /**
   * A retained segment for an entitled snapshot. The index, not the file
   * system, decides: pruned, unindexed, partial or interrupted names fail.
   */
  async retainedSegment(index: TimeshiftIndex, name: string) {
    await this.ready
    if (this.closed || this.error)
      throw this.error ?? new HttpError(410, 'This live stream has expired.')
    if (index !== this.timeshift || !index.retained(name))
      fail(
        410,
        'This part of the pause buffer has expired. Return to live or choose a later point.',
      )
    const data = await this.read(name).catch((e) => {
      if (e instanceof HttpError && e.status === 410)
        fail(
          410,
          'This part of the pause buffer has expired. Return to live or choose a later point.',
        )
      throw e
    })
    if (this.closed || this.error || !index.retained(name))
      fail(
        410,
        'This part of the pause buffer has expired. Return to live or choose a later point.',
      )
    return data
  }
  private async read(name: string) {
    this.cache.safe()
    const path = join(this.allocation!.dir, name)
    let file
    try {
      file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
      const info = await file.stat()
      if (!info.isFile() || info.size > 24 * 1048576)
        fail(503, 'The live resource exceeds its allowance.')
      return await file.readFile()
    } catch (e) {
      if (e instanceof HttpError) throw e
      return fail(410, 'This live segment has expired. Reload the channel.')
    } finally {
      await file?.close()
    }
  }
  get bytes() {
    try {
      return this.allocation ? this.cache.bytes(this.allocation.dir) : 0
    } catch {
      return 0
    }
  }
  async close() {
    if (this.closed) return
    this.closed = true
    this.controller.abort()
    this.child?.kill('SIGKILL')
    void this.reader?.cancel().catch(() => {})
    if (this.timer) clearInterval(this.timer)
    await this.ready.catch(() => {})
    await this.done
    if (this.allocation) {
      this.cache.release(this.allocation.key)
      this.allocation = null
    }
  }
}
