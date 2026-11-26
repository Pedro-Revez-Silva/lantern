/** Internal renderer proof only; reviewed registration/routes/clients are pending. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { episodePartsClock, type EpisodePartClockInput } from '../src/server/episode-parts-clock.ts'
import { episodePartRender, checkEpisodePartFrames } from '../src/server/episode-parts-render.ts'
import { wholeVodClock } from '../src/server/vod-clock.ts'

const exec = promisify(execFile),
  sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
async function command(name: string, args: string[], binary = false) {
  const r = await exec(name, args, {
    encoding: binary ? 'buffer' : 'utf8',
    maxBuffer: 32 * 1048576,
    timeout: 60000,
  })
  assert.equal(String(r.stderr), '', name + ' error')
  return r.stdout
}
const probe = async (file: string) =>
  JSON.parse(
    String(
      await command('ffprobe', [
        '-v',
        'error',
        '-show_format',
        '-show_streams',
        '-show_packets',
        '-of',
        'json',
        file,
      ]),
    ),
  )
async function frameIds(file: string) {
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
        'scale=8:2:flags=area',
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
type Source = {
  path: string
  facts: EpisodePartClockInput
  origin: number
  video: number
  audio: number
  frames: number
  transport: boolean
  base: number
  hash: string
}
async function source(
  root: string,
  name: string,
  options: {
    frames: number
    rate: string
    origin?: number
    lead?: number
    tail?: number
    transport?: boolean
    base: number
  },
): Promise<Source> {
  const [n, d = 1] = options.rate.split('/').map(Number),
    duration = (options.frames * d) / n,
    origin = options.origin ?? 0,
    lead = options.lead ?? 0,
    tail = options.tail ?? 0,
    raw = join(root, name + '.mov')
  await command('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    `color=c=gray:s=160x120:r=${options.rate}:d=${duration},format=yuv420p,geq=lum='if(bitand(N+${options.base}\\,pow(2\\,floor(X*8/W)+8*floor(Y*2/H)))\\,220\\,30)':cb=128:cr=128`,
    '-f',
    'lavfi',
    '-i',
    `aevalsrc=0.125*sin(2*PI*(440*t+10*t*t)):s=48000:d=${duration + lead + tail}`,
    '-copyts',
    '-filter_complex',
    `[0:v]setpts=PTS+${origin + lead}/TB[v];[1:a]asetpts=PTS+${origin}/TB[a]`,
    '-map',
    '[v]',
    '-map',
    '[a]',
    '-c:v',
    'libx264',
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
    '-video_track_timescale',
    '90000',
    '-c:a',
    'pcm_s16le',
    raw,
  ])
  const path = options.transport ? join(root, name + '.ts') : raw
  if (options.transport)
    await command('ffmpeg', [
      '-v',
      'error',
      '-copyts',
      '-i',
      raw,
      '-map',
      '0:v',
      '-map',
      '0:a',
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      '-mpegts_copyts',
      '1',
      '-f',
      'mpegts',
      path,
    ])
  const metadata = await probe(path),
    video = metadata.streams.find((s: any) => s.codec_type === 'video'),
    audio = metadata.streams.find((s: any) => s.codec_type === 'audio'),
    pictures = metadata.packets.filter((p: any) => p.stream_index === video.index),
    sound = metadata.packets.filter((p: any) => p.stream_index === audio.index),
    begin = Math.min(...pictures.map((p: any) => Number(p.pts_time))),
    end = Math.max(
      ...pictures.map((p: any) => Number(p.pts_time) + Number(p.duration_time || d / n)),
    ),
    mediaEnd = Math.max(
      end,
      ...sound.map((p: any) => Number(p.pts_time) + Number(p.duration_time)),
    ),
    formatStart = Number(metadata.format.start_time || 0),
    tb = video.time_base.split('/').map(Number)
  assert.equal(pictures.length, options.frames)
  assert.deepEqual(
    await frameIds(path),
    Array.from({ length: options.frames }, (_, i) => options.base + i),
  )
  return {
    path,
    origin: formatStart,
    video: video.index,
    audio: audio.index,
    frames: options.frames,
    facts: {
      fileId: name,
      fpsNum: n,
      fpsDen: d,
      clock: wholeVodClock(formatStart, begin, end, tb[0] / tb[1], mediaEnd),
    },
    transport: !!options.transport,
    base: options.base,
    hash: sha(await readFile(path)),
  }
}

for (const shape of ['ordinary', 'fractional', 'transport', 'tiny'] as const)
  test(`ordered ${shape} files render on one clock with exact source pictures, held tails and audio time`, async (t) => {
    const base = resolve(process.env.LANTERN_TEST_TMPDIR || '.data/test-tmp')
    await mkdir(base, { recursive: true })
    const root = await mkdtemp(join(base, 'episode-parts-media-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const sources =
      shape === 'tiny'
        ? [
            await source(root, 'a', { frames: 3, rate: '60000/1001', base: 0 }),
            await source(root, 'b', { frames: 3, rate: '60000/1001', base: 2000 }),
          ]
        : shape === 'ordinary'
          ? [
              await source(root, 'a', { frames: 36, rate: '12', base: 0 }),
              await source(root, 'b', { frames: 60, rate: '12', base: 2000 }),
            ]
          : shape === 'fractional'
            ? [
                await source(root, 'a', {
                  frames: 235,
                  rate: '24000/1001',
                  origin: 600,
                  lead: 0.021,
                  tail: 1.25,
                  base: 0,
                }),
                await source(root, 'b', {
                  frames: 322,
                  rate: '30000/1001',
                  origin: 1.5,
                  tail: 0.4,
                  base: 2000,
                }),
              ]
            : [
                await source(root, 'a', {
                  frames: 235,
                  rate: '24000/1001',
                  origin: 600,
                  lead: 0.5,
                  tail: 1.25,
                  transport: true,
                  base: 0,
                }),
                await source(root, 'b', {
                  frames: 642,
                  rate: '60000/1001',
                  origin: 1.5,
                  tail: 1.25,
                  transport: true,
                  base: 2000,
                }),
              ]
    const plan = episodePartsClock(sources.map((s) => s.facts)),
      decoded = new Map<number, number[]>(),
      timestamps = new Map<number, number[]>()
    for (let index = plan.count - 1; index >= 0; index--) {
      const cut = plan.chunk(index),
        s = sources[cut.part],
        rendered = episodePartRender(plan, index, {
          ...s,
          width: 160,
          height: 120,
          bitrate: 500000,
          level: '3.1',
        }),
        out = join(root, `cut-${index}.ts`)
      await command('ffmpeg', ['-v', 'error', ...rendered.args, out])
      // Decode the exact render input and audio filter to PCM as well: AAC
      // priming must not hide a one-sample error in a fractional source join.
      const pcmSamples = Buffer.from(
        await command(
          'ffmpeg',
          [
            '-v',
            'error',
            ...rendered.args.slice(0, rendered.args.indexOf('-map')),
            '-map',
            `${s.transport ? 1 : 0}:${s.audio}`,
            '-vn',
            '-af',
            rendered.args[rendered.args.indexOf('-af') + 1],
            '-ac',
            '2',
            '-ar',
            '48000',
            '-f',
            's16le',
            '-',
          ],
          true,
        ),
      )
      assert.equal(
        pcmSamples.length / 4,
        cut.audioSamples,
        'actual pre-encoder samples own the exact episode interval',
      )
      const frames = String(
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
          out,
        ]),
      )
      checkEpisodePartFrames(frames, plan, index)
      timestamps.set(
        index,
        JSON.parse(frames).frames.map((f: any) => Number(f.best_effort_timestamp)),
      )
      decoded.set(index, await frameIds(out))
      // The actual selected audio's chirp proves time, not just a tone. Stay
      // inside source audio rather than its deliberately held/padded end.
      if (cut.sourceStart + 0.7 < (s.frames * s.facts.fpsDen) / s.facts.fpsNum) {
        const pcm = Buffer.from(
          await command(
            'ffmpeg',
            [
              '-v',
              'error',
              '-i',
              out,
              '-ss',
              '0.2',
              '-map',
              '0:a:0',
              '-vn',
              '-ac',
              '1',
              '-ar',
              '48000',
              '-t',
              '0.5',
              '-f',
              's16le',
              '-',
            ],
            true,
          ),
        )
        let crossings = 0
        for (let at = 2; at < pcm.length; at += 2)
          if (pcm.readInt16LE(at - 2) <= 0 && pcm.readInt16LE(at) > 0) crossings++
        assert.ok(
          Math.abs(crossings - (440 + 20 * (cut.sourceStart + 0.45)) / 2) < 10,
          `audio cut ${index} at actual source time`,
        )
      }
    }
    let last = -Infinity,
      all = 0
    for (let p = 0; p < sources.length; p++) {
      const s = sources[p],
        ids = Array.from({ length: plan.parts[p].chunks }, (_, i) =>
          decoded.get(plan.parts[p].firstChunk + i)!,
        ).flat()
      assert.deepEqual(
        ids.slice(0, s.frames),
        Array.from({ length: s.frames }, (_, i) => s.base + i),
        'every original picture appears in order, once',
      )
      assert.ok(
        ids.slice(s.frames).every((id) => id === s.base + s.frames - 1),
        'audio tails hold only that source’s last picture',
      )
      assert.equal(sha(await readFile(s.path)), s.hash)
      for (let i = 0; i < plan.parts[p].chunks; i++)
        for (const at of timestamps.get(plan.parts[p].firstChunk + i)!) {
          assert.ok(at > last, 'strict episode PTS across every chunk and source join')
          last = at
        }
      all += ids.length
    }
    if (shape === 'ordinary') {
      assert.equal(plan.duration, 8)
      assert.equal(all, 96)
    }
    console.log(
      JSON.stringify({
        episodePartsInternalMedia: shape,
        parts: 2,
        cuts: plan.count,
        decodedPictures: all,
        sampleBoundaries: plan.samples,
        exactSourcePictures: true,
        routeMounted: false,
      }),
    )
  })
