import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { pgsVideo, type PgsDisplaySet } from './pgs-fixture.ts'

/**
 * An authored PGS bitmap is converted by FFmpeg's independent DVB encoder.
 * Fixing input subtitle durations supplies finite stops for the authored cues;
 * the product extraction itself always stream-copies and never encodes.
 */
export async function dvbVideo(
  path: string,
  options: { origin?: number; transport?: boolean; dense?: boolean } = {},
) {
  const width = options.dense ? 320 : 32,
    height = options.dense ? 240 : 16,
    palette: NonNullable<PgsDisplaySet['palette']> = options.dense
      ? Array.from({ length: 256 }, (_, i) => [i, i, 128 + (i % 32), 128 - (i % 32), 255])
      : [[1, 100, 128, 128, 255]],
    sets: PgsDisplaySet[] = [
      { at: 0, state: 'epoch', show: [] },
      {
        at: 1.25,
        state: 'normal',
        palette,
        define: [
          {
            id: 1,
            width,
            height,
            color: 1,
            ...(options.dense
              ? { pixels: Uint8Array.from({ length: width * height }, (_, i) => i % 256) }
              : {}),
          },
        ],
        show: [{ id: 1, x: 40, y: 50 }],
      },
      { at: 3.75, state: 'normal', show: [] },
      { at: 8.125, state: 'normal', show: [{ id: 1, x: 40, y: 50 }] },
      { at: 10, state: 'normal', show: [] },
    ]
  const pgs = `${path}.pgs.mkv`
  await pgsVideo(pgs, { seconds: 12, offset: options.origin ?? 0, tracks: [sets] })
  execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-copyts',
      '-fix_sub_duration',
      '-i',
      pgs,
      '-map',
      '0',
      '-c:v',
      'copy',
      '-c:a',
      'copy',
      '-c:s',
      'dvbsub',
      '-avoid_negative_ts',
      'disabled',
      ...(options.transport ? ['-mpegts_copyts', '1', '-muxdelay', '0', '-muxpreload', '0'] : []),
      '-f',
      options.transport ? 'mpegts' : 'matroska',
      '-y',
      path,
    ],
    { maxBuffer: 1048576 },
  )
  if (options.transport) {
    // Author a one-tick caption-only phase after muxing. An output offset would
    // also move the video/audio origin and prove nothing about sub-ms timing.
    // Editing only PES timestamp fields preserves every bitmap and PSI CRC.
    const data = readFileSync(path)
    for (let at = 0; at < data.length; at += 188) {
      if (!(data[at + 1] & 0x40) || !(data[at + 3] & 0x10)) continue
      const from = at + (data[at + 3] & 0x20 ? 5 + data[at + 4] : 4)
      if (from + 14 > at + 188 || data.readUInt32BE(from) !== 0x000001bd) continue
      for (const delta of (data[from + 7] & 0xc0) === 0xc0 ? [9, 14] : [9]) {
        const p = from + delta,
          value =
            BigInt((data[p] >> 1) & 7) * 2n ** 30n +
            BigInt(data[p + 1]) * 2n ** 22n +
            BigInt(data[p + 2] >> 1) * 2n ** 15n +
            BigInt(data[p + 3]) * 2n ** 7n +
            BigInt(data[p + 4] >> 1) +
            1n
        data[p] = (data[p] & 0xf1) | Number((value >> 29n) & 14n)
        data[p + 1] = Number((value >> 22n) & 255n)
        data[p + 2] = 1 | Number((value >> 14n) & 254n)
        data[p + 3] = Number((value >> 7n) & 255n)
        data[p + 4] = 1 | Number((value << 1n) & 254n)
      }
    }
    writeFileSync(path, data)
  }
  return path
}
