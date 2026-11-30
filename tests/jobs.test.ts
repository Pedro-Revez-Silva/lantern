import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { writeFile, mkdir, readFile } from 'node:fs/promises'
import { Store } from '../src/server/store.ts'
import { fixture, video } from './helpers/acquisition.ts'
import {
  BackgroundWorker,
  configureAutomation,
  automationStatus,
  retryBackgroundJob,
} from '../src/server/jobs.ts'
import {
  requestDetails,
  withdrawRequest,
  reviewRequest,
  requestTitle,
  createAccount,
  profileDto,
} from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'

const enabled = {
  acquisition: true,
  library: false,
  iptv: false,
  searchMinutes: 30,
  libraryMinutes: 60,
  iptvMinutes: 360,
}
async function setup(t: TestContext, persistent = false) {
  const f = await fixture(t, persistent)
  f.store.run("UPDATE interests SET withdrawn=1 WHERE title_id<>'sintel'")
  f.policy('sintel')
  return { ...f, worker: new BackgroundWorker(f.store) }
}
function due(store: Store) {
  store.run('UPDATE background_jobs SET next_at=0')
}
function job(store: Store) {
  return store.one("SELECT * FROM background_jobs WHERE kind='acquire' AND target='sintel'")!
}

test('the Node worker can schedule IPTV under native playback only while Node owns the guide', async (t) => {
  const { store, pedro } = await setup(t)
  store.options.tvTunerOwner = 'lanternd'
  const config = { ...enabled, acquisition: false, iptv: true }
  configureAutomation(store, pedro, config)
  store.run(
    "INSERT INTO background_jobs (id,kind,target,state) VALUES ('guide','iptv','default','failed')",
  )
  retryBackgroundJob(store, pedro, 'guide')

  store.options.nativeTVGuide = true
  configureAutomation(store, pedro, { ...config, iptv: false })
  store.run("UPDATE background_jobs SET state='failed' WHERE id='guide'")
  assert.throws(() => configureAutomation(store, pedro, config), /require.*TV guide owner/)
  assert.throws(() => retryBackgroundJob(store, pedro, 'guide'), /require.*TV guide owner/)
  assert.equal(automationStatus(store, pedro).settings.iptv, false)
  assert.equal(store.one("SELECT state FROM background_jobs WHERE id='guide'")?.state, 'failed')
})

test('job history pages by stable identity with scoped filters, bounded responses and manager checks', async (t) => {
  const f = await setup(t)
  for (let i = 1; i <= 205; i++)
    f.store.run(
      "INSERT INTO background_jobs (id,kind,target,signature,state,updated_at) VALUES (?,'library',?,'fixture',?,1000)",
      i.toString(16).padStart(32, '0'),
      'page-' + i,
      i % 2 ? 'completed' : 'cancelled',
    )
  const first = automationStatus(f.store, f.pedro, { limit: '50' })
  assert.equal(first.jobs.length, 50)
  assert.ok(first.nextCursor)
  f.store.run(
    "INSERT INTO background_jobs (id,kind,target,signature,state,updated_at) VALUES (?,'library','new-job','fixture','completed',2000)",
    'f'.repeat(32),
  )
  const all = first.jobs.map((job) => job.id)
  let cursor: string | null = first.nextCursor
  while (cursor) {
    const page = automationStatus(f.store, f.pedro, { limit: '50', cursor })
    all.push(...page.jobs.map((job) => job.id))
    cursor = page.nextCursor
  }
  assert.equal(all.length, 205)
  assert.equal(new Set(all).size, 205)
  assert.equal(all.includes('f'.repeat(32)), false)
  assert.throws(
    () => automationStatus(f.store, f.pedro, { cursor: first.nextCursor!, state: 'completed' }),
    /cursor/,
  )
  assert.throws(
    () => automationStatus(f.store, f.sofia, { cursor: first.nextCursor! }),
    /household owner/,
  )
  const invalid: Record<string, string>[] = [
    { limit: '101' },
    { limit: '0' },
    { kind: 'unknown' },
    { state: 'unknown' },
    { cursor: '../bad' },
  ]
  for (const filters of invalid) assert.throws(() => automationStatus(f.store, f.pedro, filters))
  const filtered = await handleRequest(
    f.store,
    f.req('manage/automation?kind=library&state=completed&limit=5'),
  )
  assert.equal(filtered.status, 200)
  const response = await filtered.json()
  assert.equal(response.jobs.length, 5)
  assert.ok(response.jobs.every((job: { state: string }) => job.state === 'completed'))
  assert.ok(response.nextCursor)
})

test('approved requests download, reconcile, validate and import without a browser poll', async (t) => {
  const { store, pedro, state, root, worker } = await setup(t)
  configureAutomation(store, pedro, enabled)
  assert.equal(await worker.runOnce(), true)
  assert.equal(state.addCalls, 1)
  assert.equal(job(store).state, 'waiting')
  assert.ok(JSON.parse(job(store).data).downloadId)
  state.files = [await video(root)]
  const bytes = await readFile(join(root, state.files[0].name))
  Object.assign(state.torrent!, { progress: 1, amount_left: 0, state: 'uploading' })
  due(store)
  await worker.runOnce()
  assert.equal(job(store).state, 'completed')
  const request = requestDetails(store, pedro, 'sintel')
  assert.equal(request.status, 'ready')
  assert.equal(request.simulated, false)
  assert.equal(request.automation?.state, 'completed')
  assert.deepEqual(await readFile(join(root, state.files[0].name)), bytes)
  assert.equal(store.one('SELECT COUNT(*) n FROM viewing_sessions')!.n, 0)
  await worker.runOnce() // Accept the new physical-availability fingerprint.
  assert.equal(await worker.runOnce(), false)
  assert.equal(state.addCalls, 1)
  assert.ok(state.requests.every((p) => !/(?:delete|ratio|shareLimits|stop|pause|resume)/i.test(p)))
})

test('expired leases and uncertain dispatches recover from SQLite without a second add', async (t) => {
  const f = await setup(t, true)
  configureAutomation(f.store, f.pedro, enabled)
  f.state.dropAdd = true
  await f.worker.runOnce()
  assert.equal(f.state.addCalls, 1)
  assert.equal(f.store.one('SELECT state FROM download_jobs')!.state, 'unknown')
  const jobId = job(f.store).id
  f.store.run(
    "UPDATE background_jobs SET state='running',owner='dead-worker',lease_until=0,data='{}' WHERE id=?",
    jobId,
  )
  const options = { ...f.store.options }
  f.store.close()
  const reopened = new Store(join(f.root, 'native.sqlite'), options)
  t.after(() => reopened.close())
  const worker = new BackgroundWorker(reopened)
  await worker.runOnce()
  assert.equal(job(reopened).state, 'waiting')
  assert.equal(f.state.addCalls, 1)
  assert.equal(f.state.searchQueries.length, 1)
  assert.ok(JSON.parse(job(reopened).data).downloadId)
  assert.equal(
    reopened.one(
      "SELECT COUNT(*) n FROM background_events WHERE job_id=? AND kind='recovered'",
      jobId,
    )!.n,
    1,
  )
})

test('separate SQLite connections cannot claim the same live title lease', async (t) => {
  const f = await setup(t, true)
  configureAutomation(f.store, f.pedro, enabled)
  let entered = () => {},
    release = () => {}
  const started = new Promise<void>((r) => {
    entered = r
  })
  f.state.beforeSearch = async () => {
    entered()
    await new Promise<void>((r) => {
      release = r
    })
  }
  const first = f.worker.runOnce()
  await started
  const other = new Store(join(f.root, 'native.sqlite'), { ...f.store.options })
  t.after(() => other.close())
  const second = new BackgroundWorker(other)
  assert.equal(await second.runOnce(), false)
  release()
  await first
  assert.equal(f.state.addCalls, 1)
  assert.equal(f.state.searchQueries.length, 1)
})

test('a worker that loses its lease cannot dispatch or overwrite the replacement worker result', async (t) => {
  const f = await setup(t, true)
  configureAutomation(f.store, f.pedro, enabled)
  let entered = () => {},
    release = () => {},
    calls = 0
  const started = new Promise<void>((r) => {
    entered = r
  })
  f.state.beforeSearch = async () => {
    if (++calls === 1) {
      entered()
      await new Promise<void>((r) => {
        release = r
      })
    }
  }
  const stale = f.worker.runOnce()
  await started
  f.store.run('UPDATE background_jobs SET lease_until=0')
  const other = new Store(join(f.root, 'native.sqlite'), { ...f.store.options })
  t.after(() => other.close())
  const replacement = new BackgroundWorker(other)
  await replacement.runOnce()
  const result = job(other)
  release()
  await stale
  assert.equal(f.state.addCalls, 1)
  assert.equal(job(other).state, result.state)
  assert.equal(job(other).attempts, 2)
  assert.equal(JSON.parse(job(other).data).downloadId, JSON.parse(result.data).downloadId)
})

test('disable, authority revocation and withdrawal during network waits prevent dispatch', async (t) => {
  for (const change of ['disable', 'authority', 'withdraw', 'ceiling', 'requester'] as const)
    await t.test(change, async (t) => {
      const f = await setup(t)
      configureAutomation(f.store, f.pedro, enabled)
      const mutate = async () => {
        if (change === 'disable')
          configureAutomation(f.store, f.pedro, { ...enabled, acquisition: false })
        if (change === 'authority')
          f.store.run('UPDATE profiles SET is_manager=0 WHERE id=?', f.pedro.id)
        if (change === 'withdraw') withdrawRequest(f.store, f.pedro, 'sintel')
        if (change === 'ceiling')
          f.store.run('UPDATE profiles SET age_limit=8 WHERE id=?', f.pedro.id)
        if (change === 'requester')
          f.store.run('UPDATE profiles SET can_request=0 WHERE id=?', f.pedro.id)
      }
      if (change === 'authority') f.state.beforeLogin = mutate
      else f.state.beforeArtifact = mutate
      await f.worker.runOnce()
      assert.equal(f.state.addCalls, 0)
      assert.notEqual(job(f.store).state, 'completed')
      assert.equal(f.store.one('SELECT COUNT(*) n FROM files')!.n, 0)
      if (['disable', 'withdraw', 'ceiling', 'requester'].includes(change)) {
        await f.worker.runOnce()
        assert.equal(job(f.store).state, 'cancelled')
      }
    })
})

test('pending approval is not acquired; withdrawal preserves the tracked payload and history', async (t) => {
  const f = await setup(t),
    interest = f.store.one(
      "SELECT id FROM interests WHERE profile_id='pedro' AND title_id='sintel'",
    )!
  f.store.run("INSERT INTO request_decisions (interest_id,state) VALUES (?,'pending')", interest.id)
  configureAutomation(f.store, f.pedro, enabled)
  assert.equal(await f.worker.runOnce(), false)
  assert.equal(f.state.requests.length, 0)
  reviewRequest(f.store, f.pedro, interest.id, 'approved', 'Approved fixture')
  await f.worker.runOnce()
  assert.equal(f.state.addCalls, 1)
  const downloadId = JSON.parse(job(f.store).data).downloadId
  withdrawRequest(f.store, f.pedro, 'sintel')
  await f.worker.runOnce()
  assert.equal(job(f.store).state, 'cancelled')
  assert.equal(f.store.one('SELECT id FROM download_jobs WHERE id=?', downloadId)!.id, downloadId)
  assert.equal(f.state.addCalls, 1)
  assert.ok(f.state.requests.every((p) => !/(?:delete|pause|stop)/i.test(p)))
})

test('transient failures back off, redact provider secrets and reset the failure streak after success', async (t) => {
  const f = await setup(t)
  configureAutomation(f.store, f.pedro, enabled)
  f.state.searchFailure = true
  const before = Date.now()
  await f.worker.runOnce()
  assert.equal(job(f.store).state, 'retry')
  assert.ok(job(f.store).next_at >= before + 30000)
  assert.equal(JSON.parse(job(f.store).data).failures, 1)
  assert.doesNotMatch(
    JSON.stringify(automationStatus(f.store, f.pedro)),
    /fixture-prowlarr-key|private-guid|fixture-password|SID=/,
  )
  assert.equal(await f.worker.runOnce(), false)
  due(f.store)
  await f.worker.runOnce()
  assert.equal(JSON.parse(job(f.store).data).failures, 2)
  assert.ok(job(f.store).next_at >= Date.now() + 59000)
  f.state.searchFailure = false
  due(f.store)
  await f.worker.runOnce()
  assert.equal(job(f.store).state, 'waiting')
  assert.equal(JSON.parse(job(f.store).data).failures, 0)
  assert.equal(f.state.addCalls, 1)
})

test('family source/audio policy and ambiguous downloaded audio stop unattended import for review', async (t) => {
  const f = await setup(t)
  f.store.run("UPDATE titles SET age_rating=6 WHERE id='sintel'")
  f.state.releaseTitle = 'Sintel 2010 PT-PT 720p'
  f.state.indexerId = 8
  configureAutomation(f.store, f.pedro, enabled)
  await f.worker.runOnce()
  assert.equal(f.state.addCalls, 0)
  assert.match(job(f.store).message, /No seeded release/)
  f.state.indexerId = 7
  retryBackgroundJob(f.store, f.pedro, job(f.store).id)
  await f.worker.runOnce()
  assert.equal(f.state.addCalls, 1)
  f.state.files = [await video(f.root, 'por')]
  Object.assign(f.state.torrent!, { progress: 1, amount_left: 0, state: 'uploading' })
  due(f.store)
  await f.worker.runOnce()
  assert.equal(job(f.store).state, 'review')
  assert.match(job(f.store).message, /Portugal Portuguese.*generic por\/pt/i)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM files')!.n, 0)
  assert.ok(f.state.searchQueries.every((q) => q.get('indexerIds') === '7'))
})

test('series releases wait for explicit scene/native scope review instead of guessing episode mappings', async (t) => {
  const f = await setup(t)
  withdrawRequest(f.store, f.pedro, 'sintel')
  requestTitle(f.store, f.pedro, 'film-club', [1])
  f.policy('film-club')
  f.state.releaseTitle = `Blender Film Club ${f.store.one("SELECT year FROM titles WHERE id='film-club'")!.year} English 720p S01`
  configureAutomation(f.store, f.pedro, enabled)
  await f.worker.runOnce()
  assert.equal(f.state.addCalls, 0)
  const series = f.store.one("SELECT * FROM background_jobs WHERE target='film-club'")!
  assert.equal(series.state, 'review')
  assert.match(series.message, /season scope/)
})

test('automation endpoints enforce administrator, active-profile and input guards', async (t) => {
  const f = await setup(t)
  assert.throws(() => configureAutomation(f.store, f.sofia, enabled), /household owner/)
  assert.equal(
    (await handleRequest(f.store, f.req('manage/automation', 'POST', enabled, 'sofia'))).status,
    409,
  )
  assert.equal(
    (
      await handleRequest(
        f.store,
        f.req('manage/automation', 'POST', { ...enabled, searchMinutes: 0 }),
      )
    ).status,
    400,
  )
  assert.equal(
    (
      await handleRequest(
        f.store,
        new Request('http://lantern.local/api/manage/automation', {
          method: 'POST',
          body: JSON.stringify(enabled),
        }),
      )
    ).status,
    403,
  )
  f.store.options.allowDemoAcquisition = false
  assert.equal(
    (await handleRequest(f.store, f.req('manage/automation', 'POST', enabled))).status,
    403,
  )
  f.store.options.allowDemoAcquisition = true
  assert.equal(
    (await handleRequest(f.store, f.req('manage/automation', 'POST', enabled))).status,
    200,
  )
  await f.worker.runOnce()
  assert.equal(
    (await handleRequest(f.store, f.req(`manage/jobs/${job(f.store).id}`, 'POST'))).status,
    200,
  )
})

test('a native administrator does not turn public-demo interests into service requests', async (t) => {
  const f = await setup(t)
  f.store.options.allowDemoAcquisition = false
  const account = await createAccount(
    f.store,
    'fixture-native',
    'public-fixture-password',
    'Native fixture',
  )
  const raw = f.store.one(
    `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.account_id=?`,
    account,
  )!
  const actor = profileDto(raw)
  configureAutomation(f.store, actor, enabled)
  assert.equal(await f.worker.runOnce(), false)
  assert.equal(f.state.requests.length, 0)
  requestTitle(f.store, actor, 'sintel')
  await f.worker.runOnce()
  assert.equal(f.state.addCalls, 1)
})

test('scheduled library refresh discovers native media without a browser visit or source mutation', async (t) => {
  const f = await setup(t)
  const media = join(f.root, 'library')
  await mkdir(media)
  f.store.options.mediaRoot = media
  f.store.options.downloadRoot = join(f.root, 'downloads')
  await mkdir(f.store.options.downloadRoot)
  await video(media, 'eng', 'New Story (2024).mp4')
  configureAutomation(f.store, f.pedro, { ...enabled, acquisition: false, library: true })
  await f.worker.runOnce()
  const row = f.store.one("SELECT * FROM background_jobs WHERE kind='library'")!
  assert.equal(row.state, 'waiting')
  assert.match(row.message, /Library refreshed/)
  assert.equal(f.store.one("SELECT COUNT(*) n FROM files WHERE source='library'")!.n, 1)
  assert.ok(row.next_at > Date.now() + 3500000)
  assert.equal(f.state.requests.length, 0)
})

test('scheduled IPTV refresh persists guide data and retries failed refreshes without discarding it', async (t) => {
  const f = await setup(t),
    playlist = join(f.root, 'channels.m3u'),
    guide = join(f.root, 'guide.xml')
  await writeFile(
    playlist,
    '#EXTM3U\n#EXTINF:-1 tvg-id="one",Fixture Channel\nhttps://stream.example/master.m3u8\n',
  )
  const start =
    new Date(Date.now() + 60000).toISOString().replace(/[-:T]/g, '').slice(0, 14) + ' +0000'
  await writeFile(
    guide,
    `<tv><channel id="one"><display-name>Fixture Channel</display-name></channel><programme channel="one" start="${start}"><title>Fixture show</title></programme></tv>`,
  )
  Object.assign(f.store.options, {
    iptvPlaylist: playlist,
    iptvGuide: guide,
    iptvAllowedOrigins: ['https://stream.example'],
  })
  configureAutomation(f.store, f.pedro, { ...enabled, acquisition: false, iptv: true })
  await f.worker.runOnce()
  assert.equal(f.store.one("SELECT state FROM background_jobs WHERE kind='iptv'")!.state, 'waiting')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM tv_channels')!.n, 1)
  const programmes = f.store.all('SELECT * FROM tv_programmes')
  assert.equal(programmes.length, 1)
  await writeFile(guide, '<tv><programme>broken')
  due(f.store)
  await f.worker.runOnce()
  assert.equal(f.store.one("SELECT state FROM background_jobs WHERE kind='iptv'")!.state, 'retry')
  assert.deepEqual(f.store.all('SELECT * FROM tv_programmes'), programmes)
})
