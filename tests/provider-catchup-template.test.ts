/**
 * Pure catch-up declaration and finite-playlist rules (docs/provider-catchup.md):
 * the bounded Kodi-style substitution set, inward/outward unit rounding, UTC
 * date boundaries, append mode, refusals, and the strict playlist matrix.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseM3u } from '../src/server/tv.ts'
import {
  catchupHint,
  expandCatchup,
  parseCatchup,
  parseCatchupMedia,
  parseCatchupRoot,
  segmentTimes,
  withinInterval,
  CatchupPlaylistError,
} from '../src/server/tv-catchup-template.ts'

const hint = (source: string, mode = 'default', days = '3') => ({ mode, source, days })
const parsed = (source: string, mode = 'default', live?: string) => {
  const result = parseCatchup(hint(source, mode), live)
  assert.equal(result.ok, true, JSON.stringify(result))
  return (result as Extract<typeof result, { ok: true }>).template
}

test('playlist declarations are kept server-side as bounded candidates only', () => {
  const [plain, declared] = parseM3u(
    '#EXTM3U\n#EXTINF:-1 tvg-id="a",A\nhttp://p.example/a.m3u8\n' +
      '#EXTINF:-1 tvg-id="b" catchup="default" catchup-days="7" catchup-source="http://p.example/b/{utc}-{duration}.m3u8",B\nhttp://p.example/b.m3u8',
  )
  assert.equal('catchup' in plain, false)
  assert.deepEqual(declared.catchup, {
    mode: 'default',
    source: 'http://p.example/b/{utc}-{duration}.m3u8',
    days: '7',
  })
  assert.equal(catchupHint({ 'tvg-id': 'x' }), undefined)
  assert.equal(catchupHint({ 'catchup-source': 'x'.repeat(3000) })!.source, '\u0000')
  assert.match(
    (
      parseCatchup(
        catchupHint({
          'catchup-source': 'x'.repeat(3000),
          catchup: 'default',
          'catchup-days': '1',
        }),
        undefined,
      ) as { reason: string }
    ).reason,
    /too long/,
  )
})

test('substitutions: UTC seconds, end, now, duration and offset units, date parts, formats', () => {
  // 2025-12-31T23:59:59Z → 2026-01-01T00:59:59Z, now 02:00:00Z.
  const start = Date.UTC(2025, 11, 31, 23, 59, 59),
    end = start + 3600000,
    now = Date.UTC(2026, 0, 1, 2, 0, 0)
  const t = parsed(
    'http://p.example/{utc}/{utcend}/{lutc}/${start}/${end}/${now}/${timestamp}/{duration}/{duration:60}/{offset:60}/{Y}-{m}-{d}T{H}:{M}:{S}/{utc:YmdHMS}/${start:Y-m-d:H-M-S}/{utcend:Y/m/d}',
  )
  assert.equal(
    expandCatchup(t, undefined, { start, end, now }, 'outward'),
    `http://p.example/${start / 1000}/${end / 1000}/${now / 1000}/${start / 1000}/${end / 1000}/${now / 1000}/${now / 1000}/3600/60/121/2025-12-31T23:59:59/20251231235959/2025-12-31:23-59-59/2026/01/01`,
  )
  // A 90.5-minute airing: minutes round outward (whole programme) or inward (never widen).
  const odd = { start, end: start + 5430000, now }
  const minutes = parsed('http://p.example/{utc}/{duration:60}/{offset:60}')
  assert.equal(
    expandCatchup(minutes, undefined, odd, 'outward'),
    `http://p.example/${start / 1000}/91/121`,
  )
  assert.equal(
    expandCatchup(minutes, undefined, odd, 'inward'),
    `http://p.example/${start / 1000}/90/120`,
  )
  // Leap day and month boundaries are UTC calendar parts.
  const leap = Date.UTC(2028, 1, 29, 0, 0, 0)
  assert.equal(
    expandCatchup(
      parsed('http://p.example/{Y}{m}{d}{H}{M}{S}'),
      undefined,
      { start: leap, end: leap + 60000, now: leap + 120000 },
      'inward',
    ),
    'http://p.example/20280229000000',
  )
})

test('append mode appends the expanded declaration to the channel address only after review', () => {
  const t = parsed('?utc={utc}&lutc={lutc}', 'append', 'http://p.example/live.m3u8?token=x')
  assert.equal(
    expandCatchup(
      t,
      'http://p.example/live.m3u8?token=x',
      { start: 1700000000000, end: 1700003600000, now: 1700007200000 },
      'outward',
    ),
    'http://p.example/live.m3u8?token=x?utc=1700000000&lutc=1700007200',
  )
  assert.equal(parseCatchup(hint('?utc={utc}', 'append'), undefined).ok, false)
})

test('unsupported modes, windows and substitutions are refused without partial expansion', () => {
  const refused = (
    h: { mode: string; source: string; days: string },
    pattern: RegExp,
    live?: string,
  ) => {
    const result = parseCatchup(h, live)
    assert.equal(result.ok, false)
    assert.match((result as { reason: string }).reason, pattern)
    assert.doesNotMatch((result as { reason: string }).reason, /p\.example/)
  }
  for (const mode of ['shift', 'flussonic', 'xc', 'vod', 'timeshift', 'fs'])
    refused(hint('http://p.example/{utc}', mode), /mode Lantern does not support/)
  refused(hint('http://p.example/{utc}', ''), /without a catch-up mode/)
  refused(hint('http://p.example/{utc}', 'default', ''), /window of 1 to 30/)
  refused(hint('http://p.example/{utc}', 'default', '31'), /window of 1 to 30/)
  refused(hint('http://p.example/{utc}', 'default', '1.5'), /window of 1 to 30/)
  refused(hint('', 'default'), /without an archive template/)
  for (const source of [
    'http://p.example/{foo}',
    'http://p.example/{utc:%Y}',
    'http://p.example/{utc',
    'http://p.example/utc}',
    'http://p.example/{duration:0}',
    'http://p.example/{offset}',
    'http://p.example/${utcend}',
    'http://p.example/{start}',
    'http://p.example/{utc:YmdHMS }',
    'http://p.example/{{utc}}',
  ])
    refused(hint(source), /substitution Lantern does not support|does not include/)
  refused(hint('http://p.example/archive.m3u8'), /does not include the programme start/)
  refused(hint('ftp://p.example/{utc}'), /HTTP or HTTPS/)
  refused(hint('/relative/{utc}'), /HTTP or HTTPS/)
})

const media = (body: string) => `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n${body}`
test('finite playlists: ENDLIST MPEG-TS only, with fixed reasons for every other layout', () => {
  const ok = parseCatchupMedia(
    media(
      '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00.000Z\n#EXTINF:2,\na.ts\n#EXT-X-DISCONTINUITY\n#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:02Z\n#EXTINF:1.5,\nb.ts\n#EXT-X-ENDLIST\n',
    ),
  )
  assert.equal(ok.segments.length, 2)
  assert.equal(ok.total, 3.5)
  const at = Date.UTC(2026, 0, 1)
  assert.deepEqual(segmentTimes(ok), [
    { start: at, end: at + 2000 },
    { start: at + 2000, end: at + 3500 },
  ])
  assert.equal(withinInterval(ok, at, at + 3500), true)
  assert.equal(withinInterval(ok, at + 2, at + 3500), false, 'beyond 1 ms rounding is outside')
  assert.equal(withinInterval(ok, at, at + 3000), false)
  // No PROGRAM-DATE-TIME (or none after a discontinuity): unknown, never assumed.
  assert.equal(segmentTimes(parseCatchupMedia(media('#EXTINF:2,\na.ts\n#EXT-X-ENDLIST'))), null)
  assert.equal(
    segmentTimes(
      parseCatchupMedia(
        media(
          '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00Z\n#EXTINF:2,\na.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:2,\nb.ts\n#EXT-X-ENDLIST',
        ),
      ),
    ),
    null,
  )
  const problem = (text: string, expected: string) =>
    assert.throws(
      () => parseCatchupRoot(text),
      (e) => e instanceof CatchupPlaylistError && e.problem === expected,
      expected,
    )
  problem(media('#EXTINF:2,\na.ts\n'), 'live')
  problem(media('#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:2,\na.ts\n#EXT-X-ENDLIST'), 'encrypted')
  problem(
    media('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k"\n#EXTINF:2,\na.ts\n#EXT-X-ENDLIST'),
    'encrypted',
  )
  problem(media('#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2,\na.m4s\n#EXT-X-ENDLIST'), 'fmp4')
  problem(media('#EXTINF:2,\n#EXT-X-BYTERANGE:100@0\na.ts\n#EXT-X-ENDLIST'), 'byterange')
  problem(media('#EXT-X-PART-INF:PART-TARGET=0.5\n#EXTINF:2,\na.ts\n#EXT-X-ENDLIST'), 'llhls')
  problem(
    media('#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES\n#EXTINF:2,\na.ts\n#EXT-X-ENDLIST'),
    'llhls',
  )
  problem(media('#EXTINF:2,\n#EXT-X-GAP\na.ts\n#EXT-X-ENDLIST'), 'gap')
  problem(media('#EXT-X-DATERANGE:ID="x"\n#EXTINF:2,\na.ts\n#EXT-X-ENDLIST'), 'tags')
  problem(
    media('#EXT-X-SESSION-KEY:METHOD=AES-128,URI="k"\n#EXTINF:2,\na.ts\n#EXT-X-ENDLIST'),
    'drm',
  )
  problem(media('#EXTINF:2,\na.ts\n#EXT-X-ENDLIST\n#EXTINF:2,\nb.ts'), 'malformed')
  problem(media('#EXTINF:,\na.ts\n#EXT-X-ENDLIST'), 'malformed')
  problem(media('#EXTINF:120,\na.ts\n#EXT-X-ENDLIST'), 'malformed')
  problem(media('#EXT-X-ENDLIST'), 'malformed')
  problem(
    media('#EXT-X-PROGRAM-DATE-TIME:yesterday\n#EXTINF:2,\na.ts\n#EXT-X-ENDLIST'),
    'malformed',
  )
  problem('not a playlist', 'malformed')
  problem(media(`${'#EXTINF:30,\na.ts\n'.repeat(1000)}#EXT-X-ENDLIST`), 'length')
  // Multivariant roots: plain variants only.
  const master = parseCatchupRoot(
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=320x240\nlow.m3u8\n#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=1,URI="i.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=640x480,CLOSED-CAPTIONS=NONE\nhigh.m3u8\n',
  )
  assert.equal(master.kind, 'master')
  assert.deepEqual(master.kind === 'master' && master.variants.map((v) => [v.uri, v.height]), [
    ['low.m3u8', 240],
    ['high.m3u8', 480],
  ])
  problem(
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",URI="a.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"\nv.m3u8',
    'renditions',
  )
  problem('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CLOSED-CAPTIONS="cc"\nv.m3u8', 'renditions')
  problem('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,HDCP-LEVEL=TYPE-0\nv.m3u8', 'drm')
  problem(
    '#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=AES-128,URI="k"\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8',
    'drm',
  )
  problem('#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1x1\nv.m3u8', 'malformed')
  problem('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n', 'malformed')
})
