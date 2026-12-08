/**
 * Strict fragmented-MP4 parsing and normalization (src/server/provider-fmp4.ts)
 * on real FFmpeg media and on byte-level mutations of it. Box locations are
 * found with this file's own tiny reader, not the product parser.
 */
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { encodeFmp4, type Fmp4Media } from './helpers/provider-fmp4.ts'
import {
  parseProviderInit,
  parseProviderFragment,
  ProviderFmp4,
  ProviderFmp4Error,
  checkFmp4Probe,
  fmp4RoundingSlack,
  fmp4ProbeArgs,
  providerFmp4Limits,
  type ProviderFmp4Code,
} from '../src/server/provider-fmp4.ts'
import {
  parseProviderMedia,
  inspectTs,
  probeSegment,
  checkProbe,
  inspectProviderSps,
  ArchiveRefusal,
} from '../src/server/provider-hls-timeshift.ts'

let plain: Fmp4Media, negative: Fmp4Media, noB: Fmp4Media, other: Fmp4Media, every: Fmp4Media
before(async () => {
  ;[plain, negative, noB, other, every] = await Promise.all([
    encodeFmp4({ seconds: 6, bframes: 2 }),
    encodeFmp4({ seconds: 6, bframes: 2, segmentOptions: 'movflags=+negative_cts_offsets' }),
    encodeFmp4({ seconds: 6, bframes: 0 }),
    encodeFmp4({ seconds: 3, bframes: 2, size: '480x360' }),
    // One movie fragment per picture (FFmpeg puts the first ones in its init file).
    encodeFmp4({ seconds: 6, bframes: 0, segmentOptions: 'movflags=+frag_every_frame' }),
  ])
})

// ---------------------------------------------------------------------------
// Test-only box locator.

const containers = new Set([
  'moov',
  'trak',
  'mdia',
  'minf',
  'stbl',
  'dinf',
  'edts',
  'mvex',
  'moof',
  'traf',
  'udta',
])
type Found = { at: number; size: number; type: string }
function children(b: Buffer, from: number, to: number): Found[] {
  const out: Found[] = []
  for (let o = from; o + 8 <= to;) {
    const size = b.readUInt32BE(o)
    out.push({ at: o, size, type: b.toString('latin1', o + 4, o + 8) })
    if (size < 8) break
    o += size
  }
  return out
}
/** Locate a box by path such as `moov/trak:1/mdia/mdhd` or `moov/trak/mdia/minf/stbl/stsd/avc1/avcC`. */
function find(b: Buffer, path: string): Found {
  let scope = { from: 0, to: b.length }
  let found: Found | null = null
  for (const part of path.split('/')) {
    const [type, index = '0'] = part.split(':')
    const list = children(b, scope.from, scope.to).filter((c) => c.type === type)
    found = list[Number(index)] ?? assert.fail(`no ${path}`)
    let body = found.at + 8
    if (type === 'stsd' || type === 'dref') body += 8
    else if (type === 'avc1') body += 78
    else if (type === 'mp4a') body += 28
    else if (!containers.has(type)) body = found.at + found.size
    scope = { from: body, to: found.at + found.size }
  }
  return found!
}
const copy = (b: Buffer) => Buffer.from(b)
function movieClock(b: Buffer) {
  const at = find(b, 'moov/mvhd').at
  return b.readUInt32BE(at + (b[at + 8] === 1 ? 28 : 20))
}
function emptyEdit(b: Buffer, track: string) {
  const at = find(b, `moov/${track}/edts/elst`).at
  const wide = b[at + 8] === 1
  const duration = wide ? b.readBigUInt64BE(at + 16) : BigInt(b.readUInt32BE(at + 16))
  const mediaTime = wide ? b.readBigInt64BE(at + 24) : BigInt(b.readInt32BE(at + 20))
  return mediaTime === -1n ? duration : 0n
}
const edits = (media: Fmp4Media) => [emptyEdit(media.init, 'trak'), emptyEdit(media.init, 'trak:1')]
function nearSamples(empty: bigint, movie: number, samples: number) {
  const tick = 48000 / movie
  assert.ok(
    Math.abs(Number(empty) * tick - samples) < tick,
    `${empty}/${movie} is not ${samples}/48000`,
  )
}
/** Rewrite every enclosing box size after inserting `delta` bytes inside `path`'s last box. */
function grow(b: Buffer, path: string, delta: number) {
  const parts = path.split('/')
  for (let i = parts.length; i > 0; i--) {
    const box = find(b, parts.slice(0, i).join('/'))
    b.writeUInt32BE(box.size + delta, box.at)
  }
}
const code = (fn: () => unknown): ProviderFmp4Code | 'ok' => {
  try {
    fn()
    return 'ok'
  } catch (error) {
    if (error instanceof ProviderFmp4Error) return error.code
    throw error
  }
}
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

test('EXT-X-MAP playlists: RFC 8216 attributes, version, scope, byte ranges, AES composition and mixed formats', () => {
  const base = 'http://provider.invalid/live/sub/index.m3u8?token=public'
  const media = (head = '#EXT-X-MAP:URI="../init.mp4?v=1"\n', version = 7, tail = '') =>
    `#EXTM3U\n#EXT-X-VERSION:${version}\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:40\n${head}#EXTINF:1,\na.m4s\n${tail}#EXTINF:1,\nb.m4s\n`
  const ok = parseProviderMedia(media(), base)
  // Relative map addresses resolve against the final playlist URL.
  assert.deepEqual(
    ok.segments.map((s) => [s.seq, s.map?.uri]),
    [
      [40, 'http://provider.invalid/live/init.mp4?v=1'],
      [41, 'http://provider.invalid/live/init.mp4?v=1'],
    ],
  )
  // A later map applies to the following segments only.
  const switched = parseProviderMedia(media(undefined, 7, '#EXT-X-MAP:URI="next.mp4"\n'), base)
  assert.equal(switched.segments[1].map?.uri, 'http://provider.invalid/live/sub/next.mp4')
  // Clear keys after METHOD=NONE remain fine.
  assert.ok(parseProviderMedia(media('#EXT-X-KEY:METHOD=NONE\n#EXT-X-MAP:URI="i.mp4"\n'), base))
  assert.ok(
    parseProviderMedia(
      media('#EXT-X-MAP:URI="i.mp4"\n#EXT-X-KEY:METHOD=AES-128,URI="k.bin"\n'),
      base,
    ),
  )
  const refused: [string, RegExp][] = [
    [media(undefined, 5), /fragmented MP4 initialization declaration/],
    [media(undefined, 3), /fragmented MP4 initialization declaration/],
    [media('#EXT-X-MAP:URI="i.mp4",BYTERANGE="100@0"\n'), /byte-range/],
    [media('#EXT-X-MAP:URI="i.mp4",EXTRA=1\n'), /fragmented MP4 initialization declaration/],
    [media('#EXT-X-MAP:URI=i.mp4\n'), /fragmented MP4 initialization declaration/],
    [media('#EXT-X-MAP:URI=""\n'), /fragmented MP4 initialization declaration/],
    [media('#EXT-X-MAP:URI="ftp://elsewhere/i.mp4"\n'), /features Lantern does not buffer/],
    [
      media('#EXT-X-KEY:METHOD=AES-128,URI="k.bin"\n#EXT-X-MAP:URI="i.mp4"\n'),
      /initialization.*explicit.*IV/,
    ],
    // MPEG-TS segments before the first map: mixed formats in one playlist.
    [media('', 7, '#EXT-X-MAP:URI="i.mp4"\n'), /fragmented MP4 initialization declaration/],
  ]
  for (const [text, why] of refused)
    assert.throws(() => parseProviderMedia(text, base), why, text.split('\n')[4])
})

test('real FFmpeg initialization sections parse to one exact configuration; edits and identities are explicit', () => {
  const init = parseProviderInit(plain.init)
  const movie = movieClock(plain.init)
  assert.equal(init.movieTimescale, movie)
  assert.deepEqual(
    [init.video.timescale, init.video.mediaTime, init.video.codec],
    [12800, 1024n, 'avc1.4d400d'],
  )
  assert.deepEqual(
    [init.audio.timescale, init.audio.mediaTime, init.audio.language],
    [48000, 0n, 'eng'],
  )
  assert.deepEqual([init.video.empty, init.audio.empty], edits(plain))
  nearSamples(init.video.empty, movie, 3840)
  nearSamples(init.audio.empty, movie, 2816)
  assert.deepEqual([init.video.width, init.video.height], [320, 240])
  assert.deepEqual(
    [init.audio.sampleRate, init.audio.channels, init.audio.rateIndex],
    [48000, 1, 3],
  )
  // The SPS passes the existing decoder-allocation admission.
  inspectProviderSps(init.video.sps)
  // Signed composition offsets need no media_time; the empty edit carries it.
  const signed = parseProviderInit(negative.init)
  assert.equal(signed.movieTimescale, movieClock(negative.init))
  assert.equal(signed.video.mediaTime, 0n)
  assert.deepEqual([signed.video.empty, signed.audio.empty], edits(negative))
  nearSamples(signed.video.empty, signed.movieTimescale, 3840)
  assert.notEqual(signed.config, init.config)
  // No B-frames: FFmpeg delays video by the AAC priming instead.
  const flat = parseProviderInit(noB.init)
  assert.equal(flat.movieTimescale, movieClock(noB.init))
  assert.deepEqual([flat.video.mediaTime, flat.audio.empty], [0n, 0n])
  assert.deepEqual([flat.video.empty, flat.audio.empty], edits(noB))
  nearSamples(flat.video.empty, flat.movieTimescale, 1027)
  // FFmpeg's frag_every_frame writes media into its "init" file: refused.
  assert.equal(
    code(() => parseProviderInit(every.init)),
    'init',
  )
})

test('legacy AAC sample-entry value 2 retains the exact ASC layout and normalization identity', () => {
  for (const media of [plain, negative, noB]) {
    const expected = parseProviderInit(media.init)
    const legacy = copy(media.init)
    const at = find(legacy, 'moov/trak:1/mdia/minf/stbl/stsd/mp4a').at + 8 + 16
    legacy.writeUInt16BE(2, at)
    const parsed = parseProviderInit(legacy)
    assert.equal(parsed.audio.channels, 1, 'the reserved header does not change mono into stereo')
    assert.equal(parsed.audio.channelConfig, 1)
    assert.equal(parsed.config, expected.config)
    for (const channels of [0, 3, 65535]) {
      const invalid = copy(legacy)
      invalid.writeUInt16BE(channels, at)
      assert.equal(
        code(() => parseProviderInit(invalid)),
        'untruthful',
      )
    }
  }
})

test('coarse movie clocks cannot widen the audio-edge allowance beyond 2 ms', () => {
  const coarse = copy(plain.init)
  coarse.writeUInt32BE(1, find(coarse, 'moov/mvhd').at + 20)
  for (const track of ['trak', 'trak:1'])
    coarse.writeUInt32BE(0, find(coarse, `moov/${track}/edts/elst`).at + 16)
  const unusedMovieClock = parseProviderInit(coarse)
  assert.equal(
    fmp4RoundingSlack(unusedMovieClock),
    Math.ceil(90000 / unusedMovieClock.video.timescale),
  )
  coarse.writeUInt32BE(1, find(coarse, 'moov/trak/edts/elst').at + 16)
  const usedMovieClock = parseProviderInit(coarse)
  assert.equal(usedMovieClock.video.empty, 1n)
  assert.equal(fmp4RoundingSlack(usedMovieClock), 180)
  assert.ok(fmp4RoundingSlack(parseProviderInit(plain.init)) <= 180)
})

test('initialization mutations, huge declarations and unsupported features refuse with fixed reasons', () => {
  const base = plain.init
  const cases: [string, (b: Buffer) => Buffer, ProviderFmp4Code][] = [
    ['truncated', (b) => b.subarray(0, b.length - 7), 'init'],
    [
      'moov largesize beyond the buffer',
      (b) => {
        const out = Buffer.concat([b.subarray(0, 28), Buffer.alloc(8), b.subarray(28)])
        out.writeUInt32BE(1, 28)
        out.write('moov', 32, 'latin1')
        out.writeBigUInt64BE(2n ** 40n, 36)
        return out
      },
      'init',
    ],
    [
      'third track',
      (b) => {
        const trak = find(b, 'moov/trak:1')
        const out = Buffer.concat([
          b.subarray(0, trak.at + trak.size),
          b.subarray(trak.at, trak.at + trak.size),
          b.subarray(trak.at + trak.size),
        ])
        grow(out, 'moov', trak.size)
        return out
      },
      'media',
    ],
    [
      'encrypted video entry',
      (b) => (b.write('encv', find(b, 'moov/trak/mdia/minf/stbl/stsd/avc1').at + 4, 'latin1'), b),
      'encrypted',
    ],
    [
      'in-band-only avc3 entry',
      (b) => (b.write('avc3', find(b, 'moov/trak/mdia/minf/stbl/stsd/avc1').at + 4, 'latin1'), b),
      'format',
    ],
    [
      'external data reference',
      (b) => (b.writeUInt32BE(0, find(b, 'moov/trak/mdia/minf/dinf/dref').at + 16 + 8), b),
      'reference',
    ],
    [
      'edit at media rate 2',
      (b) => (b.writeUInt16BE(2, find(b, 'moov/trak/edts/elst').at + 16 + 12 + 8), b),
      'edits',
    ],
    [
      'second edit is empty too',
      (b) => (b.writeInt32BE(-1, find(b, 'moov/trak/edts/elst').at + 16 + 12 + 4), b),
      'edits',
    ],
    [
      'three edits declared',
      (b) => (b.writeUInt32BE(3, find(b, 'moov/trak/edts/elst').at + 12), b),
      'edits',
    ],
    [
      'billions of edits declared',
      (b) => (b.writeUInt32BE(0xffffffff, find(b, 'moov/trak/edts/elst').at + 12), b),
      'edits',
    ],
    [
      'rotated track matrix',
      (b) => {
        const m = find(b, 'moov/trak/tkhd').at + 48
        b.writeUInt32BE(0, m)
        b.writeUInt32BE(0x10000, m + 4)
        return b
      },
      'format',
    ],
    [
      'two SPS',
      (b) => {
        const at = find(b, 'moov/trak/mdia/minf/stbl/stsd/avc1/avcC').at + 8 + 5
        b[at] = 0xe2
        return b
      },
      'format',
    ],
    [
      'giant declared SPS',
      (b) => (
        b.writeUInt16BE(0xffff, find(b, 'moov/trak/mdia/minf/stbl/stsd/avc1/avcC').at + 8 + 6),
        b
      ),
      'format',
    ],
    [
      'samples in the init sample table',
      (b) => (b.writeUInt32BE(1, find(b, 'moov/trak/mdia/minf/stbl/stts').at + 12), b),
      'init',
    ],
    [
      'second sample description',
      (b) => (b.writeUInt32BE(2, find(b, 'moov/trak/mdia/minf/stbl/stsd').at + 12), b),
      'init',
    ],
    [
      'trex description index 2',
      (b) => (b.writeUInt32BE(2, find(b, 'moov/mvex/trex').at + 16), b),
      'init',
    ],
    ['disabled track', (b) => (b.writeUIntBE(0, find(b, 'moov/trak/tkhd').at + 9, 3), b), 'init'],
    [
      'zero media timescale',
      (b) => (b.writeUInt32BE(0, find(b, 'moov/trak/mdia/mdhd').at + 20), b),
      'init',
    ],
    [
      'non-square pixels',
      (b) => (b.writeUInt32BE(4, find(b, 'moov/trak/mdia/minf/stbl/stsd/avc1/pasp').at + 8), b),
      'format',
    ],
    [
      'channel count disagrees with the AudioSpecificConfig',
      (b) => (b.writeUInt16BE(3, find(b, 'moov/trak:1/mdia/minf/stbl/stsd/mp4a').at + 8 + 16), b),
      'untruthful',
    ],
    [
      'track display size disagrees with the sample entry',
      (b) => (b.writeUInt32BE(640 * 65536, find(b, 'moov/trak/tkhd').at + 84), b),
      'untruthful',
    ],
    [
      'oversized init',
      (b) => {
        const free = Buffer.alloc(providerFmp4Limits.initBytes)
        free.writeUInt32BE(free.length, 0)
        free.write('free', 4, 'latin1')
        return Buffer.concat([b, free])
      },
      'init',
    ],
    [
      'vendor uuid box',
      (b) => {
        const box = Buffer.alloc(24)
        box.writeUInt32BE(24, 0)
        box.write('uuid', 4, 'latin1')
        return Buffer.concat([b, box])
      },
      'init',
    ],
    [
      'DRM system box',
      (b) => {
        const box = Buffer.alloc(32)
        box.writeUInt32BE(32, 0)
        box.write('pssh', 4, 'latin1')
        const out = Buffer.concat([
          b.subarray(0, find(b, 'moov').at + 8 + 108),
          box,
          b.subarray(find(b, 'moov').at + 8 + 108),
        ])
        grow(out, 'moov', 32)
        return out
      },
      'encrypted',
    ],
  ]
  // A colour description travels only in the SPS through MPEG-TS: SDR only.
  const colour = (primaries: number, transfer: number, matrix: number) => (b: Buffer) => {
    const avc1 = find(b, 'moov/trak/mdia/minf/stbl/stsd/avc1')
    const box = Buffer.alloc(19)
    box.writeUInt32BE(19, 0)
    box.write('colr', 4, 'latin1')
    box.write('nclx', 8, 'latin1')
    box.writeUInt16BE(primaries, 12)
    box.writeUInt16BE(transfer, 14)
    box.writeUInt16BE(matrix, 16)
    const out = Buffer.concat([
      b.subarray(0, avc1.at + avc1.size),
      box,
      b.subarray(avc1.at + avc1.size),
    ])
    grow(out, 'moov/trak/mdia/minf/stbl/stsd/avc1', 19)
    return out
  }
  cases.push(['HDR (BT.2020 PQ) colour description', colour(9, 16, 9), 'format'])
  assert.equal(
    code(() => parseProviderInit(colour(1, 1, 1)(copy(base)))),
    'ok',
    'BT.709 colour',
  )
  // AudioSpecificConfig variants: HE-AAC, a program config element, explicit SBR.
  const asc =
    (patch: (asc: Buffer) => void): ((b: Buffer) => Buffer) =>
    (b) => {
      const esds = find(b, 'moov/trak:1/mdia/minf/stbl/stsd/mp4a/esds')
      const at = b.indexOf(Buffer.from([0x11, 0x88, 0x56, 0xe5]), esds.at)
      assert.ok(at > esds.at)
      patch(b.subarray(at, at + 5))
      return b
    }
  cases.push(
    ['HE-AAC object type', asc((a) => (a[0] = (5 << 3) | (a[0] & 7))), 'format'],
    ['program config element', asc((a) => (a[1] &= 0x87)), 'format'],
    ['explicit SBR present', asc((a) => (a[4] |= 0x80)), 'format'],
    ['960-sample frames', asc((a) => (a[1] |= 0x04)), 'format'],
  )
  for (const [name, mutate, expected] of cases) {
    const started = Date.now()
    assert.equal(
      code(() => parseProviderInit(mutate(copy(base)))),
      expected,
      name,
    )
    assert.ok(Date.now() - started < 200, `${name} is rejected without unbounded work`)
  }
  // Every truncation point fails closed with a fixed reason, never a crash.
  for (let n = 0; n < base.length; n += 3)
    assert.notEqual(
      code(() => parseProviderInit(base.subarray(0, n))),
      'ok',
      `truncated at ${n}`,
    )
})

test('fragment mutations: addressing, coverage, counts, encryption, timing and NAL framing', () => {
  const init = parseProviderInit(plain.init)
  const seg = plain.segments[2]
  const fragment = parseProviderFragment(seg, init)
  assert.deepEqual([fragment.video.length, fragment.audio.length > 40], [25, true])
  const tfhd = (k: number) => find(seg, `moof/traf:${k}/tfhd`).at
  const trun = (k: number) => find(seg, `moof/traf:${k}/trun`).at
  const mdat = find(seg, 'mdat')
  const cases: [string, (b: Buffer) => Buffer, ProviderFmp4Code][] = [
    ['absolute base data offset', (b) => ((b[tfhd(0) + 11] |= 0x01), b), 'reference'],
    [
      'two track fragments without default-base-is-moof',
      (b) => ((b[tfhd(0) + 9] &= ~0x02), b),
      'reference',
    ],
    ['duration-is-empty', (b) => ((b[tfhd(0) + 9] |= 0x01), b), 'media'],
    ['unknown track', (b) => (b.writeUInt32BE(9, tfhd(0) + 12), b), 'media'],
    [
      'four billion samples declared',
      (b) => (b.writeUInt32BE(0xffffffff, trun(0) + 12), b),
      'media',
    ],
    ['sample data outside the mdat', (b) => (b.writeInt32BE(seg.length, trun(0) + 16), b), 'media'],
    [
      'overlapping samples',
      (b) => (b.writeUInt32BE(b.readUInt32BE(trun(0) + 24) + 1, trun(0) + 24), b),
      'media',
    ],
    [
      'uncovered mdat bytes',
      (b) => {
        const out = Buffer.concat([b, Buffer.alloc(1)])
        out.writeUInt32BE(mdat.size + 1, mdat.at)
        return out
      },
      'media',
    ],
    [
      'missing tfdt',
      (b) => (b.write('free', find(b, 'moof/traf/tfdt').at + 4, 'latin1'), b),
      'media',
    ],
    [
      'sample encryption box',
      (b) => (b.write('senc', find(b, 'moof/traf/tfdt').at + 4, 'latin1'), b),
      'encrypted',
    ],
    ['event message box', (b) => (b.write('emsg', 4, 'latin1'), b), 'media'],
    ['first-sample and per-sample flags together', (b) => ((b[trun(0) + 10] |= 0x04), b), 'media'],
    ['first sample not a sync sample', (b) => ((b[trun(0) + 21] |= 0x01), b), 'keyframes'],
    [
      'mdat before its movie fragment',
      (b) => {
        const moof = find(b, 'moof')
        return Buffer.concat([
          b.subarray(0, moof.at),
          b.subarray(mdat.at),
          b.subarray(moof.at, mdat.at),
        ])
      },
      'media',
    ],
  ]
  for (const [name, mutate, expected] of cases) {
    const got = code(() => {
      const b = mutate(copy(seg))
      const f = parseProviderFragment(b, init)
      const state = new ProviderFmp4()
      state.admit(plain.init)
      state.convert(b, init, f, true, 8 << 20)
    })
    assert.equal(got, expected, name)
  }
  // NAL framing inside a sample: a forged start code or a length past the sample.
  const first = fragment.video[0]
  const nal = (patch: (b: Buffer, at: number) => void) => {
    const b = copy(seg)
    patch(b, first.offset)
    const state = new ProviderFmp4()
    state.admit(plain.init)
    return code(() => state.convert(b, init, parseProviderFragment(b, init), true, 8 << 20))
  }
  assert.equal(
    nal((b, at) => b.writeUInt32BE(first.size, at)),
    'media',
  )
  assert.equal(
    nal((b, at) => {
      const length = b.readUInt32BE(at)
      b.writeUInt32BE(0x00000100, at + 4 + Math.floor(length / 2) - 2)
    }),
    'media',
  )
  // Mark every picture as a sync sample: metadata must match the slices.
  const marked = copy(seg)
  const flagsAt = tfhd(0) + 24 // tfhd default sample flags (after duration and size)
  assert.equal(marked.readUInt32BE(flagsAt) & 0x10000, 0x10000, 'located the non-sync default')
  marked.writeUInt32BE(marked.readUInt32BE(flagsAt) & ~0x10000, flagsAt)
  const state = new ProviderFmp4()
  state.admit(plain.init)
  assert.equal(
    code(() => state.convert(marked, init, parseProviderFragment(marked, init), true, 8 << 20)),
    'keyframes',
  )
  // Output bound: a normalized segment never exceeds the caller's byte limit.
  const bounded = new ProviderFmp4()
  bounded.admit(plain.init)
  assert.equal(
    code(() => bounded.convert(seg, init, fragment, true, 4096)),
    'rate',
  )
})

test('bounded fuzz: single-byte corruption of real init and fragment bytes fails closed', () => {
  let seed = 20261109
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647
  const init = parseProviderInit(plain.init)
  let accepted = 0
  for (let i = 0; i < 600; i++) {
    const b = copy(plain.init)
    b[Math.floor(random() * b.length)] ^= 1 << Math.floor(random() * 8)
    if (code(() => parseProviderInit(b)) === 'ok') accepted++
  }
  const seg = plain.segments[1]
  for (let i = 0; i < 600; i++) {
    // Corrupt only the metadata: sample payload bytes are the decoders' job.
    const b = copy(seg)
    b[Math.floor(random() * find(seg, 'mdat').at)] ^= 1 << Math.floor(random() * 8)
    code(() => {
      const state = new ProviderFmp4()
      state.admit(plain.init)
      state.convert(b, init, parseProviderFragment(b, init), true, 8 << 20)
    })
  }
  // Some flips land in ignored fields (names, reserved bitrates); none may crash.
  assert.ok(accepted < 600)
})

test('equivalent packagings normalize to byte-identical MPEG-TS that passes the existing inspection and decode', async () => {
  const signal = new AbortController().signal
  const run = (media: Fmp4Media, from = 0) => {
    const init = parseProviderInit(media.init)
    const state = new ProviderFmp4()
    state.admit(media.init)
    return media.segments
      .slice(from, -1)
      .map((s, i) => state.convert(s, init, parseProviderFragment(s, init), i === 0, 8 << 20))
  }
  const a = run(plain),
    b = run(negative)
  assert.deepEqual(
    a.map((x) => sha(x.data)),
    b.map((x) => sha(x.data)),
    'non-negative and signed composition offsets normalize identically',
  )
  // 144 movie fragments per segment (one per picture) normalize like one.
  const flat = run(noB, 1),
    dense = run(
      {
        ...every,
        init: Buffer.from(
          every.init.subarray(0, find(every.init, 'moov').at + find(every.init, 'moov').size),
        ),
      },
      1,
    )
  assert.deepEqual(
    flat.map((x) => sha(x.data)),
    dense.map((x) => sha(x.data)),
    'one fragment per picture normalizes like one fragment per segment',
  )
  for (const [k, { data, summary }] of a.entries()) {
    const facts = inspectTs(data)
    const probed = checkProbe(facts, await probeSegment(data, signal))
    assert.equal(facts.video.frames, 25)
    assert.equal(probed.delay, 3600, 'one frame of decode delay')
    assert.deepEqual(
      facts.video.pts,
      [...summary.videoPts].sort((x, y) => x - y),
    )
    assert.equal(probed.plan.videoCodec, 'avc1.4d400d')
    assert.equal(facts.audio.language, 'en', 'the map language reaches the PMT descriptor')
    if (k) assert.equal(facts.video.first, a[k - 1].summary.videoPts[0] + 90000)
  }
})

test('the FFmpeg demux cross-check and the map identity rules refuse disagreement', () => {
  const init = parseProviderInit(plain.init)
  const seg = plain.segments[1]
  const fragment = parseProviderFragment(seg, init)
  const ff = spawnSync('ffprobe', fmp4ProbeArgs(plain.init.length + seg.length), {
    input: Buffer.concat([plain.init, seg]),
  })
  assert.equal(ff.stderr.length, 0)
  const probe = JSON.parse(ff.stdout.toString())
  checkFmp4Probe(seg, init, fragment, probe)
  const tamper = (edit: (p: { packets: Record<string, unknown>[] }) => void) => {
    const p = structuredClone(probe)
    edit(p)
    return code(() => checkFmp4Probe(seg, init, fragment, p))
  }
  assert.equal(
    tamper((p) => (p.packets[3].data_hash = 'MD5:00')),
    'media',
  )
  assert.equal(
    tamper((p) => (p.packets[3].dts = Number(p.packets[3].dts) + 1)),
    'media',
  )
  assert.equal(
    tamper((p) => p.packets.splice(5, 1)),
    'media',
  )
  assert.equal(
    tamper((p) => {
      for (const packet of p.packets)
        if (Number(packet.stream_index) === 0) packet.pts = Number(packet.pts) + 1
    }),
    'media',
    'unsigned composition offsets do not permit an invented constant shift',
  )
  assert.equal(
    tamper((p) => {
      const v = p.packets.find((x) => x.stream_index === 0 && x.flags === '___')!
      v.flags = 'K__'
    }),
    'keyframes',
  )
  // Map identity: identical bytes reuse the parse; equal configuration with
  // other bytes is equivalent; another configuration never enters the archive.
  const state = new ProviderFmp4()
  let parses = 0
  const counted = (b: Buffer) => (parses++, parseProviderInit(b))
  state.admit(plain.init, counted)
  state.admit(plain.init, counted)
  assert.equal(parses, 1)
  const restamped = copy(plain.init)
  restamped.writeUInt32BE(123456, find(restamped, 'moov/mvhd').at + 12)
  assert.notEqual(sha(restamped), sha(plain.init))
  state.admit(restamped, counted)
  assert.equal(parses, 2)
  assert.equal(
    code(() => state.admit(other.init)),
    'config',
  )
  assert.equal(
    code(() => state.admit(negative.init)),
    'config',
    'edit lists are configuration',
  )
  // A decode-time gap is never bridged; only an explicit epoch restarts the clock.
  const fresh = new ProviderFmp4()
  fresh.admit(plain.init)
  const frag = (n: number) => parseProviderFragment(plain.segments[n], init)
  fresh.convert(plain.segments[1], init, frag(1), true, 8 << 20)
  assert.equal(
    code(() => fresh.convert(plain.segments[3], init, frag(3), false, 8 << 20)),
    'timeline',
  )
  assert.equal(
    code(() => fresh.convert(plain.segments[3], init, frag(3), true, 8 << 20)),
    'ok',
  )
  // ArchiveRefusal wording stays address-free.
  assert.ok(!new ArchiveRefusal('x').message.includes('http'))
})

test('signed-fragment demux bookkeeping may grow only through actual negative CTO shifts', () => {
  const init = parseProviderInit(negative.init),
    seg = negative.segments[1]
  const fragment = parseProviderFragment(seg, init)
  const ff = spawnSync('ffprobe', fmp4ProbeArgs(negative.init.length + seg.length), {
    input: Buffer.concat([negative.init, seg]),
  })
  assert.equal(ff.stderr.length, 0)
  const probe = JSON.parse(ff.stdout.toString())
  const own = probe.packets.filter((p: { stream_index: number }) => p.stream_index === 0)
  const maximum = Math.max(0, ...fragment.video.map((s) => -s.cto))
  assert.ok(maximum > 0)
  own.forEach((p: { pts: number; dts: number }, i: number) => {
    p.pts = Number(p.dts) + fragment.video[i].cto + (i < 2 ? 0 : maximum)
  })
  checkFmp4Probe(seg, init, fragment, probe)
  const first = own[0].pts
  own[0].pts = Number(own[0].dts) + fragment.video[0].cto + maximum
  assert.equal(
    code(() => checkFmp4Probe(seg, init, fragment, probe)),
    'media',
    'a decreasing shift is not FFmpeg bookkeeping',
  )
  own[0].pts = first
  own[3].pts += 1
  assert.equal(
    code(() => checkFmp4Probe(seg, init, fragment, probe)),
    'media',
    'an offset not declared by any negative CTO is refused',
  )
})
