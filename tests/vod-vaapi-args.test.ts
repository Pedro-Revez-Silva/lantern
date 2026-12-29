import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { wholeVodSegmentArgs } from '../src/server/vod-segment-args.ts'
import { VOD_AUDIO_RATE } from '../src/server/vod-audio-seam.ts'
import {
  heldVideoFilters,
  heldVideoFiltersForRate,
  wholeVodTailCut,
  wholeVodTailCutPreservingRate,
  wholeVodVideoFilters,
  wholeVodVideoFiltersPreservingRate,
  type WholeVodClock,
} from '../src/server/vod-clock.ts'
import { transportVodCut, transportVodCutPreservingRate } from '../src/server/vod-ts.ts'

type FixtureSegment = {
  clock: WholeVodClock | null
  transport: boolean
  formatStart: number
  frameRate: number
  duration: number
  index: number
  video: number
  audio: number | null
  level: { width: number; videoHeight: number; height: number; bitrate: number }
  hdr: boolean
  vaapi: string
  path: string
}

type FixtureCase = {
  name: string
  segment: FixtureSegment
  args: string[]
}

const fixture = JSON.parse(
  readFileSync(
    new URL('../internal/vod/testdata/vaapi-segment-args.json', import.meta.url),
    'utf8',
  ),
) as { cases: FixtureCase[] }

function value(args: string[], flag: string) {
  const index = args.indexOf(flag)
  assert.ok(index >= 0 && index + 1 < args.length, `missing ${flag} in ${args}`)
  return args[index + 1]
}

function filtersOf(args: string[]) {
  return value(args, '-vf').split(',')
}

function lastFPS(filters: string[]) {
  let index = -1
  filters.forEach((filter, at) => {
    if (filter.startsWith('fps=fps=')) index = at
  })
  assert.ok(index >= 0, 'no fps filter')
  return index
}

function assertVAAPIClockArgs(c: FixtureCase) {
  const work = wholeVodSegmentArgs({
    ...c.segment,
    clock: c.segment.clock ?? null,
    vaapi: c.segment.vaapi || null,
  })
  const filters = filtersOf(work.args),
    fps = lastFPS(filters),
    clock = c.segment.clock!,
    shift = Math.round(work.start * 90000) - clock.phase
  assert.equal(
    filters.slice(fps + 1).some((filter) => filter.includes('setpts=')),
    false,
    `${c.name}: setpts follows fps`,
  )
  assert.ok(
    filters.includes(
      `trim=start_pts=${shift}:end_pts=${shift + Math.round(work.length * 90000)}`,
    ),
    `${c.name}: shifted trim`,
  )
  const firstInput = work.args.indexOf('-i')
  work.args.forEach((token, index) => {
    if (token === '-t')
      assert.ok(index < firstInput, `${c.name}: output -t remains after input`)
  })
  assert.equal(
    value(work.args, '-output_ts_offset'),
    String(1.4 + clock.phase / 90000),
    `${c.name}: output_ts_offset`,
  )
  assert.ok(work.args.includes('h264_vaapi'), `${c.name}: h264_vaapi`)
  if (c.segment.audio === null) {
    assert.ok(work.args.includes('-an'))
    assert.equal(work.args.includes('-af'), false)
    return
  }
  const chain = value(work.args, '-af')
  const sampleOffset = Math.round((shift * VOD_AUDIO_RATE) / 90000)
  assert.ok(
    chain.endsWith(
      sampleOffset === 0 ? ',asetpts=N' : `,asetpts=N+(${sampleOffset})`,
    ),
    `${c.name}: ${chain}`,
  )
}

function assertSoftwareClockArgs(c: FixtureCase) {
  const work = wholeVodSegmentArgs({
    ...c.segment,
    clock: c.segment.clock ?? null,
    vaapi: c.segment.vaapi || null,
  })
  const filters = filtersOf(work.args),
    fps = lastFPS(filters),
    clock = c.segment.clock!
  assert.equal(
    filters[fps + 1],
    'settb=1/90000',
    `${c.name}: filters after fps`,
  )
  assert.equal(
    filters[fps + 2],
    `setpts=PTS+(${clock.phase - Math.round(work.start * 90000)})`,
    `${c.name}: setpts after fps`,
  )
  assert.equal(
    filters[fps + 3],
    `trim=start_pts=0:end_pts=${Math.round(work.length * 90000)}`,
    `${c.name}: legacy trim`,
  )
  const lastInput = work.args.lastIndexOf('-i')
  const outputT = work.args.findIndex((token, index) => index > lastInput && token === '-t')
  assert.ok(outputT > lastInput)
  assert.equal(work.args[outputT + 1], String(work.length))
  assert.equal(value(work.args, '-output_ts_offset'), String(work.start + 1.4))
  if (work.args.includes('-af'))
    assert.equal(value(work.args, '-af').includes(',asetpts=N'), false)
  assert.ok(work.args.includes('libx264'))
}

test('TypeScript VAAPI clock segment arguments match every shared Go fixture case', () => {
  assert.ok(fixture.cases.length >= 10)
  for (const c of fixture.cases) {
    const work = wholeVodSegmentArgs({
      ...c.segment,
      clock: c.segment.clock ?? null,
      vaapi: c.segment.vaapi || null,
    })
    assert.deepEqual(work.args, c.args, c.name)
  }
})

test('VAAPI clock fixture cases keep frame rate, shifted trims, audio and offsets aligned', () => {
  const vaapi = fixture.cases.filter((c) => c.segment.vaapi !== '')
  assert.ok(vaapi.length >= 8)
  for (const c of vaapi) assertVAAPIClockArgs(c)
})

test('software libx264 clock arguments remain unchanged', () => {
  const software = fixture.cases.filter((c) => c.segment.vaapi === '')
  assert.ok(software.length >= 2)
  for (const c of software) assertSoftwareClockArgs(c)
})

test('preserving-rate filter helpers drop only the trailing setpts and keep frame rate intact', () => {
  const clock: WholeVodClock = {
    phase: 6787,
    end: 1080000,
    videoEnd: 720000,
    slack: 180,
    lastFrame: 716220,
  }
  const legacy = wholeVodVideoFilters(clock, 24000 / 1001, 8, 4, 8)
  const preserved = wholeVodVideoFiltersPreservingRate(clock, 24000 / 1001, 8, 4, 8)
  assert.ok(legacy.includes('setpts=PTS+(-713213)'))
  assert.ok(legacy.includes('trim=start_pts=0:end_pts=360000'))
  assert.deepEqual(preserved.slice(0, 4), legacy.slice(0, 4))
  assert.equal(
    preserved.slice(lastFPS(preserved) + 1).some((filter) => filter.includes('setpts=')),
    false,
  )
  assert.ok(preserved.includes('trim=start_pts=713213:end_pts=1073213'))
  const legacyTail = wholeVodTailCut(clock, 24, 8, 4, 0)
  const preservedTail = wholeVodTailCutPreservingRate(clock, 24, 8, 4, 0)
  assert.ok(legacyTail?.held && preservedTail?.held)
  assert.ok(legacyTail!.filters.includes('setpts=PTS+(-713213)'))
  assert.ok(preservedTail!.filters.includes('trim=start_pts=713213:end_pts=1073213'))
  const preservedFilters = preservedTail!.filters,
    last = lastFPS(preservedFilters)
  assert.equal(
    preservedFilters.slice(last + 1).some((filter) => filter.includes('setpts=')),
    false,
  )
  const legacyHeld = heldVideoFilters(clock, 24, 8, 4, 0, 716220)
  const preservedHeld = heldVideoFiltersForRate(clock, 24, 8, 4, 0, 716220, true)
  assert.ok(preservedHeld.includes('showinfo@lantern_held=checksum=0'))
  assert.ok(legacyHeld.includes('setpts=PTS+(-713213)'))
  assert.equal(
    preservedHeld.some((filter) => filter.includes('setpts=PTS+(-713213)')),
    false,
  )
  const transport = transportVodCut(clock, 24, 8, 4, 1.4)
  const preservedTransport = transportVodCutPreservingRate(clock, 24, 8, 4, 1.4)
  assert.ok(transport?.held && preservedTransport?.held)
  assert.equal(
    preservedTransport!.filters.some((filter) => filter.includes('setpts=PTS+(-713213)')),
    false,
  )
  assert.ok(preservedTransport!.filters.includes('trim=start_pts=713213:end_pts=1073213'))
})

test('VAAPI clock audio sample offsets match shifted video PTS', () => {
  const base = {
    transport: false,
    formatStart: 0,
    frameRate: 24,
    duration: 12.033,
    video: 0,
    audio: 1 as number | null,
    level: { width: 320, videoHeight: 240, height: 240, bitrate: 350000 },
    hdr: false,
    vaapi: '/dev/dri/renderD128',
    path: '/proc/self/fd/3',
  }
  const clock: WholeVodClock = {
    phase: 6787,
    end: 1080000,
    videoEnd: 1080000,
    slack: 180,
  }
  const positive = value(
    wholeVodSegmentArgs({ ...base, clock, index: 1 }).args,
    '-af',
  )
  assert.ok(positive.endsWith(',asetpts=N+(380380)'), positive)
  const negative = value(
    wholeVodSegmentArgs({ ...base, clock, index: 0 }).args,
    '-af',
  )
  assert.ok(negative.endsWith(',asetpts=N+(-3620)'), negative)
  const zero = value(
    wholeVodSegmentArgs({
      ...base,
      clock: { ...clock, phase: 720000 },
      index: 1,
    }).args,
    '-af',
  )
  assert.equal(zero.endsWith(',apad=whole_len=192000,asetpts=N'), true, zero)
})
