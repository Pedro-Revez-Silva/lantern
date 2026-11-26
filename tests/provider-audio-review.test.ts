import { before, test } from 'node:test'
import assert from 'node:assert/strict'
import { primaryLanguageCode } from '../src/lib/language-code.ts'
import {
  audioFixture,
  encodeAudioRenditions,
  type AudioMedia,
} from './helpers/provider-hls-audio.ts'

let media: AudioMedia
before(async () => {
  media = await encodeAudioRenditions(8, { language: 'ita' })
})

test('ISO terminology and bibliographic aliases compare consistently without runtime ICU', () => {
  for (const [code, expected] of [
    ['ita', 'it'],
    ['jpn', 'ja'],
    ['dut', 'nl'],
    ['nld', 'nl'],
    ['pol', 'pl'],
    ['rus', 'ru'],
    ['ara', 'ar'],
    ['chi', 'zh'],
    ['zho', 'zh'],
    ['cze', 'cs'],
    ['ces', 'cs'],
    ['baq', 'eu'],
    ['eus', 'eu'],
    ['heb', 'he'],
    ['swe', 'sv'],
    ['kor', 'ko'],
    ['hin', 'hi'],
    ['ukr', 'uk'],
    ['wel', 'cy'],
    ['cym', 'cy'],
  ]) {
    assert.equal(primaryLanguageCode(code), expected)
    assert.equal(primaryLanguageCode(code.toUpperCase() + '-REGION'), expected)
    assert.equal(primaryLanguageCode(expected + '-REGION'), expected)
  }
  assert.equal(primaryLanguageCode('yue'), 'yue', 'no two-letter equivalent is invented')
  assert.equal(primaryLanguageCode('und'), 'und')
})

test('a correctly labelled Italian rendition records and keeps its regional HLS label', async (t) => {
  const f = await audioFixture(t, media, {
    arrange: (providers) => {
      providers[0].state.masterText = providers[0].state
        .masterText!.replace('LANGUAGE="en"', 'LANGUAGE="it-IT"')
        .replace('NAME="English"', 'NAME="Italiano"')
    },
  })
  for (let n = 0; n <= 5; n++) await f.advance(n)
  const view = await f.json(`tv/timeshift/${f.lease.id}`, 'POST', { oldest: true })
  assert.match(await (await f.get(view.streamUrl)).text(), /NAME="Italiano"[^\n]*LANGUAGE="it-IT"/)
  await f.finish()
})

function oversizedVideo(source: Buffer) {
  const packets: Buffer[] = []
  for (const pid of [0, 0x1000]) {
    let found = false
    for (let at = 0; at < source.length; at += 188)
      if ((((source[at + 1] & 31) << 8) | source[at + 2]) === pid) {
        packets.push(Buffer.from(source.subarray(at, at + 188)))
        found = true
        break
      }
    assert.equal(found, true)
  }
  const pes = Buffer.from([0, 0, 1, 0xe0, 0, 0, 0x84, 0x80, 5, 0x21, 0, 7, 0xd8, 0x61])
  for (let n = 0; n < 44590; n++) {
    const packet = Buffer.alloc(188, 0x5a)
    packet.set([0x47, (n ? 0 : 0x40) | 1, 0, 0x10 | (n & 15)])
    if (!n) pes.copy(packet, 4)
    packets.push(packet)
  }
  return Buffer.concat(packets)
}

test('combined packetization overflow is a rate refusal, with no published partial group', async (t) => {
  const bytes = oversizedVideo(media.video.segments[0])
  assert.ok(bytes.length < 8 * 1048576, 'each provider response is within the read limit')
  const f = await audioFixture(
    t,
    { ...media, video: { ...media.video, segments: media.video.segments.map(() => bytes) } },
    {
      arrange: (providers) => {
        providers[0].state.masterText = providers[0].state.masterText!.replace(
          'LANGUAGE="en"',
          'LANGUAGE="it"',
        )
      },
    },
  )
  await f.until(() => !f.archive().active, 'combined rate refusal')
  assert.equal(f.archive().state, 'refused')
  assert.match(f.archive().message ?? '', /8 MiB|8 Mbit/)
  assert.equal(f.archive().diagnostics.entries, 0)
  assert.equal((await f.get(f.lease.streamUrl)).status, 200, 'ordinary live is still available')
  await f.finish()
})
