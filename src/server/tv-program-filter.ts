import { HttpError } from './store.ts'

// Selected-programme MPEG-TS filter (docs/tv-program-selection.md).
//
// Used only when an operator explicitly selected one programme_number for a
// channel. It sits between the provider body and every consumer (ffprobe,
// FFmpeg, and so every manifest, menu, DVR capture and pause buffer) and turns
// a multiplex into a single-programme stream:
//
// - Only 188-byte packets are accepted, aligned on 0x47 sync bytes.
// - The PAT (PID 0) must list the programme exactly once; its PMT, carried on
//   that PID, binds the elementary-stream and PCR PIDs at startup.
// - Only packets of those bound PIDs are forwarded verbatim. The PAT and PMT
//   are replaced by a PAT naming only the selected programme and the bound PMT
//   section, so FFmpeg never sees another programme's tables or streams.
// - After binding, any complete valid PAT that moves, removes or duplicates the
//   programme, changes the transport_stream_id or assigns another programme's
//   PMT to a bound PID, and any selected PMT whose content (ignoring only its
//   version number and CRC) differs, stops the stream before one more packet is
//   forwarded. The pipeline then fails visibly and the viewer retries.
//
// Sections with a bad CRC, malformed lengths, a continuity gap or
// current_next_indicator=0 are ignored: they cannot prove either a change or
// the absence of one. Payload in unchanged PIDs is never inspected; a provider
// that changes content without signalling it in PSI cannot be detected.

export const PACKET = 188
const SYNC = 0x47
/** PAT/PMT sections are at most 1024 bytes (section_length <= 1021). */
const MAX_SECTION = 1024
/** Prefix bytes searched for packet alignment before refusing. */
const SYNC_WINDOW = PACKET * 6

export class ProgrammeStreamError extends HttpError {
  constructor(message: string) {
    super(502, message)
  }
}
export { programmeMessages } from '../lib/tv-program-selection.ts'
import { programmeMessages } from '../lib/tv-program-selection.ts'

const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i << 24
    for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1
    table[i] = c >>> 0
  }
  return table
})()
/** CRC-32/MPEG-2 (ISO/IEC 13818-1 Annex A). A section including its CRC yields 0. */
export function crc32mpeg(data: Uint8Array) {
  let crc = 0xffffffff
  for (const byte of data) crc = ((crc << 8) ^ crcTable[((crc >>> 24) ^ byte) & 0xff]) >>> 0
  return crc >>> 0
}
const u16 = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1]
const usablePid = (pid: number) => pid >= 0x10 && pid <= 0x1ffe

type PatEntry = { programme: number; pid: number }
type Binding = {
  tsid: number
  pmtPid: number
  pcrPid: number
  streams: { type: number; pid: number }[]
  /** Section without its version bits and CRC; any other change stops the stream. */
  canonical: string
  /** The verbatim bound section, re-emitted as the only PMT FFmpeg sees. */
  section: Uint8Array
  /** Elementary-stream PIDs plus the PCR PID: the only forwarded payload. */
  forwarded: Set<number>
}
/** One PID's section reassembly, bounded to a single PSI section. */
class Sections {
  private part: Uint8Array | null = null
  private length = 0
  private cc = -1
  private emit: (section: Uint8Array) => void
  constructor(emit: (section: Uint8Array) => void) {
    this.emit = emit
  }
  reset() {
    this.part = null
    this.cc = -1
  }
  packet(payload: Uint8Array, start: boolean, cc: number, discontinuity: boolean) {
    if (this.cc >= 0 && !discontinuity) {
      // One duplicate packet is permitted and carries no new data.
      if (cc === this.cc) return
      if (cc !== ((this.cc + 1) & 0x0f)) this.part = null
    }
    this.cc = cc
    let offset = 0
    if (start) {
      const pointer = payload[0]
      if (pointer === undefined || 1 + pointer > payload.length) {
        this.part = null
        return
      }
      // Bytes before the pointer can finish the previous section, followed by
      // stuffing. The completed section is valid independently of that padding.
      if (this.part) this.append(payload.subarray(1, 1 + pointer), true)
      this.part = null
      offset = 1 + pointer
      while (offset < payload.length && payload[offset] !== 0xff) {
        this.part = new Uint8Array(MAX_SECTION)
        this.length = 0
        const used = this.append(payload.subarray(offset), false)
        if (used < 0) return
        offset += used
        if (this.part) return // continues in a later packet
      }
    } else if (this.part) this.append(payload, false)
  }
  /**
   * Append to the section in progress. Returns bytes consumed, or -1 when the
   * section header is invalid (the rest of the packet is then discarded).
   * With `exact`, an incomplete section is abandoned at the pointer boundary.
   */
  private append(bytes: Uint8Array, exact: boolean) {
    const part = this.part!
    let used = 0
    if (this.length < 3) {
      const take = Math.min(3 - this.length, bytes.length)
      part.set(bytes.subarray(0, take), this.length)
      this.length += take
      used = take
      if (this.length < 3) {
        if (exact) this.part = null
        return used
      }
    }
    const field = u16(part, 1)
    const total = 3 + (field & 0x0fff)
    if (field & 0x0c00 || total > MAX_SECTION || total < 12) {
      this.part = null
      return -1
    }
    const take = Math.min(total - this.length, bytes.length - used)
    part.set(bytes.subarray(used, used + take), this.length)
    this.length += take
    used += take
    if (this.length === total) {
      this.part = null
      this.emit(part.slice(0, total))
    } else if (exact) this.part = null
    return used
  }
}

/**
 * Streaming filter for one explicitly selected programme. `push` returns the
 * forwarded bytes for a chunk, or throws ProgrammeStreamError; after a throw
 * the filter refuses all further input.
 */
export class ProgrammeFilter {
  readonly programme: number
  private synced = false
  private carry: Buffer = Buffer.alloc(0)
  private failed: ProgrammeStreamError | null = null
  private patSections: {
    version: number
    tsid: number
    last: number
    parts: Map<number, PatEntry[]>
  } | null = null
  private latestPat: { tsid: number; entries: PatEntry[] } | null = null
  private candidate: number | null = null
  private bound: Binding | null = null
  private out: Buffer[] = []
  private patCc = 0
  private pmtCc = 0
  private pat: Sections
  private pmt: Sections
  /** Diagnostics for tests and status: counts only. */
  readonly ignored = { crc: 0, malformed: 0 }
  constructor(programme: number) {
    if (!Number.isInteger(programme) || programme < 1 || programme > 65535)
      throw new RangeError('programme_number must be 1-65535')
    this.programme = programme
    this.pat = new Sections((s) => this.onPat(s))
    this.pmt = new Sections((s) => this.onPmt(s))
  }
  get locked() {
    return !!this.bound
  }
  /** Bound PIDs once locked, for validating probe output. */
  get pids() {
    return this.bound
      ? {
          pmt: this.bound.pmtPid,
          pcr: this.bound.pcrPid,
          streams: this.bound.streams.map((s) => s.pid),
        }
      : null
  }
  /** After the startup prefix: the programme must be bound by now. */
  requireLocked() {
    if (this.failed) throw this.failed
    if (!this.bound) throw this.stop('missing')
  }
  private stop(kind: keyof typeof programmeMessages) {
    this.failed ??= new ProgrammeStreamError(programmeMessages[kind])
    this.out = []
    return this.failed
  }
  push(chunk: Uint8Array): Buffer {
    if (this.failed) throw this.failed
    let data = this.carry.length ? Buffer.concat([this.carry, chunk]) : Buffer.from(chunk)
    if (!this.synced) {
      const offset = this.findSync(data)
      if (offset == null) {
        this.carry = data
        return Buffer.alloc(0)
      }
      this.synced = true
      data = data.subarray(offset)
    }
    this.out = []
    let i = 0
    try {
      for (; i + PACKET <= data.length; i += PACKET) this.packet(data.subarray(i, i + PACKET))
    } catch (error) {
      if (error instanceof ProgrammeStreamError) throw this.stop('changed')
      throw error
    }
    this.carry = Buffer.from(data.subarray(i))
    const result = Buffer.concat(this.out)
    this.out = []
    return result
  }
  private findSync(data: Buffer) {
    const at = (o: number, size: number, count: number) => {
      for (let k = 0; k < count; k++) if (data[o + k * size] !== SYNC) return false
      return true
    }
    if (data.length < PACKET * 5) {
      if (data.length > SYNC_WINDOW) throw this.stop('format')
      return null
    }
    for (let o = 0; o < PACKET && o + PACKET * 4 < data.length; o++) if (at(o, PACKET, 5)) return o
    // 192-byte (M2TS timecode) and 204-byte (Reed-Solomon) packets are refused explicitly.
    throw this.stop('format')
  }
  private packet(p: Uint8Array) {
    if (p[0] !== SYNC) {
      this.failed = new ProgrammeStreamError(programmeMessages.alignment)
      this.out = []
      throw this.failed
    }
    // A packet with transport_error_indicator may carry a corrupt PID: never forwarded.
    if (p[1] & 0x80) return
    const start = !!(p[1] & 0x40),
      pid = ((p[1] & 0x1f) << 8) | p[2],
      control = (p[3] >> 4) & 3,
      cc = p[3] & 0x0f
    if (control === 0) return
    let offset = 4,
      discontinuity = false
    if (control & 2) {
      const length = p[4]
      if ((control === 2 && length !== 183) || (control === 3 && length > 182)) {
        if (pid === 0) this.pat.reset()
        if (pid === this.pmtPid) this.pmt.reset()
        this.ignored.malformed++
        return
      }
      discontinuity = length > 0 && !!(p[5] & 0x80)
      offset = 5 + length
    }
    const payload = control & 1 ? p.subarray(offset) : null
    if (pid === 0) {
      if (payload) this.pat.packet(payload, start, cc, discontinuity)
      return
    }
    if (pid === this.pmtPid) {
      if (payload) this.pmt.packet(payload, start, cc, discontinuity)
      return
    }
    if (this.bound?.forwarded.has(pid)) this.out.push(Buffer.from(p))
  }
  private get pmtPid() {
    return this.bound?.pmtPid ?? this.candidate
  }
  private valid(section: Uint8Array, table: number) {
    if (section[0] !== table || !(section[1] & 0x80) || crc32mpeg(section) !== 0) {
      if (section[0] === table) this.ignored.crc++
      return false
    }
    return !!(section[5] & 1) // current_next_indicator
  }
  private onPat(section: Uint8Array) {
    if (!this.valid(section, 0x00)) return
    const total = section.length,
      tsid = u16(section, 3),
      version = (section[5] >> 1) & 0x1f,
      number = section[6],
      last = section[7]
    if ((total - 12) % 4 || number > last) {
      this.ignored.malformed++
      return
    }
    const entries: PatEntry[] = []
    for (let i = 8; i < total - 4; i += 4)
      entries.push({ programme: u16(section, i), pid: u16(section, i + 2) & 0x1fff })
    let table = this.patSections
    if (!table || table.version !== version || table.tsid !== tsid || table.last !== last)
      table = this.patSections = { version, tsid, last, parts: new Map() }
    table.parts.set(number, entries)
    if (table.parts.size !== last + 1) return
    const all = [...table.parts.values()].flat()
    table.parts.clear()
    this.latestPat = { tsid, entries: all }
    const own = all.filter((e) => e.programme === this.programme)
    if (own.length > 1 || (own.length === 1 && !usablePid(own[0].pid))) {
      if (this.bound) throw new ProgrammeStreamError(programmeMessages.changed)
      throw this.stop('ambiguous')
    }
    if (this.bound) {
      if (!own.length || own[0].pid !== this.bound.pmtPid || tsid !== this.bound.tsid)
        throw new ProgrammeStreamError(programmeMessages.changed)
      this.checkCollisions(this.bound, all)
      this.emitTables()
      return
    }
    if (!own.length) {
      this.candidate = null
      this.pmt.reset()
      return
    }
    if (this.candidate !== own[0].pid) {
      this.candidate = own[0].pid
      this.pmt.reset()
    }
  }
  /** Another programme's PMT (or the NIT) on a bound PID would reach FFmpeg. */
  private checkCollisions(binding: Binding, entries: PatEntry[]) {
    for (const e of entries)
      if (e.programme !== this.programme && binding.forwarded.has(e.pid))
        throw new ProgrammeStreamError(programmeMessages.changed)
  }
  private onPmt(section: Uint8Array) {
    if (!this.valid(section, 0x02) || u16(section, 3) !== this.programme) return
    const total = section.length,
      end = total - 4
    // A PMT is always a single section (ISO/IEC 13818-1 2.4.4.9).
    if (section[6] !== 0 || section[7] !== 0 || total < 16) {
      this.ignored.malformed++
      return
    }
    const pcrPid = u16(section, 8) & 0x1fff,
      infoField = u16(section, 10)
    let i = 12 + (infoField & 0x0fff)
    if (infoField & 0x0c00 || i > end) {
      this.ignored.malformed++
      return
    }
    const streams: { type: number; pid: number }[] = []
    while (i < end) {
      if (i + 5 > end) {
        this.ignored.malformed++
        return
      }
      const type = section[i],
        pid = u16(section, i + 1) & 0x1fff,
        esField = u16(section, i + 3)
      if (esField & 0x0c00) {
        this.ignored.malformed++
        return
      }
      streams.push({ type, pid })
      i += 5 + (esField & 0x0fff)
    }
    if (i !== end) {
      this.ignored.malformed++
      return
    }
    const canonical = Buffer.from(section.subarray(0, end))
    canonical[5] &= 0xc1
    const key = canonical.toString('hex')
    if (this.bound) {
      if (key !== this.bound.canonical) throw new ProgrammeStreamError(programmeMessages.changed)
      this.emitTables()
      return
    }
    const pmtPid = this.candidate!,
      pids = new Set(streams.map((s) => s.pid))
    if (
      !streams.length ||
      pids.size !== streams.length ||
      streams.some((s) => !usablePid(s.pid) || s.pid === pmtPid) ||
      (pcrPid !== 0x1fff && (!usablePid(pcrPid) || pcrPid === pmtPid))
    )
      throw this.stop('ambiguous')
    const forwarded = new Set(pids)
    if (pcrPid !== 0x1fff) forwarded.add(pcrPid)
    const binding: Binding = {
      tsid: this.latestPat!.tsid,
      pmtPid,
      pcrPid,
      streams,
      canonical: key,
      section: Uint8Array.from(section),
      forwarded,
    }
    try {
      this.checkCollisions(binding, this.latestPat!.entries)
    } catch {
      throw this.stop('ambiguous')
    }
    this.bound = binding
    this.emitTables()
  }
  /** The selected programme's tables only: a one-entry PAT and the bound PMT. */
  private emitTables() {
    const b = this.bound!
    const pat = new Uint8Array(16)
    pat.set([0x00, 0xb0, 13, b.tsid >> 8, b.tsid & 0xff, 0xc1, 0, 0])
    pat.set(
      [this.programme >> 8, this.programme & 0xff, 0xe0 | (b.pmtPid >> 8), b.pmtPid & 0xff],
      8,
    )
    const crc = crc32mpeg(pat.subarray(0, 12))
    pat.set([crc >>> 24, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff], 12)
    this.patCc = this.packetize(0, pat, this.patCc)
    this.pmtCc = this.packetize(b.pmtPid, b.section, this.pmtCc)
  }
  private packetize(pid: number, section: Uint8Array, cc: number) {
    for (let offset = 0, first = true; offset < section.length || first; first = false) {
      const packet = Buffer.alloc(PACKET, 0xff)
      packet[0] = SYNC
      packet[1] = (first ? 0x40 : 0) | (pid >> 8)
      packet[2] = pid & 0xff
      packet[3] = 0x10 | cc
      cc = (cc + 1) & 0x0f
      let at = 4
      if (first) packet[at++] = 0
      const take = Math.min(PACKET - at, section.length - offset)
      packet.set(section.subarray(offset, offset + take), at)
      offset += take
      this.out.push(packet)
    }
    return cc
  }
}
