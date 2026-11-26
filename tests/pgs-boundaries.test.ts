import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { indexPgs, chunkCaptions, PgsIndexCache } from '../src/server/pgs-captions.ts'
import { encodeSup, pgsVideo, type PgsDisplaySet } from './helpers/pgs-fixture.ts'
import { Store, id, digest } from '../src/server/store.ts'
import { createAccount, attachAccount, selectProfile, profiles } from '../src/server/domain.ts'
import { versionedHandler } from './helpers/media-versions.ts'

const palette: [number, number, number, number, number][] = [[1, 63, 240, 102, 255]]
const set: PgsDisplaySet = {
  at: 0,
  state: 'epoch',
  palette,
  define: [{ id: 1, width: 4, height: 2, color: 1 }],
  show: [{ id: 1, x: 2, y: 2 }],
}
function segments(data: Buffer) {
  const out: Buffer[] = []
  for (let at = 0; at < data.length;) {
    const end = at + 13 + data.readUInt16BE(at + 11)
    out.push(data.subarray(at, end))
    at = end
  }
  return out
}
function segment(type: number, body: Buffer) {
  const h = Buffer.alloc(13)
  h.write('PG')
  h[10] = type
  h.writeUInt16BE(body.length, 11)
  return Buffer.concat([h, body])
}
const base = encodeSup([set], { width: 16, height: 16 })
const parts = segments(base)
const amplified = Buffer.concat([
  ...parts.slice(0, -1),
  ...Array.from({ length: 1000 }, (_, i) =>
    segment(0x14, Buffer.from([0, i % 256, 1, 63, 240, 102, 255])),
  ),
  parts.at(-1)!,
])
const malformed = Buffer.concat(
  parts.map((p) => {
    if (p[10] !== 0x15) return p
    const h = Buffer.from(p.subarray(13, 24))
    h.writeUIntBE(5, 4, 3)
    return segment(0x15, Buffer.concat([h, Buffer.from([0, 0x85, 1, 0, 0x83, 1, 0, 0])]))
  }),
)
const outside = encodeSup(
  [
    {
      ...set,
      define: [{ id: 1, width: 512, height: 512, color: 1 }],
      show: [{ id: 1, x: 14, y: 14 }],
    },
  ],
  { width: 16, height: 16 },
)
const late: PgsDisplaySet[] = [
  { at: 0, state: 'epoch', show: [] },
  { ...set, at: 25200 },
]

test('unused palette replacements stay bounded and allocation budgets refuse before indexing', () => {
  const track = indexPgs(amplified, 65536)
  assert.equal(track.palettes.length, 1)
  assert.ok(track.bytes <= 65536)
  assert.ok(chunkCaptions(track, 0, 1))
  assert.throws(() => indexPgs(amplified, 1024), /memory|budget|large/)
})

test('the index LRU reserves before concurrent loads and never retains an oversized newest track', async () => {
  const cache = new PgsIndexCache({ bytes: 65536, tracks: 2, perTrackBytes: 32768 })
  let inFlight = 0,
    maximum = 0,
    loads = 0
  const read = async () => {
    loads++
    inFlight++
    maximum = Math.max(maximum, inFlight)
    await Promise.resolve()
    inFlight--
    return amplified
  }
  const [a, b] = await Promise.all([cache.get('a', read), cache.get('b', read)])
  assert.equal(maximum, 1)
  assert.ok(a.bytes + b.bytes <= 65536)
  assert.ok(cache.bytes <= 65536)
  await cache.get('b', read)
  assert.equal(loads, 2)
  await cache.get('c', read)
  assert.equal(cache.size, 2)
  await cache.get('a', read)
  assert.equal(loads, 4, 'oldest index was evicted')
  const tiny = new PgsIndexCache({ bytes: 1024, tracks: 2, perTrackBytes: 1024 })
  await assert.rejects(
    tiny.get('oversize', async () => amplified),
    /memory budget/,
  )
  assert.equal(tiny.bytes, 0)
  assert.equal(tiny.size, 0)
  cache.close()
  tiny.close()
})

test('pending index work is bounded and closing discards both running and queued loads', async () => {
  const cache = new PgsIndexCache({ bytes: 65536, tracks: 2, perTrackBytes: 32768 })
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let loads = 0
  const read = async () => {
    loads++
    await gate
    return base
  }
  const running = cache.get('running', read)
  const queued = cache.get('queued', read)
  const results = Promise.allSettled([running, queued])
  await Promise.resolve()
  assert.equal(loads, 1)
  assert.throws(() => cache.get('overflow', read), /queue is full/)
  cache.close()
  release()
  assert.ok((await results).every((r) => r.status === 'rejected'))
  assert.equal(loads, 1)
  assert.equal(cache.bytes, 0)
  assert.equal(cache.size, 0)
})

test('in-use indices remain charged until their render lease is released', async () => {
  const cost = indexPgs(base).bytes
  const cache = new PgsIndexCache({ bytes: cost, tracks: 2, perTrackBytes: cost })
  const held = await cache.acquire('held', async () => base)
  assert.equal(cache.bytes, cost)
  await assert.rejects(
    cache.get('blocked', async () => base),
    /memory budget is busy/,
  )
  assert.equal(cache.bytes, cost)
  held.release()
  held.release()
  await cache.get('after-release', async () => base)
  assert.equal(cache.bytes, cost)
  cache.close()
})

test('invalid object geometry and cumulative decoded pixels are refused before rendering', () => {
  assert.throws(() => indexPgs(outside), /image|canvas|geometry/)
  const large = encodeSup(
    Array.from({ length: 3 }, (_, i): PgsDisplaySet => ({
      at: i,
      state: 'epoch',
      palette,
      define: [
        { id: 1, width: 1024, height: 1024, color: 1 },
        { id: 2, width: 1024, height: 1024, color: 1 },
      ],
      show: [
        { id: 1, x: 0, y: 0 },
        { id: 2, x: 0, y: 0 },
      ],
    })),
    { width: 1024, height: 1024 },
  )
  assert.throws(() => chunkCaptions(indexPgs(large), 0, 8), /decoded|memory/)
})

test('surplus declared object bytes and invalid RLE cannot create plausible caption pixels', () => {
  assert.throws(() => indexPgs(malformed), /malformed|length|data/)
  // Correct byte count, but the first run crosses a four-pixel row.
  const overrun = Buffer.from(malformed)
  const object = segments(overrun).find((p) => p[10] === 0x15)!
  object.writeUIntBE(12, 17, 3)
  assert.throws(() => indexPgs(overrun), /malformed|row|run|image/)
})

test('seven-hour positive cues remain positive and negative pre-start cues remain held', () => {
  const track = indexPgs(encodeSup(late, { width: 16, height: 16 }))
  assert.equal(track.screens.at(-1)!.at, 25200)
  assert.equal(chunkCaptions(track, 25192, 8), null)
  assert.equal(chunkCaptions(track, 25200, 8)!.overlays[0].from, 0)
  const early = Buffer.from(base)
  early.writeUInt32BE(2 ** 32 - 9000, 2)
  const negative = indexPgs(early)
  assert.equal(negative.screens[0].at, -0.1)
  assert.equal(chunkCaptions(negative, 0, 8)!.overlays[0].from, 0)
})

test('both production playback routes reject malformed/oversized geometry but accept bounded palettes and late cues', async (t) => {
  const root = await mkdtemp(resolve('.data/test-tmp/pgs-boundaries-'))
  const media = join(root, 'media')
  await mkdir(media, { recursive: true })
  const store = new Store(':memory:', { mediaRoot: media, playbackCacheRoot: join(root, 'cache') })
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const account = await createAccount(store, 'pgs-boundary', 'public-synthetic-password', 'Owner')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices(token,expires_at) VALUES(?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const owner = profiles(store, device)[0]
  await selectProfile(store, device, owner.id)
  const handle = versionedHandler(store),
    run = promisify(execFile)
  for (const [name, data, status] of [
    ['malformed', malformed, 409],
    ['outside', outside, 409],
    ['palettes', amplified, 200],
    ['late', encodeSup(late, { width: 16, height: 16 }), 200],
  ] as const) {
    const path = join(media, `${name}.mkv`)
    if (name === 'late')
      await pgsVideo(path, {
        seconds: 1,
        offset: 0,
        size: { width: 16, height: 16 },
        tracks: [late],
      })
    else {
      const sup = join(root, `${name}.sup`)
      await writeFile(sup, data)
      await run('ffmpeg', [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=gray:s=16x16:r=24:d=1',
        '-i',
        sup,
        '-map',
        '0:v',
        '-map',
        '1:s',
        '-c:v',
        'libx264',
        '-threads',
        '1',
        '-c:s',
        'copy',
        '-y',
        path,
      ])
    }
    store.run('INSERT INTO titles(id,name,age_rating) VALUES(?,?,0)', name, name)
    store.run(
      'INSERT INTO files(id,title_id,path,mime,duration,resolution) VALUES(?,?,?,?,?,?)',
      name,
      name,
      path,
      'video/x-matroska',
      name === 'late' ? 25201 : 1,
      '16p',
    )
    for (const route of ['playback', `media-versions/${name}/playback`]) {
      const response = await handle(
        new Request(`http://lantern.local/api/${route}`, {
          method: 'POST',
          headers: {
            Cookie: `lantern_device=${raw}`,
            Origin: 'http://lantern.local',
            'X-Lantern-Request': '1',
            'X-Lantern-Profile': owner.id,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            fileId: name,
            episodeId: null,
            mode: 'auto',
            burnInSubtitleTrack: name === 'late' ? 3 : 1,
          }),
        }),
      )
      const dto = await response.json()
      assert.equal(response.status, status, `${route}: ${JSON.stringify(dto)}`)
      if (status === 200) assert.equal(dto.burnInSubtitleTrack, name === 'late' ? 3 : 1)
    }
  }
})
