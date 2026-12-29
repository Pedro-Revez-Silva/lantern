import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, rename, rm, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  requestDetails,
  requestTitle,
  reviewRequest,
  setRequestPolicy,
  withdrawRequest,
} from '../src/server/domain.ts'
import { acquisitionContext, dispatchRelease } from '../src/server/acquisition.ts'
import { reviewUpgrade } from '../src/server/acquisition-upgrades.ts'
import { recordImportHold } from '../src/server/request-import-holds.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import { scanLibrary } from '../src/server/library.ts'
import { ensureLibrarySchema } from '../src/server/library-sources.ts'
import { arrAcquisition } from '../src/server/arr-submissions.ts'
import { Store } from '../src/server/store.ts'
import { acquisitionPolicy, updateAcquisitionPolicy } from '../src/server/acquisition-policy.ts'
import { arrRequestStage, arrSignature } from '../src/server/arr-fence.ts'
import { catalogueIdentity } from '../src/server/catalogue-identities.ts'
import { arrFixture, gatedProbe, profile, RADARR_KEY, TMDB } from './helpers/arr-fixture.ts'

const POST_MOVIE = 'POST /api/v3/movie'

test('route review shows exact semantics, confirm enables only the reviewed digest and stays admin-only', async (t) => {
  const f = await arrFixture(t)
  const sofia = await f.call('manage/arr', 'GET', undefined, 'sofia')
  assert.equal(sofia.status, 403)
  const status = await f.call('manage/arr')
  assert.equal(status.status, 200)
  assert.equal(status.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(status.body.routes, [])
  const review = await f.call('manage/arr/routes/review', 'POST', { translation: f.translation() })
  assert.equal(review.status, 200)
  assert.equal(review.body.review.qualityProfileName, 'Original required')
  assert.equal(review.body.review.upgradeAllowed, false)
  assert.match(review.body.review.semantics.join(' '), /does not allow upgrades/)
  assert.match(review.body.review.semantics.join(' '), /Portugal Portuguese audio are not sent/)
  const wrong = await f.call('manage/arr/routes/confirm', 'POST', {
    translation: f.translation({ tags: [] }),
    digest: review.body.review.digest,
    acknowledge: true,
  })
  assert.equal(wrong.status, 409)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM arr_routes')!.n, 0)
  assert.equal(review.body.review.requiresUpgradeAcknowledgement, false)
  for (const acknowledgeUpgradeReplacement of [false, true]) {
    const legacy = await f.call('manage/arr/routes/confirm', 'POST', {
      translation: f.translation(),
      digest: review.body.review.digest,
      acknowledge: true,
      acknowledgeUpgradeReplacement,
    })
    assert.equal(legacy.status, 200, String(acknowledgeUpgradeReplacement))
  }
  const confirmed = await f.call('manage/arr/routes/confirm', 'POST', {
    translation: f.translation(),
    digest: review.body.review.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200)
  assert.equal(confirmed.body.route.stale, false)
  assert.equal(f.mutatingCalls().length, 0)
  const upgrades = await f.call('manage/arr/routes/review', 'POST', {
    translation: f.translation({ qualityProfileId: 2, audio: {} }),
  })
  assert.equal(upgrades.status, 409)
  assert.match(
    upgrades.body.error,
    /allows upgrades.*routed films need a quality profile without upgrades/,
  )
  const acknowledged = await f.call('manage/arr/routes/confirm', 'POST', {
    translation: f.translation({ qualityProfileId: 2, audio: {} }),
    digest: review.body.review.digest,
    acknowledge: true,
    acknowledgeUpgradeReplacement: true,
  })
  assert.equal(acknowledged.status, 409)
  assert.match(
    acknowledged.body.error,
    /allows upgrades.*routed films need a quality profile without upgrades/,
  )
  assert.equal(
    f.store.one("SELECT digest FROM arr_routes WHERE kind='movie'")!.digest,
    review.body.review.digest,
  )
  const unguaranteed = await f.call('manage/arr/routes/review', 'POST', {
    translation: f.translation({ qualityProfileId: 1 }),
  })
  assert.equal(unguaranteed.status, 409)
  assert.match(unguaranteed.body.error, /cannot guarantee original-language audio/)
})

test('a pending request causes no Radarr write; approval adds exactly once and duplicate wakes add nothing', async (t) => {
  const f = await arrFixture(t)
  assert.equal((await f.enableRoute()).status, 200)
  setRequestPolicy(f.store, f.ownerProfile(), f.ownerAccount, true)
  requestTitle(f.store, f.ownerProfile(), 'sintel')
  f.automation()
  await f.drive(4)
  assert.deepEqual(f.mutatingCalls(), [])
  assert.equal(f.submission('sintel'), undefined)
  const interest = f.store.one("SELECT id FROM interests WHERE title_id='sintel'")!.id
  reviewRequest(f.store, f.ownerProfile(), interest, 'approved', '')
  await f.drive(6)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  assert.equal(f.radarr.commands, 0)
  const sent = f.radarr.posts[0]
  assert.deepEqual(sent, {
    tmdbId: TMDB.sintel,
    title: 'Sintel',
    year: 2010,
    qualityProfileId: 3,
    rootFolderPath: f.films,
    minimumAvailability: 'released',
    monitored: true,
    tags: [1],
    addOptions: { monitor: 'movieOnly', searchForMovie: true },
  })
  assert.equal(f.submission('sintel')!.state, 'searching')
  reviewRequest(f.store, f.ownerProfile(), interest, 'approved', 'again')
  requestTitle(f.store, f.ownerProfile(), 'sintel')
  await f.drive(6)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  const request = requestDetails(f.store, f.ownerProfile(), 'sintel')
  assert.equal(request.status, 'searching')
  assert.equal(
    request.acquisition?.message,
    'Radarr is monitoring this film and looking for a release.',
  )
})

test('a lost reply after Radarr committed the add becomes unknown and is adopted by exact identity without another write', async (t) => {
  const f = await arrFixture(t)
  await f.enableRoute()
  f.approve('sintel')
  f.automation()
  f.radarr.postMode = 'drop-after-commit'
  await f.drive(6)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  assert.equal(f.radarr.commands, 0)
  const row = f.submission('sintel')!
  assert.equal(row.state, 'searching')
  assert.equal(row.arr_id, f.radarr.movies[0].id)
  const kinds = f.store
    .all('SELECT kind FROM arr_submission_events WHERE submission_id=? ORDER BY at,rowid', row.id)
    .map((e) => e.kind)
  assert.deepEqual(kinds.slice(0, 4), ['planned', 'submitting', 'unknown', 'adopted'])
})

test('an unknown add that Radarr does not show stays unknown across restart and lease expiry until an administrator releases it', async (t) => {
  const f = await arrFixture(t)
  await f.enableRoute()
  f.approve('sintel')
  f.automation()
  f.radarr.postMode = 'error-before-commit'
  await f.drive(4)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  assert.equal(f.submission('sintel')!.state, 'unknown')
  f.radarr.postMode = 'ok'
  f.store.close()
  f.reopen()
  f.store.run("UPDATE background_jobs SET state='queued',owner=NULL,lease_until=0")
  await f.drive(6)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  f.store.run('UPDATE arr_submissions SET sent_at=0')
  await f.drive(3)
  const stuck = f.submission('sintel')!
  assert.equal(stuck.state, 'unknown')
  assert.equal(f.job('sintel')!.state, 'review')
  assert.match(f.job('sintel')!.message, /will not be sent again/)
  assert.equal(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'failed')
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  const sofia = await f.call(
    `manage/arr/submissions/${stuck.id}/release`,
    'POST',
    { acknowledge: true, updatedAt: stuck.updated_at },
    'sofia',
  )
  assert.equal(sofia.status, 403)
  const stale = await f.call(`manage/arr/submissions/${stuck.id}/release`, 'POST', {
    acknowledge: true,
    updatedAt: 1,
  })
  assert.equal(stale.status, 409)
  const released = await f.call(`manage/arr/submissions/${stuck.id}/release`, 'POST', {
    acknowledge: true,
    updatedAt: stuck.updated_at,
  })
  assert.equal(released.status, 200)
  assert.equal(released.body.released, true)
  await f.drive(6)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE, POST_MOVIE])
  assert.equal(f.submission('sintel')!.state, 'searching')
})

async function hangAdd(f: Awaited<ReturnType<typeof arrFixture>>) {
  await f.enableRoute()
  f.approve('sintel')
  f.automation()
  f.radarr.postMode = 'hang-after-commit'
  let posted!: () => void
  const reached = new Promise<void>((r) => (posted = r))
  f.radarr.onPost = () => posted()
  f.store.run('UPDATE background_jobs SET next_at=0')
  const { BackgroundWorker } = await import('../src/server/jobs.ts')
  const worker = new BackgroundWorker(f.store)
  let running: Promise<unknown> = Promise.resolve()
  let expire!: ReturnType<typeof setTimeout>
  const deadline = new Promise<never>((_, reject) => {
    expire = setTimeout(
      () => reject(new Error('No Radarr add arrived before the deadline.')),
      10000,
    )
  })
  try {
    for (let i = 0; i < 5 && !f.radarr.posts.length; i++) {
      running = worker.runOnce()
      await Promise.race([reached, running, deadline])
    }
    await Promise.race([reached, deadline])
  } finally {
    clearTimeout(expire)
  }
  assert.equal(f.submission('sintel')!.state, 'submitting')
  return { running }
}

test('a restart during an add never repeats it: the expired claim becomes unknown and Radarr’s entry is adopted', async (t) => {
  const f = await arrFixture(t)
  const { running } = await hangAdd(f)
  f.store.close()
  await running.catch(() => undefined)
  for (const res of f.radarr.hanging) res.socket?.destroy()
  f.radarr.postMode = 'ok'
  f.reopen()
  assert.equal(f.submission('sintel')!.state, 'submitting')
  f.store.run("UPDATE background_jobs SET state='queued',owner=NULL,lease_until=0")
  await f.drive(2)
  assert.equal(f.submission('sintel')!.state, 'submitting')
  f.store.run('UPDATE arr_submissions SET claim_until=0')
  await f.drive(4)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  assert.equal(f.submission('sintel')!.state, 'searching')
  assert.equal(f.radarr.commands, 0)
})

test('a backup restored while an add was in flight marks it unknown and re-enabled automation adopts without replay', async (t) => {
  const f = await arrFixture(t)
  const { running } = await hangAdd(f)
  const backup = join(f.root, 'backup')
  await createBackup({ database: f.dbPath, destination: backup })
  for (const res of f.radarr.hanging) res.socket?.destroy()
  await running
  f.radarr.postMode = 'ok'
  const restored = join(f.root, 'restored')
  await restoreBackup({ source: backup, destination: restored })
  f.store.close()
  f.reopen(join(restored, 'lantern.sqlite'))
  const row = f.submission('sintel')!
  assert.equal(row.state, 'unknown')
  assert.match(row.message, /Restored from a backup/)
  await f.drive(3)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  f.automation()
  await f.drive(6)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  assert.equal(f.submission('sintel')!.state, 'searching')
})

test('drift in Radarr profiles, folders or target configuration refuses the add with no write', async (t) => {
  const f = await arrFixture(t)
  await f.enableRoute()
  f.radarr.profiles[2] = { ...f.radarr.profiles[2], upgradeAllowed: true }
  f.approve('sintel')
  f.automation()
  await f.drive(4)
  assert.deepEqual(f.mutatingCalls(), [])
  assert.equal(f.submission('sintel'), undefined)
  assert.match(f.job('sintel')!.message, /settings or folders changed/)
  const rereview = await f.call('manage/arr/routes/review', 'POST', {
    translation: f.translation(),
  })
  assert.equal(rereview.status, 409)
  assert.match(rereview.body.error, /“Original required” allows upgrades/)
  assert.equal(f.radarr.calls.filter((c) => !c.startsWith('GET ')).length, 0)
  f.radarr.profiles[2] = { ...f.radarr.profiles[2], upgradeAllowed: false }
  f.store.close()
  f.reopen(undefined, {
    arr: {
      targets: JSON.stringify([
        { id: 'radarr', app: 'radarr', url: 'http://127.0.0.1:9/', apiKeyFile: f.keyFile },
      ]),
    },
  })
  f.store.run("UPDATE background_jobs SET state='queued'")
  await f.drive(3)
  assert.deepEqual(f.mutatingCalls(), [])
  assert.match(f.job('sintel')!.message, /settings or folders changed/)
})

test('films Radarr already queues are adopted with progress and no write; unmonitored ones are reported, not changed', async (t) => {
  const f = await arrFixture(t)
  await f.enableRoute()
  f.radarr.movies.push(
    {
      id: 7,
      tmdbId: TMDB.sintel,
      title: 'Sintel',
      monitored: true,
      qualityProfileId: 3,
      path: join(f.films, 'Sintel (2010)'),
      tags: [],
    },
    {
      id: 8,
      tmdbId: TMDB.heat,
      title: 'Heat',
      monitored: false,
      qualityProfileId: 3,
      path: join(f.films, 'Heat (1995)'),
      tags: [],
    },
  )
  f.radarr.queue.push({
    movieId: 7,
    size: 1000,
    sizeleft: 250,
    status: 'downloading',
    trackedDownloadState: 'downloading',
    trackedDownloadStatus: 'ok',
    downloadId: 'ABC',
  })
  f.approve('sintel')
  f.approve('heat')
  f.automation()
  await f.drive(6)
  assert.deepEqual(f.mutatingCalls(), [])
  assert.equal(f.radarr.commands, 0)
  const sintel = requestDetails(f.store, f.ownerProfile(), 'sintel')
  assert.equal(sintel.status, 'downloading')
  assert.equal(sintel.progress, 75)
  assert.equal(f.submission('sintel')!.arr_id, 7)
  const heat = f.submission('heat')!
  assert.equal(heat.state, 'mismatch')
  assert.match(heat.message, /not monitoring it/)
  assert.equal(requestDetails(f.store, f.ownerProfile(), 'heat').status, 'failed')
})

test('policies the route cannot guarantee and 4K intent are refused before any Radarr write', async (t) => {
  const f = await arrFixture(t)
  await f.enableRoute()
  f.film('robot', 'The Wild Robot', 2024, 1184918, 6)
  f.film('crisp', 'Crisp', 2021, 556, 12)
  updateAcquisitionPolicy(f.store, f.store.one("SELECT * FROM titles WHERE id='crisp'")!, {
    audioMode: 'auto',
    originalLanguage: 'en',
    minHeight: 1080,
    maxHeight: null,
    note: '',
  })
  for (const titleId of ['robot', 'crisp', 'heat']) f.approve(titleId)
  const heatInterest = f.store.one("SELECT id FROM interests WHERE title_id='heat'")!.id
  recordImportHold(f.store, {
    interestId: heatInterest,
    instanceId: 'seerr',
    migrationId: 'm',
    quality: '4k',
    sourceStatuses: ['approved'],
    now: Date.now(),
  })
  f.store.run('UPDATE request_import_holds SET allowed_at=?', Date.now())
  f.automation()
  await f.drive(8)
  assert.deepEqual(f.mutatingCalls(), [])
  assert.match(f.job('robot')!.message, /Portugal Portuguese audio/)
  assert.match(f.job('crisp')!.message, /below the 1080p/)
  assert.match(f.job('heat')!.message, /4K/)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM arr_submissions')!.n, 0)
})

test('an unrated non-family film requested by an unrestricted profile routes to Radarr', async (t) => {
  const f = await arrFixture(t)
  assert.equal((await f.enableRoute()).status, 200)
  f.store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating,genres,external_ids) VALUES ('unrated','Unrated Feature','movie',2024,NULL,'[]',?)",
    JSON.stringify({ tmdb: 888 }),
  )
  f.store.run(
    "INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES ('unrated',888,'movie',?)",
    JSON.stringify({ originalLanguage: 'en' }),
  )
  const policy = acquisitionPolicy(f.store, f.store.one("SELECT * FROM titles WHERE id='unrated'")!)
  assert.equal(policy.audio, 'original')
  assert.deepEqual(policy.reasons, [
    'Unrated non-family title defaults to original audio.',
    'Original audio required: EN.',
  ])
  f.approve('unrated')
  f.automation()
  await f.drive(6)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  assert.equal(f.radarr.posts[0].tmdbId, 888)
  assert.equal(f.submission('unrated')!.state, 'searching')
})

test('unrated family and animation films still need PT-PT and age-limited requesters still block classification', async (t) => {
  const f = await arrFixture(t)
  f.store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating,genres) VALUES ('family','Family Gap','movie',2024,NULL,'[\"Family\"]'),('animation','Animation Gap','movie',2024,NULL,'[\"Animation\"]'),('restricted','Restricted Gap','movie',2024,NULL,'[]')",
  )
  for (const id of ['family', 'animation', 'restricted'])
    f.store.run(
      "INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,?,'movie',?)",
      id,
      id.length,
      JSON.stringify({ originalLanguage: 'en' }),
    )
  const policy = (id: string) =>
    acquisitionPolicy(f.store, f.store.one('SELECT * FROM titles WHERE id=?', id)!)
  assert.equal(policy('family').audio, 'pt-PT')
  assert.equal(policy('animation').audio, 'pt-PT')
  assert.equal(policy('restricted').audio, 'original')
  f.store.run('UPDATE profiles SET age_limit=13 WHERE id=?', f.sofia)
  f.store.run(
    "INSERT INTO interests (id,profile_id,title_id,withdrawn) VALUES ('restricted-interest',?,'restricted',0)",
    f.sofia,
  )
  const restricted = policy('restricted')
  assert.equal(restricted.audio, 'blocked')
  assert.ok(
    restricted.reasons.includes(
      'Classify this title before acquisition; an unknown rating is not an older-audience classification.',
    ),
  )
  f.store.run(
    "INSERT INTO request_decisions (interest_id,state) VALUES ('restricted-interest','declined')",
  )
  assert.equal(policy('restricted').audio, 'original')
})

test('routing fences native dispatch and upgrades, refuses activation over native work and keeps bound films fenced after disable', async (t) => {
  const f = await arrFixture(t)
  f.store.run(
    "INSERT INTO download_jobs (id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,state,selected_by) VALUES ('native','heat','abc','Heat',1,'x','{}','downloading',?)",
    f.owner,
  )
  const refused = await f.enableRoute()
  assert.equal(refused.status, 409)
  assert.match(refused.body.error, /still tracked by Lantern’s own downloader/)
  f.store.run("UPDATE download_jobs SET state='failed'")
  assert.equal((await f.enableRoute()).status, 200)
  await assert.rejects(
    dispatchRelease(f.store, f.ownerProfile(), 'sintel', 'x', '', null),
    /Radarr manages acquisition/,
  )
  await assert.rejects(
    reviewUpgrade(f.store, () => f.ownerProfile(), {
      titleId: 'sintel',
      episodeId: null,
      intent: {
        goal: 'quality',
        minHeight: 720,
        maxHeight: null,
        dynamicRange: 'either',
        minAudioChannels: 2,
        sources: [],
        targetEdition: null,
        acceptProviderEdition: false,
      },
    }),
    /Radarr manages acquisition/,
  )
  f.approve('sintel')
  f.automation()
  await f.drive(4)
  assert.equal(f.submission('sintel')!.state, 'searching')
  assert.equal((await f.call('manage/arr/routes/movie/standard/disable', 'POST', {})).status, 200)
  await assert.rejects(
    dispatchRelease(f.store, f.ownerProfile(), 'sintel', 'x', '', null),
    /Radarr manages acquisition/,
  )
  await assert.rejects(
    dispatchRelease(f.store, f.ownerProfile(), 'heat', 'x', '', null),
    /search result expired|connector configuration/,
  )
  withdrawRequest(f.store, f.ownerProfile(), 'sintel')
  await f.drive(4)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  assert.equal(
    f.store.one("SELECT resolved_at FROM arr_submissions WHERE title_id='sintel'")!.resolved_at,
    null,
  )
})

test('without a route nothing changes: native automation, contexts and request rows behave as before and no Arr tables appear', async (t) => {
  const f = await arrFixture(t)
  f.approve('sintel')
  f.automation()
  await f.drive(3)
  assert.equal(
    f.store.one("SELECT name FROM sqlite_master WHERE name='arr_submissions'"),
    undefined,
  )
  assert.match(f.job('sintel')!.message, /^Acquisition configuration needs: /)
  const context = acquisitionContext(f.store, f.ownerProfile(), 'sintel')
  assert.equal('arr' in context, false)
  assert.equal(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'requested')
  assert.deepEqual(f.radarr.calls, [])
})

test('the Radarr key never reaches the database, responses, events or job messages', async (t) => {
  const f = await arrFixture(t)
  await f.enableRoute()
  f.approve('sintel')
  f.automation()
  f.radarr.postMode = 'drop-after-commit'
  await f.drive(6)
  const status = await f.call('manage/arr')
  assert.equal(status.text.includes(RADARR_KEY), false)
  assert.equal(status.text.includes(f.keyFile), false)
  const context = JSON.stringify(acquisitionContext(f.store, f.ownerProfile(), 'sintel'))
  assert.equal(context.includes(RADARR_KEY), false)
  f.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  for (const name of ['lantern.sqlite', 'lantern.sqlite-wal']) {
    const bytes = await readFile(join(f.root, name)).catch(() => Buffer.alloc(0))
    assert.equal(bytes.includes(Buffer.from(RADARR_KEY)), false, name)
  }
  await rm(f.keyFile)
  f.store.run("UPDATE arr_submissions SET state='planned',arr_id=NULL")
  f.radarr.movies.length = 0
  f.store.run("UPDATE background_jobs SET state='queued'")
  await f.drive(2)
  assert.equal(f.job('sintel')!.message.includes(RADARR_KEY), false)
})

async function addedSintel(f: Awaited<ReturnType<typeof arrFixture>>) {
  await f.enableRoute()
  f.approve('sintel')
  f.automation()
  await f.drive(4)
  assert.equal(f.submission('sintel')!.state, 'searching')
  return f.radarr.movies[0]
}

test('Radarr reporting a file is not availability: missing, resized or outside files never make the film ready', async (t) => {
  const f = await arrFixture(t)
  const movie = await addedSintel(f)
  const path = join(f.films, 'Sintel (2010)', 'Sintel (2010).mkv')
  f.radarr.files.push({ id: 1, movieId: movie.id, path, size: 1000 })
  await f.drive(2)
  assert.equal(f.submission('sintel')!.state, 'arr-imported')
  assert.match(f.submission('sintel')!.message, /cannot see in its library yet/)
  assert.notEqual(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'ready')
  const real = await f.video('Sintel (2010)/Sintel (2010).mkv')
  f.radarr.files[0].size = real.size + 1
  await f.drive(2)
  assert.match(f.submission('sintel')!.message, /does not match the size/)
  f.radarr.files[0] = {
    id: 1,
    movieId: movie.id,
    path: join(f.root, 'elsewhere', 'Sintel.mkv'),
    size: real.size,
  }
  await f.drive(2)
  assert.match(f.job('sintel')!.message, /outside the reviewed root folder/)
  assert.equal(f.store.one("SELECT COUNT(*) n FROM files WHERE title_id='sintel'")!.n, 0)
  assert.notEqual(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'ready')
  f.radarr.files[0] = { id: 1, movieId: movie.id, path: real.path, size: real.size }
  updateAcquisitionPolicy(f.store, f.store.one("SELECT * FROM titles WHERE id='sintel'")!, {
    audioMode: 'auto',
    originalLanguage: 'fr',
    minHeight: 0,
    maxHeight: null,
    note: '',
  })
  f.store.run("UPDATE background_jobs SET state='queued'")
  await f.drive(2)
  assert.match(f.job('sintel')!.message, /does not show FR audio/)
  assert.equal(f.store.one("SELECT COUNT(*) n FROM files WHERE title_id='sintel'")!.n, 0)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
})

test('a verified Radarr file becomes native media: probed, playable, resumable, kept by rescans and replaced without carrying positions', async (t) => {
  const f = await arrFixture(t)
  const movie = await addedSintel(f)
  const real = await f.video('Sintel (2010)/Sintel (2010) Bluray-720p.mkv')
  f.radarr.files.push({ id: 1, movieId: movie.id, path: real.path, size: real.size })
  await f.drive(3)
  const row = f.submission('sintel')!
  assert.equal(row.state, 'available')
  const file = f.store.one("SELECT * FROM files WHERE title_id='sintel'")!
  assert.equal(file.id, row.file_id)
  assert.equal(file.source, 'library')
  assert.equal(file.library_id, 'films')
  assert.equal(file.resolution, '720p')
  assert.equal(file.path, real.path)
  const request = requestDetails(f.store, f.ownerProfile(), 'sintel')
  assert.equal(request.status, 'ready')
  assert.equal(request.title.fileId, file.id)
  assert.equal(f.job('sintel')!.state, 'completed')
  const stream = await f.call(`stream/${file.id}`)
  assert.equal(stream.status, 200)
  const saved = await f.call('media-versions/sintel/progress', 'POST', {
    itemId: 'sintel',
    fileId: file.id,
    position: 0.25,
    duration: 0.5,
    completed: false,
  })
  assert.equal(saved.status, 200)
  const versions = await f.call('media-versions/sintel')
  assert.equal(versions.body.versions.length, 1)
  assert.equal(versions.body.versions[0].resume.position, 0.25)
  assert.equal(versions.body.versions[0].resume.basis, 'version')
  await scanLibrary(f.store)
  assert.deepEqual(
    f.store
      .all("SELECT id,title_id,present,source FROM files WHERE title_id='sintel'")
      .map((r) => ({ ...r })),
    [{ id: file.id, title_id: 'sintel', present: 1, source: 'library' }],
  )
  const upgraded = await f.video('Sintel (2010)/Sintel (2010) Bluray-1080p.mkv', 'eng', '1920x1080')
  await rm(real.path)
  f.radarr.files[0] = { id: 2, movieId: movie.id, path: upgraded.path, size: upgraded.size }
  await scanLibrary(f.store)
  const after = f.store
    .all("SELECT id,present,resolution FROM files WHERE title_id='sintel' ORDER BY rowid")
    .map((r) => ({ ...r }))
  assert.equal(after.length, 2)
  assert.deepEqual(after[0], { id: file.id, present: 0, resolution: '720p' })
  assert.equal(after[1].present, 1)
  const replaced = await f.call('media-versions/sintel')
  assert.equal(replaced.body.versions.length, 1)
  assert.equal(replaced.body.versions[0].fileId, after[1].id)
  assert.equal(replaced.body.versions[0].resume.basis, 'none')
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  assert.equal(f.radarr.commands, 0)
})

test('a film whose folder holds other Lantern versions is not linked, and existing catalogued media refuses routing', async (t) => {
  const f = await arrFixture(t)
  const movie = await addedSintel(f)
  const arrFile = await f.video('Sintel (2010)/Sintel (2010).mkv')
  ensureLibrarySchema(f.store)
  f.store.run(
    "INSERT INTO files (id,title_id,path,mime,duration,resolution,present,source,library_id) VALUES ('kept','sintel',?,'video/x-matroska',0.5,'720p',1,'library','films')",
    join(f.films, 'Sintel (2010)', 'Sintel Directors Cut.mkv'),
  )
  f.radarr.files.push({ id: 1, movieId: movie.id, path: arrFile.path, size: arrFile.size })
  await f.drive(2)
  assert.match(f.job('sintel')!.message, /also holds other Lantern versions/)
  assert.equal(f.submission('sintel')!.state, 'arr-imported')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM files WHERE path=?', arrFile.path)!.n, 0)
  f.store.run(
    "INSERT INTO files (id,title_id,path,mime,duration,resolution,present,source) VALUES ('heat-file','heat',?,'video/x-matroska',0.5,'720p',1,'library')",
    join(f.films, 'missing.mkv'),
  )
  f.approve('heat')
  await f.drive(3)
  assert.match(f.job('heat')!.message, /already catalogues media/)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
})

test('two connections racing the same approved film claim one durable intent and send one add', async (t) => {
  const f = await arrFixture(t)
  await f.enableRoute()
  f.approve('sintel')
  const other = new Store(f.dbPath, f.store.options)
  t.after(() => other.close())
  f.radarr.postMode = 'hang-after-commit'
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  f.radarr.onPost = () =>
    setTimeout(() => {
      for (const res of f.radarr.hanging.splice(0)) {
        res.statusCode = 201
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ...f.radarr.movies[0], hasFile: false }))
      }
      release()
    }, 300)
  const outcomes = await Promise.all([
    arrAcquisition(f.store, f.ownerProfile(), 'sintel'),
    arrAcquisition(other, f.ownerProfile(), 'sintel'),
  ])
  await gate
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  assert.equal(f.store.one("SELECT COUNT(*) n FROM arr_submissions WHERE title_id='sintel'")!.n, 1)
  assert.ok(outcomes.some((o) => o.state === 'waiting'))
})

test('a Radarr outage before sending retries the job without sending, then adds once when Radarr returns', async (t) => {
  const f = await arrFixture(t)
  await f.enableRoute()
  f.approve('sintel')
  f.automation()
  f.radarr.down = true
  await f.drive(3)
  assert.deepEqual(f.mutatingCalls(), [])
  assert.equal(f.submission('sintel'), undefined)
  assert.equal(f.job('sintel')!.state, 'retry')
  f.radarr.down = false
  await f.drive(4)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  assert.equal(f.submission('sintel')!.state, 'searching')
})

test('a Radarr file that fails the film’s policy stays watchable after a normal scan but never fulfils the request, even beside inactive native history', async (t) => {
  const f = await arrFixture(t)
  const legacyJob = (jobId: string, titleId: string, state: string, message: string) =>
    f.store.run(
      "INSERT INTO download_jobs (id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,state,message,selected_by) VALUES (?,?,?,?,1,'Legacy','{}',?,?,?)",
      jobId,
      titleId,
      `${jobId}-hash`,
      `${titleId} legacy release`,
      state,
      message,
      f.owner,
    )
  legacyJob(
    'legacy-sintel',
    'sintel',
    'failed',
    'The downloader reports missing files or an error.',
  )
  legacyJob('legacy-heat', 'heat', 'imported', 'Files imported.')
  const removed = join(f.root, 'downloads', 'Heat.1995.mkv')
  f.store.run(
    "INSERT INTO files (id,title_id,path,mime,duration,resolution,present,source) VALUES ('legacy-heat-file','heat',?,'video/x-matroska',60,'720p',0,'download')",
    removed,
  )
  f.store.run(
    "INSERT INTO download_files (job_id,file_index,file_id,evidence,verified_by) VALUES ('legacy-heat',0,'legacy-heat-file','eng',?)",
    f.owner,
  )
  await f.enableRoute()
  f.approve('sintel')
  f.approve('heat')
  f.automation()
  await f.drive(4)
  const [sintel, heat] = ['sintel', 'heat'].map((titleId) =>
    f.radarr.movies.find((m) => m.tmdbId === (titleId === 'sintel' ? TMDB.sintel : TMDB.heat))!,
  )
  const early = await f.video('Sintel (2010)/Sintel (2010).mkv', 'fra')
  f.radarr.files.push({ id: 1, movieId: sintel.id, path: early.path, size: early.size })
  await scanLibrary(f.store)
  const scanned = requestDetails(f.store, f.ownerProfile(), 'sintel')
  assert.equal(scanned.availability, 'ready')
  assert.notEqual(scanned.status, 'ready')
  await f.drive(3)
  const late = await f.video('Heat (1995)/Heat (1995).mkv', 'fra')
  f.radarr.files.push({ id: 2, movieId: heat.id, path: late.path, size: late.size })
  await f.drive(3)
  assert.equal(
    f.store.one("SELECT COUNT(*) n FROM files WHERE title_id='heat' AND source='library'")!.n,
    0,
  )
  await scanLibrary(f.store)
  await f.drive(3)
  for (const [titleId, file] of [
    ['sintel', early],
    ['heat', late],
  ] as const) {
    const request = requestDetails(f.store, f.ownerProfile(), titleId)
    assert.equal(request.availability, 'ready', titleId)
    assert.equal(request.status, 'failed', titleId)
    assert.match(request.acquisition!.message, /does not show EN audio/, titleId)
    assert.equal(f.submission(titleId)!.state, 'nonconforming', titleId)
    assert.equal(f.job(titleId)!.state, 'review', titleId)
    assert.deepEqual(
      f.store
        .all("SELECT path,present FROM files WHERE title_id=? AND source='library'", titleId)
        .map((r) => ({ ...r })),
      [{ path: file.path, present: 1 }],
      titleId,
    )
  }
  assert.deepEqual(
    { ...f.store.one("SELECT path,present,source FROM files WHERE id='legacy-heat-file'")! },
    { path: removed, present: 0, source: 'download' },
  )
  assert.deepEqual(
    f.store.all('SELECT id,state FROM download_jobs ORDER BY id').map((r) => ({ ...r })),
    [
      { id: 'legacy-heat', state: 'imported' },
      { id: 'legacy-sintel', state: 'failed' },
    ],
  )
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE, POST_MOVIE])
  assert.equal(f.radarr.commands, 0)
})

test('an unknown add stays Radarr-owned after the route is disabled and the Radarr configuration is removed across a restart', async (t) => {
  const f = await arrFixture(t)
  await f.enableRoute()
  f.approve('sintel')
  f.automation()
  f.radarr.postMode = 'error-before-commit'
  await f.drive(3)
  assert.equal(f.submission('sintel')!.state, 'unknown')
  assert.equal((await f.call('manage/arr/routes/movie/standard/disable', 'POST', {})).status, 200)
  f.store.close()
  f.reopen(undefined, { arr: undefined })
  f.store.run("UPDATE background_jobs SET state='queued',owner=NULL,lease_until=0")
  await f.drive(4)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  assert.equal(f.submission('sintel')!.state, 'unknown')
  assert.match(f.job('sintel')!.message, /configuration changed or was removed/)
  await assert.rejects(
    dispatchRelease(f.store, f.ownerProfile(), 'sintel', 'x', '', null),
    /Radarr manages acquisition/,
  )
  assert.equal(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'failed')
})

test('a route only claims audio guarantees its custom format provably enforces, and editing that format stales the route', async (t) => {
  const f = await arrFixture(t)
  const original = f.radarr.formats[0]
  const review = () => f.call('manage/arr/routes/review', 'POST', { translation: f.translation() })
  f.radarr.formats[0] = { ...original, specifications: [] }
  assert.match((await review()).body.error, /does not require Radarr’s “Original” language/)
  f.radarr.formats[0] = {
    ...original,
    specifications: [
      { ...original.specifications[0], required: false },
      { ...original.specifications[0], required: false, fields: [{ name: 'value', value: 1 }] },
    ],
  }
  assert.match((await review()).body.error, /does not require Radarr’s “Original” language/)
  f.radarr.formats[0] = {
    ...original,
    specifications: [{ ...original.specifications[0], negate: true }],
  }
  assert.match((await review()).body.error, /does not require Radarr’s “Original” language/)
  f.radarr.formats[0] = original
  f.radarr.formats.push({ id: 2, name: 'Remux', specifications: [] })
  f.radarr.profiles[2] = {
    ...f.radarr.profiles[2],
    formatItems: [
      { format: 1, name: 'Original audio', score: 10 },
      { format: 2, name: 'Remux', score: 10 },
    ],
  }
  assert.match((await review()).body.error, /can accept releases without custom format/)
  f.radarr.formats.pop()
  f.radarr.profiles[2] = profile({ id: 3, name: 'Original required', minFormatScore: 10 })
  assert.equal((await f.enableRoute()).status, 200)
  f.radarr.formats[0] = {
    ...original,
    specifications: [{ ...original.specifications[0], fields: [{ name: 'value', value: 1 }] }],
  }
  f.approve('sintel')
  f.automation()
  await f.drive(3)
  assert.deepEqual(f.mutatingCalls(), [])
  assert.match(f.job('sintel')!.message, /settings or folders changed/)
  f.radarr.formats[0] = original
  f.store.run(
    "UPDATE title_metadata SET details=? WHERE title_id='heat'",
    JSON.stringify({ originalLanguage: 'fr' }),
  )
  f.approve('heat')
  await f.drive(3)
  assert.match(f.job('heat')!.message, /not the one in its provider metadata/)
  assert.deepEqual(f.mutatingCalls(), [])
})

test('a policy change or newly catalogued media during the Radarr lookup is refused at the claim, before any add', async (t) => {
  const f = await arrFixture(t)
  await f.enableRoute()
  f.approve('sintel')
  f.automation()
  let lookups = 0
  f.radarr.onLookup = () => {
    if (++lookups !== 2) return
    updateAcquisitionPolicy(f.store, f.store.one("SELECT * FROM titles WHERE id='sintel'")!, {
      audioMode: 'auto',
      originalLanguage: 'en',
      minHeight: 2160,
      maxHeight: null,
      note: '',
    })
  }
  await f.drive(2)
  const refusals = () =>
    f.store
      .all("SELECT message FROM arr_submission_events WHERE kind='failed' ORDER BY at,rowid")
      .map((e) => e.message as string)
  assert.deepEqual(f.mutatingCalls(), [])
  assert.match(refusals()[0], /below the 2160p/)
  assert.notEqual(f.submission('sintel')!.state, 'submitting')
  updateAcquisitionPolicy(f.store, f.store.one("SELECT * FROM titles WHERE id='sintel'")!, {
    audioMode: 'auto',
    originalLanguage: 'en',
    minHeight: 0,
    maxHeight: null,
    note: '',
  })
  f.radarr.onLookup = () => {
    if (f.store.one("SELECT 1 FROM files WHERE id='scanned'")) return
    f.store.run(
      "INSERT INTO files (id,title_id,path,mime,duration,resolution,present,source) VALUES ('scanned','sintel',?,'video/x-matroska',1,'720p',1,'library')",
      join(f.films, 'Sintel (2010)', 'missing.mkv'),
    )
  }
  f.store.run("UPDATE background_jobs SET state='queued'")
  await f.drive(2)
  assert.deepEqual(f.mutatingCalls(), [])
  assert.match(refusals().at(-1)!, /already catalogues media/)
  assert.notEqual(f.submission('sintel')!.state, 'submitting')
})

test('a backup restored with a planned or definitely failed add never replays it', async (t) => {
  const f = await arrFixture(t)
  await f.enableRoute()
  f.approve('sintel')
  f.approve('heat')
  f.automation()
  f.radarr.postMode = 'reject'
  await f.drive(4)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE, POST_MOVIE])
  f.store.run("UPDATE arr_submissions SET state='planned' WHERE title_id='heat'")
  const backup = join(f.root, 'backup-planned')
  await createBackup({ database: f.dbPath, destination: backup })
  f.radarr.postMode = 'ok'
  const restored = join(f.root, 'restored-planned')
  await restoreBackup({ source: backup, destination: restored })
  f.store.close()
  f.reopen(join(restored, 'lantern.sqlite'))
  for (const titleId of ['sintel', 'heat']) {
    assert.equal(f.submission(titleId)!.state, 'unknown', titleId)
    assert.match(f.submission(titleId)!.message, /taken before this film’s Radarr add was settled/)
  }
  f.automation()
  await f.drive(6)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE, POST_MOVIE])
  assert.equal(f.radarr.commands, 0)
  for (const titleId of ['sintel', 'heat'])
    assert.equal(f.submission(titleId)!.state, 'unknown', titleId)
})

test('a definite failure followed by a catalogued file is fulfilled only after Lantern proves that exact file', async (t) => {
  const f = await arrFixture(t)
  await f.enableRoute()
  f.approve('sintel')
  f.approve('heat')
  f.automation()
  f.radarr.postMode = 'reject'
  await f.drive(4)
  assert.equal(f.submission('sintel')!.state, 'failed')
  const good = await f.video('Sintel (2010)/Sintel (2010).mkv')
  const bad = await f.video('Heat (1995)/Heat (1995).mkv', 'fra')
  await scanLibrary(f.store)
  for (const titleId of ['sintel', 'heat']) {
    const request = requestDetails(f.store, f.ownerProfile(), titleId)
    assert.equal(request.availability, 'ready', titleId)
    assert.notEqual(request.status, 'ready', titleId)
  }
  await f.drive(4)
  assert.equal(f.submission('sintel')!.state, 'available')
  assert.equal(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'ready')
  assert.equal(f.submission('heat')!.state, 'nonconforming')
  assert.equal(requestDetails(f.store, f.ownerProfile(), 'heat').status, 'failed')
  assert.deepEqual(
    f.store.all('SELECT path FROM files WHERE present=1 ORDER BY path').map((r) => r.path),
    [bad.path, good.path].sort(),
  )
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE, POST_MOVIE])
})

test('a catalogued film proved after a definite failure is checked again locally when its proof goes stale, never marked removed', async (t) => {
  const f = await arrFixture(t)
  await f.enableRoute()
  f.approve('sintel')
  f.automation()
  f.radarr.postMode = 'reject'
  await f.drive(4)
  assert.equal(f.submission('sintel')!.state, 'failed')
  await f.video('Sintel (2010)/Sintel (2010).mkv')
  await scanLibrary(f.store)
  await f.drive(4)
  const proved = f.submission('sintel')!
  assert.equal(proved.state, 'available')
  assert.equal(proved.arr_id, null)
  assert.ok(proved.proof_policy)
  const fileId = proved.file_id
  changePolicy(f, { note: 'Reviewed again.' })
  assert.equal(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'validating')
  await f.drive(4)
  const renewed = f.submission('sintel')!
  assert.equal(renewed.state, 'available')
  assert.equal(renewed.file_id, fileId)
  assert.notEqual(renewed.proof_policy, proved.proof_policy)
  assert.equal(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'ready')
  f.store.run('UPDATE arr_submissions SET proof_policy=NULL WHERE id=?', renewed.id)
  assert.equal(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'validating')
  await f.drive(4)
  assert.equal(f.submission('sintel')!.state, 'available')
  assert.equal(f.submission('sintel')!.proof_policy, renewed.proof_policy)
  assert.equal(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'ready')
  changePolicy(f, { minHeight: 1080 })
  await f.drive(4)
  assert.equal(f.submission('sintel')!.state, 'nonconforming')
  const request = requestDetails(f.store, f.ownerProfile(), 'sintel')
  assert.equal(request.status, 'failed')
  assert.equal(request.availability, 'ready')
  assert.equal(
    f.store.one("SELECT id FROM files WHERE title_id='sintel' AND present=1")!.id,
    fileId,
  )
  assert.equal((await f.call(`stream/${fileId}`)).status, 200)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
})

function changePolicy(
  f: Awaited<ReturnType<typeof arrFixture>>,
  changes: { minHeight?: number; note?: string },
) {
  const title = f.store.one("SELECT * FROM titles WHERE id='sintel'")!
  const current = acquisitionPolicy(f.store, title)
  updateAcquisitionPolicy(f.store, title, {
    audioMode: current.mode,
    originalLanguage: current.originalLanguage,
    minHeight: current.minHeight,
    maxHeight: current.maxHeight,
    note: current.note,
    ...changes,
  })
}

async function provedSintel(
  f: Awaited<ReturnType<typeof arrFixture>>,
  policy: 'current' | 'legacy',
) {
  await f.enableRoute()
  f.approve('sintel')
  f.automation()
  await f.drive(4)
  const path = join(f.films, 'Sintel (2010)', 'Sintel (2010).mkv')
  await mkdir(join(f.films, 'Sintel (2010)'), { recursive: true })
  await writeFile(path, 'proved placeholder\n')
  f.store.run(
    "INSERT INTO files (id,title_id,path,mime,duration,resolution,present,source) VALUES ('file-proved-sintel','sintel',?,'video/x-matroska',60,'720p',1,'library')",
    path,
  )
  f.store.run(
    "UPDATE arr_submissions SET state='available',file_id='file-proved-sintel',proof=?,message='Proved.' WHERE title_id='sintel' AND resolved_at IS NULL",
    JSON.stringify(catalogueIdentity(path)),
  )
  if (policy === 'current')
    f.store.run(
      "UPDATE arr_submissions SET proof_policy=? WHERE title_id='sintel' AND resolved_at IS NULL",
      acquisitionPolicy(f.store, f.store.one("SELECT * FROM titles WHERE id='sintel'")!).signature,
    )
}

test('a film proof counts only under the acquisition policy it was checked against, and a proof stored without one is stale', async (t) => {
  await t.test('a proof recorded before Lantern stored its policy', async (st) => {
    const f = await arrFixture(st)
    await provedSintel(f, 'legacy')
    const stage = arrRequestStage(f.store, 'sintel')!
    assert.equal(stage.unfulfilled, true)
    assert.match(stage.message, /acquisition policy changed since Lantern checked it/)
    const request = requestDetails(f.store, f.ownerProfile(), 'sintel')
    assert.equal(request.availability, 'ready')
    assert.equal(request.status, 'validating')
    assert.equal(f.store.one("SELECT present FROM files WHERE id='file-proved-sintel'")!.present, 1)
    assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  })
  await t.test('a policy change after a proof, and the same policy restored', async (st) => {
    const f = await arrFixture(st)
    await provedSintel(f, 'current')
    assert.equal(arrRequestStage(f.store, 'sintel')!.unfulfilled, false)
    assert.equal(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'ready')
    const proved = arrSignature(f.store, 'sintel')
    const original = acquisitionPolicy(
      f.store,
      f.store.one("SELECT * FROM titles WHERE id='sintel'")!,
    )
    changePolicy(f, { minHeight: 1080 })
    assert.equal(arrRequestStage(f.store, 'sintel')!.unfulfilled, true)
    assert.equal(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'validating')
    assert.notEqual(arrSignature(f.store, 'sintel'), proved)
    changePolicy(f, { minHeight: original.minHeight, note: 'Reviewed again.' })
    assert.equal(arrRequestStage(f.store, 'sintel')!.unfulfilled, true)
    changePolicy(f, { minHeight: original.minHeight, note: original.note })
    assert.equal(arrRequestStage(f.store, 'sintel')!.unfulfilled, false)
    assert.equal(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'ready')
    assert.equal(arrSignature(f.store, 'sintel'), proved)
    assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
  })
})

test('a stale film proof is checked again locally: the same file passes once more or is refused, stays watchable, and Radarr is never asked again', async (t) => {
  await t.test(
    'a proof recorded before Lantern stored its policy is checked again and passes',
    async (st) => {
      const f = await arrFixture(st)
      await f.enableRoute()
      f.approve('sintel')
      f.automation()
      await f.drive(4)
      const movie = f.radarr.movies[0]
      const file = await f.video('Sintel (2010)/Sintel (2010).mkv')
      f.radarr.files.push({ id: 1, movieId: movie.id, path: file.path, size: file.size })
      await f.drive(3)
      assert.equal(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'ready')
      const before = f.submission('sintel')!
      assert.ok(before.proof_policy)
      f.store.run('UPDATE arr_submissions SET proof_policy=NULL WHERE id=?', before.id)
      assert.equal(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'validating')
      await f.drive(4)
      const after = f.submission('sintel')!
      assert.equal(after.state, 'available')
      assert.equal(after.file_id, before.file_id)
      assert.equal(after.proof_policy, before.proof_policy)
      assert.equal(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'ready')
      assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
    },
  )
  await t.test(
    'a raised minimum refuses the same 720p file, which stays catalogued and playable',
    async (st) => {
      const f = await arrFixture(st)
      await f.enableRoute()
      f.approve('sintel')
      f.automation()
      await f.drive(4)
      const movie = f.radarr.movies[0]
      const file = await f.video('Sintel (2010)/Sintel (2010).mkv')
      f.radarr.files.push({ id: 1, movieId: movie.id, path: file.path, size: file.size })
      await f.drive(3)
      assert.equal(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'ready')
      const fileId = f.submission('sintel')!.file_id
      changePolicy(f, { minHeight: 1080 })
      assert.equal(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'validating')
      await f.drive(4)
      assert.equal(f.submission('sintel')!.state, 'nonconforming')
      const request = requestDetails(f.store, f.ownerProfile(), 'sintel')
      assert.equal(request.status, 'failed')
      assert.equal(request.availability, 'ready')
      assert.equal(f.store.one("SELECT id,present FROM files WHERE title_id='sintel'")!.id, fileId)
      const stream = await f.call(`stream/${fileId}`)
      assert.equal(stream.status, 200)
      assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
    },
  )
})

test('a same-path Radarr replacement is not fulfilled by the earlier proof: Lantern checks the new bytes again', async (t) => {
  const f = await arrFixture(t)
  await f.enableRoute()
  f.approve('sintel')
  f.automation()
  await f.drive(4)
  const movie = f.radarr.movies[0]
  const first = await f.video('Sintel (2010)/Sintel (2010).mkv')
  f.radarr.files.push({ id: 1, movieId: movie.id, path: first.path, size: first.size })
  await f.drive(3)
  assert.equal(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'ready')
  const fileId = f.submission('sintel')!.file_id
  const replaced = await f.video('Sintel (2010)/Sintel (2010).mkv', 'fra', '1280x720')
  f.radarr.files[0] = { id: 2, movieId: movie.id, path: replaced.path, size: replaced.size }
  const stale = requestDetails(f.store, f.ownerProfile(), 'sintel')
  assert.equal(stale.availability, 'ready')
  assert.equal(stale.status, 'validating')
  assert.match(stale.acquisition!.message, /changed since Lantern checked it/)
  await f.drive(4)
  assert.equal(f.submission('sintel')!.state, 'nonconforming')
  assert.equal(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'failed')
  assert.equal(f.store.one("SELECT id FROM files WHERE title_id='sintel'")!.id, fileId)
  assert.deepEqual(f.mutatingCalls(), [POST_MOVIE])
})

test('releasing a film from Radarr while its file is being probed leaves nothing catalogued and the claim released', async (t) => {
  const f = await arrFixture(t)
  await f.enableRoute()
  f.approve('sintel')
  f.automation()
  await f.drive(4)
  const movie = f.radarr.movies[0]
  const real = await f.video('Sintel (2010)/Sintel (2010).mkv')
  f.radarr.files.push({ id: 1, movieId: movie.id, path: real.path, size: real.size })
  const gate = await gatedProbe(f.root)
  f.store.run("UPDATE background_jobs SET next_at=0 WHERE state IN ('waiting','retry','queued')")
  const { BackgroundWorker } = await import('../src/server/jobs.ts')
  const worker = new BackgroundWorker(f.store)
  const running = gate.during(() => worker.runOnce())
  await gate.started()
  const row = f.submission('sintel')!
  const released = await f.call(`manage/arr/submissions/${row.id}/release`, 'POST', {
    acknowledge: true,
    updatedAt: row.updated_at,
  })
  assert.equal(released.status, 200)
  await gate.release()
  await running
  assert.equal(f.store.one("SELECT COUNT(*) n FROM files WHERE title_id='sintel'")!.n, 0)
  assert.notEqual(f.submission('sintel')!.state, 'available')
  assert.equal(
    f.store.one(
      "SELECT COUNT(*) n FROM arr_submission_events WHERE submission_id=? AND kind='available'",
      row.id,
    )!.n,
    0,
  )
  assert.equal(f.store.one("SELECT COUNT(*) n FROM media_claims WHERE kind='import'")?.n ?? 0, 0)
  assert.notEqual(requestDetails(f.store, f.ownerProfile(), 'sintel').status, 'ready')
})
