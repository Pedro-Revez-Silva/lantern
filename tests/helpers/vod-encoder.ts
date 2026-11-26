import type { TestContext } from 'node:test'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { Store, id, digest, type StoreOptions } from '../../src/server/store.ts'
import { attachAccount, createAccount, profiles, selectProfile } from '../../src/server/domain.ts'
import { handleRequest } from '../../src/server/http.ts'
import { pgsVideo } from './pgs-fixture.ts'

const run = promisify(execFile)

/**
 * Generated media and a native household for encoder tests. `film` is SDR
 * H.264 1280x720 at 24 fps, 10 s, with English 440 Hz and Portuguese 880 Hz
 * AAC tracks (streams 1 and 2). Optional HDR-tagged and PGS sources.
 */
export async function encoderFixture(
  t: TestContext,
  options: StoreOptions & { hdr?: boolean; pgs?: boolean } = {},
) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'vod-encoder-'))
  const media = join(root, 'media')
  await mkdir(media)
  const film = join(media, 'film.mp4')
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=1280x720:r=24:d=10',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=10',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=880:sample_rate=48000:duration=10',
    '-map',
    '0:v',
    '-map',
    '1:a',
    '-map',
    '2:a',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-threads',
    '1',
    '-g',
    '48',
    '-c:a',
    'aac',
    '-metadata:s:a:0',
    'language=eng',
    '-metadata:s:a:1',
    'language=por',
    '-y',
    film,
  ])
  const { hdr: withHdr, pgs: withPgs, ...storeOptions } = options
  const store = new Store(':memory:', {
    demo: false,
    mediaRoot: media,
    playbackCacheRoot: join(root, 'cache'),
    playbackCacheBytes: 256 * 1048576,
    playbackConcurrency: 2,
    ...storeOptions,
  })
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const account = await createAccount(store, `enc-${id().slice(0, 6)}`, 'fixture-pw', 'Owner')
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('enc-child',?,'Child','blue',6)",
    account,
  )
  store.run(
    "INSERT INTO titles (id,name,kind,age_rating,year) VALUES ('enc-film','Encoder film','movie',0,2026)",
  )
  const file = (fileId: string, path: string, resolution: string, duration: number) =>
    store.run(
      'INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES (?,?,?,?,?,?)',
      fileId,
      'enc-film',
      path,
      'video/mp4',
      duration,
      resolution,
    )
  file('film', film, '720p', 10)
  if (withHdr) {
    // SDR pixels with a PQ transfer tag: enough to select the HDR filter chain.
    const hdr = join(media, 'hdr.mkv')
    await run('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=320x180:r=24:d=2',
      '-vf',
      'setparams=color_trc=smpte2084:color_primaries=bt2020:colorspace=bt2020nc',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-threads',
      '1',
      '-y',
      hdr,
    ])
    file('hdr', hdr, '180p', 2)
  }
  if (withPgs) {
    const pgs = await pgsVideo(join(media, 'pgs.mkv'), { seconds: 8 })
    file('pgs', pgs, '360p', 8)
  }
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const owner = profiles(store, device).find((p) => p.isManager)!
  await selectProfile(store, device, owner.id)
  const call = (path: string, method = 'GET', body?: unknown, profile = owner.id) =>
    handleRequest(
      store,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'X-Lantern-Profile': profile,
        },
        ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
      }),
    )
  const json = async (path: string, method = 'GET', body?: unknown, profile = owner.id) => {
    const response = await call(path, method, body, profile)
    return { status: response.status, body: await response.json() }
  }
  const resource = async (session: string, path: string, profile = owner.id) => {
    const response = await call(
      `playback/${session}/${path}?profile=${profile}`,
      'GET',
      undefined,
      profile,
    )
    return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) }
  }
  const save = async (name: string, bytes: Buffer) => {
    const path = join(root, name)
    await writeFile(path, bytes)
    return path
  }
  return { store, root, media, film, device, owner, call, json, resource, save }
}

export async function probeSegment(path: string) {
  const { stdout } = await run('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'stream=codec_type,codec_name,profile,level,width,height,r_frame_rate,start_time,sample_rate,channels,extradata',
    '-show_data',
    '-of',
    'json',
    path,
  ])
  const streams = JSON.parse(stdout).streams as Record<string, string | number>[]
  return {
    video: streams.find((s) => s.codec_type === 'video')!,
    audio: streams.find((s) => s.codec_type === 'audio'),
  }
}
/** Encoder identity written by the encoder itself into the H.264 stream. */
export const madeBy = (bytes: Buffer) => ({
  vaapi: bytes.includes('VAAPI'),
  x264: bytes.includes('x264 - core'),
})
