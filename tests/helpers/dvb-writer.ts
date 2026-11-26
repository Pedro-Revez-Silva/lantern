/**
 * Independent DVB subtitle author for tests (ETSI EN 300 743 V1.6.1 syntax,
 * written from the tables, not from Lantern's parser). Builds segments, pixel
 * code strings of every coding form, map tables, PES packets and a minimal
 * single-service MPEG-TS that FFmpeg can remux into real media. Expected
 * pixels in tests are authored separately from these encoders.
 */
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import type { DvbStream } from '../../src/server/dvb-caption-stream.ts'

export const PAGE = 0x0011,
  ANCILLARY = 0x0022

/** Writes MSB-first bit fields. */
class Bits {
  bytes: number[] = []
  private bit = 0
  put(value: number, width: number) {
    for (let i = width - 1; i >= 0; i--) {
      if (this.bit === 0) this.bytes.push(0)
      if ((value >> i) & 1) this.bytes[this.bytes.length - 1] |= 0x80 >> this.bit
      this.bit = (this.bit + 1) & 7
    }
  }
  align() {
    this.bit = 0
  }
}

/** How a run is coded; `auto` uses the shortest form, `single` only single-pixel codes. */
export type Style = 'auto' | 'single'

function runs(line: number[]) {
  const out: [number, number][] = []
  for (const c of line) {
    const last = out.at(-1)
    if (last && last[1] === c) last[0]++
    else out.push([1, c])
  }
  return out
}

/** Table 22 forms. */
function string2(b: Bits, line: number[], style: Style) {
  for (let [n, c] of runs(line)) {
    while (n > 0) {
      if (style === 'single' || (n === 1 && c)) {
        if (c) b.put(c, 2)
        else b.put(0b0001, 4)
        n--
      } else if (n === 1) {
        b.put(0b0001, 4)
        n--
      } else if (n === 2 && !c) {
        b.put(0b000001, 6)
        n -= 2
      } else if (n === 2) {
        b.put(c, 2)
        b.put(c, 2)
        n -= 2
      } else if (n <= 10) {
        b.put(0b001, 3)
        b.put(n - 3, 3)
        b.put(c, 2)
        n = 0
      } else if (n === 11 || n === 28) {
        b.put(0b001, 3)
        b.put(10 - 3, 3)
        b.put(c, 2)
        n -= 10
      } else if (n <= 27) {
        b.put(0b000010, 6)
        b.put(n - 12, 4)
        b.put(c, 2)
        n = 0
      } else {
        const take = Math.min(n, 284)
        b.put(0b000011, 6)
        b.put(take - 29, 8)
        b.put(c, 2)
        n -= take
      }
    }
  }
  b.put(0b000000, 6)
  b.align()
}
/** Table 24 forms. */
function string4(b: Bits, line: number[], style: Style) {
  for (let [n, c] of runs(line)) {
    while (n > 0) {
      if (style === 'single' || (n < 4 && c)) {
        if (c) b.put(c, 4)
        else b.put(0b00001100, 8)
        n--
      } else if (!c && n === 1) {
        b.put(0b00001100, 8)
        n--
      } else if (!c && n === 2) {
        b.put(0b00001101, 8)
        n -= 2
      } else if (!c && n <= 9) {
        b.put(0b00000, 5)
        b.put(n - 2, 3)
        n = 0
      } else if (n <= 7) {
        b.put(0b000010, 6)
        b.put(n - 4, 2)
        b.put(c, 4)
        n = 0
      } else if (n === 8) {
        b.put(0b000010, 6)
        b.put(7 - 4, 2)
        b.put(c, 4)
        n -= 7
      } else if (n <= 24) {
        b.put(0b00001110, 8)
        b.put(n - 9, 4)
        b.put(c, 4)
        n = 0
      } else {
        const take = Math.min(n, 280)
        b.put(0b00001111, 8)
        b.put(take - 25, 8)
        b.put(c, 4)
        n -= take
      }
    }
  }
  b.put(0, 8)
  b.align()
}
/** Table 26 forms. */
function string8(b: Bits, line: number[], style: Style) {
  for (let [n, c] of runs(line)) {
    while (n > 0) {
      if (style === 'single' || (n < 3 && c)) {
        if (c) b.put(c, 8)
        else b.put(0x0001, 16)
        n--
      } else if (!c) {
        const take = Math.min(n, 127)
        b.put(0, 8)
        b.put(take, 8)
        n -= take
      } else {
        const take = Math.min(n, 127)
        b.put(0, 8)
        b.put(0x80 | take, 8)
        b.put(c, 8)
        n -= take
      }
    }
  }
  b.put(0, 16)
}

export type FieldBlock =
  | { lines: number[][]; bits: 2 | 4 | 8; style?: Style }
  | { map: '24' | '28' | '48'; values: number[] }
  | { raw: number[] }

/** Pixel-data sub-blocks of one field: each line, then the end-of-line code 0xF0. */
export function fieldData(blocks: FieldBlock[]) {
  const out: number[] = []
  for (const block of blocks) {
    if ('raw' in block) out.push(...block.raw)
    else if ('map' in block) {
      if (block.map === '24')
        out.push(
          0x20,
          (block.values[0] << 4) | block.values[1],
          (block.values[2] << 4) | block.values[3],
        )
      else out.push(block.map === '28' ? 0x21 : 0x22, ...block.values)
    } else
      for (const line of block.lines) {
        const b = new Bits()
        b.put(block.bits === 2 ? 0x10 : block.bits === 4 ? 0x11 : 0x12, 8)
        if (block.bits === 2) string2(b, line, block.style ?? 'auto')
        else if (block.bits === 4) string4(b, line, block.style ?? 'auto')
        else string8(b, line, block.style ?? 'auto')
        out.push(...b.bytes, 0xf0)
      }
  }
  return Buffer.from(out)
}
/** Even rows (top field) and odd rows (bottom field) of an image. */
export function fields(rows: number[][]) {
  return {
    top: rows.filter((_, i) => i % 2 === 0),
    bottom: rows.filter((_, i) => i % 2 === 1),
  }
}

function segment(type: number, page: number, body: number[] | Buffer) {
  const data = Buffer.from(body)
  const header = Buffer.from([
    0x0f,
    type,
    page >> 8,
    page & 255,
    data.length >> 8,
    data.length & 255,
  ])
  return Buffer.concat([header, data])
}
const u16 = (v: number) => [(v >> 8) & 255, v & 255]

export function dds(o: {
  width: number
  height: number
  version?: number
  window?: { x0: number; x1: number; y0: number; y1: number }
  page?: number
}) {
  return segment(0x14, o.page ?? PAGE, [
    ((o.version ?? 0) << 4) | (o.window ? 0x08 : 0) | 0x07,
    ...u16(o.width - 1),
    ...u16(o.height - 1),
    ...(o.window
      ? [...u16(o.window.x0), ...u16(o.window.x1), ...u16(o.window.y0), ...u16(o.window.y1)]
      : []),
  ])
}
export type PageState = 'normal' | 'acquisition' | 'mode'
export function pcs(o: {
  timeout?: number
  version: number
  state: PageState
  regions: { id: number; x: number; y: number }[]
  page?: number
  stateCode?: number
}) {
  const state = o.stateCode ?? { normal: 0, acquisition: 1, mode: 2 }[o.state]
  return segment(0x10, o.page ?? PAGE, [
    o.timeout ?? 30,
    (o.version << 4) | (state << 2) | 3,
    ...o.regions.flatMap((r) => [r.id, 0xff, ...u16(r.x), ...u16(r.y)]),
  ])
}
export function rcs(o: {
  id: number
  version: number
  fill?: boolean
  width: number
  height: number
  depth: 2 | 4 | 8
  compatibility?: 2 | 4 | 8
  depthCode?: number
  clut: number
  background?: number
  objects: { id: number; x: number; y: number; type?: number; provider?: number }[]
  page?: number
}) {
  const level = { 2: 1, 4: 2, 8: 3 }
  const bg = o.background ?? 0
  return segment(0x11, o.page ?? PAGE, [
    o.id,
    (o.version << 4) | (o.fill ? 0x08 : 0) | 0x07,
    ...u16(o.width),
    ...u16(o.height),
    (level[o.compatibility ?? o.depth] << 5) | ((o.depthCode ?? level[o.depth]) << 2) | 3,
    o.clut,
    o.depth === 8 ? bg : 0,
    ((o.depth === 4 ? bg : 0) << 4) | ((o.depth === 2 ? bg : 0) << 2) | 3,
    ...o.objects.flatMap((x) => [
      ...u16(x.id),
      ((x.type ?? 0) << 6) | ((x.provider ?? 0) << 4) | (x.x >> 8),
      x.x & 255,
      0xf0 | (x.y >> 8),
      x.y & 255,
    ]),
  ])
}
/** CLUT entry: Y, Cr, Cb, T (T 0 = opaque); `reduced` uses the 6/4/4/2-bit form. */
export type ClutEntry = {
  index: number
  depth: 2 | 4 | 8
  y: number
  cr: number
  cb: number
  t: number
  reduced?: boolean
}
export function cds(o: { id: number; version: number; entries: ClutEntry[]; page?: number }) {
  return segment(0x12, o.page ?? PAGE, [
    o.id,
    (o.version << 4) | 0x0f,
    ...o.entries.flatMap((e) => {
      const flag = { 2: 0x80, 4: 0x40, 8: 0x20 }[e.depth] | 0x1e
      if (e.reduced) {
        const v = ((e.y >> 2) << 10) | ((e.cr >> 4) << 6) | ((e.cb >> 4) << 2) | (e.t >> 6)
        return [e.index, flag, ...u16(v)]
      }
      return [e.index, flag | 1, e.y, e.cr, e.cb, e.t]
    }),
  ])
}
export function ods(o: {
  id: number
  version: number
  top: Buffer
  bottom?: Buffer | null
  nonModifying?: boolean
  method?: number
  page?: number
  /** Overrides the recommended stuffing byte (table 19). */
  stuffing?: number[]
}) {
  const bottom = o.bottom ?? Buffer.alloc(0)
  const stuffing = o.stuffing ?? ((o.top.length + bottom.length) % 2 === 0 ? [0] : [])
  return segment(0x13, o.page ?? PAGE, [
    ...u16(o.id),
    (o.version << 4) | ((o.method ?? 0) << 2) | (o.nonModifying ? 2 : 0) | 1,
    ...u16(o.top.length),
    ...u16(bottom.length),
    ...o.top,
    ...bottom,
    ...stuffing,
  ])
}
export const eds = (page = PAGE) => segment(0x80, page, [])
export const raw = (type: number, page: number, body: number[]) => segment(type, page, body)

/** An object as a whole image: even/odd rows coded as separate fields. */
export function image(
  id: number,
  version: number,
  rows: number[][],
  bits: 2 | 4 | 8,
  extra: Partial<Parameters<typeof ods>[0]> = {},
) {
  const f = fields(rows)
  return ods({
    id,
    version,
    top: fieldData([{ lines: f.top, bits }]),
    bottom: f.bottom.length ? fieldData([{ lines: f.bottom, bits }]) : null,
    ...extra,
  })
}
export const solid = (width: number, height: number, code: number) =>
  Array.from({ length: height }, () => Array(width).fill(code) as number[])

export type DvbPacket = { ticks: number; segments: Buffer[] }

/** The parsed-stream shape (as readDvbExtraction returns) for direct index tests. */
export function streamOf(
  packets: DvbPacket[],
  o: { composition?: number; ancillary?: number; type?: number } = {},
): DvbStream {
  const data = packets.map((p) => ({ atTicks: p.ticks, data: Buffer.concat(p.segments) }))
  return {
    compositionPage: o.composition ?? PAGE,
    ancillaryPage: o.ancillary ?? ANCILLARY,
    language: 'eng',
    subtitleType: o.type ?? 0x10,
    packets: data,
    bytes: data.reduce((n, p) => n + p.data.length * 2 + 512, 0),
  }
}

// ------------------------------------------------------------ transport

function crc(data: Buffer) {
  let value = 0xffffffff
  for (const byte of data) {
    value ^= byte << 24
    for (let i = 0; i < 8; i++) value = (value << 1) ^ (value & 0x80000000 ? 0x04c11db7 : 0)
  }
  return value >>> 0
}
function psi(prefix: number[]) {
  const data = Buffer.from(prefix),
    tail = Buffer.alloc(4)
  tail.writeUInt32BE(crc(data))
  return Buffer.concat([Buffer.from([0]), data, tail])
}
function packetize(pid: number, data: Buffer, counter: { n: number }, section = false) {
  const out: Buffer[] = []
  for (let from = 0, first = true; from < data.length; first = false) {
    const take = Math.min(184, data.length - from),
      p = Buffer.alloc(188, 0xff)
    p[0] = 0x47
    p[1] = (pid >> 8) | (first ? 0x40 : 0)
    p[2] = pid & 255
    p[3] = 0x10 | (counter.n++ & 15)
    let at = 4
    if (take < 184 && !section) {
      p[3] |= 0x20
      p[4] = 183 - take
      if (p[4]) p[5] = 0
      at = 188 - take
    }
    data.copy(p, at, from, from + take)
    out.push(p)
    from += take
  }
  return out
}
function pts(value: number) {
  const n = BigInt(((value % 2 ** 33) + 2 ** 33) % 2 ** 33)
  return [
    0x21 | Number((n >> 29n) & 14n),
    Number((n >> 22n) & 255n),
    1 | Number((n >> 14n) & 254n),
    Number((n >> 7n) & 255n),
    1 | Number((n << 1n) & 254n),
  ]
}
/**
 * One programme, one DVB subtitle PID with a single subtitling descriptor
 * entry, and the authored PES packets at their absolute 90 kHz PTS.
 */
export function transport(
  packets: DvbPacket[],
  o: { composition?: number; ancillary?: number; type?: number; language?: string } = {},
) {
  const comp = o.composition ?? PAGE,
    anc = o.ancillary ?? ANCILLARY,
    lang = Buffer.from(o.language ?? 'eng', 'ascii')
  const counters = { pat: { n: 0 }, pmt: { n: 0 }, pes: { n: 0 } }
  const tables = () => [
    ...packetize(0, psi([0, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xf0, 0]), counters.pat, true),
    ...packetize(
      4096,
      psi([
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
        ...lang,
        o.type ?? 0x10,
        comp >> 8,
        comp & 255,
        anc >> 8,
        anc & 255,
      ]),
      counters.pmt,
      true,
    ),
  ]
  const out: Buffer[] = tables()
  for (const p of packets) {
    const payload = Buffer.concat([Buffer.from([0x20, 0]), ...p.segments, Buffer.from([0xff])])
    const size = 3 + 5 + payload.length
    const pes = Buffer.concat([
      Buffer.from([
        0,
        0,
        1,
        0xbd,
        ...(size > 65535 ? [0, 0] : u16(size)),
        0x84,
        0x80,
        5,
        ...pts(p.ticks),
      ]),
      payload,
    ])
    out.push(...packetize(256, pes, counters.pes))
    if (out.length % 40 === 0) out.push(...tables())
  }
  return Buffer.concat(out)
}

/**
 * Remuxes an authored DVB transport into a real source with video/audio,
 * keeping absolute times (`-copyts`): Matroska output keeps whole
 * milliseconds, MPEG-TS output keeps every 90 kHz tick.
 */
export function muxDvb(
  source: string,
  dvb: Buffer,
  output: string,
  o: { transport?: boolean; map?: string[] } = {},
) {
  const ts = `${output}.dvb.ts`
  writeFileSync(ts, dvb)
  execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-copyts',
      '-i',
      source,
      '-i',
      ts,
      ...(o.map ?? ['-map', '0', '-map', '1:s']),
      '-c',
      'copy',
      '-avoid_negative_ts',
      'disabled',
      ...(o.transport ? ['-mpegts_copyts', '1', '-muxdelay', '0', '-muxpreload', '0'] : []),
      '-f',
      o.transport ? 'mpegts' : 'matroska',
      '-y',
      output,
    ],
    { maxBuffer: 1048576 },
  )
  return output
}
