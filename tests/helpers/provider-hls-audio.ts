import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  encodeRamp,
  rollingProvider,
  run,
  type Encoded,
  type EncodeOptions,
} from './provider-hls-timeshift.ts'
import { tvFixture } from './tv.ts'
import { handleRequest } from '../../src/server/http.ts'
import { classifyChannel, refreshTv } from '../../src/server/tv.ts'
import { liveManager, settleLiveStreams } from '../../src/server/tv-sessions.ts'
import type { ProviderTimeshift } from '../../src/server/provider-hls-timeshift.ts'

export type AudioMedia = { video: Encoded; audio: Encoded[]; av: Encoded }
/** Independently muxed video-only and two audio-only TS renditions, with exact source clocks. */
export async function encodeAudioRenditions(
  seconds = 16,
  options: EncodeOptions = {},
): Promise<AudioMedia> {
  const av = await encodeRamp({
    ...options,
    seconds,
    size: '160x120',
    audioTracks: 2,
    frameIds: true,
  })
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, 'provider-audio-encode-'))
  const video: Encoded = { segments: [], durations: av.durations },
    audio = [0, 1].map(() => ({ segments: [] as Buffer[], durations: av.durations }))
  try {
    for (let n = 0; n < av.segments.length; n++) {
      const source = join(dir, 'source.ts')
      await writeFile(source, av.segments[n])
      for (const [map, target] of [
        ['0:v:0', video],
        ['0:a:0', audio[0]],
        ['0:a:1', audio[1]],
      ] as const) {
        const output = join(dir, 'out.ts')
        await run('ffmpeg', [
          '-y',
          '-v',
          'error',
          '-copyts',
          '-i',
          source,
          '-map',
          map,
          '-c',
          'copy',
          '-mpegts_copyts',
          '1',
          '-f',
          'mpegts',
          output,
        ])
        target.segments.push(await readFile(output))
      }
    }
    return { video, audio, av }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function audioFixture(
  t: TestContext,
  media: AudioMedia,
  options: {
    cacheMb?: number
    lookahead?: boolean
    arrange?: (providers: Awaited<ReturnType<typeof rollingProvider>>[]) => void
  } = {},
) {
  const f = await tvFixture(t)
  const providers: Awaited<ReturnType<typeof rollingProvider>>[] = []
  for (const [i, m] of [media.video, ...media.audio].entries()) {
    const p = await rollingProvider(t, { media: m, master: i === 0, window: 16 })
    p.state.frozen = 0
    providers.push(p)
  }
  const master =
    '#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-INDEPENDENT-SEGMENTS\n' +
    media.audio
      .map(
        (_, i) =>
          `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="sound",NAME="${i ? 'Portuguese' : 'English'}",LANGUAGE="${i ? 'pt' : 'en'}",DEFAULT=${i ? 'NO' : 'YES'},AUTOSELECT=YES,CHANNELS="1",URI="${providers[i + 1].root(false)}"\n`,
      )
      .join('') +
    `#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=160x120,FRAME-RATE=25,AUDIO="sound"\n${providers[0].root(false)}\n`
  providers[0].state.masterText = master
  options.arrange?.(providers)
  Object.assign(f.store.options, {
    iptvCacheRoot: join(f.root, 'live-cache'),
    iptvCacheBytes: (options.cacheMb ?? 768) * 1048576,
    iptvTimeshiftMinutes: '1',
    iptvAllowedOrigins: providers.map((p) => p.origin),
  })
  f.state.playlist = `#EXTM3U\n#EXTINF:-1 tvg-id="guide-family",Audio fixture\n${providers[0].root()}`
  await refreshTv(f.store, true)
  const channel = String(f.store.one('SELECT id FROM tv_channels WHERE present=1 AND sample=0')!.id)
  classifyChannel(f.store, f.owner, channel, 6)
  const protectedState = () =>
    JSON.stringify(
      [
        'titles',
        'files',
        'progress',
        'viewing_sessions',
        'tv_channels',
        'dvr_recordings',
        'dvr_fragments',
      ].map((table) => f.store.all(`SELECT * FROM ${table} ORDER BY rowid`)),
    )
  const before = protectedState()
  const get = (path: string, method = 'GET', body?: unknown) =>
    handleRequest(f.store, f.request(path.replace(/^\/api\//, ''), method, body))
  const json = async (path: string, method = 'GET', body?: unknown) => {
    const response = await get(path, method, body),
      value = await response.json()
    assert.equal(response.status, 200, value.error)
    return value
  }
  const lease = await json(`tv/playback/${channel}?clock=1`, 'POST', {})
  const response = await get(lease.streamUrl)
  assert.equal(response.status, 200)
  await response.text()
  const archive = () =>
    liveManager(f.store).slots.values().next().value?.archive as ProviderTimeshift
  const until = async (predicate: () => boolean, label: string) => {
    const end = Date.now() + 20000
    while (!predicate()) {
      assert.ok(Date.now() < end, label)
      await new Promise((r) => setTimeout(r, 30))
    }
  }
  const advance = async (n: number) => {
    for (const p of providers) p.state.frozen = n
    await until(() => {
      assert.ok(archive().active, archive().message ?? 'audio buffer active')
      return options.lookahead && n === 0
        ? archive().lookahead === 1
        : archive().diagnostics.entries >= n + 1 - (options.lookahead ? 1 : 0)
    }, 'aligned audio reaches requested segment')
  }
  const finish = async () => {
    assert.equal(protectedState(), before)
    await json(`tv/session/${lease.id}`, 'DELETE', {})
    await settleLiveStreams(f.store)
    assert.equal(liveManager(f.store).cache?.reservedBytes ?? 0, 0)
    assert.deepEqual(protectedState(), before)
  }
  return { ...f, providers, master, channel, get, json, lease, archive, until, advance, finish }
}
