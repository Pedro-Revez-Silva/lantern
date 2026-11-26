/**
 * Source ownership of the reviewed binding correction, never-catalogued range
 * registration and catalogued-file range conversion (docs/media-work-claims.md).
 * Production HTTP handler, on-disk SQLite, a second connection and separate
 * processes; generated media only. Probe stand-ins wrap the real FFprobe or
 * simulate output that outlives termination; they are not codec tests.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stat } from 'node:fs/promises'
import { Store, digest } from '../src/server/store.ts'
import { active } from '../src/server/domain.ts'
import { combinedCandidate, registrationFileId } from '../src/server/combined-episodes.ts'
import type { MediaClaimResource } from '../src/server/media-claims.ts'
import { bindingFixture, bindings, corrections, snapshot } from './helpers/file-bindings.ts'
import {
  RANGE_A,
  RANGE_B,
  candidate,
  combinedFixture,
  sha256,
  type Fixture,
} from './helpers/combined-episodes.ts'
import {
  BASE,
  confirmBody,
  conversionFixture,
  conversionToken,
  fourRanges,
  physical,
} from './helpers/combined-conversion.ts'
import {
  HELD,
  LOST,
  commitRacer,
  conflict,
  countingProbe,
  lingeringProbe,
  peerOf,
  physicalKey,
  refusingProbe,
  withPath,
} from './helpers/source-claims.ts'

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
async function until(check: () => Promise<boolean> | boolean, what: string) {
  const deadline = Date.now() + 15000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`)
    await sleep(10)
  }
}
const stamp = async (path: string) => {
  const info = await stat(path, { bigint: true })
  return [info.dev, info.ino, info.size, info.mtimeNs, info.nlink].map(String)
}
/** Small digests of every row of these tables (absent tables skipped). */
const tables = (store: Store, names: string[]) =>
  Object.fromEntries(
    names
      .filter((n) => store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", n))
      .map((n) => [
        n,
        digest(JSON.stringify(store.all(`SELECT * FROM ${n} ORDER BY rowid`))).slice(0, 16),
      ]),
  )
const RANGE_TABLES = [
  'files',
  'subtitles',
  'combined_episode_sets',
  'episode_file_segments',
  'combined_episode_conversions',
  'combined_episode_staging',
  'file_binding_current',
  'file_binding_corrections',
  'catalogued_file_identities',
  'library_probes',
  'file_episode_sources',
  'progress',
  'viewing_sessions',
  'episode_segment_progress',
]

test('binding review and confirmation hold the exact file, parent and physical identity; replay needs no ownership', async (t) => {
  const f = await bindingFixture(t, { persistent: true })
  const peer = peerOf(t, f.database)
  const alpha = await physicalKey(f.paths.alpha),
    beta = await physicalKey(f.paths.beta)
  const hash = await sha256(f.paths.alpha),
    observed = await stamp(f.paths.alpha)
  const owned: MediaClaimResource[] = [
    { kind: 'file', id: f.files.alpha.id, libraryId: 'films', ...alpha },
  ]
  const proposal = {
    fileId: f.files.alpha.id,
    expectedRevision: 0,
    targetTitleId: 'family',
    targetEpisodeId: null,
  }
  const state = () => ({
    protected: snapshot(f.store),
    bindings: bindings(f.store),
    corrections: corrections(f.store),
    reviews: tables(f.store, ['file_binding_previews', 'file_binding_current']),
  })
  const before = state()

  // The native id, its parent library and a physical alias under another id
  // and library each refuse the review before anything is written.
  for (const scope of [
    [{ kind: 'file', id: f.files.alpha.id }],
    [{ kind: 'library', id: 'films' }],
    [{ kind: 'file', id: 'maintenance-alias', libraryId: 'elsewhere', ...alpha }],
  ] as MediaClaimResource[][]) {
    const held = peer.hold(scope)
    const refused = await f.call('manage/file-bindings/previews', 'POST', proposal)
    assert.equal(refused.status, 409, refused.text)
    assert.equal(refused.body.error, HELD)
    assert.deepEqual(state(), before)
    held.release()
  }
  assert.equal(peer.owners(), 0)

  // A disjoint maintenance hold does not block; the review holds its own file
  // while it writes the review row.
  peer.hold([{ kind: 'file', id: f.files.beta.id, libraryId: 'films', ...beta }])
  const transaction = f.store.transaction.bind(f.store)
  let heldWhileWriting = false
  f.store.transaction = <T>(fn: () => T) =>
    transaction(() => {
      heldWhileWriting ||= peer.refused(owned)
      return fn()
    })
  const preview = await f.call('manage/file-bindings/previews', 'POST', proposal)
  f.store.transaction = transaction
  assert.equal(preview.status, 201, preview.text)
  assert.equal(heldWhileWriting, true, 'the review row is written under the source claim')
  assert.equal(peer.owners(), 0, 'released after the review')
  peer.releaseAll()
  const reviewed = state()
  const confirm = () =>
    f.call(`manage/file-bindings/previews/${preview.body.id}/confirm`, 'POST', {
      digest: preview.body.digest,
      acknowledge: true,
    })

  // A maintenance hold refuses the confirmation before any binding write.
  for (const scope of [
    [{ kind: 'library', id: 'films' }],
    [{ kind: 'file', id: 'maintenance-alias', libraryId: 'elsewhere', ...alpha }],
  ] as MediaClaimResource[][]) {
    const held = peer.hold(scope)
    const refused = await confirm()
    assert.equal(refused.status, 409, refused.text)
    assert.equal(refused.body.error, HELD)
    assert.deepEqual(state(), reviewed)
    held.release()
  }

  // Ownership expires while the commit waits for a real competing writer:
  // the confirmation rechecks it under the lock and writes nothing.
  const racer = await commitRacer(t, f.store, f.database, f.root, { expire: true })
  const lost = await confirm()
  await racer.done()
  assert.equal(racer.result.expired, 1, 'the competing writer expired the owner claim')
  assert.ok(racer.result.waitedMs >= 200, `waited ${racer.result.waitedMs} ms for the lock`)
  assert.equal(lost.status, 409, lost.text)
  assert.equal(lost.body.error, LOST)
  assert.deepEqual(state(), reviewed)
  assert.equal(peer.owners(), 0, 'the refused owner released after its commit attempt')

  // Control: the same lock wait without losing ownership commits normally.
  const control = await commitRacer(t, f.store, f.database, f.root, { expire: false })
  const confirmed = await confirm()
  await control.done()
  assert.ok(control.result.waitedMs >= 200)
  assert.equal(confirmed.status, 200, confirmed.text)
  assert.equal(confirmed.body.replayed, false)
  assert.equal(corrections(f.store), 1)
  const committed = state()

  // Replay is a read of the receipt: it succeeds under maintenance of the very
  // file, acquires nothing and writes nothing.
  const held = peer.hold(owned)
  const replay = await confirm()
  assert.equal(replay.status, 200, replay.text)
  assert.equal(replay.body.replayed, true)
  assert.equal(replay.body.correctionId, confirmed.body.correctionId)
  assert.deepEqual(state(), committed)
  held.release()
  assert.equal(peer.owners(), 0)
  assert.equal(await sha256(f.paths.alpha), hash)
  assert.deepEqual(await stamp(f.paths.alpha), observed)
})

async function videoToken(f: Fixture, name = 'Show.S01E01-E02.mov') {
  const page = await candidate(f)
  const video = page.entries.find((e) => e.kind === 'video' && e.name === name)
  assert.ok(video && video.kind === 'video' && video.token, JSON.stringify(page.entries))
  return video.token
}
const twoRanges = (candidateId: string) => ({
  candidateId,
  titleId: 'show',
  ranges: [
    { episodeId: 'show-e1', ...RANGE_A },
    { episodeId: 'show-e2', ...RANGE_B },
  ],
})

test('registration holds an uncatalogued candidate by future id, parent and inode through every probe and its commit', async (t) => {
  const f = await combinedFixture(t)
  const peer = peerOf(t, f.database)
  const key = await physicalKey(f.source.path)
  const observed = await stamp(f.source.path)
  const future = registrationFileId(f.source.path)
  const owned: MediaClaimResource[] = [{ kind: 'file', id: future, libraryId: 'shows', ...key }]
  const plain = f.store.one("SELECT id,path FROM files WHERE episode_id='show-e3'")!
  const counting = await countingProbe(f.root)
  const token = await videoToken(f)
  const state = () => tables(f.store, RANGE_TABLES)
  const before = state()

  // Each hold refuses inspection and review before any probe or write.
  for (const scope of [
    [{ kind: 'file', id: future }],
    [{ kind: 'library', id: 'shows' }],
    [{ kind: 'file', id: 'maintenance-alias', libraryId: 'elsewhere', ...key }],
  ] as MediaClaimResource[][]) {
    const held = peer.hold(scope)
    await withPath(counting.bin, async () => {
      const inspected = await f.request('GET', `manage/combined-episodes/candidates/${token}`)
      assert.equal(inspected.status, 409, JSON.stringify(inspected.data))
      assert.equal((inspected.data as { error: string }).error, HELD)
      const reviewed = await f.request(
        'POST',
        'manage/combined-episodes/previews',
        twoRanges(token),
      )
      assert.equal(reviewed.status, 409, JSON.stringify(reviewed.data))
    })
    assert.equal(await counting.starts(), 0, 'no probe started under a maintenance hold')
    assert.deepEqual(state(), before)
    held.release()
  }

  // A disjoint hold (another catalogued file of the same library) allows
  // inspection; while the probe runs the candidate and its alias are protected.
  peer.hold([
    { kind: 'file', id: plain.id, libraryId: 'shows', ...(await physicalKey(plain.path)) },
  ])
  const slow = await countingProbe(f.root, 1)
  const inspecting = withPath(slow.bin, () =>
    f.request('GET', `manage/combined-episodes/candidates/${token}`),
  )
  await until(async () => (await slow.starts()) >= 1, 'the first probe')
  assert.equal(peer.refused(owned), true)
  assert.equal(
    peer.refused([{ kind: 'file', id: 'maintenance-alias', libraryId: 'elsewhere', ...key }]),
    true,
  )
  assert.throws(() => peer.hold([{ kind: 'library', id: 'shows' }]), conflict)
  const inspected = await inspecting
  assert.equal(inspected.status, 200, JSON.stringify(inspected.data))
  assert.equal(peer.refused(owned), false, 'released after every probe closed')
  assert.equal(peer.owners(), 0)
  peer.releaseAll()

  // Ownership expires or disappears during a delayed probe: no later probe
  // starts and no review is written.
  for (const lose of [
    "UPDATE media_claims SET lease_until=0 WHERE kind='conversion'",
    "DELETE FROM media_claims WHERE kind='conversion'",
  ]) {
    const delayed = await countingProbe(f.root, 1)
    const staging = state()
    const reviewing = withPath(delayed.bin, () =>
      f.request('POST', 'manage/combined-episodes/previews', twoRanges(token)),
    )
    await until(async () => (await delayed.starts()) >= 1, 'a boundary probe')
    peer.peer.run(lose)
    const refused = await reviewing
    assert.equal(refused.status, 409, JSON.stringify(refused.data))
    assert.equal((refused.data as { error: string }).error, LOST)
    assert.equal(await delayed.starts(), 1, 'no further probe after ownership was lost')
    assert.deepEqual(state(), staging)
    assert.equal(peer.owners(), 0)
  }

  const preview = await f.json<{ id: string; digest: string }>(
    'POST',
    'manage/combined-episodes/previews',
    twoRanges(token),
    201,
  )
  const reviewed = state()
  const confirm = () =>
    f.request(
      'POST',
      `manage/combined-episodes/previews/${preview.id}/confirm`,
      confirmBody(preview),
    )
  for (const scope of [
    [{ kind: 'library', id: 'shows' }],
    [{ kind: 'file', id: 'maintenance-alias', libraryId: 'elsewhere', ...key }],
  ] as MediaClaimResource[][]) {
    const held = peer.hold(scope)
    const refused = await confirm()
    assert.equal(refused.status, 409, JSON.stringify(refused.data))
    assert.deepEqual(state(), reviewed, 'no file, registration, range, caption or receipt')
    held.release()
  }
  const racer = await commitRacer(t, f.store, f.database, f.root, { expire: true })
  const lost = await confirm()
  await racer.done()
  assert.equal(racer.result.expired, 1)
  assert.ok(racer.result.waitedMs >= 200, `waited ${racer.result.waitedMs} ms for the lock`)
  assert.equal(lost.status, 409, JSON.stringify(lost.data))
  assert.equal((lost.data as { error: string }).error, LOST)
  assert.deepEqual(state(), reviewed)
  const control = await commitRacer(t, f.store, f.database, f.root, { expire: false })
  const confirmed = await confirm()
  await control.done()
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data))
  const receipt = confirmed.data as { fileId: string; setId: string; replayed: boolean }
  assert.equal(receipt.fileId, future, 'the claimed future id is the one registered')
  assert.equal(f.count('episode_file_segments'), 2)
  const committed = state()

  const held = peer.hold(owned)
  const replay = await confirm()
  assert.equal(replay.status, 200, JSON.stringify(replay.data))
  assert.deepEqual(
    [(replay.data as typeof receipt).replayed, (replay.data as typeof receipt).setId],
    [true, receipt.setId],
  )
  assert.deepEqual(state(), committed)
  held.release()
  assert.equal(peer.owners(), 0)
  assert.equal(await sha256(f.source.path), f.hashes.source)
  assert.deepEqual(await stamp(f.source.path), observed)
})

test('a terminated probe keeps the candidate protected until its inherited output closes; a closed owner stays protective', async (t) => {
  const f = await combinedFixture(t)
  const peer = peerOf(t, f.database)
  const key = await physicalKey(f.source.path)
  const owned: MediaClaimResource[] = [
    { kind: 'file', id: registrationFileId(f.source.path), libraryId: 'shows', ...key },
  ]
  const token = await videoToken(f)
  const staging = tables(f.store, ['combined_episode_staging'])

  // Ownership lost while the probe runs: the renewal fails and requests
  // termination (timers advanced, real child processes), but the claim stays
  // until the child's inherited output actually closes.
  const lingering = await lingeringProbe(f.root, 1500)
  t.mock.timers.enable({ apis: ['setInterval'] })
  const inspecting = withPath(lingering.bin, () =>
    f.request('GET', `manage/combined-episodes/candidates/${token}`),
  )
  await lingering.started()
  peer.peer.run("UPDATE media_claims SET lease_until=0 WHERE kind='conversion'")
  t.mock.timers.tick(10000)
  t.mock.timers.reset()
  await sleep(150)
  assert.equal(lingering.closedAt(), null, 'the inherited output is still open')
  assert.equal(peer.refused(owned), true, 'a kill request is not closure')
  assert.throws(() => peer.hold(owned), conflict)
  const refused = await inspecting
  const settled = Date.now()
  assert.equal(refused.status, 409, JSON.stringify(refused.data))
  assert.equal((refused.data as { error: string }).error, LOST)
  assert.ok(lingering.closedAt() !== null && settled >= lingering.closedAt()!)
  assert.equal(peer.refused(owned), false, 'released only after actual closure')
  assert.deepEqual(tables(f.store, ['combined_episode_staging']), staging)

  // A server stop closes the owner database while its probe lingers: the
  // probe is still awaited, and the unreleased row stays protective.
  const second = await lingeringProbe(f.root, 1200, 'stopped')
  const owner = new Store(f.database, f.store.options)
  const stopped = withPath(second.bin, () =>
    combinedCandidate(owner, () => active(owner, f.device), token).then(
      () => null,
      (error: unknown) => error,
    ),
  )
  await second.started()
  owner.close()
  await sleep(150)
  assert.equal(second.closedAt(), null)
  assert.equal(peer.refused(owned), true)
  const error = await stopped
  assert.ok(conflict(error), String(error))
  assert.ok(second.closedAt() !== null && Date.now() >= second.closedAt()!)
  assert.equal(peer.owners(), 1, 'a closed database never turns ownership into absence')
  assert.equal(peer.refused(owned), true)
  assert.deepEqual(tables(f.store, ['combined_episode_staging']), staging)
  assert.equal(await sha256(f.source.path), f.hashes.source)
})

test('a refusal raised while parsing probe output stops the probe and settles only after its output closes', async (t) => {
  const f = await combinedFixture(t)
  const peer = peerOf(t, f.database)
  const owned: MediaClaimResource[] = [
    {
      kind: 'file',
      id: registrationFileId(f.source.path),
      libraryId: 'shows',
      ...(await physicalKey(f.source.path)),
    },
  ]
  const token = await videoToken(f)
  const staging = tables(f.store, ['combined_episode_staging'])
  const refusing = await refusingProbe(f.root, 800)
  const inspecting = withPath(refusing.bin, () =>
    f.request('GET', `manage/combined-episodes/candidates/${token}`),
  )
  await until(() => peer.owners() === 1, 'the inspection claim')
  const refused = await inspecting
  const settled = Date.now()
  assert.equal(refused.status, 409, JSON.stringify(refused.data))
  assert.match(
    (refused.data as { error: string }).error,
    /^Some video frames have no presentation time\./,
  )
  assert.ok(refusing.closedAt() !== null && settled >= refusing.closedAt()!)
  assert.equal(peer.refused(owned), false)
  assert.equal(peer.owners(), 0)
  assert.deepEqual(tables(f.store, ['combined_episode_staging']), staging)
  assert.equal(await sha256(f.source.path), f.hashes.source)
})

test('conversion holds the catalogued record by native id, parent and inode through inspection, review and commit', async (t) => {
  const f = await conversionFixture(t)
  const peer = peerOf(t, f.database)
  const key = await physicalKey(f.source.path)
  const observed = await physical(f.source.path)
  const owned: MediaClaimResource[] = [{ kind: 'file', id: f.fileId, libraryId: 'shows', ...key }]
  const alias: MediaClaimResource[] = [
    { kind: 'file', id: 'maintenance-alias', libraryId: 'elsewhere', ...key },
  ]
  const plain = f.store.one("SELECT id,path FROM files WHERE episode_id='show-e3'")!
  const counting = await countingProbe(f.root)
  const token = await conversionToken(f)
  const body = {
    candidateId: token,
    titleId: 'show',
    ranges: fourRanges(),
    evidence: 'Checked each cut in an external player.',
  }
  const state = () => ({ ...tables(f.store, RANGE_TABLES), protected: snapshot(f.store) })
  const before = state()

  for (const scope of [
    [{ kind: 'file', id: f.fileId }],
    [{ kind: 'library', id: 'shows' }],
    alias,
  ] as MediaClaimResource[][]) {
    const held = peer.hold(scope)
    await withPath(counting.bin, async () => {
      const inspected = await f.request('GET', `${BASE}/${token}`)
      assert.equal(inspected.status, 409, JSON.stringify(inspected.data))
      assert.equal((inspected.data as { error: string }).error, HELD)
      const reviewed = await f.request('POST', BASE, body)
      assert.equal(reviewed.status, 409, JSON.stringify(reviewed.data))
    })
    assert.equal(await counting.starts(), 0, 'no probe started under a maintenance hold')
    assert.deepEqual(state(), before)
    held.release()
  }

  peer.hold([
    { kind: 'file', id: plain.id, libraryId: 'shows', ...(await physicalKey(plain.path)) },
  ])
  const slow = await countingProbe(f.root, 1)
  const inspecting = withPath(slow.bin, () => f.request('GET', `${BASE}/${token}`))
  await until(async () => (await slow.starts()) >= 1, 'the first probe')
  assert.equal(peer.refused(owned), true)
  assert.equal(peer.refused(alias), true)
  const inspected = await inspecting
  assert.equal(inspected.status, 200, JSON.stringify(inspected.data))
  assert.equal(peer.refused(owned), false)
  peer.releaseAll()

  // Removed during a delayed boundary probe: nothing further runs or is written.
  const delayed = await countingProbe(f.root, 1)
  const unreviewed = state()
  const reviewing = withPath(delayed.bin, () => f.request('POST', BASE, body))
  await until(async () => (await delayed.starts()) >= 1, 'a boundary probe')
  peer.peer.run("DELETE FROM media_claims WHERE kind='conversion'")
  const removed = await reviewing
  assert.equal(removed.status, 409, JSON.stringify(removed.data))
  assert.equal((removed.data as { error: string }).error, LOST)
  assert.equal(await delayed.starts(), 1)
  assert.deepEqual(state(), unreviewed)

  const preview = await f.json<{ id: string; digest: string }>('POST', BASE, body, 201)
  const reviewed = state()
  const confirm = () => f.request('POST', `${BASE}/${preview.id}/confirm`, confirmBody(preview))
  for (const scope of [
    owned,
    [{ kind: 'library', id: 'shows' }],
    alias,
  ] as MediaClaimResource[][]) {
    const held = peer.hold(scope)
    const refused = await confirm()
    assert.equal(refused.status, 409, JSON.stringify(refused.data))
    assert.deepEqual(state(), reviewed, 'binding, registration, ranges and provenance unchanged')
    held.release()
  }
  const racer = await commitRacer(t, f.store, f.database, f.root, { expire: true })
  const lost = await confirm()
  await racer.done()
  assert.equal(racer.result.expired, 1)
  assert.ok(racer.result.waitedMs >= 200, `waited ${racer.result.waitedMs} ms for the lock`)
  assert.equal(lost.status, 409, JSON.stringify(lost.data))
  assert.equal((lost.data as { error: string }).error, LOST)
  assert.deepEqual(state(), reviewed)
  const control = await commitRacer(t, f.store, f.database, f.root, { expire: false })
  const confirmed = await confirm()
  await control.done()
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data))
  const receipt = confirmed.data as { setId: string; fileId: string; replayed: boolean }
  assert.equal(receipt.fileId, f.fileId)
  assert.equal(f.count('combined_episode_conversions'), 1)
  const committed = state()

  const held = peer.hold(owned)
  const replay = await confirm()
  assert.equal(replay.status, 200, JSON.stringify(replay.data))
  assert.deepEqual(
    [(replay.data as typeof receipt).replayed, (replay.data as typeof receipt).setId],
    [true, receipt.setId],
  )
  assert.deepEqual(state(), committed)
  held.release()
  assert.equal(peer.owners(), 0)
  assert.equal(await sha256(f.source.path), f.hashes.source)
  assert.deepEqual(await physical(f.source.path), observed)
})
