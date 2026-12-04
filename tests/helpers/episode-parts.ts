/**
 * Generated media and production-route helpers for reviewed multipart episodes.
 * Every picture carries its own 16-bit id (8×2 bright/dark blocks), so decoded
 * output proves exactly which source pictures played, in which order.
 */
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { execFile } from 'node:child_process'
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { handleRequest } from '../../src/server/http.ts'
import { scanLibrary } from '../../src/server/library.ts'
import { bindingFixture } from './file-bindings.ts'

const exec = promisify(execFile)
export const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
export async function command(name: string, args: string[], binary = false) {
  const r = await exec(name, args, {
    encoding: binary ? 'buffer' : 'utf8',
    maxBuffer: 64 * 1048576,
    timeout: 120000,
  })
  return r.stdout as unknown as string & Buffer
}

export type PartsVideo = {
  path: string
  frames: number
  rate: string
  base: number
  /** Seconds of picture content (frames / rate). */
  seconds: number
  hash: string
}
/**
 * One id-encoded file. `audio` lists per-track chirp start frequencies (each
 * track distinguishable); `subtitles` adds embedded subrip cues (Matroska).
 */
export async function partsVideo(
  path: string,
  options: {
    frames: number
    rate: string
    base: number
    origin?: number
    lead?: number
    tail?: number
    audio?: number[]
    size?: string
    subtitles?: { start: number; end: number; text: string }[]
    /** Write MPEG-TS content (whatever the extension). */
    transport?: boolean
    /** Variable frame timing: every `vfr`-th frame lasts twice as long. */
    vfr?: number
  },
) {
  await mkdir(dirname(path), { recursive: true })
  const [n, d = 1] = options.rate.split('/').map(Number),
    seconds = (options.frames * d) / n,
    videoTimescale = n * 1000,
    origin = options.origin ?? 0,
    lead = options.lead ?? 0,
    tail = options.tail ?? 0,
    audio = options.audio ?? [440],
    size = options.size ?? '160x120'
  const srt = options.subtitles ? `${path}.fixture.srt` : null
  if (srt)
    await writeFile(
      srt,
      options
        .subtitles!.map((c, i) => `${i + 1}\n${stamp(c.start)} --> ${stamp(c.end)}\n${c.text}\n`)
        .join('\n'),
    )
  const vfrDuration = options.vfr
    ? (Array.from({ length: options.frames }, (_, k) =>
        k % options.vfr! === options.vfr! - 1 ? 2 : 1,
      ).reduce((a, b) => a + b, 0) *
        d) /
      n
    : seconds
  const selection = options.vfr ? `select='not(eq(mod(n,${options.vfr + 1}),${options.vfr}))',` : ''
  const video = `color=c=gray:s=${size}:r=${options.rate}:d=${vfrDuration},${selection}format=yuv420p,geq=lum='if(bitand(N+${options.base}\\,pow(2\\,floor(X*8/W)+8*floor(Y*2/H)))\\,220\\,30)':cb=128:cr=128`
  const container = options.transport ? 'mpegts' : path.endsWith('.mkv') ? 'matroska' : 'mp4'
  const raw = options.transport ? `${path}.raw.mkv` : path
  await command('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-itsoffset',
    String(origin + lead),
    '-i',
    video,
    ...audio.flatMap((f) => [
      '-f',
      'lavfi',
      '-itsoffset',
      String(origin),
      '-i',
      `aevalsrc=0.125*sin(2*PI*(${f}*t+10*t*t)):s=48000:d=${vfrDuration + lead + tail}`,
    ]),
    ...(srt ? ['-i', srt] : []),
    '-copyts',
    '-map',
    '0:v',
    ...audio.flatMap((_, i) => ['-map', `${i + 1}:a`]),
    ...(srt
      ? ['-map', `${audio.length + 1}:s`, '-c:s', container === 'mp4' ? 'mov_text' : 'subrip']
      : []),
    '-c:v',
    'libx264',
    '-x264-params',
    `fps=${options.rate}`,
    '-preset',
    'ultrafast',
    '-threads',
    '1',
    '-bf',
    '2',
    '-g',
    '36',
    '-keyint_min',
    '36',
    '-sc_threshold',
    '0',
    '-enc_time_base:v',
    `1:${videoTimescale}`,
    '-fps_mode',
    'passthrough',
    '-video_track_timescale',
    String(videoTimescale),
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    ...audio.flatMap((_, i) => [
      `-metadata:s:a:${i}`,
      `language=${['eng', 'por', 'spa', 'fra'][i % 4]}`,
    ]),
    '-f',
    options.transport ? 'matroska' : container,
    '-y',
    raw,
  ])
  if (options.transport)
    await command('ffmpeg', [
      '-v',
      'error',
      '-copyts',
      '-i',
      raw,
      '-map',
      '0',
      '-c',
      'copy',
      '-mpegts_copyts',
      '1',
      '-f',
      'mpegts',
      '-y',
      path,
    ])
  if (srt) await import('node:fs/promises').then((fs) => fs.rm(srt, { force: true }))
  if (options.transport) await import('node:fs/promises').then((fs) => fs.rm(raw, { force: true }))
  return {
    path,
    frames: options.frames,
    rate: options.rate,
    base: options.base,
    seconds,
    hash: sha(await readFile(path)),
  } satisfies PartsVideo
}
function stamp(value: number) {
  const ms = Math.round(value * 1000)
  return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0')}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`
}

/** Picture ids of every decoded frame (optionally of a cropped region). */
export async function frameIds(
  file: string,
  crop?: { width: number; height: number; x: number; y: number },
) {
  const bytes = Buffer.from(
    await command(
      'ffmpeg',
      [
        '-v',
        'error',
        '-i',
        file,
        '-map',
        '0:v:0',
        '-vf',
        [
          crop ? `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}` : null,
          'scale=8:2:flags=area',
        ]
          .filter(Boolean)
          .join(','),
        '-fps_mode',
        'passthrough',
        '-pix_fmt',
        'gray',
        '-f',
        'rawvideo',
        '-',
      ],
      true,
    ),
  )
  const ids: number[] = []
  for (let n = 0; n < bytes.length; n += 16) {
    let id = 0
    for (let bit = 0; bit < 16; bit++) if (bytes[n + bit] > 128) id |= 1 << bit
    ids.push(id)
  }
  return ids
}
export async function frameTimes(file: string) {
  const out = JSON.parse(
    String(
      await command('ffprobe', [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_frames',
        '-show_entries',
        'frame=best_effort_timestamp',
        '-of',
        'json',
        file,
      ]),
    ),
  )
  return (out.frames as { best_effort_timestamp: number }[]).map((f) =>
    Number(f.best_effort_timestamp),
  )
}
/** Decoded stereo PCM sample count of the first audio stream. */
export async function audioSamples(file: string) {
  const pcm = Buffer.from(
    await command(
      'ffmpeg',
      ['-v', 'error', '-i', file, '-map', '0:a:0', '-f', 's16le', '-ac', '2', '-ar', '48000', '-'],
      true,
    ),
  )
  return pcm.length / 4
}
/** Zero crossings in [at, at+length) of decoded mono PCM: identifies the chirp and its time. */
export async function crossings(file: string, at: number, length: number) {
  const pcm = Buffer.from(
    await command(
      'ffmpeg',
      [
        '-v',
        'error',
        '-i',
        file,
        '-ss',
        String(at),
        '-map',
        '0:a:0',
        '-vn',
        '-ac',
        '1',
        '-ar',
        '48000',
        '-t',
        String(length),
        '-f',
        's16le',
        '-',
      ],
      true,
    ),
  )
  let count = 0,
    peak = 0
  for (let i = 2; i < pcm.length; i += 2) {
    if (pcm.readInt16LE(i - 2) <= 0 && pcm.readInt16LE(i) > 0) count++
    peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)))
  }
  return { count, peak }
}

/** A persistent production fixture (real HTTP mount, on-disk SQLite, scanned files). */
export async function partsFixture(
  t: TestContext,
  extra: Parameters<typeof bindingFixture>[1] extends infer O
    ? O extends { extra?: infer E }
      ? E
      : never
    : never = {},
) {
  const f = await bindingFixture(t, { persistent: true, extra })
  const request = (
    path: string,
    init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) =>
    handleRequest(
      f.store,
      new Request(`http://lantern.local${path.startsWith('/') ? path : `/api/${path}`}`, {
        method: init.method ?? 'GET',
        headers: {
          Cookie: `lantern_device=${f.raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'X-Lantern-Profile': f.ownerId,
          'Content-Type': 'application/json',
          ...init.headers,
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      }),
    )
  const rescan = () => scanLibrary(f.store)
  const episodeOf = (path: string) => {
    const row = f.store.one('SELECT * FROM files WHERE path=?', path)
    assert.ok(row, 'scanned ' + path)
    return row as { id: string; title_id: string; episode_id: string }
  }
  /** Browse → inspect → review → confirm, all through production routes. */
  const register = async (
    titleId: string,
    episodeId: string,
    fileIds: string[],
    mapping: { audio: { members: (number | null)[] }[]; captions?: { members: unknown[] }[] },
  ) => {
    const listed = await f.call(
      `manage/episode-parts?title=${encodeURIComponent(titleId)}&episode=${encodeURIComponent(episodeId)}`,
    )
    assert.equal(listed.status, 200, listed.text)
    for (const fileId of fileIds)
      assert.equal(
        listed.body.candidates.find((c: { fileId: string }) => c.fileId === fileId)?.refusal,
        null,
        'eligible ' + fileId + ': ' + listed.text,
      )
    assert.equal(listed.body.refusal, null, listed.text)
    const inspected = await f.call('manage/episode-parts/inspect', 'POST', {
      titleId,
      episodeId,
      fileIds,
    })
    assert.equal(inspected.status, 200, inspected.text)
    const review = await f.call('manage/episode-parts/reviews', 'POST', {
      titleId,
      episodeId,
      fileIds,
      audio: mapping.audio,
      captions: mapping.captions ?? [],
    })
    assert.equal(review.status, 200, review.text)
    const confirmed = await f.call(
      `manage/episode-parts/reviews/${review.body.id}/confirm`,
      'POST',
      {
        digest: review.body.digest,
        acknowledged: true,
      },
    )
    assert.equal(confirmed.status, 200, confirmed.text)
    return {
      listed: listed.body,
      inspected: inspected.body,
      review: review.body,
      receipt: confirmed.body,
    }
  }
  const versions = async (titleId: string, episodeId: string) => {
    const r = await f.call(
      `media-versions/${encodeURIComponent(titleId)}?episode=${encodeURIComponent(episodeId)}`,
    )
    assert.equal(r.status, 200, r.text)
    return r.body
  }
  /** Start (with the explicit contract) and confirm ownership, as current clients do. */
  const open = async (
    titleId: string,
    episodeId: string,
    version: any,
    extra: Record<string, unknown> = {},
  ) => {
    const start = await f.call(`media-versions/${encodeURIComponent(titleId)}/playback`, 'POST', {
      episodeId,
      fileId: version.fileId,
      partsId: version.partsId,
      partsContract: 1,
      mode: 'auto',
      ...extra,
    })
    assert.equal(start.status, 200, start.text)
    const owned = await f.call(`playback/${start.body.id}/ownership`, 'POST', {})
    assert.equal(owned.status, 200, owned.text)
    return owned.body
  }
  const fetchBytes = async (url: string, headers: Record<string, string> = {}) => {
    const response = await request(url, { headers })
    return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()), response }
  }
  return { ...f, request, rescan, episodeOf, register, versions, open, fetchBytes }
}
export type PartsFixture = Awaited<ReturnType<typeof partsFixture>>

/** Fetches one cut through the production route and saves it for decoding. */
export async function cut(
  f: PartsFixture,
  session: any,
  level: string,
  index: number,
  dir: string,
) {
  const r = await f.fetchBytes(
    `/api/playback/${session.id}/segment/${level}/${index}.ts?profile=${encodeURIComponent(f.ownerId)}`,
  )
  assert.equal(r.status, 200, r.bytes.toString().slice(0, 300))
  const path = join(dir, `cut-${session.id.slice(0, 6)}-${level}-${index}.ts`)
  await writeFile(path, r.bytes)
  return path
}
export async function playlist(f: PartsFixture, session: any, level: string) {
  const r = await f.fetchBytes(
    `/api/playback/${session.id}/level/${level}.m3u8?profile=${encodeURIComponent(f.ownerId)}`,
  )
  assert.equal(r.status, 200)
  const text = r.bytes.toString()
  return [...text.matchAll(/#EXTINF:([0-9.]+),/g)].map((m) => Number(m[1]))
}
