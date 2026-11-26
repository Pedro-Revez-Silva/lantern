/**
 * Reproducible original media for reviewed two-episode ranges
 * (docs/combined-episode-segments.md). Everything is generated locally by
 * FFmpeg from lavfi sources; no external or personal media.
 *
 * One QuickTime file, 320x180 H.264 (CFR 12 fps, GOP 24, two B-frames), two
 * PCM audio tracks and one mov_text track. The video starts at 2.5 s and both
 * audio tracks at 2.25 s, so the container (source) clock starts 0.25 s before
 * the first frame. Every frame carries its global index as a 12-bit strip in
 * the top third and its part as a luma level below:
 *
 *   part   frames    luma  track 1  track 2   source clock
 *   pre    0–20       40   2000 Hz  2500 Hz   0.25–2.0
 *   A      21–179     90    440 Hz   550 Hz   2.0–15.25     (episode 1)
 *   gap    180–209   130   1000 Hz  1200 Hz   15.25–17.75
 *   B      210–330   170    660 Hz   770 Hz   17.75–27.8333 (episode 2)
 *   tail   331–366   210   1500 Hz  1800 Hz   27.8333–30.8333
 *
 * Every cut is a non-keyframe, and neither range is a multiple of eight
 * seconds (A = 13.25 s, B = 10.0833 s), so both have shortened final chunks.
 *
 * `MULTI_PARTS` is a second layout of the same recipe for more than two
 * ranges (docs/combined-episode-segments.md): four episode parts A–D with a
 * head, a gap after A, NO gap between B and C, a gap after C and a tail, each
 * with its own luma and tones. Its captions are derived from its parts.
 */
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { Store, id, digest } from '../../src/server/store.ts'
import { active, attachAccount, createAccount, selectProfile } from '../../src/server/domain.ts'
import { handleRequest } from '../../src/server/http.ts'
import { scanLibrary } from '../../src/server/library.ts'
import type { CombinedDirectoryPage, CombinedPreview } from '../../src/lib/combined-episodes.ts'
import type { PlaybackSession } from '../../src/lib/types.ts'

const run = promisify(execFile)

export type Part = {
  name: string
  first: number
  end: number
  luma: number
  tones: readonly [number, number]
}
export const PARTS = [
  { name: 'pre', first: 0, end: 21, luma: 40, tones: [2000, 2500] },
  { name: 'A', first: 21, end: 180, luma: 90, tones: [440, 550] },
  { name: 'gap', first: 180, end: 210, luma: 130, tones: [1000, 1200] },
  { name: 'B', first: 210, end: 331, luma: 170, tones: [660, 770] },
  { name: 'tail', first: 331, end: 367, luma: 210, tones: [1500, 1800] },
] as const
export const FPS = 12
/** Source-clock time of frame k (the clock starts 0.25 s before the first frame). */
export const clockOf = (k: number) => 0.25 + k / FPS
/** Operator ranges on the source clock: exactly the A and B parts. */
export const RANGE_A = { start: 2.0, end: 15.25 }
export const RANGE_B = { start: 17.75, end: 27.833333 }

/**
 *   part   frames    luma  track 1  track 2   source clock
 *   pre    0–17       20   2080 Hz  2600 Hz   0.25–1.75
 *   A      18–89      50    400 Hz   500 Hz   1.75–7.75      (6 s, one chunk)
 *   gap1   90–116     80   1120 Hz  1400 Hz   7.75–10.0
 *   B      117–210   110    640 Hz   800 Hz   10.0–17.8333   (7.8333 s)
 *   C      211–321   140   1360 Hz  1700 Hz   17.8333–27.0833 (adjacent to B; 8 + 1.25 s)
 *   gap2   322–345   170   1840 Hz  2300 Hz   27.0833–29.0833
 *   D      346–419   200    880 Hz  1100 Hz   29.0833–35.25  (6.1667 s)
 *   tail   420–443   230   1600 Hz  2000 Hz   35.25–37.25
 *
 * Every cut is a non-keyframe (GOP 24).
 */
export const MULTI_PARTS: readonly Part[] = [
  { name: 'pre', first: 0, end: 18, luma: 20, tones: [2080, 2600] },
  { name: 'A', first: 18, end: 90, luma: 50, tones: [400, 500] },
  { name: 'gap1', first: 90, end: 117, luma: 80, tones: [1120, 1400] },
  { name: 'B', first: 117, end: 211, luma: 110, tones: [640, 800] },
  { name: 'C', first: 211, end: 322, luma: 140, tones: [1360, 1700] },
  { name: 'gap2', first: 322, end: 346, luma: 170, tones: [1840, 2300] },
  { name: 'D', first: 346, end: 420, luma: 200, tones: [880, 1100] },
  { name: 'tail', first: 420, end: 444, luma: 230, tones: [1600, 2000] },
]
/** Operator ranges on the source clock for the A–D parts of `MULTI_PARTS`. */
export const MULTI_RANGES = {
  A: { start: 1.75, end: 7.75 },
  B: { start: 10.0, end: 17.833333 },
  C: { start: 17.833333, end: 27.083333 },
  D: { start: 29.083333, end: 35.25 },
} as const

const EMBEDDED = [
  [0.5, 1.5, 'PRE-ONLY'],
  [1.0, 2.5, 'PRE-TO-A'],
  [5.0, 6.0, 'A-INSIDE'],
  [15.0, 15.6, 'A-TO-GAP'],
  [15.8, 17.2, 'GAP-ONLY'],
  [17.5, 18.0, 'GAP-TO-B'],
  [20.0, 21.0, 'B-INSIDE'],
  [27.5, 28.0, 'B-TO-TAIL'],
  [28.5, 29.5, 'TAIL-ONLY'],
] as const
const srtTime = (s: number) => {
  const ms = Math.round(s * 1000)
  return `00:${String(Math.floor(ms / 60000)).padStart(2, '0')}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`
}
type Cue = readonly [number, number, string]
/** One cue inside every part and one across every cut, named after the parts. */
const partCues = (parts: readonly Part[]): Cue[] =>
  parts.flatMap((p, i): Cue[] => {
    const inside: Cue = [
      clockOf(p.first) + 0.25,
      clockOf(p.first) + 0.75,
      `${p.name.toUpperCase()}-INSIDE`,
    ]
    const next = parts[i + 1]
    return next
      ? [
          inside,
          [
            clockOf(p.end) - 0.25,
            clockOf(p.end) + 0.25,
            `${p.name.toUpperCase()}-TO-${next.name.toUpperCase()}`,
          ],
        ]
      : [inside]
  })
const srt = (prefix: string, cues: readonly Cue[] = EMBEDDED) =>
  cues
    .map(([a, b, text], i) => `${i + 1}\n${srtTime(a)} --> ${srtTime(b)}\n${prefix}${text}\n`)
    .join('\n')
const vtt = (prefix: string, cues: readonly Cue[] = EMBEDDED) =>
  'WEBVTT\n\nNOTE generated fixture\n\n' +
  cues
    .map(
      ([a, b, text]) =>
        `${srtTime(a).replace(',', '.')} --> ${srtTime(b).replace(',', '.')} line:10% align:start\n${prefix}${text}\n`,
    )
    .join('\n')

export const sha256 = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')

/**
 * Writes the combined source and its two sidecars; returns paths and the
 * recipe. The default `parts` reproduce the original two-range file exactly.
 */
export async function combinedSource(
  directory: string,
  name = 'Show.S01E01-E02',
  parts: readonly Part[] = PARTS,
) {
  await mkdir(directory, { recursive: true })
  const cues = parts === PARTS ? EMBEDDED : partCues(parts)
  const path = join(directory, `${name}.mov`),
    embedded = join(directory, `.${name}.embedded.srt`)
  await writeFile(embedded, srt('', cues))
  const strip = `if(lt(Y,H/3),if(mod(floor(N/pow(2,floor(X*12/W))),2),235,16),${parts
    .slice(0, -1)
    .map((p) => `if(lt(N,${p.end}),${p.luma},`)
    .join('')}${parts.at(-1)!.luma}${')'.repeat(parts.length - 1)})`
  const tone = (track: 0 | 1) => {
    const T = '(t-0.25)'
    const f = `${parts
      .slice(0, -1)
      .map((p) => `if(lt(${T},${(p.end / FPS).toFixed(10)}),${p.tones[track]},`)
      .join('')}${parts.at(-1)!.tones[track]}${')'.repeat(parts.length - 1)}`
    return `0.5*sin(2*PI*${T}*${f})`
  }
  const frames = parts.at(-1)!.end
  const args = [
    '-v',
    'error',
    '-itsoffset',
    '2.5',
    '-f',
    'lavfi',
    '-i',
    `color=c=black:s=320x180:r=${FPS}:d=${(frames / FPS).toFixed(10)},format=gray,geq=lum='${strip}',format=yuv420p`,
    '-itsoffset',
    '2.25',
    '-f',
    'lavfi',
    '-i',
    `aevalsrc=exprs='${tone(0)}':s=48000:d=${(frames / FPS + 0.25).toFixed(10)}`,
    '-itsoffset',
    '2.25',
    '-f',
    'lavfi',
    '-i',
    `aevalsrc=exprs='${tone(1)}':s=48000:d=${(frames / FPS + 0.25).toFixed(10)}`,
    '-itsoffset',
    '2.25',
    '-i',
    embedded,
    '-map',
    '0:v',
    '-map',
    '1:a',
    '-map',
    '2:a',
    '-map',
    '3:s',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-threads',
    '1',
    '-g',
    '24',
    '-bf',
    '2',
    // Preserve the authored nonzero video origin on FFmpeg 5 as well as 9.
    // Default CFR synchronization otherwise inserts 30 leading duplicates.
    '-fps_mode:v',
    'passthrough',
    '-c:a',
    'pcm_s16le',
    '-c:s',
    'mov_text',
    '-metadata:s:a:0',
    'language=eng',
    '-metadata:s:a:1',
    'language=por',
    '-metadata:s:s:0',
    'language=eng',
    '-y',
    path,
  ]
  await run('ffmpeg', args)
  const { rm } = await import('node:fs/promises')
  await rm(embedded, { force: true })
  const srtPath = join(directory, `${name}.en.srt`),
    vttPath = join(directory, `${name}.pt-PT.vtt`)
  await writeFile(srtPath, srt('SIDE-', cues))
  await writeFile(vttPath, vtt('VTT-', cues))
  const { stdout: version } = await run('ffmpeg', ['-version'])
  return {
    path,
    srtPath,
    vttPath,
    recipe: { ffmpeg: version.split('\n')[0], args },
  }
}

/** A plain one-episode file (an ordinary version). */
export async function plainEpisode(path: string, seconds = 6) {
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    `color=c=gray:s=160x90:r=12:d=${seconds}`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=300:sample_rate=48000:duration=${seconds}`,
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-threads',
    '1',
    '-c:a',
    'aac',
    '-y',
    path,
  ])
  return path
}

const W = 192,
  H = 108
/** Decoded frames of a media file: global frame index (strip) and part luma. */
export function decodeFrames(path: string) {
  const raw = execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      path,
      '-map',
      '0:v:0',
      '-vf',
      `scale=${W}:${H}:flags=neighbor`,
      '-f',
      'rawvideo',
      '-pix_fmt',
      'gray',
      '-',
    ],
    { maxBuffer: 64e6 },
  )
  const out: { index: number; luma: number }[] = []
  for (let f = 0; f < raw.length / (W * H); f++) {
    const base = f * W * H
    let index = 0
    for (let b = 0; b < 12; b++)
      if (raw[base + Math.floor(H / 6) * W + Math.floor(((b + 0.5) * W) / 12)] > 128)
        index |= 1 << b
    out.push({ index, luma: raw[base + Math.floor(H * 0.75) * W + Math.floor(W / 2)] })
  }
  return out
}
/** Decoded mono 48 kHz samples of one audio stream. */
export function decodeAudio(path: string, stream = 0) {
  const raw = execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      path,
      '-map',
      `0:a:${stream}`,
      '-ac',
      '1',
      '-ar',
      '48000',
      '-f',
      'f32le',
      '-',
    ],
    { maxBuffer: 64e6 },
  )
  return new Float32Array(raw.buffer, raw.byteOffset, raw.length / 4)
}
/**
 * Hann-windowed Goertzel magnitude of `freq` in `samples`, normalised so a
 * 0.5-amplitude sine reads about 0.25. The window keeps a neighbouring tone's
 * spectral leakage far below the thresholds tests use.
 */
export function tone(samples: Float32Array, freq: number) {
  const k = 2 * Math.cos((2 * Math.PI * freq) / 48000),
    n = samples.length
  let a = 0,
    b = 0,
    weight = 0
  for (let i = 0; i < n; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / Math.max(1, n - 1))
    weight += w
    const c = samples[i] * w + k * a - b
    b = a
    a = c
  }
  return Math.sqrt(Math.max(0, a * a + b * b - k * a * b)) / Math.max(1, weight)
}
/** First presentation time of each stream (video, audio) in an MPEG-TS chunk. */
export function startTimes(path: string) {
  const out = execFileSync('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'stream=codec_type,start_time',
    '-of',
    'csv=p=0',
    path,
  ]).toString()
  const rows = out
    .trim()
    .split('\n')
    .map((l) => l.split(','))
  return {
    video: Number(rows.find((r) => r[0] === 'video')?.[1]),
    audio: Number(rows.find((r) => r[0] === 'audio')?.[1]),
  }
}

// ------------------------------------------------------------- HTTP fixture

export type Fixture = Awaited<ReturnType<typeof combinedFixture>>
/**
 * Production HTTP handler + file-backed SQLite: one native administrator, a
 * guest, a disabled and a restricted profile, series `show` (episodes e1–e4,
 * e3 with an ordinary scanned file) and the combined source in the library.
 */
export async function combinedFixture(
  t: TestContext,
  options: { scanFirst?: boolean; name?: string; parts?: readonly Part[] } = {},
) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'combined-episodes-'))
  const media = join(root, 'shows'),
    database = join(root, 'lantern.sqlite')
  await mkdir(join(media, 'Show'), { recursive: true })
  const store = new Store(database, {
    libraries: [{ id: 'shows', name: 'Shows', path: media, kind: 'series' }],
    playbackCacheRoot: join(root, 'cache'),
  })
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const admin = await createAccount(store, 'combined-admin', 'public-combined-fixture', 'Owner')
  const guest = await createAccount(store, 'combined-guest', 'public-combined-fixture', 'Guest')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 864e5)
  attachAccount(store, device, admin)
  attachAccount(store, device, guest)
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,disabled) VALUES ('dormant',?,'Dormant','blue',1)",
    admin,
  )
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('child',?,'Child','sage',6)",
    admin,
  )
  const ownerId = store.one('SELECT id FROM profiles WHERE account_id=? AND is_manager=1', admin)!
    .id as string
  const guestId = store.one('SELECT id FROM profiles WHERE account_id=?', guest)!.id as string
  await selectProfile(store, device, ownerId)
  store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating) VALUES ('show','Show','series',0,12),('other','Other show','series',2020,12)",
  )
  store.run(
    `INSERT INTO episodes VALUES ('show-e1','show',1,1,'Pilot'),('show-e2','show',1,2,'Second'),
     ('show-e3','show',1,3,'Third'),('show-e4','show',1,4,'Fourth'),('other-e1','other',1,1,'Elsewhere')`,
  )
  await plainEpisode(join(media, 'Show', 'Show.S01E03.mp4'))
  if (options.scanFirst !== false) await scanLibrary(store)
  const source = await combinedSource(join(media, 'Show'), options.name, options.parts)
  const hashes = {
    source: await sha256(source.path),
    srt: await sha256(source.srtPath),
    vtt: await sha256(source.vttPath),
  }
  const request = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const response = await handleRequest(
      store,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )
    const type = response.headers.get('Content-Type') ?? ''
    const data = type.includes('json')
      ? await response.json()
      : method === 'HEAD'
        ? null
        : Buffer.from(await response.arrayBuffer())
    return { status: response.status, data, headers: response.headers }
  }
  const json = async <T>(method: string, path: string, body?: unknown, status = 200) => {
    const result = await request(method, path, body)
    assert.equal(result.status, status, `${method} ${path}: ${JSON.stringify(result.data)}`)
    return result.data as T
  }
  const count = (table: string) => Number(store.one(`SELECT COUNT(*) n FROM ${table}`)!.n)
  return {
    store,
    root,
    media,
    database,
    device,
    raw,
    ownerId,
    guestId,
    source,
    hashes,
    request,
    json,
    count,
    owner: () => active(store, device),
  }
}

export async function candidate(f: Fixture) {
  const { libraries } = await f.json<{ libraries: { id: string; root: string }[] }>(
    'GET',
    'manage/combined-episodes/libraries',
  )
  assert.deepEqual(
    libraries.map((l) => l.id),
    ['shows'],
  )
  const top = await f.json<CombinedDirectoryPage>(
    'GET',
    `manage/combined-episodes/directories/${libraries[0].root}`,
  )
  const folder = top.entries.find((e) => e.kind === 'directory' && e.name === 'Show')!
  assert.ok(folder && folder.kind === 'directory')
  const page = await f.json<CombinedDirectoryPage>(
    'GET',
    `manage/combined-episodes/directories/${folder.token}`,
  )
  assert.equal(page.folder, 'Show')
  return page
}
export async function review(
  f: Fixture,
  extra: Record<string, unknown> = {},
  name = 'Show.S01E01-E02.mov',
) {
  const page = await candidate(f)
  const video = page.entries.find((e) => e.kind === 'video' && e.name === name)
  assert.ok(video && video.kind === 'video' && video.token, JSON.stringify(page.entries))
  return f.json<CombinedPreview>(
    'POST',
    'manage/combined-episodes/previews',
    {
      candidateId: video.token,
      titleId: 'show',
      ranges: [
        { episodeId: 'show-e1', ...RANGE_A },
        { episodeId: 'show-e2', ...RANGE_B },
      ],
      evidence: 'Checked boundaries in an external player.',
      ...extra,
    },
    201,
  )
}
export async function register(f: Fixture, name?: string) {
  const preview = await review(f, {}, name)
  const receipt = await f.json<{
    setId: string
    fileId: string
    segments: { segmentId: string; episodeId: string }[]
  }>('POST', `manage/combined-episodes/previews/${preview.id}/confirm`, {
    digest: preview.digest,
    acknowledge: true,
  })
  return { preview, receipt }
}
export const seg = (receipt: Awaited<ReturnType<typeof register>>['receipt'], episodeId: string) =>
  receipt.segments.find((s) => s.episodeId === episodeId)!.segmentId

export async function open(
  f: Fixture,
  episodeId: string,
  segmentId: string,
  extra: Record<string, unknown> = {},
) {
  const fileId = f.store.one(
    'SELECT file_id FROM episode_file_segments s JOIN combined_episode_sets c ON c.id=s.set_id WHERE s.id=?',
    segmentId,
  )!.file_id as string
  return f.json<PlaybackSession>('POST', 'media-versions/show/playback', {
    episodeId,
    fileId,
    segmentId,
    mode: 'auto',
    ...extra,
  })
}
export const api = (url: string) => url.replace(/^\/api\//, '')
export async function chunks(f: Fixture, session: PlaybackSession, level: string) {
  const playlist = (
    await f.request('GET', api(session.url).replace('master.m3u8', `level/${level}.m3u8`))
  ).data as Buffer
  const text = playlist.toString()
  const durations = [...text.matchAll(/#EXTINF:([\d.]+),/g)].map((m) => Number(m[1]))
  const uris = [...text.matchAll(/^\.\.\/(segment\/.+)$/gm)].map((m) => m[1])
  return { durations, uris, text }
}
export async function fetchChunk(f: Fixture, session: PlaybackSession, uri: string) {
  const result = await f.request('GET', `playback/${session.id}/${uri}`)
  assert.equal(result.status, 200, `${uri}: ${String(result.data)}`)
  const path = join(f.root, `chunk-${id()}.ts`)
  await writeFile(path, result.data as Buffer)
  return { path, headers: result.headers }
}
