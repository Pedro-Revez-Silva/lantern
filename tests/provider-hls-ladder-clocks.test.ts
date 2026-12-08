/** Equivalent fMP4 edit/tfdt decompositions must retain one served ladder clock.
 * Real production routes, SQLite, generated media and decoded timestamps.
 * Real source-time offsets still refuse; no source picture or AAC is changed.
 */
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ladderFixture } from './helpers/provider-hls-ladder.ts'
import { encodeFmp4, fmp4Provider, type Fmp4Media } from './helpers/provider-fmp4.ts'
import { frameIds, run } from './helpers/provider-hls-timeshift.ts'

type Box = { type: string; start: number; end: number }
function boxes(b: Buffer, start: number, end: number): Box[] {
  const out: Box[] = []
  for (let o = start; o < end;) {
    const size = b.readUInt32BE(o)
    out.push({ type: b.toString('latin1', o + 4, o + 8), start: o, end: o + size })
    o += size
  }
  return out
}
const child = (b: Buffer, box: Box, type: string) =>
  boxes(b, box.start + 8, box.end).filter((x) => x.type === type)

/** Add `seconds` to every track's leading empty edit (movie timescale). */
function lengthenEmptyEdits(init: Buffer, seconds: number) {
  const b = Buffer.from(init)
  const moov = boxes(b, 0, b.length).find((x) => x.type === 'moov')!
  const mvhd = child(b, moov, 'mvhd')[0]
  const movie = b[mvhd.start + 8]
    ? b.readUInt32BE(mvhd.start + 28)
    : b.readUInt32BE(mvhd.start + 20)
  let changed = 0
  for (const trak of child(b, moov, 'trak')) {
    const elst = child(b, child(b, trak, 'edts')[0], 'elst')[0]
    assert.equal(b[elst.start + 8], 0, 'version-0 elst')
    assert.equal(b.readUInt32BE(elst.start + 12), 2, 'empty edit + media edit')
    assert.equal(b.readInt32BE(elst.start + 20), -1, 'first entry is empty')
    b.writeUInt32BE(b.readUInt32BE(elst.start + 16) + seconds * movie, elst.start + 16)
    changed++
  }
  assert.equal(changed, 2)
  return b
}
/** Track timescales by track id. */
function timescales(init: Buffer) {
  const moov = boxes(init, 0, init.length).find((x) => x.type === 'moov')!
  const map = new Map<number, number>()
  for (const trak of child(init, moov, 'trak')) {
    const tkhd = child(init, trak, 'tkhd')[0]
    const id = init[tkhd.start + 8]
      ? init.readUInt32BE(tkhd.start + 28)
      : init.readUInt32BE(tkhd.start + 20)
    const mdhd = child(init, child(init, trak, 'mdia')[0], 'mdhd')[0]
    map.set(
      id,
      init[mdhd.start + 8]
        ? init.readUInt32BE(mdhd.start + 28)
        : init.readUInt32BE(mdhd.start + 20),
    )
  }
  return map
}
/** Add `seconds` to every traf's tfdt (each track in its own timescale). */
function shiftTfdt(segment: Buffer, scales: Map<number, number>, seconds: number) {
  const b = Buffer.from(segment)
  let changed = 0
  for (const moof of boxes(b, 0, b.length).filter((x) => x.type === 'moof'))
    for (const traf of child(b, moof, 'traf')) {
      const tfhd = child(b, traf, 'tfhd')[0]
      const id = b.readUInt32BE(tfhd.start + 12)
      const tfdt = child(b, traf, 'tfdt')[0]
      const add = BigInt(seconds * scales.get(id)!)
      if (b[tfdt.start + 8])
        b.writeBigUInt64BE(b.readBigUInt64BE(tfdt.start + 12) + add, tfdt.start + 12)
      else b.writeUInt32BE(b.readUInt32BE(tfdt.start + 12) + Number(add), tfdt.start + 12)
      changed++
    }
  assert.equal(changed, 2)
  return b
}
const tfdtShifted = (m: Fmp4Media, s: number): Fmp4Media => ({
  ...m,
  segments: m.segments.map((x) => shiftTfdt(x, timescales(m.init), s)),
})
const editShifted = (m: Fmp4Media, s: number): Fmp4Media => ({
  ...m,
  init: lengthenEmptyEdits(m.init, s),
})

let pair: Fmp4Media[]
before(async () => {
  pair = []
  for (const size of ['160x120', '320x240'])
    pair.push(await encodeFmp4({ seconds: 25, size, bframes: 2 }))
})
const urls = (text: string) => text.split('\n').filter((line) => line.startsWith('/api/'))

async function videoPts(file: string): Promise<number[]> {
  const { stdout } = await run('ffprobe', [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'frame=pts,best_effort_timestamp',
    '-of',
    'json',
    file,
  ])
  return JSON.parse(stdout).frames.map(
    (f: { pts?: number; best_effort_timestamp?: number }) =>
      f.pts ?? f.best_effort_timestamp ?? Number.NaN,
  )
}
async function audioPts(file: string): Promise<number[]> {
  const { stdout } = await run('ffprobe', [
    '-v',
    'error',
    '-select_streams',
    'a:0',
    '-show_entries',
    'packet=pts',
    '-of',
    'json',
    file,
  ])
  return JSON.parse(stdout).packets.map((p: { pts: number }) => p.pts)
}

async function admittedLadder(
  t: Parameters<typeof ladderFixture>[0],
  media: Fmp4Media[],
  label: string,
) {
  const s = await ladderFixture(t, media, { fmp4: true, lookahead: true })
  for (let n = 0; n <= 6; n++) await s.advance(n)
  const view = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })
  const master = await (await s.get(view.streamUrl)).text()
  const result: { ids: number[]; pts: number[]; audio: number[] }[] = []
  for (let i = 0; i < 2; i++) {
    const list = await (await s.get(urls(master)[i])).text()
    const parts: Buffer[] = []
    for (const url of urls(list)) {
      const response = await s.get(url)
      assert.equal(response.status, 200)
      parts.push(Buffer.from(await response.arrayBuffer()))
    }
    const file = join(s.root, `${label}-r${i}.ts`)
    await writeFile(file, Buffer.concat(parts))
    const ids = await frameIds(file),
      pts = await videoPts(file),
      audio = await audioPts(file)
    assert.equal(ids.length, pts.length, 'one PTS per decoded picture')
    assert.ok(pts.every(Number.isFinite), 'every decoded picture has a PTS')
    result.push({ ids, pts, audio })
  }
  await s.finish()
  return { view, result }
}

test('C1 control: unmodified pair is admitted and publishes equal PTS for equal pictures', async (t) => {
  const { result } = await admittedLadder(t, pair, 'c1')
  assert.deepEqual(result[0].ids, result[1].ids)
  assert.deepEqual(result[0].pts, result[1].pts)
  assert.deepEqual(result[0].audio, result[1].audio)
})

test('C2 control: a real +1 s tfdt offset on one rendition is refused before publication', async (t) => {
  const s = await ladderFixture(t, [tfdtShifted(pair[0], 1), pair[1]], {
    fmp4: true,
    lookahead: true,
  })
  for (const p of s.providers) p.state.frozen = 6
  await s.until(() => !!s.archive() && !s.archive()!.active, 'offset ladder refused')
  assert.match(s.archive()!.message!, /aligned video and audio/)
  assert.equal(s.archive()!.diagnostics.entries, 0)
  await s.finish()
})

test('equivalent edit-aware clocks with different fragment/empty-edit origins publish equal picture and audio timestamps', async (t) => {
  const { result } = await admittedLadder(
    t,
    [tfdtShifted(pair[0], 1), editShifted(pair[1], 1)],
    'f',
  )
  assert.deepEqual(
    result[0].ids,
    result[1].ids,
    'same source pictures at the same playlist position',
  )
  assert.deepEqual(result[0].pts, result[1].pts)
  assert.deepEqual(result[0].audio, result[1].audio)
})

/** Add `seconds` to every track's media edit media_time (track timescale). */
function shiftMediaTime(init: Buffer, seconds: number) {
  const b = Buffer.from(init)
  const moov = boxes(b, 0, b.length).find((x) => x.type === 'moov')!
  const scales = timescales(init)
  for (const trak of child(b, moov, 'trak')) {
    const tkhd = child(b, trak, 'tkhd')[0]
    const id = b[tkhd.start + 8] ? b.readUInt32BE(tkhd.start + 28) : b.readUInt32BE(tkhd.start + 20)
    const elst = child(b, child(b, trak, 'edts')[0], 'elst')[0]
    const at = elst.start + 16 + 12 + 4 // second entry's media_time (v0)
    b.writeInt32BE(b.readInt32BE(at) + seconds * scales.get(id)!, at)
  }
  return b
}

test('mediaTime-compensated fragment origins publish equal picture and audio timestamps', async (t) => {
  const r0 = { ...tfdtShifted(pair[0], 1), init: shiftMediaTime(pair[0].init, 1) }
  const { result } = await admittedLadder(t, [r0, pair[1]], 'fb')
  assert.deepEqual(result[0].ids, result[1].ids)
  assert.deepEqual(result[0].pts, result[1].pts)
  assert.deepEqual(result[0].audio, result[1].audio)
})

test('equivalent origins keep equal served clocks after a labelled timestamp epoch', async (t) => {
  const source = [tfdtShifted(pair[0], 1), editShifted(pair[1], 1)].map((m) => ({
    ...m,
    segments: m.segments.map((segment, n) =>
      n < 4 ? segment : shiftTfdt(segment, timescales(m.init), 2),
    ),
  }))
  const s = await ladderFixture(t, source, {
    fmp4: true,
    lookahead: true,
    arrange(providers) {
      for (const provider of providers) {
        const p = provider as Awaited<ReturnType<typeof fmp4Provider>>
        p.fmp4.playlist = (text) =>
          text.replace(/(#EXTINF:[^\n]+\n\/seg\/4\.ts)/, '#EXT-X-DISCONTINUITY\n$1')
      }
    },
  })
  for (let n = 0; n <= 6; n++) await s.advance(n)
  const view = await s.json(`tv/timeshift/${s.lease.id}`, 'POST', { oldest: true })
  const variants = urls(await (await s.get(view.streamUrl)).text())
  const received: string[][] = []
  for (let member = 0; member < variants.length; member++) {
    const list = await (await s.get(variants[member])).text()
    assert.equal([...list.matchAll(/^#EXT-X-DISCONTINUITY$/gm)].length, 1)
    const files: string[] = []
    for (const [n, url] of urls(list).entries()) {
      const response = await s.get(url)
      assert.equal(response.status, 200)
      const file = join(s.root, `epoch-${member}-${n}.ts`)
      await writeFile(file, Buffer.from(await response.arrayBuffer()))
      files.push(file)
    }
    received.push(files)
  }
  await s.finish()
  const clocks: { ids: number[]; video: number[]; audio: number[] }[][] = []
  for (const files of received) {
    const output = []
    for (const [n, file] of files.entries()) {
      const ids = await frameIds(file)
      assert.deepEqual(
        ids,
        Array.from({ length: 25 }, (_, k) => n * 25 + k),
      )
      output.push({ ids, video: await videoPts(file), audio: await audioPts(file) })
    }
    clocks.push(output)
  }
  assert.equal(clocks[0].length, 6)
  assert.deepEqual(
    clocks[0],
    clocks[1],
    'source-equivalent variants share every served clock before and after the epoch',
  )
})
