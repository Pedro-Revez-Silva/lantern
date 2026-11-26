import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { Store, id, digest } from '../src/server/store.ts'
import { attachAccount, createAccount, selectProfile } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  CAPABILITY_CONTRACT,
  capabilityNotice,
  capabilityRefusal,
  decideAuto,
  evidenceProblem,
  negotiatedProblem,
  type AdaptiveCapabilities,
  type CapabilityEvidence,
} from '../src/lib/playback-capabilities.ts'
import type { PlaybackSession } from '../src/lib/types.ts'
import { versionVideo } from './helpers/media-versions.ts'

/**
 * Production handler + SQLite. The evidence below is hand-written: it exercises
 * the contract and the server's decision, not any real decoder.
 */
async function fixture(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'playback-capabilities-'))
  const media = join(root, 'media')
  await mkdir(media, { recursive: true })
  const store = new Store(':memory:', { mediaRoot: media, playbackCacheRoot: join(root, 'cache') })
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const account = await createAccount(store, 'caps-owner', 'public-capability-fixture', 'Owner')
  const device = (raw: string) => {
    store.run(
      'INSERT INTO devices (token,expires_at) VALUES (?,?)',
      digest(raw),
      Date.now() + 86400000,
    )
    attachAccount(store, digest(raw), account)
    return digest(raw)
  }
  const raw = id() + id(),
    other = id() + id()
  const first = device(raw),
    second = device(other)
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar) VALUES ('partner',?,'Partner','sage')",
    account,
  )
  const ownerId = store.one('SELECT id FROM profiles WHERE account_id=? AND is_manager=1', account)!
    .id as string
  await selectProfile(store, first, ownerId)
  await selectProfile(store, second, ownerId)
  store.run(
    "INSERT INTO titles (id,name,kind,age_rating,year) VALUES ('film','Fixture film','movie',12,2026)",
  )
  const path = await versionVideo(join(media, 'film', 'a.mp4'), { seconds: 16, size: '640x360' })
  store.run(
    "INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,present) VALUES ('film-a','film',NULL,?,'video/mp4',16,'360p',1)",
    path,
  )
  const call = (
    path: string,
    method = 'GET',
    body?: unknown,
    options: { profile?: string; token?: string } = {},
  ) =>
    handleRequest(
      store,
      new Request(`http://lantern.local${path.startsWith('/') ? path : `/api/${path}`}`, {
        method,
        headers: {
          Cookie: `lantern_device=${options.token ?? raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'X-Lantern-Profile': options.profile ?? ownerId,
          'Content-Type': 'application/json',
        },
        ...(method === 'GET'
          ? {}
          : { body: typeof body === 'string' ? body : JSON.stringify(body ?? {}) }),
      }),
    )
  return { store, call, ownerId, other, first }
}
const evidenceFor = (
  offer: AdaptiveCapabilities,
  pick: (height: number) => CapabilityEvidence['levels'][number]['decode'],
  source: CapabilityEvidence['source'] = 'media-capabilities',
): CapabilityEvidence => ({
  contract: CAPABILITY_CONTRACT,
  source,
  levels: offer.levels.map((l) => ({
    id: l.id,
    decode: pick(l.height),
    smooth: source === 'media-capabilities' && pick(l.height) === 'supported' ? true : null,
  })),
})
async function start(f: Awaited<ReturnType<typeof fixture>>, body: Record<string, unknown> = {}) {
  const response = await f.call('media-versions/film/playback', 'POST', {
    episodeId: null,
    fileId: 'film-a',
    ...body,
  })
  assert.equal(response.status, 200, await response.clone().text())
  return (await response.json()) as PlaybackSession
}

test('Auto observation bindings survive reopens but never cross files or profiles', async (t) => {
  const f = await fixture(t)
  const binding = (session: PlaybackSession) =>
    (session.capabilities as AdaptiveCapabilities).binding
  const first = await start(f)
  assert.match(binding(first)!, /^[a-f0-9]{32}$/)
  assert.equal(binding(await start(f, { startTime: 5, cap: 240 })), binding(first))
  const file = f.store.one("SELECT path FROM files WHERE id='film-a'")!
  f.store.run("INSERT INTO titles (id,name,age_rating) VALUES ('other-film','Other fixture',12)")
  f.store.run(
    "INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES ('film-b','other-film',?,'video/mp4',16,'360p')",
    file.path,
  )
  const otherFile = await f.call('playback', 'POST', { fileId: 'film-b', mode: 'auto' })
  assert.equal(otherFile.status, 200)
  assert.notEqual(binding(await otherFile.json()), binding(first))
  await selectProfile(f.store, f.first, 'partner')
  const response = await f.call(
    'playback',
    'POST',
    { fileId: 'film-a', mode: 'auto' },
    { profile: 'partner' },
  )
  assert.equal(response.status, 200)
  assert.notEqual(binding(await response.json()), binding(first))
})

test('Auto offers the exact master-playlist facts; Original and Remux are honestly unchecked', async (t) => {
  const f = await fixture(t)
  const session = await start(f)
  const offer = session.capabilities as AdaptiveCapabilities
  assert.equal(offer.contract, CAPABILITY_CONTRACT)
  assert.equal(offer.state, 'offered')
  assert.equal(offer.container, 'mpegts')
  assert.deepEqual(offer.audio, {
    codec: 'mp4a.40.2',
    sampleRate: 48000,
    channels: 2,
    bitrate: 128000,
  })
  assert.deepEqual(
    offer.levels.map((l) => l.height),
    session.levels.map((l) => l.height),
  )
  const master = await (await f.call(session.url)).text()
  const lines = master.split('\n').filter((l) => l.startsWith('#EXT-X-STREAM-INF:'))
  assert.equal(lines.length, offer.levels.length)
  offer.levels.forEach((level, i) => {
    assert.ok(lines[i].includes(`BANDWIDTH=${level.bandwidth},`), lines[i])
    assert.ok(lines[i].includes(`RESOLUTION=${level.width}x${level.videoHeight},`), lines[i])
    assert.ok(lines[i].includes(`FRAME-RATE=${level.frameRate.toFixed(3)},`), lines[i])
    assert.ok(lines[i].includes(`CODECS="${level.videoCodec},mp4a.40.2"`), lines[i])
  })
  // A legacy client that never negotiates keeps the full authorized ladder.
  assert.equal(lines.length, 3)
  for (const mode of ['direct', 'remux'] as const) {
    const copy = await start(f, { mode })
    assert.deepEqual(copy.capabilities, {
      contract: CAPABILITY_CONTRACT,
      output: mode,
      state: 'not-checked',
      reason: 'codec-string-unknown',
    })
    const refused = await f.call(
      `playback/${copy.id}/capabilities`,
      'POST',
      evidenceFor(offer, () => 'unknown'),
    )
    assert.equal(refused.status, 409)
    assert.match(capabilityNotice(copy.capabilities, 'browser'), /not checked.*still your choice/)
  }
})

test('unsupported rungs are removed server-side and stay unreachable; unknown never counts as unsupported', async (t) => {
  const f = await fixture(t)
  const session = await start(f, { startTime: 4 })
  const offer = session.capabilities as AdaptiveCapabilities
  const evidence = evidenceFor(offer, (h) => (h >= 360 ? 'unsupported' : 'supported'))
  const response = await f.call(`playback/${session.id}/capabilities`, 'POST', evidence)
  assert.equal(response.status, 200, await response.clone().text())
  const answer = (await response.json()) as PlaybackSession
  assert.equal(negotiatedProblem(session, evidence, answer), null)
  assert.deepEqual(
    answer.levels.map((l) => l.height),
    [144, 240],
  )
  const caps = answer.capabilities as AdaptiveCapabilities
  assert.equal(caps.state, 'negotiated')
  assert.deepEqual(caps.levels, offer.levels, 'offered facts are kept for audit')
  assert.equal(caps.decision!.state, 'bounded')
  assert.equal(caps.decision!.bound, 240)
  assert.deepEqual(caps.decision!.removed, [{ id: '360', height: 360, reason: 'unsupported' }])
  // Identity is unchanged: same session, file, clock, audio and URL.
  for (const key of ['id', 'fileId', 'url', 'startTime', 'duration', 'selectedAudio'] as const)
    assert.deepEqual(answer[key], session[key])
  assert.match(
    capabilityNotice(answer.capabilities, 'browser'),
    /^Auto stays at or below 240p: this browser reported it cannot decode 360p \(H\.264 avc1\.64001f, 640×360, 12 fps\)\.$/,
  )
  const master = await (await f.call(answer.url)).text()
  assert.equal(master.match(/#EXT-X-STREAM-INF/g)?.length, 2)
  assert.ok(!master.includes('level/360.m3u8'))
  const removed = session.url.replace('master.m3u8', 'level/360.m3u8')
  assert.equal((await f.call(removed)).status, 404)
  assert.equal((await f.call(session.url.replace('master.m3u8', 'segment/360/0.ts'))).status, 404)
  // The remaining lowest rung still renders a real segment.
  const segment = await f.call(session.url.replace('master.m3u8', 'segment/144/0.ts'))
  assert.equal(segment.status, 200)
  assert.ok((await segment.arrayBuffer()).byteLength > 1000)
  // Once per session: evidence cannot re-add a rung.
  const again = await f.call(
    `playback/${session.id}/capabilities`,
    'POST',
    evidenceFor(offer, () => 'supported'),
  )
  assert.equal(again.status, 409)

  // Unknown observations keep everything (and are labelled as not checked).
  const second = await start(f)
  const unchecked: CapabilityEvidence = {
    contract: CAPABILITY_CONTRACT,
    source: 'not-checked',
    reason: 'native-hls',
    levels: (second.capabilities as AdaptiveCapabilities).levels.map((l) => ({
      id: l.id,
      decode: 'unknown',
      smooth: null,
    })),
  }
  const kept = (await (
    await f.call(`playback/${second.id}/capabilities`, 'POST', unchecked)
  ).json()) as PlaybackSession
  assert.equal(kept.levels.length, 3)
  assert.equal((kept.capabilities as AdaptiveCapabilities).decision!.state, 'unknown')
  assert.match(
    capabilityNotice(kept.capabilities, 'browser'),
    /not checked: this browser plays HLS natively/,
  )
  // Codec-only MSE evidence cannot claim size support; it can only prove a codec unsupported.
  assert.equal(
    evidenceProblem((second.capabilities as AdaptiveCapabilities).levels, {
      ...unchecked,
      source: 'media-source',
      reason: undefined,
      levels: unchecked.levels.map((l) => ({ ...l, decode: 'supported' })),
    }),
    'media-source',
  )
})

test('a profile or viewer cap bounds the offer; evidence can only intersect it', async (t) => {
  const f = await fixture(t)
  const capped = await start(f, { cap: 240 })
  const offer = capped.capabilities as AdaptiveCapabilities
  assert.deepEqual(
    offer.levels.map((l) => l.height),
    [144, 240],
  )
  // Naming a rung above the cap (or omitting one) is malformed, not a widening.
  const wider: CapabilityEvidence = {
    contract: CAPABILITY_CONTRACT,
    source: 'media-capabilities',
    levels: ['144', '240', '360'].map((id) => ({ id, decode: 'supported', smooth: true })),
  }
  assert.equal((await f.call(`playback/${capped.id}/capabilities`, 'POST', wider)).status, 400)
  const smooth = evidenceFor(offer, () => 'supported')
  smooth.levels[1].smooth = false
  const answer = (await (
    await f.call(`playback/${capped.id}/capabilities`, 'POST', smooth)
  ).json()) as PlaybackSession
  assert.equal(negotiatedProblem(capped, smooth, answer), null)
  assert.deepEqual(
    answer.levels.map((l) => l.height),
    [144],
  )
  assert.deepEqual((answer.capabilities as AdaptiveCapabilities).decision!.removed, [
    { id: '240', height: 240, reason: 'not-smooth' },
  ])
  assert.match(capabilityNotice(answer.capabilities, 'browser'), /240p would not play smoothly/)
  // Every rung not smooth: nothing better exists, so the decodable ladder is kept.
  const all = decideAuto(offer.levels, {
    ...smooth,
    levels: smooth.levels.map((l) => ({ ...l, smooth: false })),
  })
  assert.equal(all.refused, false)
  assert.deepEqual(all.refused ? [] : all.decision.allowed, ['144', '240'])
})

test('a proved-unsupported ladder is refused before media opens, without any viewing write', async (t) => {
  const f = await fixture(t)
  const snapshot = () =>
    f.store
      .all("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .map((row) => row.name as string)
      // Source-owner fences are not viewing data (docs/playback-ownership.md).
      .filter((name) => name !== 'devices' && !name.startsWith('media_claim'))
      .map((name) => `${name}:${JSON.stringify(f.store.all(`SELECT * FROM "${name}"`))}`)
      .join('\n')
  const session = await start(f, { startTime: 6 })
  const offer = session.capabilities as AdaptiveCapabilities
  const before = snapshot()
  const evidence = evidenceFor(offer, () => 'unsupported')
  assert.equal(decideAuto(offer.levels, evidence).refused, true)
  const refused = await f.call(`playback/${session.id}/capabilities`, 'POST', evidence)
  assert.equal(refused.status, 422)
  assert.match((await refused.json()).error, /cannot decode any Auto quality/)
  assert.equal(snapshot(), before, 'no progress, history, version or metric rows changed')
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM media_claims')!.n,
    0,
    'the refused session released its source owner',
  )
  assert.equal((await f.call(session.url)).status, 404, 'the refused session is gone')
  assert.match(
    capabilityRefusal(offer, 'browser', 'media-capabilities'),
    /^This browser reported it cannot decode any Auto quality.*viewing history is unchanged\.$/,
  )
})

test('malformed evidence, other devices and profile switches cannot negotiate', async (t) => {
  const f = await fixture(t)
  const session = await start(f)
  const offer = session.capabilities as AdaptiveCapabilities
  const good = evidenceFor(offer, () => 'unknown', 'not-checked')
  ;(good as CapabilityEvidence).reason = 'no-api'
  const bad: unknown[] = [
    { ...good, extra: true },
    { ...good, contract: 'lantern-vod-capabilities-2' },
    { ...good, source: 'user-agent' },
    { ...good, reason: undefined },
    { ...good, levels: [] },
    {
      ...good,
      levels: Array.from({ length: 9 }, (_, i) => ({
        id: String(i),
        decode: 'unknown',
        smooth: null,
      })),
    },
    { ...good, levels: good.levels.map((l) => ({ ...l, model: 'QE55' })) },
    { ...good, levels: [good.levels[0], good.levels[0], good.levels[1]] },
    {
      ...good,
      source: 'avplay-observed',
      reason: undefined,
      levels: good.levels.map((l) => ({ ...l, decode: 'supported' })),
    },
    { ...good, source: 'avplay-observed', reason: undefined },
    {
      ...good,
      source: 'media-source',
      reason: undefined,
      levels: good.levels.map((l) => ({ ...l, smooth: true })),
    },
    'not json',
  ]
  for (const body of bad)
    assert.equal(
      (await f.call(`playback/${session.id}/capabilities`, 'POST', body)).status,
      400,
      JSON.stringify(body),
    )
  // Another device of the same household cannot touch this session.
  assert.equal(
    (await f.call(`playback/${session.id}/capabilities`, 'POST', good, { token: f.other })).status,
    404,
  )
  // A profile switch on this device ends negotiation for the old profile.
  await selectProfile(f.store, f.first, 'partner')
  assert.equal(
    (await f.call(`playback/${session.id}/capabilities`, 'POST', good, { profile: f.ownerId }))
      .status,
    409,
  )
  assert.equal(
    (await f.call(`playback/${session.id}/capabilities`, 'POST', good, { profile: 'partner' }))
      .status,
    404,
  )
  await selectProfile(f.store, f.first, f.ownerId)
  // Still un-negotiated after all refusals; a valid report now succeeds.
  const ok = await f.call(`playback/${session.id}/capabilities`, 'POST', good)
  assert.equal(ok.status, 200)
})

test('client verification rejects an answer that changes identity, facts or the decision', () => {
  const level = (id: string, height: number) => ({
    id,
    height,
    width: Math.round((height * 16) / 9 / 2) * 2,
    videoHeight: height,
    bitrate: height * 1000,
  })
  const levels = [level('144', 144), level('240', 240)]
  const offer: AdaptiveCapabilities = {
    contract: CAPABILITY_CONTRACT,
    output: 'adaptive',
    state: 'offered',
    container: 'mpegts',
    audio: null,
    levels: levels.map((l) => ({
      ...l,
      frameRate: 24,
      bandwidth: Math.ceil(l.bitrate * 1.15),
      videoCodec: 'avc1.64001f',
    })),
    decision: null,
  }
  const offered = {
    id: 'a'.repeat(32),
    fileId: 'f',
    mode: 'adaptive',
    url: '/api/playback/x/master.m3u8',
    startTime: 0,
    duration: 10,
    selectedAudio: null,
    levels,
    capabilities: offer,
  }
  const evidence: CapabilityEvidence = {
    contract: CAPABILITY_CONTRACT,
    source: 'media-capabilities',
    levels: [
      { id: '144', decode: 'supported', smooth: true },
      { id: '240', decode: 'unsupported', smooth: null },
    ],
  }
  const outcome = decideAuto(offer.levels, evidence)
  assert.equal(outcome.refused, false)
  const answer = {
    ...offered,
    levels: [levels[0]],
    capabilities: {
      ...offer,
      state: 'negotiated' as const,
      decision: outcome.refused ? null : outcome.decision,
    },
  }
  assert.equal(negotiatedProblem(offered, evidence, answer), null)
  const legacy = structuredClone(answer)
  delete legacy.capabilities.decision?.unchecked
  assert.equal(
    negotiatedProblem(offered, evidence, legacy),
    null,
    'early contract-v1 answers remain usable',
  )
  assert.equal(
    negotiatedProblem(offered, evidence, {
      ...answer,
      capabilities: { ...answer.capabilities, binding: 'f'.repeat(32) },
    }),
    'capabilities',
    'a reply cannot change the observation scope',
  )
  assert.equal(negotiatedProblem(offered, evidence, { ...answer, fileId: 'g' }), 'fileId')
  assert.equal(negotiatedProblem(offered, evidence, { ...answer, levels }), 'levels')
  assert.equal(negotiatedProblem(offered, evidence, { ...answer, segmentId: 'x' }), 'segmentId')
  assert.equal(
    negotiatedProblem(offered, evidence, { ...answer, burnInSubtitleTrack: 3 }),
    'burnInSubtitleTrack',
  )
  assert.equal(
    negotiatedProblem(offered, evidence, {
      ...answer,
      capabilities: { ...answer.capabilities, levels: offer.levels.slice(0, 1) },
    }),
    'capabilities',
  )
  assert.equal(
    negotiatedProblem(offered, evidence, {
      ...answer,
      capabilities: {
        ...answer.capabilities,
        decision: { ...answer.capabilities.decision!, bound: 240 },
      },
    }),
    'decision',
  )
  // An older server's answer without the contract is never "negotiated".
  assert.equal(
    negotiatedProblem(offered, evidence, { ...answer, capabilities: undefined }),
    'capabilities',
  )
  assert.equal(
    capabilityNotice(undefined, 'TV'),
    'This Lantern server did not check device decoding for this playback.',
  )
})
