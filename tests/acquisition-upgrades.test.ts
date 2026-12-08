import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readdir, readlink, rename, rmdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { BackgroundWorker } from '../src/server/jobs.ts'
import { automaticAcquisition } from '../src/server/automatic-acquisition.ts'
import { requestTitle, titleDto, titleRow } from '../src/server/domain.ts'
import { importDownload } from '../src/server/acquisition.ts'
import { decoded, qualityIntent, sha256, upgradeFixture } from './helpers/acquisition-upgrades.ts'
import { delugeFixture } from './helpers/deluge.ts'

const OLD = { size: '1280x720', color: 'red', frequency: 440 }
const NEW = { size: '1920x1080', color: 'blue', frequency: 880 }
const snapshot = (store: { all: (sql: string) => unknown[] }) =>
  JSON.stringify(
    [
      'files',
      'progress',
      'viewing_sessions',
      'media_version_labels',
      'media_version_progress',
      'download_files',
      'file_episode_sources',
      'interests',
    ].map((table) => store.all(`SELECT * FROM ${table} ORDER BY rowid`)),
  )
async function review(
  f: Awaited<ReturnType<typeof upgradeFixture>>,
  titleId: string,
  intent = qualityIntent(),
) {
  const r = await f.call('manage/acquisition-upgrades/reviews', 'POST', {
    titleId,
    episodeId: null,
    intent,
  })
  assert.equal(r.status, 201, r.text)
  return r.json
}
/** Run the real background worker (lease framework) until it is idle. */
async function work(store: Awaited<ReturnType<typeof upgradeFixture>>['store'], rounds = 6) {
  const worker = new BackgroundWorker(store)
  try {
    for (let i = 0; i < rounds; i++) {
      // Due immediately: the fixture does not wait for delays.
      store.run(
        "UPDATE background_jobs SET next_at=0 WHERE kind='upgrade' AND state IN ('waiting','retry','queued')",
      )
      if (!(await worker.runOnce())) break
    }
  } finally {
    worker.stop()
  }
}

test('reviewed film quality upgrade: one dispatch into its own destination, probed promotion, old source kept', async (t) => {
  const f = await upgradeFixture(t)
  const { store, state } = f
  const old = await f.film('film', 'Upgrade Fixture', 2026, OLD)
  const oldHash = await sha256(old.path)
  // A viewer part-way through the old version via an older (bare) client.
  const viewer = f.viewer('Partner')
  store.run(
    'INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed,activity_order) VALUES (?,?,?,?,?,?,?)',
    viewer.id,
    'film',
    'film',
    1.25,
    2,
    0,
    5,
  )
  // Ordinary request automation still completes before any provider call.
  requestTitle(store, f.owner(), 'film')
  const ordinary = await automaticAcquisition(store, f.owner(), 'film', {})
  assert.equal(ordinary.state, 'completed')
  assert.equal(state.calls.length, 0)

  // Loading status and preparing a review write no policy, job or label.
  const before = snapshot(store)
  const status = await f.call('manage/acquisition-upgrades/titles/film')
  assert.equal(status.status, 200, status.text)
  assert.equal(status.headers.get('cache-control'), 'private, no-store')
  assert.equal(status.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(status.json.items[0].current.resolution, '720p')
  assert.equal(status.json.items[0].policy, null)
  f.offer('Upgrade Fixture 2026 English 1080p WEB-DL', 'hybrid')
  const r = await review(f, 'film')
  assert.equal(r.current.facts.nominalHeight, 720)
  assert.equal(r.current.facts.dynamicRange, 'sdr')
  assert.equal(r.effects.continuingProfiles, 1)
  assert.equal(state.calls.length, 0, 'review makes no provider call')
  assert.equal(snapshot(store), before)
  assert.equal(store.one('SELECT COUNT(*) n FROM acquisition_upgrade_policies')!.n, 0)
  for (const secret of [old.path, 'fixture-upgrade-key', 'fixture-upgrade-password', '127.0.0.1'])
    assert.equal(JSON.stringify([status.json, r]).includes(secret), false)

  // Confirmation requires acknowledgement and makes no provider call.
  assert.equal(
    (
      await f.call(`manage/acquisition-upgrades/reviews/${r.id}/confirm`, 'POST', {
        digest: r.digest,
      })
    ).status,
    400,
  )
  const confirmed = await f.call(`manage/acquisition-upgrades/reviews/${r.id}/confirm`, 'POST', {
    digest: r.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200, confirmed.text)
  assert.equal(confirmed.json.replayed, false)
  assert.equal(confirmed.json.policy.state, 'active')
  const replay = await f.call(`manage/acquisition-upgrades/reviews/${r.id}/confirm`, 'POST', {
    digest: r.digest,
    acknowledge: true,
  })
  assert.equal(replay.json.replayed, true)
  assert.equal(replay.json.policy.id, confirmed.json.policy.id)
  assert.equal(state.calls.length, 0)
  assert.equal(snapshot(store), before)

  // Automation off: the policy does not run and is not enabled by confirmation.
  await work(store)
  assert.equal(state.adds.length, 0)
  assert.equal(state.searches.length, 0)

  f.enableAutomation()
  await work(store, 3)
  assert.equal(state.adds.length, 1, 'exactly one add')
  const destination = store.one('SELECT * FROM acquisition_upgrade_destinations')!
  assert.match(
    String(state.adds[0].savepath),
    /^\/downloads\/lantern-upgrades\/[a-f0-9]{16}-[a-f0-9]{16}$/,
  )
  assert.equal(state.adds[0].savepath, destination.client_path)
  assert.deepEqual(await readdir(destination.local_path), [])
  const entry = state.torrents[0]
  await f.finish(entry, NEW)
  await work(store, 4)
  assert.equal(state.adds.length, 1, 'still one add after tracking and import')

  const promotion = store.one('SELECT * FROM media_default_promotions')!
  assert.equal(promotion.from_file_id, 'film-old')
  const upgraded = store.one('SELECT * FROM files WHERE id=?', promotion.to_file_id)!
  assert.equal(upgraded.resolution, '1080p')
  assert.equal(upgraded.path.startsWith(destination.local_path), true)
  // The old file, bytes, label/provenance rows and the viewer's position are intact.
  assert.equal(await sha256(old.path), oldHash)
  assert.equal(store.one('SELECT present FROM files WHERE id=?', 'film-old')!.present, 1)
  assert.deepEqual(
    {
      ...store.one(
        'SELECT position,completed,activity_order FROM progress WHERE profile_id=?',
        viewer.id,
      )!,
    },
    { position: 1.25, completed: 0, activity_order: 5 },
  )
  assert.equal(store.one('SELECT state FROM acquisition_upgrade_policies')!.state, 'satisfied')

  // New starts get the upgrade; the decoded bytes are the new blue/880 Hz media.
  const versions = await f.call('media-versions/film')
  assert.equal(versions.json.defaultFileId, upgraded.id)
  assert.equal(versions.json.selectedFileId, upgraded.id)
  const playback = await f.call('media-versions/film/playback', 'POST', {
    episodeId: null,
    fileId: versions.json.selectedFileId,
    mode: 'direct',
    cap: null,
  })
  assert.equal(playback.status, 200, playback.text)
  const streamed = await (
    await (
      await import('../src/server/http.ts')
    ).handleRequest(
      store,
      new Request(`http://lantern.local${playback.json.url}`, {
        headers: { Cookie: `lantern_device=${f.raw}` },
      }),
    )
  ).arrayBuffer()
  const copy = join(f.root, 'streamed.mp4')
  await writeFile(copy, Buffer.from(streamed))
  assert.equal(
    createHash('sha256').update(Buffer.from(streamed)).digest('hex'),
    await sha256(upgraded.path),
  )
  const proof = await decoded(copy)
  assert.ok(proof.rgb[2] > 150 && proof.rgb[0] < 80, `blue frame ${proof.rgb}`)
  assert.ok(Math.abs(proof.tone - 880) < 40, `880 Hz tone, got ${proof.tone}`)
  const oldProof = await decoded(old.path)
  assert.ok(oldProof.rgb[0] > 150 && Math.abs(oldProof.tone - 440) < 30)

  // The partner keeps resuming the exact old source; nothing was copied.
  const partner = titleDto(
    store,
    { ...f.owner(), id: viewer.id } as never,
    titleRow(store, f.owner(), 'film'),
  )
  assert.equal(partner.fileId, 'film-old')
  // Version-aware clients (web, Samsung, Android) read the same attribution:
  // the bare pre-upgrade position belongs to the former default only.
  const { mediaVersions } = await import('../src/server/media-versions.ts')
  const partnerVersions = mediaVersions(
    store,
    { ...f.owner(), id: viewer.id } as never,
    'film',
    null,
  )
  assert.equal(partnerVersions.selectedFileId, 'film-old')
  assert.equal(partnerVersions.defaultFileId, upgraded.id)
  const oldVersion = partnerVersions.versions.find((v) => v.fileId === 'film-old')!
  assert.deepEqual([oldVersion.resume.basis, oldVersion.resume.position], ['legacy', 1.25])
  assert.equal(partnerVersions.versions.find((v) => v.fileId === upgraded.id)!.resume.basis, 'none')
  // Older clients cannot save bare progress on the upgraded item.
  const bare = await f.call('progress/film', 'POST', {
    itemId: 'film',
    position: 1,
    duration: 2,
    completed: false,
  })
  assert.equal(bare.status, 409)
  assert.match(bare.json.error, /Update Lantern/)
  // Ordinary import cannot re-import the upgrade payload as an extra version.
  await assert.rejects(
    importDownload(
      store,
      f.owner(),
      promotion.attempt_id
        ? store.one('SELECT job_id FROM acquisition_upgrade_attempts')!.job_id
        : '',
      [{ index: 0, audioEvidence: 'x'.repeat(10) }],
    ),
    /reviewed upgrade/,
  )
  // A satisfied policy never searches or dispatches again.
  await work(store, 3)
  assert.equal(state.adds.length, 1)
  assert.equal(store.one('SELECT COUNT(*) n FROM media_default_promotions')!.n, 1)
})

for (const replacement of ['recreated root', 'symlinked parent'] as const) {
  test(`reviewed upgrade refuses a ${replacement} before the downloader add`, async (t) => {
    const f = await upgradeFixture(t)
    const deluge = await delugeFixture(t)
    const { store } = f
    Object.assign(store.options, {
      downloader: 'deluge',
      delugeUrl: deluge.options.delugeUrl,
      delugeHostId: deluge.options.delugeHostId,
      delugePassword: deluge.options.delugePassword,
    })
    await f.film('film', 'Upgrade Fixture', 2026, OLD)
    f.offer('Upgrade Fixture 2026 English 1080p WEB-DL', 'v1')
    const reviewed = await review(f, 'film')
    const confirmation = await f.call(
      `manage/acquisition-upgrades/reviews/${reviewed.id}/confirm`,
      'POST',
      {
        digest: reviewed.digest,
        acknowledge: true,
      },
    )
    assert.equal(confirmation.status, 200, confirmation.text)
    const directoryDescriptors = async () =>
      Promise.all(
        (await readdir('/proc/self/fd')).map((fd) =>
          readlink(`/proc/self/fd/${fd}`).catch(() => ''),
        ),
      )
    let pinned: boolean[] | undefined
    let destination: string | undefined
    deluge.state.beforeCall = async (method) => {
      if (method !== 'web.connected' || pinned) return
      const plan = store.one('SELECT local_path FROM acquisition_upgrade_destinations')
      if (!plan) return
      destination = String(plan.local_path)
      const descriptors = await directoryDescriptors()
      pinned = [f.downloads, destination].map((path) => descriptors.includes(path))
      const parent = join(f.downloads, 'lantern-upgrades')
      if (replacement === 'symlinked parent') {
        const moved = join(f.root, 'moved-upgrade-parent')
        await rename(parent, moved)
        await symlink(moved, parent, 'dir')
      } else {
        await rmdir(destination)
        await rmdir(parent)
        await rmdir(f.downloads)
        await mkdir(destination, { recursive: true })
      }
    }
    f.enableAutomation()
    await work(store, 3)
    assert.deepEqual(
      pinned,
      [true, true],
      'both directory identities must be held during remote validation',
    )
    assert.equal(deluge.state.addCalls, 0)
    assert.equal(store.one('SELECT state FROM download_jobs')?.state, 'failed')
    assert.match(
      String(store.one('SELECT message FROM download_jobs')?.message),
      /upgrade destination changed/,
    )
    for (const descriptor of await directoryDescriptors()) {
      assert.notEqual(descriptor, f.downloads + ' (deleted)')
      assert.notEqual(descriptor, destination + ' (deleted)')
    }
  })
}
