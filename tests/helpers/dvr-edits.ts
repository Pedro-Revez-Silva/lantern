// Real-media fixtures for trimmed recording copies. FFmpeg generates a short
// HLS programme whose video frames carry their frame number as a 16-bit bar
// code (top 24 rows), two alternate AAC tracks at distinct pitches and WebVTT
// cues at known times. The programme is captured by the production DVR worker
// from the local fixture origin, so trims operate on a genuine archive.
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, readdir, readFile, writeFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tvFixture } from './tv.ts'
import { refreshTv } from '../../src/server/tv.ts'
import { scheduleRecording, startDvr, recordingDetails, settleDvr } from '../../src/server/dvr.ts'
import { handleRequest } from '../../src/server/http.ts'
import type { Store } from '../../src/server/store.ts'
import { settleDvrEdits } from '../../src/server/dvr-edits.ts'

export const run = promisify(execFile)
export const FPS = 24

export type SourceOptions = {
  seconds?: number
  /** Adds a 160x90 lower-quality rung and an audio-only duplicate variant. */
  ladder?: boolean
  /** One variant with its own muxed audio and no alternate audio. */
  muxed?: boolean
  segment?: 'mpegts' | 'fmp4'
  aes?: boolean
  subtitles?: boolean
  hdr?: boolean
  interlaced?: boolean
  /** Replace the Portuguese rendition with packed (raw ADTS) audio segments. */
  packedAudio?: boolean
}

export const bars = (width = 320) =>
  `geq=lum='if(lt(Y\\,24)\\,if(mod(floor(N/pow(2\\,floor(X/${width / 16})))\\,2)\\,235\\,16)\\,lum(X\\,Y))':cb='if(lt(Y\\,24)\\,128\\,cb(X\\,Y))':cr='if(lt(Y\\,24)\\,128\\,cr(X\\,Y))'`

/** Generates an HLS programme into `dir`; returns its files keyed by name. */
export async function generateSource(dir: string, o: SourceOptions = {}) {
  const seconds = o.seconds ?? 16
  await mkdir(dir, { recursive: true })
  const args = [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    `testsrc2=s=320x180:r=${FPS}:d=${seconds},${bars()}${o.hdr ? ',setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc' : ''}`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=440:sample_rate=48000:duration=${seconds}`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=880:sample_rate=48000:duration=${seconds}`,
  ]
  const videos = o.ladder ? 2 : 1
  if (o.ladder) args.push('-filter_complex', '[0:v]split=2[v0][v1];[v1]scale=160:90[v1s]')
  if (o.ladder) args.push('-map', '[v0]', '-map', '[v1s]')
  else args.push('-map', '0:v')
  args.push('-map', '1:a')
  if (!o.muxed) args.push('-map', '2:a')
  args.push(
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-threads',
    '1',
    '-g',
    '48',
    '-keyint_min',
    '48',
    '-sc_threshold',
    '0',
    '-bf',
    '2',
    '-c:a',
    'aac',
    '-ac',
    '1',
  )
  if (o.interlaced) args.push('-x264-params', 'interlaced=1:tff=1', '-flags', '+ildct+ilme')
  if (o.aes) {
    await writeFile(join(dir, 'key.bin'), Buffer.alloc(16, 0x2a))
    await writeFile(join(dir, 'keyinfo'), `key.bin\n${join(dir, 'key.bin')}\n`)
    args.push('-hls_key_info_file', join(dir, 'keyinfo'))
  }
  if (o.segment === 'fmp4')
    args.push('-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4')
  const streams = o.muxed
    ? ['v:0,a:0']
    : [...Array.from({ length: videos }, (_, i) => `v:${i}`), 'a:0', 'a:1']
  args.push(
    '-f',
    'hls',
    '-hls_time',
    '2',
    '-hls_playlist_type',
    'vod',
    '-var_stream_map',
    streams.join(' '),
    '-hls_segment_filename',
    join(dir, `s%v_%03d.${o.segment === 'fmp4' ? 'm4s' : 'ts'}`),
    join(dir, 'p%v.m3u8'),
  )
  await run('ffmpeg', args)
  // Start of the first decoded video frame, for the WebVTT timestamp map.
  const first = (await readdir(dir)).find((n) => /^s0_000\./.test(n))!
  let probeTarget = join(dir, first)
  if (o.segment === 'fmp4') {
    const init = (await readdir(dir)).find((n) => n.includes('init'))!
    probeTarget = join(dir, 'probe.mp4')
    await writeFile(
      probeTarget,
      Buffer.concat([await readFile(join(dir, init)), await readFile(join(dir, first))]),
    )
  }
  const startPts = o.aes
    ? 0
    : Math.round(
        Number(
          (
            await run('ffprobe', [
              '-v',
              'error',
              '-select_streams',
              'v:0',
              '-show_entries',
              'stream=start_time',
              '-of',
              'csv=p=0',
              probeTarget,
            ])
          ).stdout
            .trim()
            .split(/\s+/)[0],
        ) * 90000,
      )
  const audio = (i: number) => `p${videos + i}.m3u8`
  if (o.packedAudio) {
    // Raw ADTS segments, the "packed audio" HLS form trims do not support.
    await run('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=880:sample_rate=48000:duration=${seconds}`,
      '-c:a',
      'aac',
      '-ac',
      '1',
      '-f',
      'adts',
      join(dir, 'packed.aac'),
    ])
    await writeFile(
      join(dir, audio(1)),
      `#EXTM3U\n#EXT-X-TARGETDURATION:${seconds}\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:${seconds}.0,\npacked.aac\n#EXT-X-ENDLIST\n`,
    )
  }
  if (o.subtitles) {
    let playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-PLAYLIST-TYPE:VOD\n'
    for (let w = 0; w * 4 < seconds; w++) {
      let body = `WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:${startPts},LOCAL:00:00:00.000\n\n`
      if (w === 0) body += 'STYLE\n::cue { color: yellow }\n\n'
      for (let i = w * 4; i < Math.min(seconds, w * 4 + 4); i++)
        body += `cue-${i}\n${vtt(i + 0.25)} --> ${vtt(i + 0.75)}${i % 2 ? ' line:0 align:start' : ''}\n${i === 5 ? '<i>Cue 5</i>\nsecond line' : `Cue ${i}`}\n\n`
      await writeFile(join(dir, `subs_${w}.vtt`), body)
      playlist += `#EXTINF:${Math.min(4, seconds - w * 4).toFixed(3)},\nsubs_${w}.vtt\n`
    }
    await writeFile(join(dir, 'subs.m3u8'), playlist + '#EXT-X-ENDLIST\n')
  }
  const lines = ['#EXTM3U', '#EXT-X-VERSION:6']
  const sub = o.subtitles ? ',SUBTITLES="subs"' : ''
  if (!o.muxed) {
    lines.push(
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="1",URI="${audio(0)}"`,
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Português",LANGUAGE="pt",AUTOSELECT=YES,CHARACTERISTICS="public.accessibility.describes-video",CHANNELS="1",URI="${audio(1)}"`,
    )
  }
  if (o.subtitles)
    lines.push(
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Português (Portugal)",LANGUAGE="pt-PT",DEFAULT=NO,AUTOSELECT=YES,URI="subs.m3u8"',
    )
  const group = o.muxed ? '' : ',AUDIO="aud"'
  lines.push(
    `#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=320x180,CODECS="avc1.640014,mp4a.40.2"${group}${sub},CLOSED-CAPTIONS=NONE`,
    'p0.m3u8',
  )
  if (o.ladder)
    lines.push(
      `#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=160x90,CODECS="avc1.64000b,mp4a.40.2"${group}${sub},CLOSED-CAPTIONS=NONE`,
      'p1.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=80000,CODECS="mp4a.40.2",AUDIO="aud"',
      audio(0),
    )
  await writeFile(join(dir, 'master.m3u8'), lines.join('\n') + '\n')
  const files = new Map<string, Buffer>()
  for (const name of await readdir(dir))
    if (!['keyinfo', 'probe.mp4', 'packed-src'].includes(name))
      files.set(name, await readFile(join(dir, name)))
  return { files, startPts }
}
const vtt = (s: number) =>
  `00:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}.${String(Math.round((s % 1) * 1000)).padStart(3, '0')}`

/** A TV fixture with a captured, stable (window ended) recording of a generated programme. */
export async function capturedFixture(t: TestContext, o: SourceOptions = {}, persistent = true) {
  const f = await tvFixture(t, persistent)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
  ;(f.store.options as Record<string, unknown>).recordingEditsRoot = join(f.root, 'edit-work')
  f.store.options.iptvGuide = undefined
  t.after(async () => {
    await settleDvrEdits(f.store)
  })
  const media = join(f.root, 'media')
  const source = await generateSource(media, o)
  for (const [name, data] of source.files) f.state.resources.set(`/src/${name}`, data)
  f.state.root = '/src/master.m3u8'
  await refreshTv(f.store, true)
  const recording = await capture(f.store, f.owner, f.channel.id)
  return { ...f, recording, startPts: source.startPts, media }
}
export async function capture(
  store: Store,
  owner: Parameters<typeof scheduleRecording>[1],
  channel: string,
) {
  const scheduled = await scheduleRecording(store, owner, channel, { durationSeconds: 120 })
  startDvr(store).wake()
  await waitFor(() =>
    ['complete', 'partial', 'failed', 'blocked'].includes(
      recordingDetails(store, owner, scheduled.id).state,
    ),
  )
  await settleDvr(store)
  const saved = recordingDetails(store, owner, scheduled.id)
  assert.ok(saved.available, `capture failed: ${saved.state} ${saved.message}`)
  // The provider ended early; the window has now passed so capture cannot resume.
  store.run('UPDATE dvr_recordings SET ends_at=? WHERE id=?', Date.now() - 1000, saved.id)
  return saved.id
}
export async function waitFor(check: () => boolean | Promise<boolean>, timeout = 60000, what = '') {
  const end = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() > end) assert.fail(`Timed out waiting ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

/** Concatenated bytes of one archive track, fetched through the production archive API. */
export async function trackBytes(store: Store, request: (path: string) => Request, uri: string) {
  const playlist = await (await handleRequest(store, request(uri.replace(/^\/api\//, '')))).text()
  const parts: Buffer[] = [],
    durations: number[] = []
  for (const line of playlist.split('\n')) {
    if (line.startsWith('#EXTINF:')) durations.push(Number(line.slice(8).split(',')[0]))
    if (!line.startsWith('/api/')) continue
    const response = await handleRequest(store, request(line.slice(5)))
    assert.equal(response.status, 200, line)
    parts.push(Buffer.from(await response.arrayBuffer()))
  }
  return { playlist, bytes: Buffer.concat(parts), parts, durations }
}
/** Frame numbers decoded from the bar code of every frame of a TS/MP4 file. */
export async function frameNumbers(file: string, width = 320) {
  const { stdout } = await run(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      file,
      '-vf',
      `crop=${width}:24:0:0,scale=16:1:flags=area,format=gray`,
      '-fps_mode',
      'passthrough',
      '-f',
      'rawvideo',
      '-',
    ],
    { encoding: 'buffer', maxBuffer: 64 * 1048576 },
  )
  const out: number[] = []
  for (let i = 0; i + 16 <= stdout.length; i += 16) {
    let v = 0
    for (let k = 0; k < 16; k++) if (stdout[i + k] > 128) v |= 1 << k
    out.push(v)
  }
  return out
}
/** Dominant tone (Hz) and duration of the first audio stream, from decoded PCM zero crossings. */
export async function tone(file: string) {
  const { stdout } = await run(
    'ffmpeg',
    ['-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', '48000', '-f', 's16le', '-'],
    { encoding: 'buffer', maxBuffer: 64 * 1048576 },
  )
  const samples = new Int16Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.length / 2))
  // Rising crossings with hysteresis, over the audible span only, so encoder
  // noise in padded silence cannot pass for a tone.
  let crossings = 0,
    low = false,
    first = -1,
    last = -1
  for (let i = 0; i < samples.length; i++) {
    if (samples[i] < -1500) low = true
    else if (samples[i] > 1500 && low) {
      low = false
      crossings++
      if (first < 0) first = i
      last = i
    }
  }
  const seconds = samples.length / 48000,
    audible = (last - first) / 48000
  return { hz: audible > 0 ? (crossings - 1) / audible : 0, seconds, audible }
}
export async function scratchDir(t: TestContext, name: string) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, name))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}
