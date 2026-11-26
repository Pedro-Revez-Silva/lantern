import { fail } from './store.ts'

/**
 * Private, single-track stream-copy transport for DVB bitmap captions. This is
 * deliberately not a general transport-stream demuxer. FFmpeg writes one DVB
 * service with its page descriptor, unchanged subtitle packets and their exact
 * 90 kHz PTS; the future page decoder must validate every segment separately.
 * No playback offer uses this primitive until the complete decoder is wired.
 */
export const DVB_STREAM_LIMITS = {
  trackBytes: 48 * 1048576,
  indexBytes: 64 * 1048576,
  packetBytes: 1048576,
  packets: 30000,
  maximumTicks: 13 * 3600 * 90000,
  preStartTicks: 60 * 90000,
}

export type DvbPacket = { atTicks: number; data: Buffer }
export type DvbStream = {
  compositionPage: number
  ancillaryPage: number
  language: string
  subtitleType: number
  packets: DvbPacket[]
  /** Input, retained packet copies and conservatively charged metadata. */
  bytes: number
}

const refuse = (reason: string): never =>
  fail(409, `These DVB captions can't be shown: ${reason}`) as never

/**
 * No subtitle decoding or container rounding. Do not use start_at_zero here:
 * when selecting only a TS subtitle stream, FFmpeg can use its first packet as
 * zero. The parser subtracts the independently probed whole-container origin.
 */
export function dvbExtractionArgs(path: string, stream: number) {
  return [
    '-copyts',
    '-i',
    path,
    '-map',
    `0:${stream}`,
    '-c',
    'copy',
    '-avoid_negative_ts',
    'disabled',
    '-mpegts_copyts',
    '1',
    '-muxdelay',
    '0',
    '-muxpreload',
    '0',
    '-f',
    'mpegts',
    'pipe:1',
  ]
}

/** MPEG-2 PSI uses an unreflected CRC with an all-ones initial register. */
function crc(data: Buffer) {
  let value = 0xffffffff
  for (const byte of data) {
    value ^= byte << 24
    for (let bit = 0; bit < 8; bit++) value = (value << 1) ^ (value & 0x80000000 ? 0x04c11db7 : 0)
  }
  return value >>> 0
}

/** Marker-checked integer PTS; bitwise shifts never truncate the 33-bit value. */
function timestamp(data: Buffer, at: number, prefix: number) {
  if (
    at + 5 > data.length ||
    data[at] >> 4 !== prefix ||
    !(data[at] & 1) ||
    !(data[at + 2] & 1) ||
    !(data[at + 4] & 1)
  )
    refuse('a caption packet has no valid presentation time.')
  const raw =
    ((data[at] >> 1) & 7) * 2 ** 30 +
    data[at + 1] * 2 ** 22 +
    (data[at + 2] >> 1) * 2 ** 15 +
    data[at + 3] * 2 ** 7 +
    (data[at + 4] >> 1)
  return raw
}

/**
 * Read only the shape emitted by dvbExtractionArgs: one PAT programme, one PMT,
 * one DVB subtitle elementary stream and one page descriptor. PSI emitted for
 * that shape fits a single packet; larger or ambiguous service maps refuse.
 * Transport framing, counters, CRCs, PES lengths and times are checked before
 * any packet is retained. All allocation charges happen before allocation.
 */
export function readDvbExtraction(
  data: Buffer,
  originTicks: number,
  maximumBytes = DVB_STREAM_LIMITS.indexBytes,
): DvbStream {
  if (!Number.isSafeInteger(originTicks)) refuse('the source clock origin is unknown.')
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0)
    refuse('the caption index memory budget is invalid.')
  if (data.length > DVB_STREAM_LIMITS.trackBytes) refuse('the caption track is too large.')
  if (!data.length || data.length % 188) refuse('the extracted caption transport is truncated.')
  let bytes = data.length
  const reserve = (amount: number) => {
    if (amount > maximumBytes - bytes) refuse('the caption index exceeds its memory budget.')
    bytes += amount
  }
  reserve(2048)
  let programme: number | null = null,
    pmtPid: number | null = null,
    subtitlePid: number | null = null,
    descriptor: Omit<DvbStream, 'packets' | 'bytes'> | null = null
  const counters = new Map<number, number>(),
    packets: DvbPacket[] = []
  let pending: { parts: Buffer[]; size: number; target: number | null } | null = null

  const section = (payload: Buffer, table: number) => {
    if (payload.length < 4 || payload[0] !== 0) refuse('the caption service map is malformed.')
    const start = 1,
      length = ((payload[start + 1] & 15) << 8) | payload[start + 2],
      end = start + 3 + length
    if (
      payload[start] !== table ||
      (payload[start + 1] & 0xf0) !== 0xb0 ||
      length < 9 ||
      length > 1021 ||
      end > payload.length ||
      !(payload[start + 5] & 1) ||
      payload[start + 6] !== 0 ||
      payload[start + 7] !== 0 ||
      crc(payload.subarray(start, end)) !== 0 ||
      payload.subarray(end).some((v) => v !== 0xff)
    )
      refuse('the caption service map is malformed.')
    return payload.subarray(start, end - 4)
  }
  const pat = (payload: Buffer) => {
    const s = section(payload, 0)
    if ((s.length - 8) % 4) refuse('the caption programme map is malformed.')
    let count = 0
    for (let at = 8; at < s.length; at += 4) {
      const number = s.readUInt16BE(at),
        pid = s.readUInt16BE(at + 2) & 0x1fff
      if (!number) continue
      if (++count !== 1 || pid < 32 || pid === 0x1fff)
        refuse('the extracted caption stream has more than one programme.')
      if (programme !== null && (programme !== number || pmtPid !== pid))
        refuse('the caption service map changes during extraction.')
      programme = number
      pmtPid = pid
    }
    if (!count) refuse('the extracted caption stream has no programme.')
  }
  const pmt = (payload: Buffer) => {
    const s = section(payload, 2)
    if (s.length < 12 || s.readUInt16BE(3) !== programme)
      refuse('the caption service map is malformed.')
    const info = s.readUInt16BE(10) & 0xfff
    let at = 12 + info,
      count = 0,
      found: typeof descriptor = null
    if (at > s.length) refuse('the caption service map is truncated.')
    while (at < s.length) {
      if (at + 5 > s.length || ++count !== 1 || s[at] !== 6)
        refuse('the extracted caption stream has an unexpected track.')
      const pid = s.readUInt16BE(at + 1) & 0x1fff,
        length = s.readUInt16BE(at + 3) & 0xfff,
        end = at + 5 + length
      if (pid < 32 || pid === 0x1fff || end > s.length)
        refuse('the caption service map is malformed.')
      if (subtitlePid !== null && subtitlePid !== pid)
        refuse('the caption service map changes during extraction.')
      subtitlePid = pid
      for (let d = at + 5; d < end;) {
        if (d + 2 > end || d + 2 + s[d + 1] > end)
          refuse('the caption page descriptor is malformed.')
        if (s[d] === 0x59) {
          if (found || s[d + 1] !== 8)
            refuse('this caption track does not identify exactly one subtitle service.')
          const language = s.toString('ascii', d + 2, d + 5)
          if (!/^[a-z]{3}$/.test(language)) refuse('the caption page descriptor is malformed.')
          found = {
            language,
            subtitleType: s[d + 5],
            compositionPage: s.readUInt16BE(d + 6),
            ancillaryPage: s.readUInt16BE(d + 8),
          }
        }
        d += 2 + s[d + 1]
      }
      at = end
    }
    if (!found || (s.readUInt16BE(8) & 0x1fff) !== subtitlePid)
      refuse('the caption service has no unambiguous page descriptor.')
    if (descriptor && JSON.stringify(descriptor) !== JSON.stringify(found))
      refuse('the caption page descriptor changes during extraction.')
    descriptor = found
  }
  const finish = () => {
    const current = pending ?? refuse('a caption packet is missing.')
    if (current.target !== null && current.target !== current.size)
      refuse('a caption packet is truncated.')
    reserve(current.size + 512)
    const pes = Buffer.concat(current.parts, current.size)
    pending = null
    if (
      pes.length < 23 ||
      pes.readUInt32BE(0) !== 0x000001bd ||
      (pes[6] & 0xf0) !== 0x80 ||
      (pes[7] !== 0x80 && pes[7] !== 0xc0) ||
      pes[8] !== (pes[7] === 0xc0 ? 10 : 5)
    )
      refuse('the extracted caption packet is malformed.')
    const raw = timestamp(pes, 9, pes[7] === 0xc0 ? 3 : 2)
    if (pes[7] === 0xc0 && timestamp(pes, 14, 1) !== raw)
      refuse('a caption packet has different decode and presentation times.')
    const wrap = 2 ** 33,
      delta = (((raw - (originTicks % wrap)) % wrap) + wrap) % wrap,
      atTicks = delta >= wrap - DVB_STREAM_LIMITS.preStartTicks ? delta - wrap : delta
    if (atTicks > DVB_STREAM_LIMITS.maximumTicks)
      refuse('the caption clock is outside the supported duration.')
    const body = 9 + pes[8]
    if (pes[body] !== 0x20 || pes[body + 1] !== 0 || pes[body + 2] !== 0x0f || pes.at(-1) !== 0xff)
      refuse('the extracted caption packet is malformed.')
    if (packets.length && atTicks < packets.at(-1)!.atTicks)
      refuse('the caption clock goes backwards.')
    if (packets.length >= DVB_STREAM_LIMITS.packets)
      refuse('the caption track has too many packets.')
    packets.push({ atTicks, data: pes.subarray(body + 2, -1) })
  }

  for (let at = 0; at < data.length; at += 188) {
    const packet = data.subarray(at, at + 188),
      pid = packet.readUInt16BE(1) & 0x1fff,
      start = Boolean(packet[1] & 0x40),
      control = (packet[3] >> 4) & 3
    if (packet[0] !== 0x47 || packet[1] & 0x80 || packet[3] & 0xc0 || !control)
      refuse('the extracted caption transport is malformed.')
    let from = 4
    if (control & 2) {
      from = 5 + packet[4]
      if (from > 188 || (!(control & 1) && from !== 188))
        refuse('the extracted caption transport is malformed.')
      if (packet[4] && packet[5] & 0x80)
        refuse('the extracted caption transport has a discontinuity.')
    }
    if (!(control & 1) || pid === 0x1fff) continue
    if (from >= 188) refuse('the extracted caption transport has no payload.')
    const cc = packet[3] & 15,
      previous = counters.get(pid)
    if (previous !== undefined && cc !== (previous + 1) % 16)
      refuse('the extracted caption transport has missing or repeated packets.')
    counters.set(pid, cc)
    if (counters.size > 4) refuse('the extracted caption transport has unexpected tracks.')
    const payload = packet.subarray(from)
    if (pid === 0) {
      if (!start) refuse('the caption programme map is fragmented.')
      pat(payload)
    } else if (pid === pmtPid) {
      if (!start) refuse('the caption service map is fragmented.')
      pmt(payload)
    } else if (pid === 17) {
      // The local muxer's SDT carries no clock, page binding or caption data.
    } else if (pid === subtitlePid && descriptor) {
      if (start) {
        if (pending) finish()
        if (payload.length < 6 || payload.readUInt32BE(0) !== 0x000001bd)
          refuse('the extracted caption packet is malformed.')
        const length = payload.readUInt16BE(4)
        reserve(64)
        pending = { parts: [], size: 0, target: length ? length + 6 : null }
      }
      const current = pending ?? refuse('a caption packet has no start.')
      if (payload.length > DVB_STREAM_LIMITS.packetBytes - current.size)
        refuse('a caption packet exceeds its size limit.')
      if (current.target !== null && payload.length > current.target - current.size)
        refuse('a caption packet has trailing bytes.')
      reserve(128)
      current.parts.push(payload)
      current.size += payload.length
      if (current.size === current.target) finish()
    } else refuse('the extracted caption transport has an unexpected track.')
  }
  if (pending) finish()
  // The PMT visitor assigns this binding; TS does not follow that assignment
  // through the call above. Check the resolved value before returning it.
  const service =
    (descriptor as Omit<DvbStream, 'packets' | 'bytes'> | null) ??
    refuse('the caption track is empty.')
  if (!packets.length) refuse('the caption track is empty.')
  return { ...service, packets, bytes }
}
