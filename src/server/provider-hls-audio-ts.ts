/**
 * Bounded transport-stream packetization for explicit external AAC renditions.
 * No decoding, clock adjustment, inferred selection or dropped access units.
 * The resulting AV stream must still pass the ordinary provider inspector and
 * bounded decoder before publication. Audio-only output is made from that
 * already-validated AV stream, retaining every AAC frame and presentation time.
 */
import { TsWriter, pes } from './provider-fmp4.ts'

const limit = 8 * 1048576
const pids = { pmt: 0x1000, video: 0x100, audio: 0x101 }
export class ProviderAudioTsError extends Error {
  constructor() {
    super('its external audio is not one aligned clear AAC-LC transport stream')
  }
}
const bad = (): never => {
  throw new ProviderAudioTsError()
}
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  let c = i << 24
  for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1
  return c >>> 0
})
function crc(data: Uint8Array) {
  let c = 0xffffffff
  for (const b of data) c = ((c << 8) ^ crcTable[((c >>> 24) ^ b) & 255]) >>> 0
  return c >>> 0
}
function section(bytes: number[]) {
  const out = Buffer.alloc(bytes.length + 4)
  out.set(bytes)
  out.writeUInt32BE(crc(out.subarray(0, bytes.length)), bytes.length)
  return out
}
const pat = () => section([0, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xf0, 0])
function pmt(video: boolean, audio: boolean, descriptors: Buffer) {
  const streams = [
    ...(video ? [0x1b, 0xe1, 0, 0xf0, 0] : []),
    ...(audio ? [0x0f, 0xe1, 1, 0xf0, descriptors.length, ...descriptors] : []),
  ]
  const length = 13 + streams.length
  return section([
    2,
    0xb0 | (length >> 8),
    length & 255,
    0,
    1,
    0xc1,
    0,
    0,
    0xe1,
    video ? 0 : 1,
    0xf0,
    0,
    ...streams,
  ])
}
type Unit = { video: boolean; data: Buffer; pts: number; dts: number }
type Track = { pid: number; video: boolean; descriptors: Buffer }
type Parsed = { units: Unit[]; descriptors: Buffer; video: boolean; audio: boolean }
function stamp(data: Buffer, at: number, prefix: number) {
  if (
    at + 5 > data.length ||
    data[at] >> 4 !== prefix ||
    !(data[at] & 1) ||
    !(data[at + 2] & 1) ||
    !(data[at + 4] & 1)
  )
    bad()
  return (
    ((data[at] >> 1) & 7) * 1073741824 +
    ((data[at + 1] << 22) | ((data[at + 2] >> 1) << 15) | (data[at + 3] << 7) | (data[at + 4] >> 1))
  )
}
/** PSI and complete PES only; elementary validation belongs to inspectTs. */
function parse(data: Buffer, want: 'video' | 'audio' | 'av', initial: boolean): Parsed {
  if (!data.length || data.length > limit || data.length % 188) bad()
  let programme = -1,
    pmtPid = -1,
    clockPid = -1
  const tables = new Map<number, Buffer>(),
    pending = new Map<number, Buffer>()
  const tracks = new Map<number, Track>(),
    counters = new Map<number, number>()
  const seen = new Set<number>()
  const open = new Map<number, { chunks: Buffer[]; size: number }>(),
    units: Unit[] = []
  let audioDescriptors = Buffer.alloc(0)
  const descriptors = (b: Buffer, from: number, to: number) => {
    if (to > b.length - 4) bad()
    let language: Buffer | null = null
    for (let o = from; o < to;) {
      if (o + 2 > to || o + 2 + b[o + 1] > to || b[o] === 9) bad()
      if (b[o] === 0x0a) {
        if (language || b[o + 1] !== 4 || !/^[a-z]{3}$/.test(b.toString('latin1', o + 2, o + 5)))
          bad()
        language = b.subarray(o, o + 6)
      }
      o += 2 + b[o + 1]
    }
    return language ? Buffer.from(language) : Buffer.alloc(0)
  }
  const accept = (pid: number, b: Buffer) => {
    if (b.length < 12 || !(b[1] & 0x80) || crc(b) || !(b[5] & 1) || b[6] || b[7]) bad()
    if (tables.has(pid)) {
      if (!tables.get(pid)!.equals(b)) bad()
      return
    }
    if (pid === 0) {
      if (b[0] !== 0 || (b.length - 12) % 4) bad()
      const programmes: [number, number][] = []
      for (let o = 8; o < b.length - 4; o += 4) {
        const n = b.readUInt16BE(o),
          target = b.readUInt16BE(o + 2) & 0x1fff
        if (n) programmes.push([n, target])
      }
      if (programmes.length !== 1 || programmes[0][1] <= 0x1f || programmes[0][1] >= 0x1fff) bad()
      ;[programme, pmtPid] = programmes[0]
    } else {
      if (b[0] !== 2 || b.readUInt16BE(3) !== programme || b.length < 16) bad()
      clockPid = b.readUInt16BE(8) & 0x1fff
      let o = 12 + (b.readUInt16BE(10) & 0x0fff)
      descriptors(b, 12, o)
      let videos = 0,
        audios = 0
      while (o < b.length - 4) {
        if (o + 5 > b.length - 4) bad()
        const type = b[o],
          target = b.readUInt16BE(o + 1) & 0x1fff,
          end = o + 5 + (b.readUInt16BE(o + 3) & 0x0fff)
        if (target <= 0x1f || target >= 0x1fff || target === pmtPid || tracks.has(target)) bad()
        const info = descriptors(b, o + 5, end)
        if (type === 0x1b) videos++
        else if (type === 0x0f) {
          audios++
          audioDescriptors = info
        } else bad()
        tracks.set(target, { pid: target, video: type === 0x1b, descriptors: info })
        o = end
      }
      if (
        videos > 1 ||
        audios > 1 ||
        (want === 'audio' ? videos !== 0 || audios !== 1 : videos !== 1) ||
        (want === 'av' && audios !== 1) ||
        !tracks.has(clockPid) ||
        (want !== 'audio' && !tracks.get(clockPid)!.video)
      )
        bad()
    }
    tables.set(pid, Buffer.from(b))
  }
  const psi = (pid: number, payload: Buffer, start: boolean) => {
    let bytes = pending.get(pid)
    const append = (part: Buffer) => {
      if ((bytes?.length ?? 0) + part.length > 1024) bad()
      bytes = bytes ? Buffer.concat([bytes, part]) : Buffer.from(part)
      if (bytes.length < 3) return 0
      const length = 3 + (bytes.readUInt16BE(1) & 0x0fff)
      if (length > 1024) bad()
      if (bytes.length < length) return 0
      accept(pid, bytes.subarray(0, length))
      const rest = bytes.subarray(length)
      bytes = undefined
      return rest.length
    }
    if (start) {
      if (!payload.length || payload[0] + 1 > payload.length) bad()
      const pointer = payload[0]
      if (bytes && !append(payload.subarray(1, pointer + 1)) && bytes) bad()
      bytes = undefined
      let rest = payload.subarray(pointer + 1)
      while (rest.length && rest[0] !== 255) {
        const left = append(rest)
        if (bytes) break
        rest = rest.subarray(rest.length - left)
      }
    } else {
      if (!bytes) bad()
      append(payload)
    }
    if (bytes) pending.set(pid, bytes)
    else pending.delete(pid)
  }
  const finish = (pid: number) => {
    const part = open.get(pid)
    if (!part) return
    open.delete(pid)
    const b = Buffer.concat(part.chunks, part.size),
      track = tracks.get(pid)!
    if (
      b.length < 14 ||
      b.readUIntBE(0, 3) !== 1 ||
      (b[6] & 0xf0) !== 0x80 ||
      (track.video ? b[3] < 0xe0 || b[3] > 0xef : b[3] < 0xc0 || b[3] > 0xdf)
    )
      bad()
    const length = b.readUInt16BE(4),
      flags = b[7] >> 6,
      header = b[8]
    if (
      (length ? length + 6 !== b.length : !track.video) ||
      (flags !== 2 && flags !== 3) ||
      header < (flags === 3 ? 10 : 5) ||
      9 + header >= b.length
    )
      bad()
    const pts = stamp(b, 9, flags === 3 ? 3 : 2),
      dts = flags === 3 ? stamp(b, 14, 1) : pts
    if (!track.video && dts !== pts) bad()
    units.push({ video: track.video, data: b, pts, dts })
    if (units.length > 2024) bad()
  }
  for (let o = 0; o < data.length; o += 188) {
    if (data[o] !== 0x47 || data[o + 1] & 0x80 || data[o + 3] & 0xc0) bad()
    const pid = data.readUInt16BE(o + 1) & 0x1fff,
      start = !!(data[o + 1] & 0x40),
      control = (data[o + 3] >> 4) & 3,
      previous = counters.get(pid)
    const firstPacket = !seen.has(pid)
    seen.add(pid)
    if (!control) bad()
    let at = o + 4
    if (control & 2) {
      const length = data[o + 4]
      if (control === 2 ? length !== 183 : length > 182) bad()
      if (length && data[o + 5] & 0x80 && !(initial && firstPacket)) bad()
      at = o + 5 + length
    }
    if (pid === 0x1fff || !(control & 1)) continue
    const counter = data[o + 3] & 15
    if (previous != null && counter !== ((previous + 1) & 15)) bad()
    counters.set(pid, counter)
    const payload = data.subarray(at, o + 188)
    if (pid === 0 || pid === pmtPid) psi(pid, payload, start)
    else if (tables.has(pmtPid) && tracks.has(pid)) {
      if (start) {
        finish(pid)
        open.set(pid, { chunks: [], size: 0 })
      }
      const part = open.get(pid) ?? bad()
      part.chunks.push(payload)
      part.size += payload.length
    } else if (pid <= 0x1f) continue
    else bad()
  }
  for (const pid of tracks.keys()) finish(pid)
  if (pending.size || !tables.has(0) || !tables.has(pmtPid)) bad()
  const video = units.some((u) => u.video),
    audio = units.some((u) => !u.video)
  if (want === 'audio' ? !audio || video : !video || (want === 'av' && !audio)) bad()
  return { units, descriptors: audioDescriptors, video, audio }
}

export class ProviderAudioTs {
  private counters = new Map<number, number>()
  /** Combine the explicitly selected external audio with the source video. */
  combine(video: Buffer, audio: Buffer, initial = false) {
    const v = parse(video, 'video', initial),
      a = parse(audio, 'audio', initial)
    return this.write([...v.units.filter((u) => u.video), ...a.units], true, a.descriptors)
  }
  /** One AAC frame per PES/PCR; counters advance at publication, never at read time. */
  audio(validated: Buffer) {
    const av = parse(validated, 'av', true)
    const units: Unit[] = []
    const rates = [
      96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000,
    ]
    for (const u of av.units.filter((u) => !u.video)) {
      const body = u.data.subarray(9 + u.data[8])
      let count = 0
      for (let at = 0; at < body.length;) {
        if (
          body.length - at < 7 ||
          body[at] !== 255 ||
          (body[at + 1] & 0xf6) !== 0xf0 ||
          body[at + 2] >> 6 !== 1 ||
          body[at + 6] & 3
        )
          bad()
        const rate = rates[(body[at + 2] >> 2) & 15],
          length = ((body[at + 3] & 3) << 11) | (body[at + 4] << 3) | (body[at + 5] >> 5)
        if (!rate || length < (body[at + 1] & 1 ? 7 : 9) || at + length > body.length) bad()
        const pts = Math.round(u.pts + (count * 1024 * 90000) / rate)
        if (pts >= 2 ** 33 || ++count > 1024 || units.length >= 1024) bad()
        units.push({
          video: false,
          pts,
          dts: pts,
          data: pes(0xc0, body.subarray(at, at + length), BigInt(pts), null),
        })
        at += length
      }
    }
    return this.write(units, false, av.descriptors)
  }
  private write(units: Unit[], video: boolean, descriptors: Buffer) {
    // A wrap is refused by the ordinary inspector, never silently unwrapped.
    units.sort((a, b) => a.dts - b.dts || Number(b.video) - Number(a.video))
    const writer = new TsWriter(this.counters, limit)
    writer.psi(0, pat())
    writer.psi(pids.pmt, pmt(video, true, descriptors))
    const firstVideo = units.find((u) => u.video)
    for (const u of units) {
      const clock = video ? u.video : !u.video
      writer.pes(
        u.video ? pids.video : pids.audio,
        u.data,
        clock ? BigInt(Math.max(0, u.dts - 9000)) : null,
        u === firstVideo,
      )
    }
    return Buffer.concat(writer.packets, writer.size)
  }
}
