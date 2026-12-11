import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rename, readFile, mkdir, symlink, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/server/store.ts'
import { updateAcquisitionPolicy } from '../src/server/acquisition-policy.ts'
import { setMediaVersionLabel, saveVersionProgress } from '../src/server/media-versions.ts'
import { keepMedia, filePermanentlyKept } from '../src/server/media-keep.ts'
import { acquireMediaClaim } from '../src/server/media-claims.ts'
import { catalogueIdentity } from '../src/server/catalogue-identities.ts'
import {
  ACQUISITION_UPGRADE_RESTORE_SQL,
  confirmUpgrade,
  editionClaims,
  labelOutsideIdentity,
  reviewUpgrade,
} from '../src/server/acquisition-upgrades.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import { saveIdentity } from '../src/server/torrent-identity.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  attempt,
  policyRow,
  qualityIntent,
  reviewAndConfirm,
  sha256,
  upgradeFixture,
  upgradeJob,
  work,
} from './helpers/acquisition-upgrades.ts'

const OLD = { size: '1280x720', color: 'red', frequency: 440 }
const HD = { size: '1920x1080', color: 'blue', frequency: 880 }
const edition = (extra = {}) =>
  qualityIntent(1080, {
    goal: 'edition',
    targetEdition: 'extended',
    acceptProviderEdition: true,
    ...extra,
  })
type F = Awaited<ReturnType<typeof upgradeFixture>>
/** Dispatch once, let the downloader finish with `media`, then validate/promote. */
async function complete(f: F, media: Parameters<F['finish']>[1]) {
  f.enableAutomation()
  await work(f.store, 3)
  assert.equal(f.state.adds.length, 1, `one add (${JSON.stringify(attempt(f.store))})`)
  const target = await f.finish(f.state.torrents.at(-1)!, media)
  await work(f.store, 3)
  return target
}

test('edition claims are bounded outside identity text and must be unambiguous', () => {
  const title = { name: 'The Extended Stay', year: 2026 }
  const label = (name: string) => labelOutsideIdentity(title, '', name)!
  assert.deepEqual(editionClaims(label('The Extended Stay 2026 1080p')), {
    claims: [],
    unknown: false,
  })
  assert.deepEqual(editionClaims(label('The.Extended.Stay.2026.1080p.Extended.Cut')).claims, [
    'extended',
  ])
  assert.deepEqual(
    editionClaims(label("The Extended Stay 2026 Director's Cut Extended")).claims.sort(),
    ['directors-cut', 'extended'],
  )
  assert.equal(editionClaims(label('The Extended Stay 2026 IMAX 1080p')).unknown, true)
  assert.equal(labelOutsideIdentity(title, '', 'Another Film 2026 Extended'), null)
  // Episode names are identity text too.
  assert.deepEqual(
    editionClaims(
      labelOutsideIdentity(
        { name: 'Show', year: 2020 },
        '',
        'Show S01E02 The Extended Meeting 1080p',
        'The Extended Meeting',
      )!,
    ).claims,
    [],
  )
})

test('edition transition dispatches only an unambiguous provider assertion and never copies or invents labels', async (t) => {
  const f = await upgradeFixture(t)
  const old = await f.film('stay', 'The Extended Stay', 2026, { ...HD, color: 'red' })
  setMediaVersionLabel(f.store, f.owner(), 'stay', old.fileId, {
    label: 'Cinema cut',
    edition: 'theatrical',
    expectedRevision: 0,
  })
  // Review refusals are explicit and write nothing.
  const refused = async (intent: Record<string, unknown>, pattern: RegExp) => {
    const r = await f.call('manage/acquisition-upgrades/reviews', 'POST', {
      titleId: 'stay',
      episodeId: null,
      intent,
    })
    assert.equal(r.status, 409, r.text)
    assert.match(r.json.error, pattern)
  }
  await refused(edition({ acceptProviderEdition: false }), /provider edition assertions/)
  await refused(edition({ targetEdition: 'theatrical' }), /already reviewed as Theatrical/)
  await refused(qualityIntent(1080), /already 1080p/)
  await refused(qualityIntent(2160), /reviewed as Theatrical/)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM acquisition_upgrade_reviews')!.n, 0)
  f.offer('The Extended Stay 2026 English 1080p')
  f.offer('The Extended Stay 2026 English 1080p Theatrical Extended')
  f.offer('The Extended Stay 2026 English 1080p Extended IMAX')
  f.offer(
    'The Extended Stay 2026 English 1080p Extended',
    'v1',
    'The.Extended.Stay.2026.1080p.Extended.mp4',
  )
  const { review } = await reviewAndConfirm(f, 'stay', edition())
  assert.match(review.conditions.join(' '), /provider’s declared edition/)
  assert.match(review.effects.labels, /keeps its reviewed label “Cinema cut”/)
  await complete(f, { ...HD, frequency: 660 })
  assert.equal(f.state.adds.length, 1)
  assert.equal(attempt(f.store)!.release, 'The Extended Stay 2026 English 1080p Extended')
  const promotion = f.store.one('SELECT * FROM media_default_promotions')!
  assert.equal(promotion.provider_edition, 'extended')
  // The old reviewed label is untouched and nothing labels the new bytes.
  assert.deepEqual(
    {
      ...f.store.one(
        'SELECT label,edition,revision FROM media_version_labels WHERE file_id=?',
        old.fileId,
      )!,
    },
    { label: 'Cinema cut', edition: 'theatrical', revision: 1 },
  )
  assert.equal(
    f.store.one('SELECT 1 FROM media_version_labels WHERE file_id=?', promotion.to_file_id),
    undefined,
  )
  const versions = (await f.call('media-versions/stay')).json
  assert.equal(versions.defaultFileId, promotion.to_file_id)
  assert.equal(
    versions.versions.find((v: { fileId: string }) => v.fileId === promotion.to_file_id).edition,
    null,
  )
  const status = (await f.call('manage/acquisition-upgrades/titles/stay')).json
  assert.equal(status.items[0].promotions[0].providerEdition, 'extended')
  assert.equal(status.items[0].policy.state, 'satisfied')
})

test('the actual bytes decide: a misleading label, HDR bytes or fewer channels refuse promotion and keep everything', async (t) => {
  const f = await upgradeFixture(t)
  const cases = [
    {
      id: 'low',
      intent: qualityIntent(1080),
      bytes: OLD,
      error: /actual video is 720p, below the release’s 1080p/,
    },
    {
      id: 'hdr',
      intent: qualityIntent(1080),
      bytes: { ...HD, hdr: true },
      error: /actual video is HDR/,
    },
    {
      id: 'stereo',
      intent: qualityIntent(1080, { minAudioChannels: 6 }),
      bytes: HD,
      error: /audio is Stereo/,
    },
  ]
  for (const c of cases) {
    await f.film(c.id, `Fixture ${c.id}`, 2026, OLD)
    f.state.releases = []
    f.offer(`Fixture ${c.id} 2026 English 1080p`)
    await reviewAndConfirm(f, c.id, c.intent)
    f.enableAutomation()
    await work(f.store, 3)
    const entry = f.state.torrents.at(-1)!
    const target = await f.finish(entry, c.bytes)
    const bytes = await sha256(target)
    await work(f.store, 3)
    const a = f.store.one('SELECT * FROM acquisition_upgrade_attempts WHERE title_id=?', c.id)!
    assert.equal(a.state, 'refused', `${c.id}: ${a.message}`)
    assert.match(a.message, c.error)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM files WHERE title_id=?', c.id)!.n, 1)
    assert.equal(
      f.store.one('SELECT COUNT(*) n FROM media_default_promotions WHERE title_id=?', c.id)!.n,
      0,
    )
    assert.equal(
      f.store.one('SELECT state FROM acquisition_upgrade_policies WHERE title_id=?', c.id)!.state,
      'active',
    )
    // The payload stays in the downloader and on disk.
    assert.equal(await sha256(target), bytes)
    assert.ok(f.state.torrents.includes(entry))
    assert.equal((await f.call(`media-versions/${c.id}`)).json.defaultFileId, `${c.id}-old`)
  }
  // One add per case; a refusal never searches or dispatches again.
  await work(f.store, 4)
  assert.equal(f.state.adds.length, cases.length)
})

test('stale label, actor, configuration and policy pause new work; returning rights never resume it', async (t) => {
  const f = await upgradeFixture(t)
  const old = await f.film('film', 'Stale Fixture', 2026, OLD)
  f.offer('Stale Fixture 2026 English 1080p')
  f.enableAutomation()
  const expectPaused = async (pattern: RegExp) => {
    await work(f.store, 2)
    const p = policyRow(f.store)!
    assert.equal(p.state, 'paused', p.message)
    assert.match(p.message, pattern)
    assert.equal(f.state.searches.length, 0)
    assert.equal(f.state.adds.length, 0)
  }
  await reviewAndConfirm(f, 'film')
  setMediaVersionLabel(f.store, f.owner(), 'film', old.fileId, {
    label: 'Seen',
    edition: null,
    expectedRevision: 0,
  })
  await expectPaused(/reviewed label changed/)
  await reviewAndConfirm(f, 'film')
  f.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', f.account)
  await expectPaused(/no longer has acquisition rights/)
  f.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', f.account)
  await work(f.store, 2)
  assert.equal(policyRow(f.store)!.state, 'paused', 'regained rights do not resume')
  assert.equal(f.state.searches.length, 0)
  await reviewAndConfirm(f, 'film')
  f.store.options.downloadClientPath = '/elsewhere'
  await expectPaused(/downloader, download folders or indexer configuration changed/)
  f.store.options.downloadClientPath = '/downloads'
  f.store.options.ptPtIndexerName = 'RegionalDub'
  await reviewAndConfirm(f, 'film')
  f.store.options.ptPtIndexerName = 'Other'
  await expectPaused(/downloader, download folders or indexer configuration changed/)
  await reviewAndConfirm(f, 'film')
  updateAcquisitionPolicy(f.store, f.store.one("SELECT * FROM titles WHERE id='film'")!, {
    audioMode: 'auto',
    originalLanguage: 'en',
    minHeight: 480,
    maxHeight: null,
    note: '',
  })
  await expectPaused(/acquisition, language or source-numbering policy changed/)
  // A review whose source changes before confirmation refuses with no policy change.
  const { revision } = policyRow(f.store)!
  const r = await f.call('manage/acquisition-upgrades/reviews', 'POST', {
    titleId: 'film',
    episodeId: null,
    intent: qualityIntent(),
  })
  setMediaVersionLabel(f.store, f.owner(), 'film', old.fileId, {
    label: 'Seen again',
    edition: null,
    expectedRevision: 1,
  })
  const late = await f.call(`manage/acquisition-upgrades/reviews/${r.json.id}/confirm`, 'POST', {
    digest: r.json.digest,
    acknowledge: true,
  })
  assert.equal(late.status, 409)
  assert.match(late.json.error, /label changed/)
  assert.equal(policyRow(f.store)!.revision, revision)
  assert.equal(policyRow(f.store)!.state, 'paused')
})

test('a PT-PT upgrade is dispatched only from the configured indexer', async (t) => {
  const f = await upgradeFixture(t)
  await f.film('film', 'Regional Fixture', 2026, OLD)
  updateAcquisitionPolicy(f.store, f.store.one("SELECT * FROM titles WHERE id='film'")!, {
    audioMode: 'pt-PT',
    originalLanguage: 'en',
    minHeight: 0,
    maxHeight: null,
    note: '',
  })
  f.offer('Regional Fixture 2026 PT-PT 1080p')
  f.enableAutomation()
  f.store.options.ptPtIndexerId = 7
  f.store.options.ptPtIndexerName = 'RegionalDub'
  await reviewAndConfirm(f, 'film')
  await work(f.store, 2)
  assert.equal(f.state.searches[0].get('indexerIds'), '7')
  assert.equal(f.state.adds.length, 0)
  assert.match(attempt(f.store)!.message, /configured PT-PT Prowlarr indexer is required/)
  f.store.options.ptPtIndexerName = 'Other'
  await reviewAndConfirm(f, 'film')
  await work(f.store, 2)
  assert.equal(f.state.adds.length, 1)
})

test('a PT-PT upgrade checks the indexer again before dispatch', async (t) => {
  const f = await upgradeFixture(t)
  await f.film('film', 'Regional Fixture', 2026, OLD)
  updateAcquisitionPolicy(f.store, f.store.one("SELECT * FROM titles WHERE id='film'")!, {
    audioMode: 'pt-PT',
    originalLanguage: 'en',
    minHeight: 0,
    maxHeight: null,
    note: '',
  })
  f.offer('Regional Fixture 2026 PT-PT 1080p')
  f.enableAutomation()
  f.store.options.ptPtIndexerId = 7
  f.store.options.ptPtIndexerName = 'RegionalDub'
  f.state.indexers[0].definitionName = 'RegionalDub'
  let lookups = 0
  f.state.beforeIndexerReply = () => {
    lookups++
    if (lookups === 2) f.state.indexers[0].definitionName = 'Other'
  }
  await reviewAndConfirm(f, 'film')
  await work(f.store, 1)
  assert.equal(lookups, 2, 'one lookup for the search and one before dispatch')
  assert.equal(
    upgradeJob(f.store)!.message,
    'The chosen release no longer qualifies: The configured PT-PT Prowlarr indexer is required.',
  )
  assert.equal(f.state.adds.length, 0)
  f.state.indexers[0].definitionName = 'RegionalDub'
  await work(f.store, 1)
  assert.equal(lookups, 4)
  assert.equal(f.state.adds.length, 1)
})

test('confirmation is exact, expiring, profile-bound and replayed once; the route is strict and private', async (t) => {
  const f = await upgradeFixture(t)
  await f.film('film', 'Exact Fixture', 2026, OLD)
  const r = (
    await f.call('manage/acquisition-upgrades/reviews', 'POST', {
      titleId: 'film',
      episodeId: null,
      intent: qualityIntent(),
    })
  ).json
  const confirmAt = (body: unknown) =>
    f.call(`manage/acquisition-upgrades/reviews/${r.id}/confirm`, 'POST', body)
  assert.equal((await confirmAt({ digest: '0'.repeat(64), acknowledge: true })).status, 409)
  assert.equal((await confirmAt({ digest: r.digest, acknowledge: true, extra: 1 })).status, 400)
  assert.throws(
    () =>
      confirmUpgrade(
        f.store,
        f.owner,
        r.id,
        { digest: r.digest, acknowledge: true },
        Date.now() + 11 * 60000,
      ),
    /expired/,
  )
  const viewer = f.viewer('Viewer')
  f.store.run('UPDATE profiles SET is_manager=0 WHERE id=?', viewer.id)
  f.store.run('UPDATE devices SET active_profile_id=? WHERE token=?', viewer.id, f.device)
  assert.equal(
    (await f.call('manage/acquisition-upgrades/titles/film', 'GET', undefined, viewer.id)).status,
    403,
  )
  assert.equal(
    (
      await f.call(
        `manage/acquisition-upgrades/reviews/${r.id}/confirm`,
        'POST',
        { digest: r.digest, acknowledge: true },
        viewer.id,
      )
    ).status,
    403,
  )
  f.store.run('UPDATE devices SET active_profile_id=? WHERE token=?', f.ownerId, f.device)
  // The captured profile header must match.
  assert.equal(
    (await f.call('manage/acquisition-upgrades/titles/film', 'GET', undefined, viewer.id)).status,
    409,
  )
  const first = await confirmAt({ digest: r.digest, acknowledge: true })
  assert.equal(first.status, 200)
  const again = await confirmAt({ digest: r.digest, acknowledge: true })
  assert.equal(again.json.replayed, true)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM acquisition_upgrade_events')!.n, 1)
  // Strict query and body handling.
  assert.equal((await f.call('manage/acquisition-upgrades/titles/film?debug=1')).status, 400)
  assert.equal(
    (await f.call(`manage/acquisition-upgrades/titles/film?cursor=${'a'.repeat(600)}`)).status,
    400,
  )
  assert.equal((await f.call('manage/acquisition-upgrades/titles/film?cursor=abc')).status, 400)
  assert.equal((await f.call('manage/acquisition-upgrades/nothing')).status, 404)
  const raw = await handleRequest(
    f.store,
    new Request('http://lantern.local/api/manage/acquisition-upgrades/reviews', {
      method: 'POST',
      headers: {
        Cookie: `lantern_device=${f.raw}`,
        Origin: 'http://lantern.local',
        'X-Lantern-Request': '1',
        'Content-Type': 'application/json',
      },
      body: Buffer.from([0x7b, 0xff, 0x7d]),
    }),
  )
  assert.equal(raw.status, 400)
  assert.match((await raw.json()).error, /UTF-8/)
  // Demo profiles stay disconnected, even in fixtures that allow demo acquisition.
  await assert.rejects(
    reviewUpgrade(f.store, () => ({ ...f.owner(), accountId: 'demo-household' }), {
      titleId: 'film',
      episodeId: null,
      intent: qualityIntent(),
    }),
    /Demo profiles/,
  )
  // Cancelling (Keep current) forgets a pending review only.
  const pending = (
    await f.call('manage/acquisition-upgrades/reviews', 'POST', {
      titleId: 'film',
      episodeId: null,
      intent: qualityIntent(2160),
    })
  ).json
  assert.deepEqual(
    (await f.call(`manage/acquisition-upgrades/reviews/${pending.id}/cancel`, 'POST', {})).json,
    { cancelled: true },
  )
  assert.equal(
    (
      await f.call(`manage/acquisition-upgrades/reviews/${pending.id}/confirm`, 'POST', {
        digest: pending.digest,
        acknowledge: true,
      })
    ).status,
    404,
  )
  assert.equal(policyRow(f.store)!.revision, 1)
  assert.equal(f.state.calls.length, 0)
})

test('a lost add reply is reconciled by full hash at the bound backend and never resubmitted', async (t) => {
  const f = await upgradeFixture(t)
  await f.film('film', 'Lost Fixture', 2026, OLD)
  f.offer('Lost Fixture 2026 English 1080p', 'hybrid')
  await reviewAndConfirm(f, 'film')
  f.state.dropAdd = true
  f.enableAutomation()
  await work(f.store, 1)
  const job = f.store.one('SELECT * FROM download_jobs')!
  assert.equal(job.state, 'unknown')
  assert.equal(attempt(f.store)!.state, 'tracking')
  f.state.dropAdd = false
  await work(f.store, 2)
  assert.equal(f.state.adds.length, 1)
  assert.equal(f.store.one('SELECT state FROM download_jobs')!.state, 'downloading')
  await f.finish(f.state.torrents[0], HD)
  await work(f.store, 3)
  assert.equal(f.state.adds.length, 1)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_default_promotions')!.n, 1)
})

test('an add whose reply is lost before registration stays unknown with exact recovery and no second add', async (t) => {
  const f = await upgradeFixture(t)
  await f.film('film', 'Absent Fixture', 2026, OLD)
  f.offer('Absent Fixture 2026 English 1080p')
  await reviewAndConfirm(f, 'film')
  f.state.dropBeforeRegister = true
  f.enableAutomation()
  await work(f.store, 4)
  assert.equal(f.state.adds.length, 1)
  f.state.dropBeforeRegister = false
  await work(f.store, 4)
  const a = attempt(f.store)!
  assert.equal(f.state.adds.length, 1, 'never resubmitted')
  assert.equal(f.store.one('SELECT state FROM download_jobs')!.state, 'unknown')
  const recovered = await f.call(
    `manage/acquisition-upgrades/attempts/${a.id}/reconcile`,
    'POST',
    {},
  )
  assert.equal(recovered.status, 200, recovered.text)
  assert.equal(recovered.json.job.state, 'unknown')
  assert.match(recovered.json.job.message, /dispatch outcome remains unknown/)
  assert.equal(f.state.adds.length, 1)
  // A new review keeps tracking that exact download instead of submitting another.
  const { review } = await reviewAndConfirm(f, 'film')
  assert.equal(review.continuesDownload.state, 'unknown')
  await work(f.store, 3)
  assert.equal(f.state.adds.length, 1)
  assert.equal(attempt(f.store)!.job_id, a.job_id)
})

test('a backend that ignores the reviewed destination cannot import or promote', async (t) => {
  const f = await upgradeFixture(t)
  await f.film('film', 'Ignored Fixture', 2026, OLD)
  f.offer('Ignored Fixture 2026 English 1080p')
  await reviewAndConfirm(f, 'film')
  f.state.ignoreSavePath = true
  f.enableAutomation()
  await work(f.store, 3)
  const a = attempt(f.store)!
  assert.equal(a.state, 'refused', a.message)
  assert.match(a.message, /did not keep this upgrade in its reviewed destination/)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM files')!.n, 1)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_default_promotions')!.n, 0)
})

test('existing payloads are never adopted, overwritten or re-dispatched into an unsafe destination', async (t) => {
  const f = await upgradeFixture(t)
  const old = await f.film('film', 'Overwrite Fixture', 2026, OLD)
  const built = f.offer('Overwrite Fixture 2026 English 1080p')
  // The current version came from a download of this very torrent.
  f.store.run(
    "INSERT INTO download_jobs (id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,state,selected_by) VALUES ('oldjob','film',?,?,7,'Synthetic','{}','imported',?)",
    built.v1,
    'Overwrite Fixture 2026 1080p',
    f.ownerId,
  )
  saveIdentity(
    f.store,
    'oldjob',
    'film',
    { v1: built.v1, v2: null, complete: true, claims: {} },
    [],
  )
  f.store.run(
    "INSERT INTO download_files (job_id,file_index,file_id,evidence,verified_by) VALUES ('oldjob',0,?,'x',?)",
    old.fileId,
    f.ownerId,
  )
  await reviewAndConfirm(f, 'film')
  f.enableAutomation()
  await work(f.store, 2)
  assert.equal(f.state.adds.length, 0)
  assert.match(attempt(f.store)!.message, /already tracked for this title/i)
  // A release the downloader already holds elsewhere is not adopted either.
  const other = f.offer('Overwrite Fixture 2026 English 2160p', 'hybrid')
  f.state.torrents.push({
    hash: other.v2!.slice(0, 40),
    infohash_v1: other.v1!,
    infohash_v2: other.v2!,
    save_path: '/downloads',
    progress: 1,
    amount_left: 0,
    state: 'uploading',
    built: other,
    fileList: [],
  } as never)
  await work(f.store, 3)
  assert.equal(f.state.adds.length, 0)
  assert.match(attempt(f.store)!.message, /not adopted/)
  // A symlinked upgrade folder is refused before anything is sent.
  f.state.torrents = []
  f.offer('Overwrite Fixture 2026 English 1440p')
  await mkdir(join(f.root, 'elsewhere'))
  await rm(join(f.downloads, 'lantern-upgrades'), { recursive: true, force: true })
  await symlink(join(f.root, 'elsewhere'), join(f.downloads, 'lantern-upgrades'))
  await work(f.store, 2)
  assert.equal(f.state.adds.length, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 1)
  assert.equal(await sha256(old.path), await sha256(old.path))
  assert.equal(f.store.one("SELECT state FROM download_jobs WHERE id='oldjob'")!.state, 'imported')
})

test('open old playback, unfinished and explicit selections stay on the exact old source; others start the upgrade', async (t) => {
  const f = await upgradeFixture(t)
  const old = await f.film('film', 'Playback Fixture', 2026, OLD)
  const oldHash = await sha256(old.path)
  const [cont, done, fresh] = ['Continuing', 'Finished', 'Fresh'].map((n) => f.viewer(n))
  const as = (p: { id: string }) => ({ ...f.owner(), id: p.id, isManager: false })
  saveVersionProgress(f.store, as(cont) as never, 'film', {
    itemId: 'film',
    fileId: old.fileId,
    position: 1.5,
    duration: 2,
    completed: false,
    sessionKey: 'continuing-session-0001',
  })
  saveVersionProgress(f.store, as(done) as never, 'film', {
    itemId: 'film',
    fileId: old.fileId,
    position: 2,
    duration: 2,
    completed: true,
    sessionKey: 'finished-session-00001',
  })
  const owned = await f.call('media-versions/film/playback', 'POST', {
    episodeId: null,
    fileId: old.fileId,
    mode: 'direct',
    cap: null,
  })
  assert.equal(owned.status, 200, owned.text)
  const rows = () =>
    JSON.stringify(
      ['progress', 'viewing_sessions', 'media_version_progress'].map((t) =>
        f.store.all(`SELECT * FROM ${t} ORDER BY rowid`),
      ),
    )
  const before = rows()
  f.offer('Playback Fixture 2026 English 1080p')
  await reviewAndConfirm(f, 'film')
  await complete(f, HD)
  const promotion = f.store.one('SELECT * FROM media_default_promotions')!
  assert.equal(rows(), before, 'no progress or history row was written or rewritten')
  // The session opened before the promotion still serves the old bytes.
  const body = await (
    await handleRequest(
      f.store,
      new Request(`http://lantern.local${owned.json.url}`, {
        headers: { Cookie: `lantern_device=${f.raw}` },
      }),
    )
  ).arrayBuffer()
  const { createHash } = await import('node:crypto')
  assert.equal(createHash('sha256').update(Buffer.from(body)).digest('hex'), oldHash)
  const { mediaVersions } = await import('../src/server/media-versions.ts')
  const list = (p: { id: string }) => mediaVersions(f.store, as(p) as never, 'film', null)
  assert.equal(list(cont).selectedFileId, old.fileId)
  assert.equal(list(cont).versions.find((v) => v.fileId === old.fileId)!.resume.position, 1.5)
  assert.equal(
    list(cont).versions.find((v) => v.fileId === promotion.to_file_id)!.resume.basis,
    'none',
  )
  assert.equal(list(done).selectedFileId, promotion.to_file_id)
  assert.equal(list(fresh).selectedFileId, promotion.to_file_id)
  assert.equal(list(fresh).defaultFileId, promotion.to_file_id)
  // An explicit later choice of the old version is remembered as usual.
  saveVersionProgress(f.store, as(fresh) as never, 'film', {
    itemId: 'film',
    fileId: old.fileId,
    position: 0.5,
    duration: 2,
    completed: true,
    sessionKey: 'fresh-old-session-001',
  })
  assert.equal(list(fresh).selectedFileId, old.fileId)
})

test('a permanent keep stays, a held lifecycle claim blocks promotion before source I/O, and missing media pauses', async (t) => {
  const f = await upgradeFixture(t)
  const old = await f.film('film', 'Held Fixture', 2026, OLD)
  keepMedia(f.store, f.owner, {
    scope: { kind: 'file', id: old.fileId },
    expectedRevision: 0,
    requestId: 'a'.repeat(32),
    note: 'Fixture keep',
  })
  f.offer('Held Fixture 2026 English 1080p')
  await reviewAndConfirm(f, 'film')
  f.enableAutomation()
  await work(f.store, 3)
  await f.finish(f.state.torrents[0], HD)
  const identity = catalogueIdentity(old.path)
  const hold = acquireMediaClaim(f.store, 'lifecycle', [
    { kind: 'file', id: old.fileId, device: identity.device, inode: identity.inode },
  ])
  await work(f.store, 2)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_default_promotions')!.n, 0)
  assert.match(upgradeJob(f.store)!.message, /held by another operation/)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM files')!.n, 1)
  hold.release()
  await work(f.store, 2)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_default_promotions')!.n, 1)
  assert.equal(filePermanentlyKept(f.store, old.fileId), true)
  // Missing old media is a review condition, never evidence for replacement.
  const second = await f.film('other', 'Missing Fixture', 2026, OLD)
  f.offer('Missing Fixture 2026 English 1080p')
  await reviewAndConfirm(f, 'other')
  await rename(second.path, `${second.path}.away`)
  await work(f.store, 2)
  const p = f.store.one("SELECT * FROM acquisition_upgrade_policies WHERE title_id='other'")!
  assert.equal(p.state, 'paused')
  const status = (await f.call('manage/acquisition-upgrades/titles/other')).json
  assert.match(status.items[0].blocked, /review condition/)
  const blocked = await f.call('manage/acquisition-upgrades/reviews', 'POST', {
    titleId: 'other',
    episodeId: null,
    intent: qualityIntent(),
  })
  assert.equal(blocked.status, 409)
  await rename(`${second.path}.away`, second.path)
  assert.equal(f.store.one("SELECT present FROM files WHERE id='other-old'")!.present, 1)
})

test('restore pauses policies and removes unconfirmed reviews while keeping uncertain dispatch evidence and promotions', async (t) => {
  const f = await upgradeFixture(t)
  await f.film('film', 'Restore Fixture', 2026, OLD)
  f.offer('Restore Fixture 2026 English 1080p')
  await reviewAndConfirm(f, 'film')
  f.state.dropBeforeRegister = true
  f.enableAutomation()
  await work(f.store, 1)
  await f.call('manage/acquisition-upgrades/reviews', 'POST', {
    titleId: 'film',
    episodeId: null,
    intent: qualityIntent(2160),
  })
  const keep = (s: Store | DatabaseSync) => {
    const all = (sql: string) =>
      'all' in s && typeof (s as Store).all === 'function' && s instanceof Store
        ? s.all(sql)
        : (s as DatabaseSync).prepare(sql).all()
    return JSON.stringify(
      [
        'download_jobs',
        'acquisition_upgrade_attempts',
        'acquisition_upgrade_destinations',
        'acquisition_torrent_identities',
      ].map((t) => all(`SELECT * FROM ${t} ORDER BY rowid`)),
    )
  }
  const evidence = keep(f.store)
  f.store.db.exec('PRAGMA wal_checkpoint(FULL)')
  const backup = join(f.root, 'backup'),
    restored = join(f.root, 'restored')
  await createBackup({ database: f.database, destination: backup })
  const result = await restoreBackup({ source: backup, destination: restored })
  const db = new DatabaseSync(result.database)
  try {
    assert.equal(
      (
        db.prepare('SELECT state,reason FROM acquisition_upgrade_policies').get() as {
          state: string
        }
      ).state,
      'paused',
    )
    assert.equal(
      (
        db
          .prepare('SELECT COUNT(*) n FROM acquisition_upgrade_reviews WHERE confirmed_at IS NULL')
          .get() as { n: number }
      ).n,
      0,
    )
    assert.equal(
      (
        db
          .prepare("SELECT COUNT(*) n FROM acquisition_upgrade_events WHERE action='restored'")
          .get() as { n: number }
      ).n,
      1,
    )
    assert.equal(keep(db), evidence)
  } finally {
    db.close()
  }
  // The CLI's inline block is exactly the module's reference contract.
  const source = await readFile(new URL('../src/server/operations.ts', import.meta.url), 'utf8')
  for (const sql of ACQUISITION_UPGRADE_RESTORE_SQL)
    assert.ok(source.includes(JSON.stringify(sql).slice(1, -1)) || source.includes(`'${sql}'`), sql)
  assert.ok((await stat(restored)).isDirectory())
})
