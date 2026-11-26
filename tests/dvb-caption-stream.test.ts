import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  DVB_STREAM_LIMITS,
  dvbExtractionArgs,
  readDvbExtraction,
} from '../src/server/dvb-caption-stream.ts'
import { dvbVideo } from './helpers/dvb-fixture.ts'

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')
/** Authored transport cases below deliberately have a known zero origin. */
const read = (data: Buffer, maximum = DVB_STREAM_LIMITS.indexBytes) =>
  readDvbExtraction(data, 0, maximum)

test('DVB stream copy retains exact packet bytes and source-relative 90k times', async (t) => {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'dvb-stream-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [origin, transport, dense] of [
    [0, false, false],
    [1.5, false, false],
    [600, false, false],
    [600, true, false],
    [0, false, true],
  ] as const) {
    const path = join(root, `source-${origin}-${transport}-${dense}.mkv`)
    await dvbVideo(path, { origin, transport, dense })
    const before = sha(await readFile(path)),
      source = JSON.parse(
        execFileSync(
          'ffprobe',
          [
            '-v',
            'error',
            '-select_streams',
            's:0',
            '-show_streams',
            '-show_packets',
            '-show_format',
            '-show_data_hash',
            'sha256',
            '-of',
            'json',
            path,
          ],
          { maxBuffer: 1048576 },
        ).toString(),
      ),
      extracted = execFileSync(
        'ffmpeg',
        ['-v', 'error', '-nostdin', ...dvbExtractionArgs(path, source.streams[0].index)],
        { maxBuffer: 2 * 1048576 },
      ),
      track = readDvbExtraction(extracted, Math.round(Number(source.format.start_time) * 90000))
    assert.equal(track.language, 'eng')
    assert.equal(track.packets.length, source.packets.length)
    track.packets.forEach((packet, i) => {
      assert.equal(`SHA256:${sha(packet.data)}`, source.packets[i].data_hash)
      const expected =
        (Number(source.packets[i].pts_time) - Number(source.format.start_time)) * 90000
      assert.ok(
        Math.abs(packet.atTicks - expected) < 1,
        `${origin}/${transport}: ${packet.atTicks} vs ${expected}`,
      )
    })
    if (transport)
      assert.ok(
        track.packets.some((packet) => packet.atTicks % 90 !== 0),
        'the source is genuinely finer than milliseconds',
      )
    if (dense)
      assert.ok(
        track.packets.some((packet) => packet.data.length > 65535),
        'a zero-length PES carries a large real bitmap',
      )
    assert.equal(sha(await readFile(path)), before)
  }
})

// Independent small TS author: marker-separated 33-bit clocks, a PAT, a single
// DVB descriptor in the PMT and exact payload boundaries via adaptation stuffing.
function timestamp(value: number) {
  const n = BigInt(value < 0 ? value + 2 ** 33 : value)
  return Buffer.from([
    0x21 | Number((n >> 29n) & 14n),
    Number((n >> 22n) & 255n),
    1 | Number((n >> 14n) & 254n),
    Number((n >> 7n) & 255n),
    1 | Number((n << 1n) & 254n),
  ])
}
function section(prefix: number[]) {
  const data = Buffer.from(prefix)
  let crc = 0xffffffff
  for (const byte of data) {
    crc ^= byte * 0x1000000
    for (let i = 0; i < 8; i++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1
  }
  const tail = Buffer.alloc(4)
  tail.writeUInt32BE(crc >>> 0)
  return Buffer.concat([Buffer.from([0]), data, tail])
}
function packets(pid: number, data: Buffer, section = false, firstCounter = 0) {
  const result: Buffer[] = []
  for (let from = 0, n = 0; from < data.length; n++) {
    const take = Math.min(184, data.length - from),
      packet = Buffer.alloc(188, 0xff)
    packet[0] = 0x47
    packet[1] = (pid >> 8) | (n === 0 ? 0x40 : 0)
    packet[2] = pid & 255
    packet[3] = 0x10 | ((firstCounter + n) % 16)
    let at = 4
    if (take < 184 && !section) {
      packet[3] |= 0x20
      packet[4] = 183 - take
      if (packet[4]) packet[5] = 0
      at = 188 - take
    }
    data.copy(packet, at, from, from + take)
    result.push(packet)
    from += take
  }
  return Buffer.concat(result)
}
function authored(
  times = [1, 90001],
  options: {
    payloadBytes?: number
    unbounded?: boolean
    composition?: number
    ancillary?: number
    mutatePes?: (pes: Buffer) => void
  } = {},
) {
  const comp = options.composition ?? 0x1234,
    ancillary = options.ancillary ?? 0x4321,
    pat = packets(0, section([0, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xf0, 0]), true),
    pmt = packets(
      4096,
      section([
        2,
        0xb0,
        28,
        0,
        1,
        0xc1,
        0,
        0,
        0xe1,
        0,
        0xf0,
        0,
        6,
        0xe1,
        0,
        0xf0,
        10,
        0x59,
        8,
        0x65,
        0x6e,
        0x67,
        0x10,
        comp >> 8,
        comp & 255,
        ancillary >> 8,
        ancillary & 255,
      ]),
      true,
    )
  let counter = 0
  const pes = times.map((at) => {
    const payload = Buffer.alloc(options.payloadBytes ?? 6)
    Buffer.from([0x0f, 0x80, comp >> 8, comp & 255, 0, 0]).copy(payload)
    const size = 5 + 3 + 2 + payload.length + 1,
      header = Buffer.from([
        0,
        0,
        1,
        0xbd,
        options.unbounded ? 0 : size >> 8,
        options.unbounded ? 0 : size & 255,
        0x84,
        0x80,
        5,
      ]),
      unit = Buffer.concat([
        header,
        timestamp(at),
        Buffer.from([0x20, 0]),
        payload,
        Buffer.from([0xff]),
      ])
    options.mutatePes?.(unit)
    const stream = packets(256, unit, false, counter)
    counter += stream.length / 188
    return stream
  })
  return Buffer.concat([pat, pmt, ...pes])
}

test('DVB transport uses descriptor page IDs and exact signed 33-bit clocks', () => {
  const times = [
    -DVB_STREAM_LIMITS.preStartTicks,
    -1,
    0,
    0,
    1,
    90001,
    DVB_STREAM_LIMITS.maximumTicks,
  ]
  const result = read(authored(times))
  assert.equal(result.compositionPage, 0x1234)
  assert.equal(result.ancillaryPage, 0x4321)
  assert.deepEqual(
    result.packets.map((p) => p.atTicks),
    times,
  )
  assert.ok(result.packets.every((p) => p.data.equals(Buffer.from([0x0f, 0x80, 0x12, 0x34, 0, 0]))))
  const changed = read(authored([1], { composition: 55, ancillary: 66 }))
  assert.equal(changed.compositionPage, 55)
  assert.equal(changed.ancillaryPage, 66)
  for (const origin of [600 * 90000, 2 ** 33 - 45000, -600 * 90000]) {
    const result = readDvbExtraction(authored([origin + 1, origin + 90001]), origin)
    assert.deepEqual(
      result.packets.map((p) => p.atTicks),
      [1, 90001],
    )
  }
  assert.throws(() => readDvbExtraction(authored(), NaN), /clock origin is unknown/)
  assert.throws(() => readDvbExtraction(authored(), 0, NaN), /memory budget is invalid/)
  const changedMap = Buffer.from(authored([1], { composition: 77 }).subarray(188, 376))
  changedMap[3] = (changedMap[3] & 0xf0) | 1
  const first = authored([1]),
    secondPes = packets(256, Buffer.from(first.subarray(first.length - 23)), false, 1)
  assert.throws(
    () => read(Buffer.concat([first, changedMap, secondPes])),
    /page descriptor changes/,
  )
})

test('DVB framing, PSI, timing and length corruption are refused before retention', () => {
  const source = authored(),
    variants: { label: string; data: Buffer }[] = []
  for (const [label, offset, value] of [
    ['sync', 0, 0],
    ['transport error', 1, 0x80],
    ['scrambled', 3, 0xd0],
    ['PAT CRC', 20, source[20] ^ 1],
    ['PMT CRC', 188 + 35, source[188 + 35] ^ 1],
    ['wrong PES id', 188 * 2 + 188 - 23 + 3, 0xbe],
    ['PTS marker', 188 * 2 + 188 - 23 + 9, 0x20],
    ['data identifier', 188 * 2 + 188 - 23 + 14, 0],
    ['PES end', 188 * 3 - 1, 0],
    ['counter gap', 188 * 3 + 3, 0x33],
  ] as const) {
    const data = Buffer.from(source)
    data[offset] = value
    variants.push({ label, data })
  }
  variants.push({ label: 'truncated TS', data: source.subarray(0, -1) })
  variants.push({ label: 'truncated PES', data: source.subarray(0, 188 * 2 + 188 - 1) })
  for (const { label, data } of variants) assert.throws(() => read(data), /DVB captions/, label)
  assert.throws(() => read(authored([10, 9])), /clock goes backwards/)
  assert.throws(() => read(authored([DVB_STREAM_LIMITS.maximumTicks + 1])), /clock.*duration/)
  assert.throws(() => read(authored([-DVB_STREAM_LIMITS.preStartTicks - 1])), /clock.*duration/)
  assert.throws(
    () => read(authored([1], { mutatePes: (pes) => pes.writeUInt16BE(1, 4) })),
    /trailing bytes/,
  )
  assert.deepEqual(
    read(source).packets.map((p) => p.atTicks),
    [1, 90001],
  )
})

test('DVB packet, track and index budgets have strict boundaries', () => {
  const data = authored([1]),
    track = read(data)
  assert.equal(read(data, track.bytes).bytes, track.bytes)
  assert.throws(() => read(data, track.bytes - 1), /memory budget/)
  const large = authored([1], { payloadBytes: 65536, unbounded: true })
  assert.equal(read(large).packets[0].data.length, 65536)
  assert.equal(
    read(authored([1], { payloadBytes: DVB_STREAM_LIMITS.packetBytes - 17, unbounded: true }))
      .packets[0].data.length,
    DVB_STREAM_LIMITS.packetBytes - 17,
  )
  assert.throws(
    () => read(authored([1], { payloadBytes: DVB_STREAM_LIMITS.packetBytes, unbounded: true })),
    /size limit/,
  )
  assert.throws(() => read(Buffer.alloc(DVB_STREAM_LIMITS.trackBytes + 188)), /track is too large/)
  assert.throws(
    () => read(authored(Array.from({ length: DVB_STREAM_LIMITS.packets + 1 }, (_, i) => i))),
    /too many packets/,
  )
})
