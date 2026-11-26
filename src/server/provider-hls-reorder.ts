/**
 * Reordered (B-frame) provider-HLS support helpers. Pure: no I/O.
 *
 * MPEG-TS timestamps are 33-bit modular. A provider segmenter cuts at video
 * keyframes in decode order and interleaves audio by decode time, so with
 * reordered video each provider segment's AAC runs from about its first video
 * decode timestamp (DTS) rather than its first presentation timestamp (PTS).
 * Served snapshot segments therefore move whole AAC access units across the
 * cut so that every served segment's audio covers the same presentation
 * interval as its video, to within one AAC frame. Video packets, PSI and every
 * AAC frame stay byte-identical; only audio PES/TS packetization and the
 * audio PID's continuity counters are rewritten.
 * See docs/provider-bframes.md.
 */

export const PTS_MODULUS = 2 ** 33
const HALF = 2 ** 32

/** Signed distance `a - b` on the 33-bit clock, in (-2^32, 2^32]. */
export function tsDelta(a: number, b: number) {
  let d = (a - b) % PTS_MODULUS
  if (d > HALF) d -= PTS_MODULUS
  else if (d <= -HALF) d += PTS_MODULUS
  return d
}

/** One audio PES of a provider segment, in packet order. */
export type AudioPes = {
  /** Indices of the 188-byte packets carrying this PES. */
  packets: number[]
  streamId: number
  /** PES header byte 6 (marker, scrambling, priority, alignment, copyright, original). */
  flags: number
  /** Raw 33-bit PTS of the first frame. */
  pts: number
  /** Whole ADTS frames, byte-exact. */
  frames: Buffer[]
}

const payloadOf = (data: Buffer, at: number) => {
  const control = (data[at + 3] >> 4) & 3
  if (!(control & 1)) return null
  const start = control & 2 ? at + 5 + data[at + 4] : at + 4
  return data.subarray(start, at + 188)
}
const stamp = (b: Buffer, o: number) =>
  ((b[o] >> 1) & 7) * 1073741824 +
  ((b[o + 1] << 22) | ((b[o + 2] >> 1) << 15) | (b[o + 3] << 7) | (b[o + 4] >> 1))

/**
 * Split an already-inspected segment's audio PID into PES and ADTS frames.
 * The caller has proven the structure with inspectTs; anything unexpected
 * here is still refused by throwing.
 */
export function audioPes(data: Buffer, pid: number): AudioPes[] {
  const out: AudioPes[] = []
  let open: { packets: number[]; chunks: Buffer[] } | null = null
  const finish = () => {
    if (!open) return
    const buf = Buffer.concat(open.chunks)
    const header = buf[8],
      body = buf.subarray(9 + header),
      frames: Buffer[] = []
    for (let q = 0; q < body.length;) {
      const length = ((body[q + 3] & 3) << 11) | (body[q + 4] << 3) | (body[q + 5] >> 5)
      if (length < 7 || q + length > body.length) throw new Error('Malformed ADTS frame')
      frames.push(body.subarray(q, q + length))
      q += length
    }
    out.push({ packets: open.packets, streamId: buf[3], flags: buf[6], pts: stamp(buf, 9), frames })
    open = null
  }
  for (let i = 0, n = data.length / 188; i < n; i++) {
    const at = i * 188
    if ((((data[at + 1] & 0x1f) << 8) | data[at + 2]) !== pid) continue
    const payload = payloadOf(data, at)
    if (!payload) continue
    if (data[at + 1] & 0x40) {
      finish()
      open = { packets: [], chunks: [] }
    }
    if (!open) throw new Error('Audio before its PES start')
    open.packets.push(i)
    open.chunks.push(payload)
  }
  finish()
  return out
}

/** Frame `index` of `pes` on the unwrapped clock (ticks, possibly fractional). */
export const frameTime = (pes: AudioPes, index: number, step: number, reference: number) =>
  reference + tsDelta(pes.pts, reference) + index * step

/** A contiguous run of whole frames of one PES. */
export type AudioRun = { pes: AudioPes; from: number; to: number }

/** Package one run as a fresh PES in TS packets (continuity counters set later). */
function packetize(pid: number, run: AudioRun, step: number): Buffer[] {
  const payload = Buffer.concat(run.pes.frames.slice(run.from, run.to))
  const pts = Math.round(run.pes.pts + run.from * step) % PTS_MODULUS
  const header = Buffer.from([
    0,
    0,
    1,
    run.pes.streamId,
    0,
    0,
    run.pes.flags,
    0x80,
    5,
    0x21 | (Math.floor(pts / 1073741824) << 1),
    (pts >>> 22) & 0xff,
    (((pts >>> 15) & 0x7f) << 1) | 1,
    (pts >>> 7) & 0xff,
    ((pts & 0x7f) << 1) | 1,
  ])
  const length = 8 + payload.length
  if (length > 0xffff) throw new Error('Audio PES too large')
  header.writeUInt16BE(length, 4)
  const pes = Buffer.concat([header, payload])
  const packets: Buffer[] = []
  for (let o = 0; o < pes.length;) {
    const take = Math.min(184, pes.length - o)
    const packet = Buffer.alloc(188, 0xff)
    packet[0] = 0x47
    packet[1] = (o ? 0 : 0x40) | (pid >> 8)
    packet[2] = pid & 0xff
    if (take === 184) {
      packet[3] = 0x10
      pes.copy(packet, 4, o, o + take)
    } else {
      // Adaptation-field stuffing for the final short packet.
      const stuffing = 183 - take
      packet[3] = 0x30
      packet[4] = stuffing
      if (stuffing) packet[5] = 0
      pes.copy(packet, 5 + stuffing, o, o + take)
    }
    packets.push(packet)
    o += take
  }
  return packets
}

/** Frames of each PES selected by global frame index [lo, hi). */
function selection(pes: AudioPes[], lo: number, hi: number) {
  let g = 0
  return pes.map((p) => {
    const from = Math.max(lo, g) - g,
      to = Math.min(hi, g + p.frames.length) - g
    g += p.frames.length
    return { from: Math.max(0, from), to: Math.max(0, to), all: from <= 0 && to >= p.frames.length }
  })
}

/**
 * Audio-only packets of `pes` frames [lo, hi). With the source bytes, whole
 * PES keep their original packets; without them every run is repacketized.
 */
function audioPackets(
  data: Buffer | null,
  pid: number,
  pes: AudioPes[],
  lo: number,
  hi: number,
  step: number,
) {
  const out: Buffer[] = []
  selection(pes, lo, hi).forEach((s, k) => {
    if (s.to <= s.from) return
    if (s.all && data)
      for (const i of pes[k].packets) out.push(data.subarray(i * 188, i * 188 + 188))
    else out.push(...packetize(pid, { pes: pes[k], from: s.from, to: s.to }, step))
  })
  return out
}

export type ServedInput = {
  /** The provider segment whose video is served. */
  raw: Buffer
  pid: number
  /** Its audio PES. */
  pes: AudioPes[]
  /** Global frame range [lo, hi) of its own audio that belongs here. */
  lo: number
  hi: number
  /** Leading frames carried from the previous provider segment (always repacketized). */
  head: { pes: AudioPes[]; lo: number; hi: number } | null
  /** Trailing frames taken from the next provider segment. */
  tail: { raw: Buffer; pes: AudioPes[]; lo: number; hi: number } | null
  /** AAC frame duration in 90 kHz ticks. */
  step: number
  /** Continuity counter of the first emitted audio packet. */
  counter: number
}

/**
 * Build one presentation-aligned served segment. Every non-audio packet is
 * kept byte for byte and in order; audio PES wholly inside the selection keep
 * their packets in place, split PES are repacketized at their first packet's
 * position, carried frames precede the first audio packet and next-segment
 * frames follow the last packet. Audio continuity counters run on from
 * `counter`. Returns the bytes and the next counter.
 */
export function servedSegment(input: ServedInput) {
  const { raw, pid, pes, step } = input
  const owner = new Map<number, number>()
  pes.forEach((p, k) => p.packets.forEach((i) => owner.set(i, k)))
  const chosen = selection(pes, input.lo, input.hi)
  const head = input.head
    ? audioPackets(null, pid, input.head.pes, input.head.lo, input.head.hi, step)
    : []
  const out: Buffer[] = []
  let headDone = !head.length
  for (let i = 0, n = raw.length / 188; i < n; i++) {
    const packet = raw.subarray(i * 188, i * 188 + 188)
    const k = owner.get(i)
    if (k == null) {
      if ((((packet[1] & 0x1f) << 8) | packet[2]) === pid) {
        // An audio packet without payload (adaptation only): keep in order.
        if (!headDone) out.push(...head)
        headDone = true
      }
      out.push(packet)
      continue
    }
    if (!headDone) {
      out.push(...head)
      headDone = true
    }
    const s = chosen[k]
    if (s.to <= s.from) continue
    if (s.all) out.push(packet)
    else if (pes[k].packets[0] === i)
      out.push(...packetize(pid, { pes: pes[k], from: s.from, to: s.to }, step))
  }
  if (!headDone) out.push(...head)
  if (input.tail)
    out.push(
      ...audioPackets(input.tail.raw, pid, input.tail.pes, input.tail.lo, input.tail.hi, step),
    )
  let counter = input.counter & 0xf
  const data = Buffer.concat(out)
  for (let o = 0; o < data.length; o += 188) {
    if ((((data[o + 1] & 0x1f) << 8) | data[o + 2]) !== pid || !((data[o + 3] >> 4) & 1)) continue
    data[o + 3] = (data[o + 3] & 0xf0) | counter
    counter = (counter + 1) & 0xf
  }
  return { data, counter }
}
