import { spawn } from 'node:child_process'
import { statSync, createWriteStream } from 'node:fs'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { PlaybackLevel, PlaybackSession, PlaybackTrack, Profile } from '../lib/types.ts'
import { Store, id, digest, fail, HttpError, type Row } from './store.ts'
import { titleRow, active } from './domain.ts'
import { mediaPath, LOCAL_MEDIA_FORMATS } from './media-paths.ts'
import { PlaybackCache } from './playback-cache.ts'
import { streamFile } from './library.ts'
import { resolutionHeight } from './media-quality.ts'
type Session = {
  dto: PlaybackSession
  device: string
  profile: string
  path: string
  fingerprint: string
  audio: number | null
  video: number
  metadata: Row
  last: number
  mode: 'direct' | 'remux' | 'adaptive'
}
type Manager = {
  cache: PlaybackCache
  sessions: Map<string, Session>
  probes: Map<string, Promise<Row>>
}
const CHUNK = 8
const TTL = 18e5
function h264Level(height: number, fps: number) {
  return height <= 720
    ? fps > 30
      ? 40
      : 31
    : height <= 1080
      ? fps > 30
        ? 42
        : 40
      : fps > 30
        ? 52
        : 51
}
function h264Codec(height: number, fps: number) {
  const level = h264Level(height, fps)
  return `avc1.6400${level.toString(16).padStart(2, '0')}`
}
const managers = new WeakMap<Store, Manager>()
function manager(store: Store) {
  let m = managers.get(store)
  if (!m) {
    m = {
      cache: new PlaybackCache(store),
      sessions: new Map(),
      probes: new Map(),
    }
    managers.set(store, m)
    store.disposers.add(() => m!.sessions.clear())
  }
  return m
}
function source(store: Store, profile: Profile, fileId: string) {
  const file =
    store.one('SELECT * FROM files WHERE id=? AND present=1', fileId) ??
    fail(404, 'This media file is unavailable.')
  titleRow(store, profile, file.title_id)
  const path = mediaPath(store, file.path),
    info = statSync(path)
  return {
    file,
    path,
    fingerprint: digest(`${path}|${info.dev}|${info.ino}|${info.size}|${info.mtimeMs}`),
  }
}
function processFile(
  program: 'ffmpeg' | 'ffprobe',
  args: string[],
  signal?: AbortSignal,
  timeout = 6e4,
  maxOutput = 2e6,
  destination?: { path: string; maximum: number },
) {
  return new Promise<string>((resolveResult, reject) => {
    if (signal?.aborted) {
      reject(new HttpError(499, 'Playback was cancelled.'))
      return
    }
    const child = spawn(program, ['-format_whitelist', LOCAL_MEDIA_FORMATS, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = '',
      failure: Error | undefined,
      settled = false
    let written = 0
    const writing = destination
      ? pipeline(
          child.stdout,
          new Transform({
            transform(chunk, _encoding, callback) {
              written += chunk.length
              if (written > destination.maximum)
                callback(new HttpError(503, 'The generated segment exceeded its cache allowance.'))
              else callback(null, chunk)
            },
          }),
          createWriteStream(destination.path, { flags: 'wx', mode: 0o600 }),
        ).catch(() => {
          failure ??= new HttpError(
            503,
            'The generated segment could not fit in the playback cache.',
          )
          child.kill('SIGKILL')
        })
      : Promise.resolve()
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      error ? reject(error) : resolveResult(output)
    }
    const abort = () => {
      failure = new HttpError(499, 'Playback was cancelled.')
      child.kill('SIGKILL')
    }
    const timer = setTimeout(() => {
      failure ??= new HttpError(
        503,
        'The playback encoder is too slow for this request. Try a lower quality.',
      )
      child.kill('SIGKILL')
    }, timeout)
    signal?.addEventListener('abort', abort, { once: true })
    child.stdout.on('data', (data) => {
      if (destination) return
      output += data.toString()
      if (output.length > maxOutput) {
        failure = new HttpError(503, 'The media metadata response is too large.')
        child.kill('SIGKILL')
      }
    })
    child.stderr.on('data', () => {})
    child.on('error', () => {
      failure = new HttpError(
        503,
        `${program === 'ffmpeg' ? 'FFmpeg' : 'FFprobe'} is required for this playback mode.`,
      )
    })
    child.on('close', async (code) => {
      await writing
      finish(
        failure ??
          (code
            ? new HttpError(
                503,
                'This source could not be converted. Choose Original or try another audio track.',
              )
            : undefined),
      )
    })
  })
}
async function metadataProcess(store: Store, args: string[], maximum = 2e6) {
  const controller = new AbortController(),
    dispose = () => controller.abort()
  store.disposers.add(dispose)
  let release: (() => void) | undefined
  try {
    release = await manager(store).cache.worker(controller.signal)
    return await processFile('ffprobe', args, controller.signal, 15000, maximum)
  } finally {
    release?.()
    store.disposers.delete(dispose)
  }
}
function probe(store: Store, path: string, key: string) {
  const m = manager(store),
    existing = m.probes.get(key)
  if (existing) return existing
  if (m.probes.size >= 128) m.probes.delete(m.probes.keys().next().value!)
  const promise = metadataProcess(store, [
    '-v',
    'error',
    '-protocol_whitelist',
    'file,pipe',
    '-show_streams',
    '-show_format',
    '-of',
    'json',
    path,
  ])
    .then((s) => JSON.parse(s))
    .catch((e) => {
      m.probes.delete(key)
      throw e
    })
  m.probes.set(key, promise)
  return promise
}
function language(value: unknown) {
  const t = String(value || 'und').replaceAll('_', '-')
  return (
    (
      {
        eng: 'en',
        por: 'pt',
        spa: 'es',
        fra: 'fr',
        fre: 'fr',
        deu: 'de',
        ger: 'de',
        jpn: 'ja',
        kor: 'ko',
        zho: 'zh',
        chi: 'zh',
        ita: 'it',
        rus: 'ru',
      } as Record<string, string>
    )[t.toLowerCase()] || t
  )
}
function tracks(streams: Row[], kind: 'audio' | 'subtitle'): PlaybackTrack[] {
  return streams
    .filter((s) => s.codec_type === kind)
    .map((s) => {
      const role = s.disposition?.comment
        ? 'commentary'
        : s.disposition?.visual_impaired
          ? 'description'
          : 'main'
      const lang = language(s.tags?.language)
      return {
        id: `embedded-${s.index}`,
        index: s.index,
        language: lang,
        label: String(
          s.tags?.title ||
            `${lang.toUpperCase()} · ${s.codec_name}${s.channels ? ` · ${s.channels} channels` : ''}`,
        ).slice(0, 150),
        role,
        codec: s.codec_name,
        supported:
          kind === 'audio' ||
          ['subrip', 'ass', 'ssa', 'webvtt', 'mov_text', 'text'].includes(s.codec_name),
      }
    })
}
function dimensions(video: Row) {
  const sar = String(video.sample_aspect_ratio || '1:1')
      .split(':')
      .map(Number),
    ratio = sar[0] > 0 && sar[1] > 0 ? sar[0] / sar[1] : 1
  let width = Number(video.width) * ratio,
    height = Number(video.height)
  const rotation = Number(
    video.side_data_list?.find((x: Row) => x.rotation != null)?.rotation || video.tags?.rotate || 0,
  )
  if (Math.abs(rotation) % 180 === 90) [width, height] = [height, width]
  if (!(width > 0 && height > 0)) fail(409, 'This video has no usable dimensions.')
  return {
    width: Math.round(width),
    height: Math.round(height),
  }
}
export function playbackLevels(width: number, height: number, cap: number | null): PlaybackLevel[] {
  const nominal = resolutionHeight(width, height),
    values = [144, 240, 360, 480, 720, 1080, 1440, 2160].filter((h) => h < nominal)
  values.push(nominal)
  return [...new Set(values)]
    .filter((h) => cap == null || h <= cap)
    .map((h) => {
      const wide = Math.max(width, height),
        short = Math.min(width, height),
        factor = Math.min(1, (h * 16) / 9 / wide, h / short)
      const w = Math.max(2, Math.floor((width * factor) / 2) * 2),
        v = Math.max(2, Math.floor((height * factor) / 2) * 2)
      return {
        id: String(h),
        height: h,
        width: w,
        videoHeight: v,
        bitrate:
          h <= 144
            ? 15e4
            : h <= 240
              ? 35e4
              : h <= 360
                ? 8e5
                : h <= 480
                  ? 14e5
                  : h <= 720
                    ? 35e5
                    : h <= 1080
                      ? 7e6
                      : h <= 1440
                        ? 12e6
                        : 18e6,
      }
    })
}
export async function startPlayback(
  store: Store,
  profile: Profile,
  device: string,
  input: {
    fileId: string
    mode: 'auto' | 'direct' | 'remux'
    audioTrack?: number
    cap?: number | null
    startTime?: number
  },
) {
  if (active(store, device).id !== profile.id)
    fail(409, 'The active profile changed. Reopen playback.')
  const original = source(store, profile, input.fileId),
    metadata = await probe(store, original.path, original.fingerprint),
    streams: Row[] = metadata.streams || []
  const video =
    streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic) ??
    fail(409, 'This source has no video stream.')
  const rate = String(video.avg_frame_rate || video.r_frame_rate || '24/1')
    .split('/')
    .map(Number)
  const frameRate = Math.min(60, Math.max(1, rate[0] / (rate[1] || 1) || 24))
  const size = dimensions(video),
    duration = Number(metadata.format?.duration) || Number(video.duration)
  if (!(duration > 0) || duration > 172800) fail(409, 'This source has no usable VOD duration.')
  const audio = tracks(streams, 'audio'),
    embedded = tracks(streams, 'subtitle')
  const preferences = JSON.parse(
    store.one('SELECT preferences FROM profiles WHERE id=?', profile.id)!.preferences,
  )
  const titleMetadata = store.one(
    'SELECT details FROM title_metadata WHERE title_id=?',
    original.file.title_id,
  )
  const wanted =
    preferences.audioLanguage === 'original'
      ? titleMetadata
        ? JSON.parse(titleMetadata.details).originalLanguage
        : ''
      : preferences.audioLanguage
  const chosen =
    input.mode === 'direct'
      ? audio.find((a) => streams.find((s) => s.index === a.index)?.disposition?.default) ||
        audio[0]
      : input.audioTrack != null
        ? (audio.find((a) => a.index === input.audioTrack) ??
          fail(400, 'Choose an audio track in this file.'))
        : audio.find(
            (a) => a.language === wanted && a.role === (preferences.audioRole || 'main'),
          ) ||
          audio.find((a) => a.language === wanted) ||
          audio.find((a) => streams.find((s) => s.index === a.index)?.disposition?.default) ||
          audio[0]
  const sessionId = id(),
    mode = input.mode === 'direct' ? 'direct' : input.mode === 'remux' ? 'remux' : 'adaptive'
  if (mode === 'remux' && video.codec_name !== 'h264')
    fail(409, 'Lossless remux is available for H.264 video. Auto can convert this codec.')
  if (mode === 'direct' && input.audioTrack != null)
    fail(409, 'Choose Auto or Remux for server-selected audio tracks.')
  const cap = input.cap === void 0 ? (preferences.qualityCap ?? null) : input.cap
  const levels = mode === 'adaptive' ? playbackLevels(size.width, size.height, cap) : []
  if (mode === 'adaptive' && !levels.length)
    fail(400, 'Choose a cap that includes a usable source quality.')
  let startTime = 0
  if (mode === 'remux' && (input.startTime ?? 0) > 0) {
    const requested = Math.min(input.startTime!, duration - 0.1)
    const packets = JSON.parse(
      await metadataProcess(
        store,
        [
          '-v',
          'error',
          '-protocol_whitelist',
          'file,pipe',
          '-read_intervals',
          `${requested}%+2`,
          '-select_streams',
          'v:0',
          '-show_packets',
          '-show_entries',
          'packet=pts_time,flags',
          '-of',
          'json',
          original.path,
        ],
        100000,
      ),
    )
    const first =
      packets.packets?.find((p: Row) => String(p.flags).includes('K')) ?? packets.packets?.[0]
    if (first)
      startTime = Math.max(0, Number(first.pts_time) - (Number(metadata.format?.start_time) || 0))
  }
  const query = `?profile=${encodeURIComponent(profile.id)}`
  const dto: PlaybackSession = {
    id: sessionId,
    startTime,
    frameRate,
    fileId: input.fileId,
    mode,
    url: `/api/playback/${sessionId}/${mode === 'adaptive' ? 'master.m3u8' : mode === 'remux' ? 'remux.mp4' : 'original'}${query}`,
    duration,
    ...size,
    audio,
    selectedAudio: chosen?.index ?? null,
    subtitles: embedded.map((t) => ({
      ...t,
      url: t.supported ? `/api/playback/${sessionId}/subtitle/${t.index}.vtt${query}` : null,
    })),
    levels,
    sourceCodec: video.codec_name,
    hdr: ['smpte2084', 'arib-std-b67'].includes(video.color_transfer),
    expiresAt: Date.now() + TTL,
  }
  const m = manager(store)
  for (const [key, s] of m.sessions) if (s.dto.expiresAt < Date.now()) m.sessions.delete(key)
  const own = [...m.sessions]
    .filter(([, s]) => s.device === device)
    .sort((a, b) => a[1].last - b[1].last)
  while (own.length >= 4) m.sessions.delete(own.shift()![0])
  if (m.sessions.size >= 256) fail(503, 'The playback session limit is reached. Try again shortly.')
  const live = active(store, device)
  if (live.id !== profile.id) fail(409, 'The active profile changed. Reopen playback.')
  if (source(store, live, input.fileId).fingerprint !== original.fingerprint)
    fail(409, 'The source changed. Reopen playback.')
  m.sessions.set(sessionId, {
    dto,
    device,
    profile: profile.id,
    path: original.path,
    fingerprint: original.fingerprint,
    audio: chosen?.index ?? null,
    video: video.index,
    metadata,
    last: Date.now(),
    mode,
  })
  return dto
}
function authorized(store: Store, profile: Profile, device: string, sessionId: string) {
  const session = manager(store).sessions.get(sessionId)
  if (
    !session ||
    session.device !== device ||
    session.profile !== profile.id ||
    session.dto.expiresAt < Date.now()
  )
    fail(404, 'This playback session is no longer available. Reopen the player.')
  const s = session!
  const live = active(store, device)
  if (live.id !== s.profile) fail(409, 'The active profile changed. Reopen playback.')
  if (source(store, live, s.dto.fileId).fingerprint !== s.fingerprint)
    fail(409, 'The source file changed. Reopen the player.')
  s.last = Date.now()
  s.dto.expiresAt = Date.now() + TTL
  return s
}
function headers(type: string) {
  return {
    'Content-Type': type,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  }
}
export function stopPlayback(store: Store, profile: Profile, device: string, sessionId: string) {
  authorized(store, profile, device, sessionId)
  manager(store).sessions.delete(sessionId)
}
export async function playbackResource(
  store: Store,
  profile: Profile,
  device: string,
  sessionId: string,
  resource: string,
  request: Request,
) {
  const s = authorized(store, profile, device, sessionId),
    q = `?profile=${encodeURIComponent(profile.id)}`,
    head = request.method === 'HEAD'
  const text = (value: string, type = 'application/vnd.apple.mpegurl') =>
    new Response(head ? null : value, { headers: headers(type) })
  if (resource === 'original' && s.mode === 'direct')
    return streamFile(store, profile, s.dto.fileId, request)
  if (resource === 'master.m3u8' && s.mode === 'adaptive') {
    const cap = Number(new URL(request.url).searchParams.get('cap')) || null
    const permitted = s.dto.levels.filter((l) => cap == null || l.height <= cap)
    if (!permitted.length) fail(400, 'The quality cap excludes all variants.')
    return text(
      '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-INDEPENDENT-SEGMENTS\n' +
        permitted
          .map(
            (l) =>
              `#EXT-X-STREAM-INF:BANDWIDTH=${Math.ceil((l.bitrate + (s.audio == null ? 0 : 128e3)) * 1.15)},AVERAGE-BANDWIDTH=${l.bitrate + (s.audio == null ? 0 : 128e3)},RESOLUTION=${l.width}x${l.videoHeight},FRAME-RATE=${s.dto.frameRate.toFixed(3)},CODECS="${h264Codec(l.height, s.dto.frameRate)}${s.audio == null ? '' : ',mp4a.40.2'}"\nlevel/${l.id}.m3u8${q}\n`,
          )
          .join(''),
    )
  }
  const levelMatch = /^level\/(\d+)\.m3u8$/.exec(resource)
  if (levelMatch && s.mode === 'adaptive') {
    const level =
      s.dto.levels.find((l) => l.id === levelMatch[1]) ?? fail(404, 'This quality is unavailable.')
    const count = Math.ceil(s.dto.duration / CHUNK)
    return text(
      `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:${CHUNK}\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-INDEPENDENT-SEGMENTS\n` +
        Array.from(
          { length: count },
          (_, i) =>
            `#EXTINF:${Math.min(CHUNK, s.dto.duration - i * CHUNK).toFixed(6)},\n../segment/${level.id}/${i}.ts${q}\n`,
        ).join('') +
        '#EXT-X-ENDLIST\n',
    )
  }
  const segment = /^segment\/(\d+)\/(\d+)\.ts$/.exec(resource),
    subtitle = /^subtitle\/(\d+)\.vtt$/.exec(resource)
  const remux = resource === 'remux.mp4' && s.mode === 'remux'
  if (!segment && !subtitle && !remux) fail(404, 'Playback resource unavailable.')
  let args: string[], estimate: number, extension: 'ts' | 'vtt' | 'mp4', key: string, type: string
  if (segment && s.mode === 'adaptive') {
    const level =
        s.dto.levels.find((l) => l.id === segment[1]) ?? fail(404, 'This quality is unavailable.'),
      index = Number(segment[2])
    if (!Number.isSafeInteger(index) || index < 0 || index >= Math.ceil(s.dto.duration / CHUNK))
      fail(404, 'This segment is unavailable.')
    const start = index * CHUNK,
      length = Math.min(CHUNK, s.dto.duration - start)
    const filters = [
      ...(s.dto.hdr
        ? [
            'zscale=t=linear:npl=100',
            'format=gbrpf32le',
            'tonemap=tonemap=hable:desat=0',
            'zscale=p=bt709:t=bt709:m=bt709:r=tv',
          ]
        : []),
      `scale=${level.width}:${level.videoHeight}`,
      'setsar=1',
      'format=yuv420p',
    ]
    args = [
      '-ss',
      String(start),
      '-protocol_whitelist',
      'file,pipe',
      '-i',
      s.path,
      '-t',
      String(length),
      '-map',
      `0:${s.video}`,
      ...(s.audio != null ? ['-map', `0:${s.audio}`] : ['-an']),
      '-sn',
      '-dn',
      '-vf',
      filters.join(','),
      '-r',
      String(s.dto.frameRate),
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-profile:v',
      'high',
      '-level:v',
      (h264Level(level.height, s.dto.frameRate) / 10).toFixed(1),
      '-threads',
      '2',
      '-b:v',
      String(level.bitrate),
      '-maxrate',
      String(Math.ceil(level.bitrate * 1.15)),
      '-bufsize',
      String(level.bitrate * 2),
      '-g',
      String(Math.max(1, Math.round(s.dto.frameRate * 2))),
      '-keyint_min',
      String(Math.max(1, Math.round(s.dto.frameRate * 2))),
      '-sc_threshold',
      '0',
      '-flags',
      '+cgop',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-avoid_negative_ts',
      'disabled',
      '-output_ts_offset',
      String(start + 1.4),
      '-muxdelay',
      '0',
      '-muxpreload',
      '0',
      '-mpegts_copyts',
      '1',
      '-f',
      'mpegts',
    ]
    estimate = Math.ceil((((level.bitrate + 128e3) * length) / 8) * 1.8) + 1048576
    extension = 'ts'
    type = 'video/mp2t'
    key = `segment-v2|${s.fingerprint}|${s.audio}|${level.id}|${index}`
  } else if (subtitle) {
    const track =
      s.dto.subtitles.find((t) => t.index === Number(subtitle[1]) && t.supported) ??
      fail(404, 'This subtitle format requires a different renderer.')
    args = [
      '-protocol_whitelist',
      'file,pipe',
      '-i',
      s.path,
      '-map',
      `0:${track.index}`,
      '-vn',
      '-an',
      '-c:s',
      'webvtt',
      '-f',
      'webvtt',
    ]
    estimate = 3145728
    extension = 'vtt'
    type = 'text/vtt; charset=utf-8'
    key = `subtitle-v1|${s.fingerprint}|${track.index}`
  } else if (remux) {
    const start = s.dto.startTime
    if (!Number.isFinite(start) || start < 0 || start >= s.dto.duration)
      fail(400, 'Choose a valid playback position.')
    if (head) return new Response(null, { headers: headers('video/mp4') })
    const release = await manager(store).cache.worker(request.signal)
    try {
      authorized(store, profile, device, sessionId)
    } catch (error) {
      release()
      throw error
    }
    const child = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-format_whitelist',
        LOCAL_MEDIA_FORMATS,
        '-ss',
        String(start),
        '-protocol_whitelist',
        'file,pipe',
        '-i',
        s.path,
        '-map',
        `0:${s.video}`,
        ...(s.audio != null ? ['-map', `0:${s.audio}`] : ['-an']),
        '-sn',
        '-dn',
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-movflags',
        'frag_keyframe+empty_moov+default_base_moof',
        '-f',
        'mp4',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let closed = false
    const finish = () => {
      if (closed) return
      closed = true
      request.signal.removeEventListener('abort', abort)
      clearTimeout(timeout)
      child.kill('SIGKILL')
      store.disposers.delete(finish)
    }
    store.disposers.add(finish)
    const abort = () => finish()
    const timeout = setTimeout(finish, Math.ceil((s.dto.duration - start + 120) * 1e3))
    request.signal.addEventListener('abort', abort, { once: true })
    child.stderr.on('data', () => {})
    child.once('error', finish)
    child.once('close', () => {
      finish()
      release()
    })
    child.stdout.once('close', finish)
    return new Response(Readable.toWeb(child.stdout) as ReadableStream, {
      headers: headers('video/mp4'),
    })
  } else return fail(404, 'This playback mode cannot serve that resource.')
  const cache = manager(store).cache
  const entry = await cache.get(
    digest(key),
    extension,
    estimate,
    (path, signal) =>
      processFile(
        'ffmpeg',
        ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args, 'pipe:1'],
        signal,
        remux ? 12e4 : 6e4,
        2e6,
        { path, maximum: Math.floor(estimate / 4096) * 4096 },
      ).then(() => {}),
    request.signal,
  )
  try {
    authorized(store, profile, device, sessionId)
  } catch (error) {
    cache.releaseEntry(entry)
    throw error
  }
  return new Response(cache.stream(entry, head), {
    headers: {
      ...headers(type),
      'Content-Length': String(entry.size),
      'X-Lantern-Cache': 'derived',
    },
  })
}
export function playbackStats(store: Store) {
  return manager(store).cache.stats()
}
export function recordPlaybackMetrics(
  store: Store,
  profile: Profile,
  device: string,
  sessionId: string,
  metrics: {
    firstFrameMs: number | null
    stalls: number
    bandwidth: number
    buffer: number
    quality: number
    droppedFrames: number
    position: number
  },
) {
  const s = authorized(store, profile, device, sessionId),
    file = store.one('SELECT title_id FROM files WHERE id=?', s.dto.fileId)!
  store.run(
    `INSERT INTO playback_metrics (session_id,profile_id,title_id,file_id,mode,first_frame_ms,stalls,bandwidth,buffer_seconds,quality,dropped_frames,position) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
 ON CONFLICT(session_id) DO UPDATE SET first_frame_ms=COALESCE(playback_metrics.first_frame_ms,excluded.first_frame_ms),stalls=MAX(playback_metrics.stalls,excluded.stalls),bandwidth=excluded.bandwidth,buffer_seconds=excluded.buffer_seconds,quality=excluded.quality,dropped_frames=MAX(playback_metrics.dropped_frames,excluded.dropped_frames),position=excluded.position,updated_at=CURRENT_TIMESTAMP`,
    sessionId,
    profile.id,
    file.title_id,
    s.dto.fileId,
    s.mode,
    metrics.firstFrameMs,
    metrics.stalls,
    metrics.bandwidth,
    metrics.buffer,
    metrics.quality,
    metrics.droppedFrames,
    Math.min(metrics.position, s.dto.duration),
  )
}
export function recentPlaybackMetrics(store: Store, profile: Profile) {
  return store.all(
    `SELECT m.session_id id,m.title_id titleId,t.name titleName,m.mode,m.first_frame_ms firstFrameMs,m.stalls,m.bandwidth,m.buffer_seconds buffer,m.quality,m.dropped_frames droppedFrames,m.position,m.updated_at updatedAt FROM playback_metrics m JOIN titles t ON t.id=m.title_id WHERE m.profile_id=? AND m.updated_at>=datetime('now','-30 days') AND (? IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?)) ORDER BY m.updated_at DESC,m.rowid DESC LIMIT 100`,
    profile.id,
    profile.ageLimit,
    profile.ageLimit,
  )
}
