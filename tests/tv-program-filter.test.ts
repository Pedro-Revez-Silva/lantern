/**
 * Bounded PAT/PMT parser and selected-programme packet filter, driven by
 * hand-built PSI so malformed, split, duplicated and changing tables are exact.
 * Real FFmpeg multiplexes are covered in tests/tv-program-selection.test.ts.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ProgrammeFilter,
  ProgrammeStreamError,
  crc32mpeg,
  programmeMessages,
  PACKET,
} from '../src/server/tv-program-filter.ts'

const withCrc = (body: number[]) => {
  const crc = crc32mpeg(Uint8Array.from(body))
  return [...body, crc >>> 24, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff]
}
function patSection(
  entries: [number, number][],
  o: { tsid?: number; version?: number; number?: number; last?: number; next?: boolean } = {},
) {
  const length = 5 + entries.length * 4 + 4,
    tsid = o.tsid ?? 1
  return withCrc([
    0x00,
    0xb0 | (length >> 8),
    length & 0xff,
    tsid >> 8,
    tsid & 0xff,
    0xc0 | ((o.version ?? 0) << 1) | (o.next ? 0 : 1),
    o.number ?? 0,
    o.last ?? 0,
    ...entries.flatMap(([n, pid]) => [n >> 8, n & 0xff, 0xe0 | (pid >> 8), pid & 0xff]),
  ])
}
function pmtSection(
  programme: number,
  pcr: number,
  streams: [number, number][],
  o: { version?: number; info?: number[]; esInfo?: number[] } = {},
) {
  const info = o.info ?? [],
    es = streams.flatMap(([type, pid]) => [
      type,
      0xe0 | (pid >> 8),
      pid & 0xff,
      0xf0 | ((o.esInfo?.length ?? 0) >> 8),
      (o.esInfo?.length ?? 0) & 0xff,
      ...(o.esInfo ?? []),
    ])
  const length = 9 + info.length + es.length + 4
  return withCrc([
    0x02,
    0xb0 | (length >> 8),
    length & 0xff,
    programme >> 8,
    programme & 0xff,
    0xc1 | ((o.version ?? 0) << 1),
    0,
    0,
    0xe0 | (pcr >> 8),
    pcr & 0xff,
    0xf0 | (info.length >> 8),
    info.length & 0xff,
    ...info,
    ...es,
  ])
}
const counters = new Map<number, number>()
/** Packetize one or more sections on a PID (pointer field 0, 0xFF stuffing). */
function psi(pid: number, sections: number[][], o: { cc?: number } = {}) {
  const data = sections.flat(),
    packets: Buffer[] = []
  let offset = 0,
    first = true
  while (offset < data.length || first) {
    const p = Buffer.alloc(PACKET, 0xff)
    const cc = o.cc ?? counters.get(pid) ?? 0
    counters.set(pid, (cc + 1) & 15)
    p[0] = 0x47
    p[1] = (first ? 0x40 : 0) | (pid >> 8)
    p[2] = pid & 0xff
    p[3] = 0x10 | cc
    let at = 4
    if (first) p[at++] = 0
    const take = Math.min(PACKET - at, data.length - offset)
    Buffer.from(data.slice(offset, offset + take)).copy(p, at)
    offset += take
    first = false
    packets.push(p)
  }
  return Buffer.concat(packets)
}
/** One ES payload packet whose bytes after the header are `marker`. */
function es(pid: number, marker: number, o: { tei?: boolean } = {}) {
  const p = Buffer.alloc(PACKET, marker)
  const cc = counters.get(pid) ?? 0
  counters.set(pid, (cc + 1) & 15)
  p[0] = 0x47
  p[1] = (o.tei ? 0x80 : 0) | (pid >> 8)
  p[2] = pid & 0xff
  p[3] = 0x10 | cc
  return p
}
/** Split output into packets: [pid, first payload byte or table id]. */
function packets(out: Buffer) {
  assert.equal(out.length % PACKET, 0)
  const list: { pid: number; byte: number; packet: Buffer }[] = []
  for (let i = 0; i < out.length; i += PACKET) {
    const p = out.subarray(i, i + PACKET)
    assert.equal(p[0], 0x47)
    list.push({ pid: ((p[1] & 0x1f) << 8) | p[2], byte: p[4], packet: Buffer.from(p) })
  }
  return list
}
/** Decode the single-entry PAT the filter emits. */
function emittedPat(packet: Buffer) {
  const section = packet.subarray(5, 5 + 16)
  assert.equal(crc32mpeg(section), 0, 'emitted PAT has a valid CRC')
  return {
    tsid: section.readUInt16BE(3),
    entries: [[section.readUInt16BE(8), section.readUInt16BE(10) & 0x1fff]],
  }
}
/** A filter already aligned on sync bytes (five null packets need nothing else). */
function synced(programme: number) {
  const f = new ProgrammeFilter(programme)
  assert.equal(f.push(Buffer.concat(Array.from({ length: 5 }, () => es(0x1fff, 0)))).length, 0)
  return f
}
const muxed = (
  tables = {
    pat: patSection([
      [3, 0x1000],
      [7, 0x1001],
    ]),
  },
) =>
  Buffer.concat([
    psi(0, [tables.pat]),
    psi(0x1000, [
      pmtSection(3, 0x105, [
        [0x1b, 0x105],
        [0x0f, 0x1f0],
      ]),
    ]),
    psi(0x1001, [
      pmtSection(7, 0x1a0, [
        [0x1b, 0x1a0],
        [0x0f, 0x111],
      ]),
    ]),
    es(0x105, 0xb0),
    es(0x1a0, 0xa0),
    es(0x1f0, 0xb1),
    es(0x111, 0xa1),
    es(0x1fff, 0xee),
    es(0x0011, 0xcc),
  ])

/** A section tail may finish before the pointer target, followed by stuffing. */
function pointerPacket(pid: number, cc: number, tail: number[], head: number[]) {
  const payload = Buffer.from([tail.length + 3, ...tail, 0xff, 0xff, 0xff, ...head])
  const p = Buffer.alloc(PACKET, 0xff)
  p[0] = 0x47
  p[1] = 0x40 | (pid >> 8)
  p[2] = pid & 0xff
  p[3] = 0x30 | cc
  p[4] = 183 - payload.length
  p[5] = 0
  payload.copy(p, 5 + p[4])
  return p
}

test('PMT completion before pointer stuffing binds and detects changed PIDs before forwarding', () => {
  const f = synced(7)
  f.push(psi(0, [patSection([[7, 0x1001]])]))
  const first = pmtSection(7, 0x1a0, [[0x1b, 0x1a0]])
  f.push(pointerPacket(0x1001, 0, [], first.slice(0, 10)))
  f.push(pointerPacket(0x1001, 1, first.slice(10), first.slice(0, 10)))
  assert.equal(f.locked, true, 'valid completed PMT must survive pointer stuffing')
  const moved = pmtSection(7, 0x200, [[0x1b, 0x200]], { version: 1 })
  f.push(pointerPacket(0x1001, 2, first.slice(10), moved.slice(0, 10)))
  assert.throws(
    () =>
      f.push(
        Buffer.concat([
          pointerPacket(0x1001, 3, moved.slice(10), moved.slice(0, 10)),
          es(0x1a0, 0xb0),
        ]),
      ),
    (e: unknown) => e instanceof ProgrammeStreamError && e.message === programmeMessages.changed,
  )
  assert.throws(() => f.push(es(0x1a0, 0xb0)), ProgrammeStreamError)
})

test('CRC-32/MPEG-2 matches the standard check value and validates whole sections', () => {
  assert.equal(crc32mpeg(Buffer.from('123456789')), 0x0376e6e7)
  assert.equal(crc32mpeg(Uint8Array.from(patSection([[1, 0x1000]]))), 0)
})

test('selection binds the PAT-listed PMT and forwards only that programme, with a one-entry PAT', () => {
  const f = synced(7)
  // Packets before the tables are dropped: their programme is not yet known.
  const early = f.push(Buffer.concat([es(0x1a0, 0xa0), es(0x105, 0xb0)]))
  assert.equal(early.length, 0)
  assert.equal(f.locked, false)
  const out = packets(f.push(muxed()))
  f.requireLocked()
  assert.deepEqual(f.pids, { pmt: 0x1001, pcr: 0x1a0, streams: [0x1a0, 0x111] })
  const pids = out.map((p) => p.pid)
  assert.deepEqual([...new Set(pids)].sort(), [0, 0x111, 0x1001, 0x1a0].sort())
  assert.deepEqual(emittedPat(out.find((p) => p.pid === 0)!.packet).entries, [[7, 0x1001]])
  // Forwarded payload is verbatim and only programme 7's.
  assert.deepEqual(
    out.filter((p) => p.pid >= 0x100 && p.pid < 0x1000).map((p) => p.byte),
    [0xa0, 0xa1],
  )
  // The emitted PMT is programme 7's section, never programme 3's.
  const pmt = out.find((p) => p.pid === 0x1001)!.packet
  assert.equal(pmt[5], 0x02)
  assert.equal(pmt.readUInt16BE(8), 7)
})

test('programme order and index never select: B binds its own PIDs from the same multiplex', () => {
  const f = synced(3)
  const out = packets(f.push(muxed()))
  assert.deepEqual(f.pids, { pmt: 0x1000, pcr: 0x105, streams: [0x105, 0x1f0] })
  assert.deepEqual(
    out.filter((p) => p.pid >= 0x100 && p.pid < 0x1000).map((p) => p.byte),
    [0xb0, 0xb1],
  )
})

test('a missing, duplicated or invalid programme entry never falls back', () => {
  const missing = synced(9)
  assert.equal(missing.push(muxed()).length, 0)
  assert.throws(() => missing.requireLocked(), { message: programmeMessages.missing })
  const twice = synced(7)
  assert.throws(
    () =>
      twice.push(
        muxed({
          pat: patSection([
            [7, 0x1001],
            [7, 0x1002],
          ]),
        }),
      ),
    { message: programmeMessages.ambiguous },
  )
  assert.throws(() => twice.push(muxed()), { message: programmeMessages.ambiguous })
  const reserved = synced(7)
  assert.throws(() => reserved.push(psi(0, [patSection([[7, 0x000a]])])), {
    message: programmeMessages.ambiguous,
  })
  // A PMT listing a duplicate PID, its own PMT PID, or a reserved PID is refused.
  for (const streams of [
    [
      [0x1b, 0x1a0],
      [0x0f, 0x1a0],
    ],
    [[0x1b, 0x1001]],
    [[0x1b, 0x0001]],
    [],
  ] as [number, number][][]) {
    const f = synced(7)
    assert.throws(
      () =>
        f.push(
          Buffer.concat([
            psi(0, [patSection([[7, 0x1001]])]),
            psi(0x1001, [pmtSection(7, 0x1a0, streams)]),
          ]),
        ),
      { message: programmeMessages.ambiguous },
    )
  }
  // Another programme's PMT on a selected elementary PID would reach FFmpeg.
  const colliding = synced(7)
  assert.throws(
    () =>
      colliding.push(
        Buffer.concat([
          psi(0, [
            patSection([
              [7, 0x1001],
              [8, 0x111],
            ]),
          ]),
          psi(0x1001, [
            pmtSection(7, 0x1a0, [
              [0x1b, 0x1a0],
              [0x0f, 0x111],
            ]),
          ]),
        ]),
      ),
    { message: programmeMessages.ambiguous },
  )
})

test('bad CRCs, malformed lengths, pointer overruns, next tables and TEI packets are ignored, never trusted', () => {
  const f = synced(7)
  const badCrc = patSection([[7, 0x1001]])
  badCrc[badCrc.length - 1] ^= 0xff
  const tooLong = patSection([[7, 0x1001]])
  tooLong[1] = 0xb3
  tooLong[2] = 0xff // section_length 1023 > 1021
  const pointer = psi(0, [patSection([[7, 0x1001]])])
  pointer[4] = 200 // pointer field beyond the payload
  f.push(
    Buffer.concat([
      psi(0, [badCrc]),
      psi(0, [tooLong]),
      pointer,
      psi(0, [patSection([[7, 0x1002]], { next: true })]),
      psi(0, [patSection([[7, 0x1001]])]),
      // A corrupt PMT for the right programme cannot bind it either.
      (() => {
        const pmt = pmtSection(7, 0x1a0, [[0x1b, 0x1a0]])
        pmt[12] ^= 0x01
        return psi(0x1001, [pmt])
      })(),
    ]),
  )
  assert.equal(f.locked, false)
  assert.ok(f.ignored.crc >= 2)
  // ES_info_length beyond the section is malformed.
  const overrun = pmtSection(7, 0x1a0, [[0x1b, 0x1a0]])
  overrun[16] = 0x40
  const recrc = withCrc(overrun.slice(0, -4))
  f.push(psi(0x1001, [recrc]))
  assert.equal(f.locked, false)
  const out = packets(
    f.push(
      Buffer.concat([
        psi(0x1001, [
          pmtSection(7, 0x1a0, [
            [0x1b, 0x1a0],
            [0x0f, 0x111],
          ]),
        ]),
        es(0x1a0, 0xa0, { tei: true }),
        es(0x1a0, 0xa2),
      ]),
    ),
  )
  assert.ok(f.locked)
  // The packet flagged with transport_error_indicator is never forwarded.
  assert.deepEqual(
    out.filter((p) => p.pid === 0x1a0).map((p) => p.byte),
    [0xa2],
  )
})

test('sections split across packets reassemble; a continuity gap discards the partial section', () => {
  const long = pmtSection(
    7,
    0x1a0,
    [
      [0x1b, 0x1a0],
      [0x0f, 0x111],
    ],
    {
      esInfo: Array.from({ length: 150 }, () => 0x05),
    },
  )
  assert.ok(long.length > 184, 'the PMT spans two packets')
  const gap = synced(7)
  const split = psi(0x1001, [long])
  split[PACKET + 3] = (split[PACKET + 3] & 0xf0) | ((split[3] + 5) & 15) // skip a counter
  gap.push(Buffer.concat([psi(0, [patSection([[7, 0x1001]])]), split]))
  assert.equal(gap.locked, false)
  const whole = synced(7)
  const first = psi(0x1001, [long])
  // A permitted duplicate packet (same counter) carries no new data.
  const duplicated = Buffer.concat([first.subarray(0, PACKET), first])
  whole.push(Buffer.concat([psi(0, [patSection([[7, 0x1001]])]), duplicated]))
  assert.ok(whole.locked)
  // Re-emitted PMT spans packets with continuous counters.
  const out = packets(whole.push(psi(0x1001, [long])))
  const pmt = out.filter((p) => p.pid === 0x1001).map((p) => p.packet[3] & 15)
  assert.equal(pmt.length, 2)
  assert.equal(pmt[1], (pmt[0] + 1) & 15)
})

test('a multi-section PAT is evaluated only when every section of one version is present', () => {
  const f = synced(7)
  f.push(psi(0, [patSection([[3, 0x1000]], { number: 0, last: 1 })]))
  f.push(psi(0x1001, [pmtSection(7, 0x1a0, [[0x1b, 0x1a0]])]))
  assert.equal(f.locked, false, 'programme 7 is in a section not yet received')
  f.push(psi(0, [patSection([[7, 0x1001]], { number: 1, last: 1 })]))
  f.push(psi(0x1001, [pmtSection(7, 0x1a0, [[0x1b, 0x1a0]])]))
  assert.ok(f.locked)
  // A duplicate of programme 7 split across sections is still ambiguous.
  const split = synced(7)
  split.push(psi(0, [patSection([[7, 0x1001]], { number: 0, last: 1 })]))
  assert.throws(() => split.push(psi(0, [patSection([[7, 0x1002]], { number: 1, last: 1 })])), {
    message: programmeMessages.ambiguous,
  })
})

test('only 188-byte aligned packets are accepted; lost alignment stops the stream', () => {
  const short = new ProgrammeFilter(7)
  assert.equal(short.push(Buffer.alloc(100, 0x47)).length, 0, 'waits for enough bytes')
  // 192-byte packets (timecode prefix) and 204-byte packets are refused.
  for (const size of [192, 204]) {
    const f = new ProgrammeFilter(7)
    const data = Buffer.alloc(size * 8, 0xff)
    for (let i = 0; i < 8; i++) data[i * size + (size - PACKET)] = 0x47
    assert.throws(() => f.push(data), { message: programmeMessages.format })
  }
  const noise = new ProgrammeFilter(7)
  assert.throws(() => noise.push(Buffer.alloc(PACKET * 7, 0x00)), {
    message: programmeMessages.format,
  })
  // Leading garbage shorter than one packet is skipped; packets split across chunks are carried.
  const lead = new ProgrammeFilter(7)
  const stream = Buffer.concat([Buffer.alloc(37, 0x00), muxed()])
  let forwarded = 0
  for (let i = 0; i < stream.length; i += 61)
    forwarded += lead.push(stream.subarray(i, i + 61)).length
  assert.ok(lead.locked)
  assert.equal(forwarded % PACKET, 0)
  const broken = Buffer.concat([es(0x1a0, 0xa3), Buffer.alloc(PACKET, 0x00)])
  assert.throws(() => lead.push(broken), { message: programmeMessages.alignment })
  assert.throws(() => lead.push(es(0x1a0, 0xa4)), ProgrammeStreamError)
})

test('after binding, any selected-programme table change stops before another packet is forwarded', () => {
  const bound = () => {
    const f = synced(7)
    f.push(muxed())
    assert.ok(f.locked)
    return f
  }
  const pmt = (streams: [number, number][], o = {}, pcr = 0x1a0) =>
    psi(0x1001, [pmtSection(7, pcr, streams, o)])
  const same: [number, number][] = [
    [0x1b, 0x1a0],
    [0x0f, 0x111],
  ]
  // A version bump with identical content and harmless other-programme changes keep running.
  const steady = bound()
  const kept = packets(
    steady.push(
      Buffer.concat([
        pmt(same, { version: 5 }),
        psi(0, [
          patSection(
            [
              [7, 0x1001],
              [12, 0x1003],
            ],
            { version: 4 },
          ),
        ]),
        psi(0x1000, [pmtSection(3, 0x105, [[0x24, 0x105]], { version: 9 })]),
        es(0x1a0, 0xa5),
      ]),
    ),
  )
  assert.deepEqual(
    kept.filter((p) => p.pid === 0x1a0).map((p) => p.byte),
    [0xa5],
  )
  assert.deepEqual(emittedPat(kept.find((p) => p.pid === 0)!.packet).entries, [[7, 0x1001]])
  const cases: [string, Buffer][] = [
    ['new track', pmt([...same, [0x0f, 0x112]])],
    ['removed track', pmt([[0x1b, 0x1a0]])],
    [
      'moved PID',
      pmt([
        [0x1b, 0x1b0],
        [0x0f, 0x111],
      ]),
    ],
    [
      'stream type',
      pmt([
        [0x1b, 0x1a0],
        [0x03, 0x111],
      ]),
    ],
    ['PCR PID', pmt(same, {}, 0x111)],
    ['descriptor', pmt(same, { info: [0x0a, 0x04, 0x65, 0x6e, 0x67, 0x00] })],
    ['PMT PID moved', psi(0, [patSection([[7, 0x1002]], { version: 1 })])],
    ['programme removed', psi(0, [patSection([[3, 0x1000]], { version: 1 })])],
    [
      'programme duplicated',
      psi(0, [
        patSection(
          [
            [7, 0x1001],
            [7, 0x1004],
          ],
          { version: 1 },
        ),
      ]),
    ],
    ['transport stream id', psi(0, [patSection([[7, 0x1001]], { tsid: 2 })])],
    [
      'another PMT on a selected PID',
      psi(0, [
        patSection(
          [
            [7, 0x1001],
            [8, 0x1a0],
          ],
          { version: 2 },
        ),
      ]),
    ],
  ]
  for (const [name, change] of cases) {
    const f = bound()
    // The change and replacement media arrive in one chunk: none is forwarded.
    assert.throws(
      () => f.push(Buffer.concat([change, es(0x1a0, 0xbb), es(0x111, 0xbb)])),
      { message: programmeMessages.changed },
      name,
    )
    assert.throws(() => f.push(es(0x1a0, 0xbc)), { message: programmeMessages.changed }, name)
  }
})

test('programmes sharing one PMT PID: only the selected section is used and re-emitted', () => {
  const f = synced(7)
  const out = packets(
    f.push(
      Buffer.concat([
        psi(0, [
          patSection([
            [3, 0x1000],
            [7, 0x1000],
          ]),
        ]),
        psi(0x1000, [pmtSection(3, 0x105, [[0x1b, 0x105]])]),
        psi(0x1000, [pmtSection(7, 0x1a0, [[0x1b, 0x1a0]])]),
        psi(0x1000, [
          pmtSection(
            3,
            0x105,
            [
              [0x1b, 0x105],
              [0x0f, 0x1f0],
            ],
            { version: 3 },
          ),
        ]),
        es(0x105, 0xb0),
        es(0x1a0, 0xa0),
      ]),
    ),
  )
  assert.ok(f.locked)
  const pmts = out.filter((p) => p.pid === 0x1000)
  assert.ok(pmts.length >= 1)
  for (const p of pmts) assert.equal(p.packet.readUInt16BE(8), 7)
  assert.deepEqual(
    out.filter((p) => p.pid !== 0 && p.pid !== 0x1000).map((p) => p.pid),
    [0x1a0],
  )
})

test('memory stays bounded: carried bytes never exceed one packet', () => {
  const f = synced(7)
  const stream = Buffer.concat(Array.from({ length: 40 }, () => muxed()))
  for (let i = 0; i < stream.length; i += 1000) {
    f.push(stream.subarray(i, i + 1000))
    assert.ok((f as unknown as { carry: Buffer }).carry.length < PACKET)
  }
})
