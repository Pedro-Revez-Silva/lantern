/**
 * Web player PGS captions on reviewed episode ranges (docs/range-pgs-captions.md)
 * against the real app, provider and production HTTP handler. The exact media
 * URL attached to the video element is fetched and every frame of its chunk is
 * decoded with FFmpeg and compared with FFmpeg's own full-source PGS decode;
 * this does not establish browser decoding. JSX needs Bun:
 *   bun test --timeout 60000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/range-pgs-captions-web.test.tsx
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { handleRequest } from '../src/server/http.ts'
import { chunkPlan, parseTimeline, segmentById } from '../src/server/episode-segments.ts'
import { RANGE_PGS_FORCED_EMPTY } from '../src/server/range-pgs.ts'
import { combinedFixture } from './helpers/combined-episodes.ts'
import { browser, context, singleProfile } from './helpers/combined-web.tsx'
import {
  INTEGER,
  INTEGER_CROP,
  INTEGER_TRACK,
  INTEGER_TRACK_2,
  SAMPLES,
  TICK,
  captioned,
  chunkFrames,
  compareFrames,
  rangeSource,
  referenceFrames,
  registerRanges,
} from './helpers/range-pgs.ts'

type Session = { id: string; burnInSubtitleTrack?: number | null; mediaTimeOffset?: number }
const DISPLAY = 'select[aria-label="Burned-in captions"]'

async function setup() {
  const c = context()
  const f = await combinedFixture(c.t)
  const source = await rangeSource(join(f.media, 'Show'), INTEGER, [INTEGER_TRACK, INTEGER_TRACK_2])
  const { receipt } = await registerRanges(f, source)
  singleProfile(f)
  const segment = (episodeId: string) =>
    receipt.segments.find((s) => s.episodeId === episodeId)!.segmentId
  const reference = {
    all: referenceFrames(source.path, source.pgs[0], false, TICK),
    forced: referenceFrames(source.path, source.pgs[0], true, TICK),
    track2: referenceFrames(source.path, source.pgs[1], false, TICK),
  }
  return { c, f, source, receipt, segment, reference }
}

/** Mutable reply behaviour shared with a browser's hooks. */
function control() {
  return {
    sessions: [] as Session[],
    gate: null as Promise<void> | null,
    /** Rewrites a successful playback reply (an older or different server). */
    rewrite: null as ((data: Record<string, unknown>) => void) | null,
  }
}
const hooksFor = (ctl: ReturnType<typeof control>) => ({
  after: async (path: string, method: string, response: Response) => {
    if (method !== 'POST' || !path.endsWith('/playback') || !response.ok) return response
    const data = await response.json()
    ctl.sessions.push(data)
    if (ctl.gate) await ctl.gate
    ctl.rewrite?.(data)
    return Response.json(data)
  },
})

test(
  'web range PGS: server-offered tracks, echoed range/clock/grant/track/mode, decoded exact URLs, reopen carry and reset',
  { timeout: 180000 },
  async () => {
    const { c, f, source, receipt, segment, reference } = await setup()
    const ctl = control()
    const { PlayerPage } = await import('../src/components/player.tsx')
    const b = await browser(f, () => <PlayerPage id="show" episode="show-e1" />, hooksFor(ctl))
    const playbacks = () => b.sent.filter((r) => r.method === 'POST' && /\/playback$/.test(r.path))
    const stops = () => b.sent.filter((r) => r.method === 'POST' && /\/stop$/.test(r.path))
    const video = () => b.query<HTMLVideoElement>('video')!
    const attached = () => {
      const last = ctl.sessions.at(-1)
      return !!last && video().src.includes(`/api/playback/${last.id}/`)
    }
    const playTo = async (seconds: number) => {
      await b.settle(attached, 'verified media attached')
      await b.fire(video(), 'loadedmetadata')
      video().currentTime = seconds + ctl.sessions.at(-1)!.mediaTimeOffset!
      await b.fire(video(), 'timeupdate')
    }
    /** Decodes the attached chunk `index` at its top level from the exact element URL. */
    const decodeAttached = async (index: number) => {
      const auth = { headers: { Cookie: `lantern_device=${f.raw}` } }
      const get = (url: URL) => handleRequest(f.store, new Request(url, auth))
      const master = new URL(video().src)
      const variants = (await (await get(master)).text())
        .split('\n')
        .filter((l) => l.startsWith('level/'))
      const level = new URL(variants.at(-1)!, master)
      const entry = (await (await get(level)).text())
        .split('\n')
        .filter((l) => l.includes('segment/'))[index]
      const response = await get(new URL(entry, level))
      assert.equal(response.status, 200)
      const path = join(f.root, `web-${index}-${ctl.sessions.length}.ts`)
      await writeFile(path, Buffer.from(await response.arrayBuffer()))
      return chunkFrames(path, 320, 180)
    }
    const plan = chunkPlan(
      parseTimeline(segmentById(f.store, segment('show-e1'))!.set.timeline),
      21,
      180,
    )
    const range = (index: number) => {
      const chunk = plan.chunk(index)
      return Array.from({ length: chunk.f1 - chunk.f0 }, (_, j) => chunk.f0 + j)
    }
    try {
      await b.settle(() => playbacks().length === 1 && attached(), 'Off opened')
      let opened = playbacks().at(-1)!
      assert.deepEqual(
        [opened.body!.segmentId, 'burnInSubtitleTrack' in opened.body!],
        [segment('show-e1'), false],
        'a language preference never chooses a bitmap',
      )
      const select = b.query<HTMLSelectElement>('#subtitle-track')!
      for (const index of source.pgs) {
        const option = select.querySelector<HTMLOptionElement>(`option[value="embedded-${index}"]`)!
        assert.equal(option.disabled, false, 'offered from the server capability')
        assert.match(option.textContent!, /Burn into video \(Auto\)/)
      }
      assert.doesNotMatch(b.container.textContent!, /not supported for reviewed episode ranges/)

      // All on track 3 at the verified place: one reopen of this exact range.
      await playTo(5)
      await b.type(select, 'embedded-3')
      await b.settle(() => playbacks().length === 2 && attached(), 'All attached')
      opened = playbacks().at(-1)!
      assert.deepEqual(
        [opened.body!.segmentId, opened.body!.burnInSubtitleTrack, opened.body!.startTime],
        [segment('show-e1'), 3, 5],
      )
      assert.equal('burnInSubtitleMode' in opened.body!, false, 'All keeps the older request')
      let frames = await decodeAttached(0)
      assert.deepEqual(
        frames.map((x) => x.index),
        range(0),
      )
      assert.ok(compareFrames(frames, 320, 180, reference.all, INTEGER_CROP, 'web all').length)
      const mode = b.query<HTMLSelectElement>('select[aria-label="Playback mode"]')!
      assert.equal(mode.querySelector<HTMLOptionElement>('option[value="direct"]')!.disabled, true)
      assert.equal(mode.querySelector('option[value="remux"]'), null)

      // Forced only: same range, track and place; decoded.
      await playTo(6)
      await b.type(b.query<HTMLSelectElement>(DISPLAY)!, 'forced-only')
      await b.settle(() => playbacks().length === 3 && attached(), 'Forced attached')
      opened = playbacks().at(-1)!
      assert.deepEqual(
        [
          opened.body!.segmentId,
          opened.body!.burnInSubtitleTrack,
          opened.body!.burnInSubtitleMode,
          opened.body!.startTime,
        ],
        [segment('show-e1'), 3, 'forced-only', 6],
      )
      frames = await decodeAttached(1)
      assert.deepEqual(
        frames.map((x) => x.index),
        range(1),
      )
      assert.ok(compareFrames(frames, 320, 180, reference.forced, null, 'web forced').length)

      // Audio and retry reopens keep the range, track, mode and place.
      await playTo(7)
      await b.type(b.query<HTMLSelectElement>('#audio-track')!, String(source.audio[1]))
      await b.settle(() => playbacks().length === 4 && attached(), 'audio reopen')
      opened = playbacks().at(-1)!
      assert.deepEqual(
        [
          opened.body!.audioTrack,
          opened.body!.burnInSubtitleTrack,
          opened.body!.burnInSubtitleMode,
          opened.body!.startTime,
          opened.body!.segmentId,
        ],
        [source.audio[1], 3, 'forced-only', 7, segment('show-e1')],
      )
      await playTo(7.5)
      await b.fire(video(), 'error')
      await b.settle(() => !!b.buttonNamed('Retry Auto'), 'decode error')
      assert.ok(b.buttonNamed('Show all captions'))
      assert.ok(b.buttonNamed('Turn off captions'))
      assert.equal(b.buttonNamed('Try Original'), undefined, 'never Original for a range')
      await b.click('Retry Auto')
      await b.settle(() => playbacks().length === 5 && attached(), 'retry reopen')
      opened = playbacks().at(-1)!
      assert.deepEqual(
        [opened.body!.burnInSubtitleTrack, opened.body!.burnInSubtitleMode, opened.body!.startTime],
        [3, 'forced-only', 7.5],
      )

      // An older server that ignores the track is never played captionless.
      ctl.rewrite = (data) => {
        delete data.burnInSubtitleTrack
        delete data.burnInSubtitleMode
      }
      await playTo(8)
      await b.type(b.query<HTMLSelectElement>(DISPLAY)!, 'all')
      await b.settle(() => playbacks().length === 6, 'older reply')
      await b.settle(() => /cannot burn these captions/.test(b.container.textContent!), 'refusal')
      const refused = ctl.sessions.at(-1)!
      await b.settle(
        () => stops().some((r) => r.path.includes(refused.id)),
        'refused session stopped',
      )
      assert.equal(video().src.includes(refused.id), false)
      // A reply without its range grant is refused the same way.
      ctl.rewrite = (data) => {
        delete data.progressGrant
      }
      await b.click('Retry Auto')
      await b.settle(() => playbacks().length === 7, 'grantless reply')
      await b.settle(
        () => /did not open this exact episode range/.test(b.container.textContent!),
        'grant',
      )
      const grantless = ctl.sessions.at(-1)!
      await b.settle(() => stops().some((r) => r.path.includes(grantless.id)), 'grantless stopped')
      assert.equal(video().src.includes(grantless.id), false)
      ctl.rewrite = null

      // Off reopens without any caption field, at the same place.
      await b.click('Turn off captions')
      await b.settle(() => playbacks().length === 8 && attached(), 'Off attached')
      opened = playbacks().at(-1)!
      assert.deepEqual(
        [opened.body!.segmentId, 'burnInSubtitleTrack' in opened.body!],
        [segment('show-e1'), false],
      )
      // The last verified place (8 s) survives the two refused attempts.
      assert.ok(Math.abs(Number(opened.body!.startTime) - 8) < 1e-6, String(opened.body!.startTime))
      assert.equal(b.query(DISPLAY), null)
      frames = await decodeAttached(0)
      for (const frame of frames)
        for (const [x, y] of SAMPLES)
          assert.ok(!captioned(frame.at(x, y)), `Off frame ${frame.index} draws nothing`)
    } finally {
      await b.cleanup()
    }

    // Episode 2: its own range, Off at open; Forced on a track whose forced
    // marks lie only outside this episode is refused with an explicit way back.
    const ctl2 = control()
    const second = await browser(
      f,
      () => <PlayerPage id="show" episode="show-e2" />,
      hooksFor(ctl2),
    )
    try {
      const posts = () =>
        second.sent.filter((r) => r.method === 'POST' && /\/playback$/.test(r.path))
      const attached2 = () => {
        const last = ctl2.sessions.at(-1)
        return !!last && second.query<HTMLVideoElement>('video')!.src.includes(last.id)
      }
      await second.settle(() => posts().length === 1 && attached2(), 'episode 2 opened')
      assert.deepEqual(
        [posts()[0].body!.segmentId, 'burnInSubtitleTrack' in posts()[0].body!],
        [segment('show-e2'), false],
        'an episode change resets captions',
      )
      await second.type(second.query<HTMLSelectElement>('#subtitle-track')!, 'embedded-4')
      await second.settle(() => posts().length === 2 && attached2(), 'track 2 All attached')
      await second.type(second.query<HTMLSelectElement>(DISPLAY)!, 'forced-only')
      await second.settle(
        () => (second.container.textContent ?? '').includes(RANGE_PGS_FORCED_EMPTY),
        'empty Forced refusal',
      )
      assert.equal(posts().length, 3)
      assert.ok(second.buttonNamed('Turn off captions'))
      await second.click('Show all captions')
      await second.settle(() => posts().length === 4 && attached2(), 'back to All')
      assert.deepEqual(
        [posts().at(-1)!.body!.burnInSubtitleTrack, 'burnInSubtitleMode' in posts().at(-1)!.body!],
        [4, false],
      )
      assert.equal(second.query<HTMLSelectElement>(DISPLAY)!.value, 'all')
      // Back while a reopen is pending: the late session is stopped, never attached.
      let release!: () => void
      ctl2.gate = new Promise<void>((r) => (release = r))
      const created = ctl2.sessions.length
      await second.type(second.query<HTMLSelectElement>('#subtitle-track')!, 'embedded-3')
      await second.settle(() => posts().length === 5, 'pending reopen')
      await second.settle(() => ctl2.sessions.length === created + 1, 'pending session created')
      const late = ctl2.sessions.at(-1)!
      await second.unmount()
      release()
      await new Promise((r) => setTimeout(r, 200))
      assert.ok(
        second.sent.some((r) => r.method === 'POST' && r.path.includes(`${late.id}/stop`)),
        'a late result after Back is stopped',
      )
      assert.equal(second.query<HTMLVideoElement>('video'), null)
    } finally {
      await second.cleanup()
      await c.done()
    }
    assert.equal(receipt.segments.length, 2)
  },
)
