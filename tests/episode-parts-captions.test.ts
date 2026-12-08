/**
 * Mapped captions and audio across reviewed members (docs/episode-parts.md):
 * PGS, DVD and DVB burned in on each member's own grid then shifted once; no
 * cue crosses a join; Forced/DVB decided before any session or grant; Off
 * outputs reused; text (embedded + sidecar) clipped to each member.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PGS_COLORS, colour, frames, tone, type PgsDisplaySet } from './helpers/pgs-fixture.ts'
import { DVD_PALETTE, DVD_COLOR, dvdVideo, image } from './helpers/dvd-fixture.ts'
import { cuePackets, type Box } from './helpers/dvb-media.ts'
import { muxDvb, transport } from './helpers/dvb-writer.ts'
import { pgsVideo } from './helpers/pgs-fixture.ts'
import { partsFixture, playlist } from './helpers/episode-parts.ts'

const red = (i: number): [number, number, number, number, number] => [i, ...PGS_COLORS.red, 255]
const HELD_RED: PgsDisplaySet[] = [
  {
    at: 2,
    state: 'epoch',
    palette: [red(1)],
    define: [{ id: 1, width: 200, height: 40, color: 1 }],
    show: [{ id: 1, x: 40, y: 300 }],
  },
]

test('three members: PGS, DVD and DVB mapped captions stay inside their files; Forced/DVB refuse before a grant; Off cuts are reused', async (t) => {
  const f = await partsFixture(t)
  const one = await pgsVideo(join(f.shows, 'a', 'Gamma S01E03.mkv'), {
    seconds: 10,
    offset: 1.5,
    tracks: [HELD_RED],
    text: true,
  })
  const g = image(40, 20, () => 1)
  const two = await dvdVideo(join(f.shows, 'b', 'Gamma S01E03.mkv'), {
    seconds: 6,
    offset: 0,
    size: { width: 640, height: 360 },
    tracks: [
      {
        size: { width: 640, height: 360 },
        palette: DVD_PALETTE,
        packets: [
          {
            at: 0.5,
            images: [g],
            controls: [
              {
                date: 0,
                commands: [
                  { type: 'color', values: [0, DVD_COLOR.green, 0, 0] },
                  { type: 'alpha', values: [0, 15, 0, 0] },
                  { type: 'area', x1: 100, x2: 139, y1: 100, y2: 119 },
                  { type: 'image', image: 0 },
                  { type: 'start' },
                ],
              },
            ],
          },
        ],
      },
    ],
  })
  const three = join(f.shows, 'c', 'Gamma S01E03.mkv')
  const threeBase = await pgsVideo(`${three}.base.mkv`, { seconds: 12, offset: 0, tracks: [] })
  const box: Box = { region: 1, x: 40, y: 50, width: 32, height: 16, color: 'red', depth: 8 }
  const display = { width: 640, height: 360 }
  muxDvb(
    threeBase,
    transport(
      cuePackets([
        { ticks: 112500, boxes: [box], display },
        { ticks: 337500, boxes: [], display },
        { ticks: 731250, boxes: [box], display },
        { ticks: 900000, boxes: [], display },
      ]),
    ),
    three,
  )
  await Promise.all([threeBase, `${three}.dvb.ts`].map((x) => rm(x, { force: true })))
  // A sidecar of the third file whose cue crosses that file's end.
  await writeFile(
    join(f.shows, 'c', 'Gamma S01E03.en.srt'),
    '1\n00:00:11,500 --> 00:00:14,000\nSidecar crossing the end.\n\n2\n00:00:00,500 --> 00:00:01,000\nSidecar start.\n',
  )
  await f.rescan()
  const ids = [one, two, three].map((p) => f.episodeOf(p))
  const { title_id: titleId, episode_id: episodeId } = ids[0]
  assert.ok(ids.every((r) => r.episode_id === episodeId))
  const inspected = await f.call('manage/episode-parts/inspect', 'POST', {
    titleId,
    episodeId,
    fileIds: ids.map((r) => r.id),
  })
  assert.equal(inspected.status, 200, inspected.text)
  const facts = inspected.body.members
  const bitmapOf = (m: any, format: string) =>
    m.captions.find((c: any) => c.format === format).index
  const textOf = (m: any) => m.captions.find((c: any) => c.kind === 'text').index
  const sidecar = facts[2].sidecars[0].id
  // Explicit mapping: no index guessing (the third file plays its 1320 Hz track).
  const mapping = {
    audio: [{ members: [1, 1, 2] }, { members: [2, null, 1] }],
    captions: [
      {
        members: [
          { kind: 'bitmap', index: bitmapOf(facts[0], 'pgs') },
          { kind: 'bitmap', index: bitmapOf(facts[1], 'dvd') },
          { kind: 'bitmap', index: bitmapOf(facts[2], 'dvb') },
        ],
      },
      {
        members: [
          { kind: 'text', index: textOf(facts[0]) },
          null,
          { kind: 'sidecar', id: sidecar },
        ],
      },
      { members: [{ kind: 'bitmap', index: bitmapOf(facts[0], 'pgs') }, null, null] },
    ],
  }
  // A caption choice cannot change mode at a join.
  const mixed = await f.call('manage/episode-parts/reviews', 'POST', {
    titleId,
    episodeId,
    fileIds: ids.map((r) => r.id),
    audio: mapping.audio,
    captions: [
      {
        members: [
          { kind: 'text', index: textOf(facts[0]) },
          null,
          { kind: 'bitmap', index: bitmapOf(facts[2], 'dvb') },
        ],
      },
    ],
  })
  assert.equal(mixed.status, 400, mixed.text)
  const reg = await f.register(
    titleId,
    episodeId,
    ids.map((r) => r.id),
    mapping,
  )
  assert.equal(reg.review.audio[1].members[1], 'Silence')
  assert.equal(reg.review.captions[1].members[1], 'Nothing')
  const version = (await f.versions(titleId, episodeId)).versions[0]

  // DVB has no forced evidence: refused before any extraction, session or grant.
  const grants = () => Number(f.store.one('SELECT COUNT(*) n FROM episode_part_grants')!.n)
  const before = grants()
  const forcedDvb = await f.call(`media-versions/${titleId}/playback`, 'POST', {
    episodeId,
    fileId: version.fileId,
    partsId: version.partsId,
    partsContract: 1,
    mode: 'auto',
    burnInSubtitleTrack: 0,
    burnInSubtitleMode: 'forced-only',
  })
  assert.equal(forcedDvb.status, 409)
  assert.match(forcedDvb.body.error, /DVB/)
  // Nothing in this reviewed selection is marked forced: refused before a grant.
  const forcedEmpty = await f.call(`media-versions/${titleId}/playback`, 'POST', {
    episodeId,
    fileId: version.fileId,
    partsId: version.partsId,
    partsContract: 1,
    mode: 'auto',
    burnInSubtitleTrack: 2,
    burnInSubtitleMode: 'forced-only',
  })
  assert.equal(forcedEmpty.status, 409)
  assert.match(forcedEmpty.body.error, /forced/)
  assert.equal(grants(), before)

  const off = await f.open(titleId, episodeId, version, { audioTrack: 0 })
  const burned = await f.open(titleId, episodeId, version, {
    audioTrack: 0,
    burnInSubtitleTrack: 0,
  })
  const first = await f.open(titleId, episodeId, version, { audioTrack: 0, burnInSubtitleTrack: 2 })
  assert.equal(burned.burnInSubtitleTrack, 0)
  assert.equal(burned.burnInSubtitleMode, 'all')
  const starts = burned.parts.members.map((m: any) => m.start)
  const level = burned.levels.at(-1)
  assert.equal(level.videoHeight, 360)
  const durations = await playlist(f, burned, level.id)
  const bounds = durations.map((_: number, i: number) =>
    durations.slice(0, i).reduce((x: number, y: number) => x + y, 0),
  )
  const fetchCut = async (session: any, index: number) => {
    const r = await f.fetchBytes(
      `/api/playback/${session.id}/segment/${level.id}/${index}.ts?profile=${f.ownerId}`,
    )
    assert.equal(r.status, 200, r.bytes.toString().slice(0, 200))
    return r.bytes
  }
  const at = async (session: any, time: number) => {
    let index = bounds.findIndex((b: number, i: number) => time >= b && time < b + durations[i])
    const bytes = await fetchCut(session, index)
    const n = Math.round((time - bounds[index]) * 24)
    return (await frames(bytes, 640, 360, [n]))[0]
  }
  const p = await at(burned, starts[0] + 9.5)
  assert.equal(colour(p(100, 320)), 'red', 'PGS held to the end of file 1')
  const q = await at(burned, starts[1] + 0.25)
  assert.equal(colour(q(100, 320)), 'none', 'file 1 PGS never crosses into file 2')
  const r = await at(burned, starts[1] + 1)
  const rOff = await at(off, starts[1] + 1)
  assert.notDeepEqual(r(110, 105), rOff(110, 105), 'DVD caption of file 2 is drawn')
  const s = await at(burned, starts[2] + 0.5)
  const sOff = await at(off, starts[2] + 0.5)
  assert.deepEqual(s(110, 105), sOff(110, 105), 'file 2 DVD never crosses into file 3')
  const u = await at(burned, starts[2] + 2)
  const uOff = await at(off, starts[2] + 2)
  assert.notDeepEqual(u(50, 55), uOff(50, 55), 'DVB caption of file 3 on its own clock')
  // A chunk with nothing selected is exactly its Off output (same key, same bytes).
  const lastCut = durations.length - 1
  assert.deepEqual(await fetchCut(first, lastCut), await fetchCut(off, lastCut))
  // Mapped audio: the third file plays its reviewed 1320 Hz track; file 2 of track 2 is silence.
  const toneThree = await tone(
    await fetchCut(
      off,
      bounds.findIndex((b: number) => b >= starts[2]),
    ),
  )
  assert.ok(Math.abs(toneThree - 1320) < 40, `third file tone ${toneThree}`)
  const second = await f.open(titleId, episodeId, version, { audioTrack: 1 })
  const silent = await fetchCut(
    second,
    bounds.findIndex((b: number) => b >= starts[1]),
  )
  const { pipe } = await import('./helpers/pgs-fixture.ts')
  const pcm = await pipe(
    ['-f', 'mpegts', '-i', 'pipe:0', '-map', '0:a:0', '-ac', '1', '-f', 's16le', 'pipe:1'],
    silent,
  )
  let peak = 0
  for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)))
  assert.ok(pcm.length > 48000, 'reviewed silence is continuous audio, not a missing track')
  assert.ok(peak < 64, 'reviewed silence')

  // Text: file 1's embedded cue and file 3's sidecar, each clipped to its file.
  const vtt = await f.fetchBytes(`/api/playback/${off.id}/subtitle/1.vtt?profile=${f.ownerId}`)
  assert.equal(vtt.status, 200)
  const text = vtt.bytes.toString()
  const stampOf = (v: number) => new Date(Math.round(v * 1000)).toISOString().slice(11, 23)
  const embedded = JSON.parse(
    execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        's:1',
        '-show_packets',
        '-show_entries',
        'format=start_time:packet=pts_time,duration_time',
        '-of',
        'json',
        one,
      ],
      { encoding: 'utf8' },
    ),
  )
  assert.equal(embedded.packets.length, 1)
  const [packet] = embedded.packets
  const cueStart = starts[0] + Number(packet.pts_time) - Number(embedded.format.start_time)
  const cueEnd = cueStart + Number(packet.duration_time)
  assert.ok(text.includes(`${stampOf(cueStart)} --> ${stampOf(cueEnd)}`), text)
  const end = starts[2] + burned.parts.members[2].duration
  assert.ok(
    text.includes(`${stampOf(starts[2] + 11.5)} --> ${stampOf(Math.floor(end * 1000) / 1000)}`),
    text,
  )
  assert.ok(text.includes(`${stampOf(starts[2] + 0.5)} --> ${stampOf(starts[2] + 1)}`), text)
  assert.equal(
    (await f.fetchBytes(`/api/playback/${off.id}/subtitle/0.vtt?profile=${f.ownerId}`)).status,
    404,
  )
  // Member sidecars never stream raw.
  assert.equal((await f.fetchBytes(`/api/subtitles/${sidecar}`)).status, 404)
  for (const session of [off, burned, first, second])
    assert.equal((await f.call(`playback/${session.id}/stop`, 'POST', {})).status, 200)
  void readFile
  console.log(
    JSON.stringify({
      episodePartsCaptions: true,
      members: 3,
      formats: ['pgs', 'dvd', 'dvb', 'text', 'sidecar'],
    }),
  )
})
