import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, rmdir, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Row, Store } from '../src/server/store.ts'
import {
  acquisitionContext,
  dispatchRelease,
  downloadDetails,
  importDownload,
  refreshJob,
  searchReleases,
} from '../src/server/acquisition.ts'
import { acquisitionMissing } from '../src/server/acquisition-config.ts'
import { acquisitionPolicy } from '../src/server/acquisition-policy.ts'
import { BackgroundWorker, configureAutomation } from '../src/server/jobs.ts'
import { buildTorrent, magnetFor, type BuiltTorrent } from './helpers/bittorrent-v2.ts'
import { video } from './helpers/acquisition.ts'
import { transmissionFixture, TR_PASSWORD, TR_USER, type TrEntry } from './helpers/transmission.ts'

type Fixture = Awaited<ReturnType<typeof transmissionFixture>>
const READ_ONLY_OR_ADD = new Set(['session_get', 'torrent_get', 'torrent_add'])
const automation = {
  acquisition: true,
  library: false,
  iptv: false,
  searchMinutes: 30,
  libraryMinutes: 60,
  iptvMinutes: 360,
}
const content = (size: number, seed = 1) => {
  const b = Buffer.alloc(size)
  for (let i = 0; i < size; i++) b[i] = (i * 31 + seed * 7) & 255
  return b
}
const candidate = async (f: Fixture) =>
  (await searchReleases(f.store, f.pedro, 'sintel')).results[0].id
const sha256 = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
/** Real generated media plus a release note, described by a torrent of those exact bytes. */
async function payload(f: Fixture, version: 'v1' | 'hybrid' = 'v1') {
  await video(f.root, 'eng', 'payload/video.mp4')
  await writeFile(join(f.root, 'payload/readme.txt'), 'Fixture release notes.\n')
  return buildTorrent(
    version,
    [
      { path: 'video.mp4', content: await readFile(join(f.root, 'payload/video.mp4')) },
      { path: 'readme.txt', content: await readFile(join(f.root, 'payload/readme.txt')) },
    ],
    { name: 'payload' },
  )
}
const videoIndex = (e: TrEntry) => e.files.findIndex((x) => x.name === 'payload/video.mp4')
const seeding = (e: TrEntry) =>
  JSON.stringify([
    e.seed_ratio_mode,
    e.seed_ratio_limit,
    e.seed_idle_mode,
    e.labels,
    e.download_dir,
  ])
/** Every persisted row, to prove secrets and service addresses are never stored. */
function dump(store: Store) {
  return store
    .all("SELECT name FROM sqlite_master WHERE type='table'")
    .map((t) => JSON.stringify(store.all(`SELECT * FROM "${t.name}"`)))
    .join('\n')
}
function assertNoSecrets(f: Fixture, text: string) {
  for (const secret of [
    TR_PASSWORD,
    TR_USER,
    'fixture-qb-secret',
    'fixture-session-token',
    f.url,
    `127.0.0.1:${f.port}`,
    '/srv/private',
    'passkey',
  ])
    assert.equal(text.includes(secret), false, `leaked ${secret}`)
}
const methodsAreSafe = (f: Fixture) =>
  assert.ok(
    f.state.methods.every((m) => READ_ONLY_OR_ADD.has(m)),
    `unexpected downloader method in ${f.state.methods.join(',')}`,
  )

test('an add challenge rechecks manager authority before any effective submission', async (t) => {
  const f = await transmissionFixture(t)
  f.serve(buildTorrent('v1', [{ path: 'video.mp4', content: Buffer.alloc(20) }]))
  const key = await candidate(f)
  f.state.beforeRpc = (method) => {
    if (method !== 'torrent_get') return
    f.state.beforeRpc = null
    f.state.sessionId = 'rotated-after-lookup'
    f.state.before409 = () => {
      f.state.before409 = null
      f.store.run('UPDATE profiles SET is_manager=0 WHERE id=?', f.pedro.id)
    }
  }
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'sintel', key, '', null),
    /household owner/,
  )
  assert.equal(f.state.addCalls, 0)
  assert.equal(f.state.torrents.length, 0)
  assert.equal(f.store.one('SELECT state FROM download_jobs')!.state, 'failed')
})

test('dispatch refuses an unavailable or replaced download root after lookup', async (t) => {
  for (const replace of [false, true]) {
    const f = await transmissionFixture(t)
    const mapped = join(f.root, 'mapped')
    await mkdir(mapped)
    f.store.options.downloadRoot = mapped
    f.serve(buildTorrent('v1', [{ path: 'video.mp4', content: Buffer.alloc(20) }]))
    const key = await candidate(f)
    f.state.beforeRpc = async (method) => {
      if (method !== 'torrent_get') return
      f.state.beforeRpc = null
      await rmdir(mapped)
      if (replace) await mkdir(mapped)
    }
    await assert.rejects(
      dispatchRelease(f.store, f.pedro, 'sintel', key, '', null),
      /download root/,
    )
    assert.equal(f.state.addCalls, 0)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)
  }
})

test('import rejects a fresh incomplete or verifying torrent despite complete file counters', async (t) => {
  const f = await transmissionFixture(t)
  f.serve(await payload(f))
  const job = await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)
  const entry = f.state.torrents[0]
  f.complete(entry)
  let reads = 0
  f.state.beforeRpc = (method, params) => {
    if (method === 'torrent_get' && params.fields.includes('status') && ++reads === 2) {
      entry.status = 2
      entry.percent_done = 0.5
      entry.left_until_done = 1
    }
  }
  await assert.rejects(
    importDownload(f.store, f.pedro, job.id, [{ index: videoIndex(entry), audioEvidence: '' }]),
    /no longer reports verified completion/,
  )
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_files')!.n, 0)
  assert.notEqual(f.store.one('SELECT state FROM download_jobs')!.state, 'imported')
})

// ------------------------------------------------------------------ configuration

test('Transmission is an explicit selection that never falls back and rejects unsafe endpoints', async (t) => {
  const base = { prowlarrUrl: 'http://p/', prowlarrKey: 'k', downloadRoot: '/d' }
  const qb = { qbittorrentUrl: 'http://q/', qbittorrentUsername: 'u', qbittorrentPassword: 'p' }
  assert.deepEqual(acquisitionMissing({ ...base, ...qb }), [])
  assert.deepEqual(acquisitionMissing({ ...base, ...qb, downloader: 'transmission' }), [
    'Transmission RPC URL',
  ])
  assert.deepEqual(
    acquisitionMissing({
      ...base,
      downloader: 'transmission',
      transmissionUrl: 'http://t/transmission/rpc',
      transmissionUsername: 'u',
    }),
    ['Transmission password'],
  )
  assert.deepEqual(
    acquisitionMissing({
      ...base,
      downloader: 'transmission',
      transmissionUrl: 'http://t/transmission/rpc',
    }),
    [],
  )
  assert.deepEqual(acquisitionMissing({ ...base, ...qb, downloader: 'rtorrent' }), [
    'a supported downloader (deluge, qbittorrent or transmission)',
  ])
  // Without an explicit selection a Transmission URL alone does not replace qBittorrent.
  assert.deepEqual(acquisitionMissing({ ...base, transmissionUrl: 'http://t/transmission/rpc' }), [
    'qBittorrent URL',
    'qBittorrent username',
    'qBittorrent password',
  ])

  const f = await transmissionFixture(t)
  f.serve(buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000) }]))
  const key = await candidate(f)
  const messages: string[] = []
  for (const bad of [
    `http://${TR_USER}:${TR_PASSWORD}@127.0.0.1:${f.port}/transmission/rpc`,
    `${f.url}?token=${TR_PASSWORD}`,
    `http://127.0.0.1:${f.port}/transmission/web/`,
    `ftp://127.0.0.1:${f.port}/transmission/rpc`,
  ]) {
    f.store.options = { ...f.options, transmissionUrl: bad } as Store['options']
    await assert.rejects(dispatchRelease(f.store, f.pedro, 'sintel', key, '', null), (e: Error) => {
      messages.push(e.message)
      return /Transmission RPC URL/.test(e.message)
    })
  }
  f.store.options = { ...f.options, transmissionUrl: undefined } as Store['options']
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'sintel', key, '', null),
    /connector configuration/,
  )
  f.store.options = { ...f.options, downloader: 'rtorrent' } as Store['options']
  assert.equal(acquisitionContext(f.store, f.pedro, 'sintel').downloader.backend, null)
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'sintel', key, '', null),
    /connector configuration/,
  )
  // Nothing reached either downloader, and no message carries a secret.
  assert.equal(f.state.methods.length + f.state.handshakes + f.state.unauthorized, 0)
  assert.deepEqual(f.state.qbRequests, [])
  assertNoSecrets(f, messages.join('\n'))
  f.store.options = { ...f.options } as Store['options']
  const context = acquisitionContext(f.store, f.pedro, 'sintel')
  assert.deepEqual(context.downloader, {
    backend: 'transmission',
    label: 'Transmission',
    ready: true,
  })
  assertNoSecrets(f, JSON.stringify(context))
})

// ------------------------------------------------------------------ reviewed dispatch and import

test('a v1 release dispatches once through the 409 handshake, reconciles by full hash and imports in place', async (t) => {
  const f = await transmissionFixture(t)
  const built = await payload(f)
  f.serve(built)
  const key = await candidate(f)
  const [a, b] = await Promise.all([
    dispatchRelease(f.store, f.pedro, 'sintel', key, '', null),
    dispatchRelease(f.store, f.pedro, 'sintel', key, '', null),
  ])
  assert.equal(a.id, b.id)
  assert.equal(f.state.addCalls, 1)
  assert.ok(f.state.handshakes >= 1)
  // The add carries only the reviewed artifact, the mapped directory and a Lantern label.
  const add = Object.fromEntries(Object.entries(f.state.adds[0]).filter(([, v]) => v != null))
  assert.deepEqual(add, {
    metainfo: '<metainfo>',
    download_dir: '/downloads',
    labels: [`lantern-${a.id}`],
  })
  assert.deepEqual(a.downloader, {
    backend: 'transmission',
    label: 'Transmission',
    binding: 'current',
    legacy: false,
  })
  const binding = f.store.one('SELECT * FROM acquisition_downloader_bindings WHERE job_id=?', a.id)!
  assert.equal(binding.backend, 'transmission')
  assert.match(binding.endpoint, /^[a-f0-9]{32}$/)

  // A daemon restart rotates the CSRF token and renumbers numeric IDs.
  f.restart()
  const job = await refreshJob(f.store, f.pedro, a.id)
  assert.equal(job.state, 'downloading')
  assert.equal(job.progress, 25)
  assert.deepEqual(
    [job.torrent?.version, job.torrent?.v1, job.torrent?.downloaderId, job.torrent?.confirmed],
    ['v1', built.v1, built.v1, true],
  )
  const entry = f.state.torrents[0]
  // Tracker errors are not payload failures, and their text (passkeys) is never surfaced.
  Object.assign(entry, {
    error: 2,
    error_string:
      'Tracker gave HTTP 404 (https://tracker.invalid/announce?passkey=fixture-passkey)',
  })
  const tracker = await refreshJob(f.store, f.pedro, a.id)
  assert.equal(tracker.state, 'downloading')
  assert.equal(tracker.message, 'Downloader state: downloading.')
  Object.assign(entry, { error: 0, error_string: '' })
  f.complete(entry)
  assert.equal((await refreshJob(f.store, f.pedro, a.id)).state, 'validating')
  const details = await downloadDetails(f.store, f.pedro, a.id)
  assert.deepEqual(
    details.files!.map((x) => [x.name, x.complete, x.selected, x.index]),
    [['payload/video.mp4', true, true, videoIndex(entry)]],
  )
  const path = join(f.root, 'payload/video.mp4'),
    before = await sha256(path),
    policyBefore = seeding(entry)
  const imported = await importDownload(f.store, f.pedro, a.id, [
    { index: videoIndex(entry), audioEvidence: '' },
  ])
  assert.equal(imported.state, 'imported')
  // Imported in place: same bytes, same path, still seeding under its existing policy.
  assert.equal(
    f.store.one("SELECT path FROM files WHERE source='download'")!.path,
    await realpath(path),
  )
  assert.equal(await sha256(path), before)
  assert.equal(seeding(entry), policyBefore)
  assert.equal(f.state.torrents.length, 1)
  assert.equal(f.state.addCalls, 1)
  methodsAreSafe(f)
  const audit = JSON.parse(
    f.store.one("SELECT details FROM acquisition_audit WHERE action='file-import'")!.details,
  )
  assert.deepEqual(audit.torrent, { v1: built.v1, v2: null })
  const provenance = JSON.parse(
    f.store.one('SELECT provenance FROM acquisition_torrent_identities WHERE job_id=?', a.id)!
      .provenance,
  )
  assert.ok(provenance.some((p: Row) => p.source === 'transmission' && p.verified))
  // A repeated dispatch after import does not submit another copy.
  await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)
  assert.equal(f.state.addCalls, 1)
  assertNoSecrets(f, dump(f.store) + JSON.stringify([a, job, details, imported]))
})

test('hybrids are proven by their full v1 hash with the v2 hash kept; v2-only and btmh-only releases stop before any add', async (t) => {
  const f = await transmissionFixture(t)
  // A v2-only torrent: Transmission 4.1 rejects metainfo without v1 metadata.
  f.serve(buildTorrent('v2', [{ path: 'Sintel.2010.mkv', content: content(40000) }]))
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null),
    /v2-only.*Nothing was submitted/,
  )
  // A btmh-only magnet carries no hash Transmission can key a torrent by.
  const hybrid = await payload(f, 'hybrid')
  f.state.known.push(hybrid)
  f.state.magnet = magnetFor(hybrid, ['btmh'])
  f.state.release.mode = 'magnet-url'
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null),
    /btih.*Nothing was submitted/,
  )
  // A truncated v1-looking claim does not upgrade a btmh-only identity either.
  f.state.release.infoHash = hybrid.v1!
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null),
    /btih/,
  )
  f.state.release.infoHash = undefined
  assert.equal(f.state.addCalls, 0)
  assert.ok(!f.state.methods.includes('torrent_add'))
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)

  // The hybrid .torrent is added by metainfo; identity keeps both full hashes.
  f.serve(hybrid)
  f.state.release.infoHash = hybrid.v2!
  const job = await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)
  assert.equal(job.state, 'downloading')
  assert.equal(f.state.torrents[0].hash_string, hybrid.v1)
  const refreshed = await refreshJob(f.store, f.pedro, job.id)
  assert.deepEqual(
    [refreshed.torrent?.version, refreshed.torrent?.v1, refreshed.torrent?.v2],
    ['hybrid', hybrid.v1, hybrid.v2],
  )
  assert.equal(refreshed.torrent?.downloaderId, hybrid.v1)
  const provenance: Row[] = JSON.parse(
    f.store.one('SELECT provenance FROM acquisition_torrent_identities WHERE job_id=?', job.id)!
      .provenance,
  )
  const proof = provenance.find((p) => p.source === 'transmission')!
  assert.deepEqual([proof.field, proof.value, proof.verified], ['v1', hybrid.v1, true])
  assert.match(proof.note, /not re-checked/)
  // Lookups never send a v2 value or a 40-character v2 prefix as an identifier.
  for (const p of f.state.methods) assert.ok(READ_ONLY_OR_ADD.has(p))
  // Transmission lists BEP 47 pad files as ordinary files; only media is offered.
  const entry = f.state.torrents[0]
  assert.ok(entry.files.some((x) => x.name.startsWith('payload/.pad/')))
  f.complete(entry)
  await refreshJob(f.store, f.pedro, job.id)
  const details = await downloadDetails(f.store, f.pedro, job.id)
  assert.deepEqual(
    details.files!.map((x) => x.name),
    ['payload/video.mp4'],
  )
  const imported = await importDownload(f.store, f.pedro, job.id, [
    { index: videoIndex(entry), audioEvidence: '' },
  ])
  assert.equal(imported.state, 'imported')
  const audit = JSON.parse(
    f.store.one("SELECT details FROM acquisition_audit WHERE action='file-import'")!.details,
  )
  assert.deepEqual(audit.torrent, { v1: hybrid.v1, v2: hybrid.v2 })

  // A btih+btmh magnet is submitted as a magnet and keyed by its v1 hash.
  const g = await transmissionFixture(t)
  const other = buildTorrent('hybrid', [{ path: 'Sintel.2010.mkv', content: content(40000, 3) }])
  g.state.known.push(other)
  g.state.magnet = magnetFor(other, ['btih', 'btmh'])
  g.state.release.mode = 'redirect-magnet'
  const magnetJob = await dispatchRelease(g.store, g.pedro, 'sintel', await candidate(g), '', null)
  assert.match(g.state.adds[0].filename, /^magnet:\?xt=urn:btih:/)
  assert.equal(g.state.adds[0].metainfo, undefined)
  assert.equal(magnetJob.torrent?.v2, other.v2)
  assert.equal((await refreshJob(g.store, g.pedro, magnetJob.id)).state, 'downloading')
  g.metadata(g.state.torrents[0])
  assert.equal((await refreshJob(g.store, g.pedro, magnetJob.id)).torrent?.v2, other.v2)
  assert.equal(g.state.addCalls, 1)
})

test('duplicate adds are adopted only after full-hash proof and contradictory hashes fail closed', async (t) => {
  // Another client adds the payload between Lantern's lookup and its add.
  const f = await transmissionFixture(t)
  const built = buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000) }])
  f.serve(built)
  f.state.beforeRpc = (method) => {
    if (method !== 'torrent_add') return
    f.state.beforeRpc = null
    f.state.torrents.push({
      id: 77,
      hash_string: built.v1!,
      name: 'Sintel.2010.mkv',
      status: 6,
      error: 0,
      error_string: '',
      percent_done: 1,
      left_until_done: 0,
      metadata_percent_complete: 1,
      download_dir: '/downloads',
      labels: ['operator'],
      files: [{ name: 'Sintel.2010.mkv', length: 40000, bytes_completed: 40000 }],
      wanted: [true],
      seed_ratio_mode: 1,
      seed_ratio_limit: 5,
      seed_idle_mode: 2,
      upload_ratio: 3,
    })
  }
  const adopted = await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)
  assert.equal(adopted.state, 'downloading')
  assert.match(adopted.message, /existing payload/)
  assert.equal(f.state.addCalls, 1)
  assert.equal(f.state.torrents.length, 1)
  assert.deepEqual(f.state.torrents[0].labels, ['operator'])
  assert.equal(adopted.torrent?.confirmed, true)
  // An existing payload is adopted with no add at all.
  const g = await transmissionFixture(t)
  g.serve(built)
  g.state.torrents.push({ ...f.state.torrents[0] })
  const existing = await dispatchRelease(g.store, g.pedro, 'sintel', await candidate(g), '', null)
  assert.match(existing.message, /existing payload/)
  assert.equal(g.state.addCalls, 0)
  // Transmission answering a lookup with another hash is a conflict: nothing is submitted.
  const h = await transmissionFixture(t)
  h.serve(built)
  h.state.torrents.push({ ...f.state.torrents[0] })
  h.state.getMismatch = true
  await assert.rejects(
    dispatchRelease(h.store, h.pedro, 'sintel', await candidate(h), '', null),
    /different torrent.*Nothing was submitted/,
  )
  assert.equal(h.state.addCalls, 0)
  assert.equal(h.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)
  // An add result naming another hash fails closed without import or a second add.
  const m = await transmissionFixture(t)
  m.serve(built)
  m.state.addResult = 'mismatch'
  const failed = await dispatchRelease(m.store, m.pedro, 'sintel', await candidate(m), '', null)
  assert.equal(failed.state, 'failed')
  assert.match(failed.message, /different info hash/)
  assert.equal(m.state.addCalls, 1)
  await assert.rejects(
    importDownload(m.store, m.pedro, failed.id, [{ index: 0, audioEvidence: '' }]),
    /completion/,
  )
  assert.equal(m.store.one('SELECT COUNT(*) n FROM download_files')!.n, 0)
})

test('a dropped add or garbled result stays unknown and reconciles by hash after restart without resubmission', async (t) => {
  const f = await transmissionFixture(t, true)
  const built = buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000) }])
  f.serve(built)
  f.state.dropAdd = true
  const key = await candidate(f)
  const job = await dispatchRelease(f.store, f.pedro, 'sintel', key, '', null)
  assert.equal(job.state, 'unknown')
  assert.match(job.message, /do not submit another copy/)
  assert.equal((await dispatchRelease(f.store, f.pedro, 'sintel', key, '', null)).state, 'unknown')
  assert.equal(f.state.addCalls, 1)
  // Lantern and the daemon both restart: new Store, new CSRF token, renumbered IDs.
  f.restart()
  const reopened = f.reopen(f.store)
  const recovered = await refreshJob(reopened, f.pedro, job.id)
  assert.equal(recovered.state, 'downloading')
  assert.equal(recovered.torrent?.confirmed, true)
  assert.equal(recovered.downloader?.binding, 'current')
  assert.equal(f.state.addCalls, 1)
  // A success reply without a torrent object is not proof either way.
  const g = await transmissionFixture(t)
  g.serve(buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000, 5) }]))
  g.state.addResult = 'garbled'
  const garbled = await dispatchRelease(g.store, g.pedro, 'sintel', await candidate(g), '', null)
  assert.equal(garbled.state, 'unknown')
  assert.equal((await refreshJob(g.store, g.pedro, garbled.id)).state, 'downloading')
  assert.equal(g.state.addCalls, 1)
})

// ------------------------------------------------------------------ provenance binding

test('jobs stay bound to their downloader backend and endpoint across config changes and restart', async (t) => {
  const f = await transmissionFixture(t, true)
  f.store.run("UPDATE interests SET withdrawn=1 WHERE title_id<>'sintel'")
  const built = await payload(f)
  f.serve(built)
  const job = await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)
  f.complete(f.state.torrents[0])
  assert.equal((await refreshJob(f.store, f.pedro, job.id)).state, 'validating')
  const methods = f.state.methods.length
  const blocked = async (store: Store) => {
    const changed = await refreshJob(store, f.pedro, job.id)
    assert.equal(changed.downloader?.binding, 'changed')
    assert.match(changed.message, /bound to a different downloader configuration \(Transmission\)/)
    assert.equal(changed.state, 'validating')
    await assert.rejects(downloadDetails(store, f.pedro, job.id), /bound to a different/)
    await assert.rejects(
      importDownload(store, f.pedro, job.id, [
        { index: videoIndex(f.state.torrents[0]), audioEvidence: '' },
      ]),
      /bound to a different/,
    )
  }
  // Operator switches to qBittorrent: the job is neither reconciled nor imported there.
  f.store.options = { ...f.options, downloader: 'qbittorrent' } as Store['options']
  await blocked(f.store)
  assert.deepEqual(f.state.qbRequests, [])
  // Background automation sends it to review instead of waiting or resubmitting.
  configureAutomation(f.store, f.pedro, automation)
  const worker = new BackgroundWorker(f.store)
  await worker.runOnce()
  const queue = f.store.one("SELECT * FROM background_jobs WHERE kind='acquire'")!
  assert.equal(queue.state, 'review')
  assert.match(queue.message, /bound to a different downloader/)
  assert.deepEqual(f.state.qbRequests, [])
  // Another Transmission endpoint (even the same daemon) is a different binding.
  f.store.options = {
    ...f.options,
    transmissionUrl: `http://127.0.0.1:${f.port}/second/transmission/rpc`,
  } as Store['options']
  await blocked(f.store)
  assert.equal(f.state.methods.length, methods)
  assert.equal(f.state.addCalls, 1)
  // Restarting with the original configuration resumes the same job.
  const reopened = f.reopen(f.store)
  const resumed = await refreshJob(reopened, f.pedro, job.id)
  assert.equal(resumed.downloader?.binding, 'current')
  assert.equal(
    (
      await importDownload(reopened, f.pedro, job.id, [
        { index: videoIndex(f.state.torrents[0]), audioEvidence: '' },
      ])
    ).state,
    'imported',
  )
  assert.equal(f.state.addCalls, 1)
  methodsAreSafe(f)
})

test('legacy rows default to qBittorrent: Transmission never touches them and qBittorrent still owns them', async (t) => {
  const f = await transmissionFixture(t)
  const title = f.store.one('SELECT * FROM titles WHERE id=?', 'sintel')!
  // A row exactly as the pre-selection code wrote it: no downloader binding.
  f.store.run(
    "INSERT INTO download_jobs (id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,state,selected_by) VALUES ('legacy','sintel',?,'Sintel 2010 English 720p',7,'Public',?,'downloading','pedro')",
    'a'.repeat(40),
    JSON.stringify(acquisitionPolicy(f.store, title)),
  )
  const legacy = await refreshJob(f.store, f.pedro, 'legacy')
  assert.deepEqual(legacy.downloader, {
    backend: 'qbittorrent',
    label: 'qBittorrent',
    binding: 'changed',
    legacy: true,
  })
  assert.match(legacy.message, /\(qBittorrent\)/)
  assert.equal(f.state.methods.length, 0)
  // Re-dispatching the same payload on Transmission is refused before any downloader call.
  f.serve(buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000) }]))
  f.store.run("UPDATE download_jobs SET state='failed' WHERE id='legacy'")
  f.store.run("UPDATE download_jobs SET info_hash=? WHERE id='legacy'", f.state.known[0].v1)
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null),
    /bound to a different downloader configuration \(qBittorrent\)/,
  )
  assert.ok(!f.state.methods.includes('torrent_get'))
  assert.equal(f.state.addCalls, 0)
  // With qBittorrent selected again, the legacy row is reconciled there as before.
  f.store.run("UPDATE download_jobs SET state='downloading' WHERE id='legacy'")
  f.store.options = { ...f.options, downloader: undefined } as Store['options']
  await assert.rejects(refreshJob(f.store, f.pedro, 'legacy'), /qBittorrent sign-in failed/)
  assert.ok(f.state.qbRequests.includes('/qb/api/v2/auth/login'))
})

// ------------------------------------------------------------------ file boundaries

test('Transmission file names, selection and save paths cannot bypass root, symlink or completeness checks', async (t) => {
  const f = await transmissionFixture(t)
  const built = await payload(f)
  f.serve(built)
  const job = await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)
  const entry = f.state.torrents[0],
    index = videoIndex(entry),
    path = join(f.root, 'payload/video.mp4'),
    before = await sha256(path)
  f.complete(entry)
  await refreshJob(f.store, f.pedro, job.id)
  const attempt = () =>
    importDownload(f.store, f.pedro, job.id, [{ index, audioEvidence: 'Checked.' }])
  // The reported save path must equal the configured client path.
  entry.download_dir = '/elsewhere'
  await assert.rejects(downloadDetails(f.store, f.pedro, job.id), /save path/)
  await assert.rejects(attempt(), /save path/)
  entry.download_dir = '/downloads/'
  assert.equal((await downloadDetails(f.store, f.pedro, job.id)).files!.length, 1)
  // A move between the lookup and the file listing is caught after the await.
  f.state.beforeRpc = (method, params) => {
    if (method === 'torrent_get' && params.fields?.includes('files')) {
      f.state.beforeRpc = null
      entry.download_dir = '/moved'
    }
  }
  await assert.rejects(downloadDetails(f.store, f.pedro, job.id), /save path changed/)
  entry.download_dir = '/downloads'
  // The file listing must name the same full hash again.
  f.state.beforeRpc = (method, params) => {
    if (method === 'torrent_get' && params.fields?.includes('files')) {
      f.state.beforeRpc = null
      f.state.getMismatch = true
    }
  }
  await assert.rejects(downloadDetails(f.store, f.pedro, job.id), /full info hash/)
  f.state.getMismatch = false
  // Per-file completeness is required even when the torrent reports completion.
  entry.files[index].bytes_completed -= 1
  await assert.rejects(attempt(), /not completely downloaded/)
  entry.files[index].bytes_completed += 1
  // Deselected files are listed as unselected and are not counted as the payload.
  entry.wanted[index] = false
  assert.equal((await downloadDetails(f.store, f.pedro, job.id)).files![0].selected, false)
  entry.wanted[index] = true
  // Names that escape the root, absolute names and symlinks out of the root are refused.
  const outside = await mkdtemp(join(resolve('.data/test-tmp'), 'transmission-outside-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  await writeFile(join(outside, 'secret.mp4'), await readFile(path))
  await symlink(join(outside, 'secret.mp4'), join(f.root, 'payload/link.mp4'))
  for (const name of ['../outside.mp4', join(outside, 'secret.mp4'), 'payload/link.mp4']) {
    entry.files[index].name = name
    await assert.rejects(attempt(), /outside/)
  }
  entry.files[index].name = 'payload/video.mp4'
  // A movie file is never mapped to an episode.
  await assert.rejects(
    importDownload(f.store, f.pedro, job.id, [
      { index, episodeId: 'sintel-ep', audioEvidence: '' },
    ]),
    /episode/,
  )
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_files')!.n, 0)
  assert.equal(f.store.one("SELECT COUNT(*) n FROM files WHERE source='download'")!.n, 0)
  assert.equal(await sha256(path), before)
  methodsAreSafe(f)
})

test('series files through Transmission still require explicit native episode mapping', async (t) => {
  const f = await transmissionFixture(t)
  f.store.run(
    'INSERT INTO episodes (id,title_id,season,number,name) VALUES (?,?,?,?,?)',
    'native-5-13',
    'film-club',
    5,
    13,
    'Native fixture episode',
  )
  const { updateAcquisitionPolicy } = await import('../src/server/acquisition-policy.ts')
  const { requestTitle } = await import('../src/server/domain.ts')
  updateAcquisitionPolicy(f.store, f.store.one('SELECT * FROM titles WHERE id=?', 'film-club')!, {
    audioMode: 'auto',
    originalLanguage: 'en',
    minHeight: 0,
    maxHeight: null,
    note: '',
  })
  requestTitle(f.store, f.pedro, 'film-club', [5])
  f.state.release.title = 'Blender Film Club 2026 S06E13 English 720p'
  await video(f.root, 'eng', 'payload/Show.S06E13.mp4')
  const built = buildTorrent(
    'v1',
    [
      {
        path: 'Show.S06E13.mp4',
        content: await readFile(join(f.root, 'payload/Show.S06E13.mp4')),
      },
      { path: 'notes.txt', content: Buffer.from('notes') },
    ],
    { name: 'payload' },
  )
  f.serve(built)
  const search = await searchReleases(f.store, f.pedro, 'film-club')
  const job = await dispatchRelease(
    f.store,
    f.pedro,
    'film-club',
    search.results[0].id,
    'Source scene S06E13 is native season 5 episode 13.',
    [5],
  )
  const entry = f.state.torrents[0]
  f.complete(entry)
  await refreshJob(f.store, f.pedro, job.id)
  const index = entry.files.findIndex((x) => x.name.endsWith('.mp4'))
  await assert.rejects(
    importDownload(f.store, f.pedro, job.id, [{ index, audioEvidence: '' }]),
    /exact native episode/,
  )
  const imported = await importDownload(f.store, f.pedro, job.id, [
    { index, episodeId: 'native-5-13', audioEvidence: '' },
  ])
  assert.equal(imported.state, 'imported')
  assert.equal(
    f.store.one("SELECT episode_id FROM files WHERE source='download'")!.episode_id,
    'native-5-13',
  )
})

// ------------------------------------------------------------------ authority during awaits

test('authority, policy and approval changes during Transmission RPC awaits stop dispatch and import', async (t) => {
  const f = await transmissionFixture(t)
  const built = await payload(f)
  f.serve(built)
  const key = await candidate(f)
  // Ownership is revoked while Transmission answers the pre-add lookup.
  f.state.beforeRpc = (method) => {
    if (method !== 'torrent_get') return
    f.state.beforeRpc = null
    f.store.run('UPDATE profiles SET is_manager=0 WHERE id=?', f.pedro.id)
  }
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'sintel', key, '', null),
    /household owner/,
  )
  assert.equal(f.state.addCalls, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)
  f.store.run('UPDATE profiles SET is_manager=1 WHERE id=?', f.pedro.id)
  const job = await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)
  const entry = f.state.torrents[0],
    index = videoIndex(entry)
  f.complete(entry)
  await refreshJob(f.store, f.pedro, job.id)
  const filesAwait = (change: () => void) => {
    f.state.beforeRpc = (method, params) => {
      if (method === 'torrent_get' && params.fields?.includes('files')) {
        f.state.beforeRpc = null
        change()
      }
    }
  }
  // Ownership is revoked while the file list is fetched.
  filesAwait(() => f.store.run('UPDATE profiles SET is_manager=0 WHERE id=?', f.pedro.id))
  await assert.rejects(
    importDownload(f.store, f.pedro, job.id, [{ index, audioEvidence: '' }]),
    /household owner/,
  )
  f.store.run('UPDATE profiles SET is_manager=1 WHERE id=?', f.pedro.id)
  // The policy changes while the file list is fetched.
  filesAwait(() =>
    f.store.run("UPDATE acquisition_policies SET min_height=1080 WHERE title_id='sintel'"),
  )
  await assert.rejects(
    importDownload(f.store, f.pedro, job.id, [{ index, audioEvidence: '' }]),
    /policy changed/,
  )
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_files')!.n, 0)

  // Background: withdrawal during the lookup cancels before any add.
  const g = await transmissionFixture(t)
  g.store.run("UPDATE interests SET withdrawn=1 WHERE title_id<>'sintel'")
  g.serve(buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000) }]))
  g.state.beforeRpc = (method) => {
    if (method === 'torrent_get')
      g.store.run('UPDATE profiles SET is_manager=0 WHERE id=?', g.pedro.id)
  }
  configureAutomation(g.store, g.pedro, automation)
  await new BackgroundWorker(g.store).runOnce()
  assert.equal(g.state.addCalls, 0)
  assert.equal(g.store.one('SELECT COUNT(*) n FROM files')!.n, 0)
})

// ------------------------------------------------------------------ automatic acquisition

test('automatic acquisition dispatches, reconciles and imports through Transmission exactly once', async (t) => {
  const f = await transmissionFixture(t)
  f.store.run("UPDATE interests SET withdrawn=1 WHERE title_id<>'sintel'")
  const built = await payload(f)
  f.serve(built)
  const worker = new BackgroundWorker(f.store)
  configureAutomation(f.store, f.pedro, automation)
  assert.equal(await worker.runOnce(), true)
  assert.equal(f.state.addCalls, 1)
  const background = () =>
    f.store.one("SELECT * FROM background_jobs WHERE kind='acquire' AND target='sintel'")!
  assert.equal(background().state, 'waiting')
  f.complete(f.state.torrents[0])
  f.store.run('UPDATE background_jobs SET next_at=0')
  await worker.runOnce()
  assert.equal(background().state, 'completed')
  assert.equal(f.store.one('SELECT state FROM download_jobs')!.state, 'imported')
  assert.equal(f.store.one('SELECT info_hash FROM download_jobs')!.info_hash, built.v1)
  assert.equal(f.state.addCalls, 1)
  assert.equal(f.state.torrents.length, 1)
  methodsAreSafe(f)
  assertNoSecrets(f, dump(f.store))
})

// ------------------------------------------------------------------ transport safety

test('the RPC handshake is bounded and auth, redirect and version failures leak nothing and submit nothing', async (t) => {
  const f = await transmissionFixture(t)
  f.serve(buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000) }]))
  const key = await candidate(f)
  const messages: string[] = []
  const refused = async (pattern: RegExp) =>
    assert.rejects(dispatchRelease(f.store, f.pedro, 'sintel', key, '', null), (e: Error) => {
      messages.push(e.message)
      return pattern.test(e.message)
    })
  f.state.always409 = true
  await refused(/session handshake/)
  assert.equal(f.state.handshakes, 3)
  f.state.always409 = false
  f.state.reject401 = true
  await refused(/sign-in failed/)
  f.state.reject401 = false
  f.state.redirect = true
  await refused(/redirect/)
  assert.equal(f.state.redirectHits, 0)
  f.state.redirect = false
  // Transmission 4.0 and older speak only the deprecated protocol.
  f.state.legacy = true
  await refused(/Transmission 4\.1 or newer/)
  f.state.legacy = false
  // A reply for another request ID is not accepted as this request's answer.
  f.state.wrongId = true
  await refused(/invalid metadata/)
  f.state.wrongId = false
  for (const version of ['5.3.0', '7.0.0', 'garbage']) {
    f.state.rpcVersion = version
    await refused(/supported RPC version/)
  }
  assert.equal(f.state.addCalls, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)
  // A supported minor release then works, through a fresh handshake.
  f.state.rpcVersion = '6.1.0'
  assert.equal(
    (await dispatchRelease(f.store, f.pedro, 'sintel', key, '', null)).state,
    'downloading',
  )
  assert.equal(f.state.addCalls, 1)
  assertNoSecrets(f, messages.join('\n') + dump(f.store))
  methodsAreSafe(f)
})
