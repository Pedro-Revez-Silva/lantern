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
import { readFile, open } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { once } from 'node:events'
import { Store, id, fail, HttpError, type Row } from './store.ts'
import { inside, mediaRoots } from './media-paths.ts'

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
  private nonce = id()
  private closed = false
  private reservations = new Map<string, number>()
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
      writeFileSync(join(this.root, '.owner'), marker, { flag: 'wx', mode: 0o600 })
    }
    if (
      lstatSync(join(this.root, '.owner')).isSymbolicLink() ||
      readFileSync(join(this.root, '.owner'), 'utf8') !== marker
    )
      fail(503, 'Live cache ownership could not be verified.')
    const lock = join(this.root, '.lock')
    if (existsSync(lock)) {
      if (lstatSync(lock).isSymbolicLink()) fail(503, 'Live cache ownership could not be verified.')
      const prior = readFileSync(lock, 'utf8')
      let processId = 0
      try {
        processId = JSON.parse(prior).pid
      } catch {}
      if (!Number.isSafeInteger(processId) || processId <= 0)
        fail(503, 'The live cache lock is invalid.')
      try {
        process.kill(processId, 0)
        fail(503, 'Another server owns this live cache. Use a separate directory.')
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e
      }
      if (readFileSync(lock, 'utf8') !== prior)
        fail(503, 'The live cache owner changed. Retry shortly.')
      unlinkSync(lock)
    }
    writeFileSync(lock, JSON.stringify({ pid: process.pid, nonce: this.nonce }), {
      flag: 'wx',
      mode: 0o600,
    })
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
    return result
  }
  release(key: string) {
    this.safe()
    const dir = join(this.root, key)
    if (!this.reservations.has(key)) return
    clean(dir)
    this.reservations.delete(key)
  }
  close() {
    this.closed = true
    if (this.reservations.size) return
    const lock = join(this.root, '.lock')
    try {
      if (JSON.parse(readFileSync(lock, 'utf8')).nonce === this.nonce) unlinkSync(lock)
    } catch {}
  }
}
function fraction(value: unknown) {
  const parts = String(value || '')
    .split('/')
    .map(Number)
  return parts.length === 2 ? parts[0] / parts[1] : parts[0]
}
function language(value: unknown) {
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
export class TransportOutput {
  ready: Promise<void>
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
  constructor(
    cache: LiveCache,
    controller: AbortController,
    fetchSource: (signal: AbortSignal) => Promise<Response>,
  ) {
    this.cache = cache
    this.controller = controller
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
  private async start(fetchSource: (signal: AbortSignal) => Promise<Response>) {
    let headerTimer = setTimeout(() => this.controller.abort(), 10000)
    const response = await fetchSource(this.controller.signal).finally(() =>
      clearTimeout(headerTimer),
    )
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      fail(502, 'The channel source is unavailable.')
    }
    this.reader = response.body!.getReader()
    const reader = this.reader,
      chunks: Uint8Array[] = []
    let pending = reader.read(),
      bytes = 0
    const stalled = () => {
      this.error = new HttpError(502, 'The live channel stopped sending data.')
      this.controller.abort()
      this.child?.kill('SIGKILL')
    }
    let inputTimer = setTimeout(stalled, 12000)
    const first = await pending
    const firstBytes = first.value ?? fail(502, 'The live channel is empty.')
    chunks.push(firstBytes)
    bytes += firstBytes.length
    pending = reader.read()
    let expire!: () => void
    const elapsed = new Promise<null>((r) => (expire = () => r(null))),
      prefixTimer = setTimeout(expire, 1200)
    try {
      while (bytes < 1048576) {
        const p = await Promise.race([pending, elapsed])
        if (!p) break
        if (p.done) {
          pending = Promise.resolve(p)
          break
        }
        chunks.push(p.value)
        bytes += p.value.length
        pending = reader.read()
      }
    } finally {
      clearTimeout(prefixTimer)
      clearTimeout(inputTimer)
    }
    const prefix = Buffer.concat(chunks),
      metadata = await probe(prefix, this.controller.signal)
    const programmes = (metadata.programs ?? []).filter((p: Row) =>
      p.streams?.some((s: Row) => s.codec_type === 'video'),
    )
    if (programmes.length > 1)
      fail(
        502,
        'This source contains multiple TV programmes. Configure a single-programme transport stream.',
      )
    const selected = programmes[0]?.streams ?? metadata.streams ?? []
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
    const fps = fraction(video.avg_frame_rate) || fraction(video.r_frame_rate) || 25
    if (!Number.isFinite(fps) || fps < 1 || fps > 60)
      fail(502, 'This raw channel frame rate is unsupported.')
    const heights = [
      ...new Set([
        Math.floor(video.height / 2) * 2,
        ...[720, 360, 180].filter((h) => h < video.height),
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
    const allowance = Math.max(
      16 * 1048576,
      Math.ceil((((rates.reduce((a, b) => a + b, 0) + audios.length * 128000) * 40) / 8) * 1.5),
    )
    this.allocation = this.cache.allocate(allowance)
    const { dir } = this.allocation
    const args = [
      '-hide_banner',
      '-v',
      'error',
      '-nostdin',
      '-max_alloc',
      '67108864',
      '-filter_threads',
      '1',
      '-filter_complex_threads',
      '1',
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
    for (const _ of heights) args.push('-map', `0:${video.index}`)
    for (const a of audios) args.push('-map', `0:${a.index}`)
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
      join(dir, 'seg%v-%09d.ts'),
      join(dir, 'stream%v.m3u8'),
    )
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
          await write(part.value)
          pending = reader.read()
        }
        p.stdin.end()
      } catch {
        p.kill('SIGKILL')
      }
    })()
    this.timer = setInterval(() => {
      try {
        const size = this.cache.bytes(dir)
        if (size > allowance || this.cache.bytes() > this.cache.maximum * 0.95)
          throw new HttpError(
            503,
            'Live output reached its cache allowance. Stop another channel or increase the allowance.',
          )
        const segments = readdirSync(dir)
          .filter((n) => n.endsWith('.ts'))
          .sort()
          .join(',')
        if (segments !== this.segments) {
          this.segments = segments
          this.lastSegment = Date.now()
        }
        if (Date.now() - this.lastSegment > 25000)
          throw new HttpError(503, 'The live encoder cannot keep up with this channel.')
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
        const master = await readFile(join(dir, 'master.m3u8'), 'utf8')
        if (
          master.includes('#EXT-X-STREAM-INF') &&
          heights.every((_, i) => existsSync(join(dir, `stream${i}.m3u8`)))
        ) {
          this.status = this.status === 'ended' ? 'ended' : 'live'
          return
        }
      } catch {}
      if (Date.now() > deadline)
        fail(503, 'The live encoder did not produce a playable stream in time.')
      await new Promise((r) => setTimeout(r, 50))
    }
  }
  async resource(name: string) {
    await this.ready
    if (this.closed || this.error)
      throw this.error ?? new HttpError(410, 'This live stream has expired.')
    if (!outputName.test(name) || name.endsWith('.tmp')) fail(404, 'Unknown live resource.')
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
