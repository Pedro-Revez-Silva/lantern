import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, rmdir, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Row, Store } from '../src/server/store.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  dispatchRelease,
  downloadDetails,
  importDownload,
  refreshJob,
  searchReleases,
} from '../src/server/acquisition.ts'
import { acquisitionMissing } from '../src/server/acquisition-config.ts'
import { bindJob } from '../src/server/downloaders.ts'
import { delugeDownloader } from '../src/server/deluge.ts'
import { parseTorrent } from '../src/server/torrent-identity.ts'
import { acquisitionPolicy } from '../src/server/acquisition-policy.ts'
import { BackgroundWorker, configureAutomation } from '../src/server/jobs.ts'
import { buildTorrent, magnetFor, type BuiltTorrent } from './helpers/bittorrent-v2.ts'
import { video } from './helpers/acquisition.ts'
import {
  delugeFixture,
  DG_HOST,
  DG_OTHER_HOST,
  DG_PASSWORD,
  type DgEntry,
} from './helpers/deluge.ts'

type Fixture = Awaited<ReturnType<typeof delugeFixture>>
/** Read calls plus the two reviewed add methods: nothing else may reach the Web UI. */
const ALLOWED = new Set([
  'auth.login',
  'web.connected',
  'web.get_host_status',
  'core.get_libtorrent_version',
  'core.get_torrent_status',
  'core.get_magnet_uri',
  'core.add_torrent_file',
  'core.add_torrent_magnet',
])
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
const sha256 = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
const candidate = async (f: Fixture, store: Store = f.store) =>
  (await searchReleases(store, f.pedro, 'sintel')).results[0].id
/** Production API call through handleRequest. */
async function api(f: Fixture, route: string, method = 'GET', payload?: unknown, store = f.store) {
  const response = await handleRequest(store, f.req(route, method, payload))
  return { status: response.status, body: (await response.json()) as Row }
}
/** Real generated media plus release notes, described by a torrent of those exact bytes. */
async function payload(f: Fixture, version: 'v1' | 'v2' | 'hybrid' = 'v1') {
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
const videoIndex = (e: DgEntry) => e.files.findIndex((x) => x.path === 'payload/video.mp4')
const seeding = (e: DgEntry) =>
  JSON.stringify([
    e.trackers,
    e.filePriorities,
    e.owner,
    e.stopRatio,
    e.addPaused,
    e.downloadLocation,
  ])
function dump(store: Store) {
  return store
    .all("SELECT name FROM sqlite_master WHERE type='table'")
    .map((t) => JSON.stringify(store.all(`SELECT * FROM "${t.name}"`)))
    .join('\n')
}
function assertNoSecrets(f: Fixture, text: string) {
  for (const secret of [
    DG_PASSWORD,
    'fixture-qb-secret',
    '_session_id',
    f.url,
    `127.0.0.1:${f.port}`,
    '/srv/private',
    'passkey',
    'tracker.invalid',
    'seed.invalid',
    'AddTorrentError',
    'KeyError',
    'Not authenticated',
    DG_HOST,
  ])
    assert.equal(text.includes(secret), false, `leaked ${secret}`)
}
const methodsAreSafe = (f: Fixture) =>
  assert.ok(
    f.state.methods.every((m) => ALLOWED.has(m)),
    `unexpected Web UI method in ${f.state.methods.join(',')}`,
  )
const adds = (f: Fixture) => f.state.methods.filter((m) => m.startsWith('core.add_')).length

// ------------------------------------------------------------------ configuration

test('Deluge is an explicit third selection that never falls back and rejects unsafe configuration', async (t) => {
  const base = { prowlarrUrl: 'http://p/', prowlarrKey: 'k', downloadRoot: '/d' }
  assert.deepEqual(acquisitionMissing({ ...base, downloader: 'deluge' }), [
    'Deluge Web UI URL',
    'Deluge Web UI password',
    'Deluge daemon host ID',
  ])
  assert.deepEqual(
    acquisitionMissing({
      ...base,
      downloader: 'DELUGE',
      delugeUrl: 'https://deluge.internal/json',
      delugePassword: 'x',
      delugeHostId: DG_HOST,
    }),
    [],
  )
  // Without an explicit selection Deluge settings never replace qBittorrent.
  assert.deepEqual(acquisitionMissing({ ...base, delugeUrl: 'https://d/json' }), [
    'qBittorrent URL',
    'qBittorrent username',
    'qBittorrent password',
  ])
  assert.deepEqual(acquisitionMissing({ ...base, downloader: 'rtorrent' }), [
    'a supported downloader (deluge, qbittorrent or transmission)',
  ])

  const f = await delugeFixture(t)
  f.serve(buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000) }]))
  const key = await candidate(f)
  const messages: string[] = []
  for (const bad of [
    { delugeUrl: `http://user:${DG_PASSWORD}@127.0.0.1:${f.port}/deluge/json` },
    { delugeUrl: `${f.url}?password=${DG_PASSWORD}` },
    { delugeUrl: `http://127.0.0.1:${f.port}/deluge/` },
    { delugeUrl: 'http://deluge.example.com:8112/json' },
    { delugeUrl: 'http://203.0.113.10:8112/json' },
    { delugeUrl: `ftp://127.0.0.1:${f.port}/deluge/json` },
    { delugeHostId: 'not-a-host-id' },
    { delugeHostId: DG_HOST.slice(0, 31) },
  ]) {
    f.store.options = { ...f.options, ...bad } as Store['options']
    const context = await api(f, 'acquisition/sintel')
    assert.equal(context.status, 200)
    assert.deepEqual(context.body.downloader, { backend: 'deluge', label: 'Deluge', ready: false })
    await assert.rejects(dispatchRelease(f.store, f.pedro, 'sintel', key, '', null), (e: Error) => {
      messages.push(e.message)
      return /Deluge (Web UI URL|daemon host ID) configuration/.test(e.message)
    })
  }
  f.store.options = { ...f.options, delugePassword: undefined } as Store['options']
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'sintel', key, '', null),
    /connector configuration/,
  )
  // Nothing reached the Web UI or any other downloader, and no message carries a secret.
  assert.deepEqual(f.state.methods, [])
  assert.deepEqual(f.state.otherRequests, [])
  assertNoSecrets(f, messages.join('\n'))
  // Private service names may use plain http; public names need https.
  f.store.options = { ...f.options, delugeUrl: 'http://deluge:8112/json' } as Store['options']
  assert.equal((await api(f, 'acquisition/sintel')).body.downloader.ready, true)
  f.store.options = { ...f.options } as Store['options']
  const context = await api(f, 'acquisition/sintel')
  assert.equal(context.status, 200)
  assert.deepEqual(context.body.downloader, { backend: 'deluge', label: 'Deluge', ready: true })
  assert.equal(context.body.configured, true)
  // Reading the context contacts no downloader when no job is tracked.
  assert.deepEqual(f.state.methods, [])
  assertNoSecrets(f, JSON.stringify(context.body))
})

// ------------------------------------------------------------------ reviewed dispatch and import

test('a v1 release dispatches once through the production API, is proven by full hash and imports in place', async (t) => {
  const f = await delugeFixture(t)
  const built = await payload(f)
  f.serve(built)
  const search = await api(f, 'acquisition/sintel/search', 'POST', {})
  assert.equal(search.status, 200)
  const candidateId = search.body.results[0].id
  const [a, b] = await Promise.all([
    api(f, 'acquisition/sintel/dispatch', 'POST', { candidateId }),
    api(f, 'acquisition/sintel/dispatch', 'POST', { candidateId }),
  ])
  assert.equal(a.status, 200)
  assert.equal(a.body.id, b.body.id)
  assert.equal(adds(f), 1)
  // The add carries only the reviewed metainfo and the mapped save location.
  assert.deepEqual(f.state.adds[0], {
    method: 'core.add_torrent_file',
    filename: 'lantern.torrent',
    options: { download_location: '/downloads' },
  })
  assert.deepEqual(a.body.downloader, {
    backend: 'deluge',
    label: 'Deluge',
    binding: 'current',
    legacy: false,
  })
  const jobId = a.body.id
  const binding = f.store.one(
    'SELECT * FROM acquisition_downloader_bindings WHERE job_id=?',
    jobId,
  )!
  assert.equal(binding.backend, 'deluge')
  assert.match(binding.endpoint, /^[a-f0-9]{32}$/)

  // Session expiry is recovered by one bounded re-login for read calls.
  f.state.sessions.clear()
  const refreshed = await api(f, `downloads/${jobId}/refresh`, 'POST')
  assert.equal(refreshed.status, 200)
  assert.equal(refreshed.body.state, 'downloading')
  assert.equal(refreshed.body.progress, 0)
  assert.deepEqual(
    [refreshed.body.torrent.version, refreshed.body.torrent.v1, refreshed.body.torrent.confirmed],
    ['v1', built.v1, true],
  )
  const entry = f.state.torrents[0]
  // Deluge's own message and tracker status (passkeys, paths) are never surfaced.
  assert.equal(refreshed.body.message, 'Downloader state: downloading.')
  f.complete(entry)
  assert.equal((await api(f, `downloads/${jobId}/refresh`, 'POST')).body.state, 'validating')
  const details = await api(f, `downloads/${jobId}`)
  assert.equal(details.status, 200)
  assert.deepEqual(
    details.body.files.map((x: Row) => [x.name, x.complete, x.selected, x.index]),
    [['payload/video.mp4', true, true, videoIndex(entry)]],
  )
  const path = join(f.root, 'payload/video.mp4'),
    before = await sha256(path),
    policyBefore = seeding(entry)
  const imported = await api(f, `downloads/${jobId}/import`, 'POST', {
    files: [{ index: videoIndex(entry) }],
  })
  assert.equal(imported.status, 200)
  assert.equal(imported.body.state, 'imported')
  assert.equal(
    f.store.one("SELECT path FROM files WHERE source='download'")!.path,
    await realpath(path),
  )
  assert.equal(await sha256(path), before)
  assert.equal(seeding(entry), policyBefore)
  assert.equal(f.state.torrents.length, 1)
  methodsAreSafe(f)
  const audit = JSON.parse(
    f.store.one("SELECT details FROM acquisition_audit WHERE action='file-import'")!.details,
  )
  assert.deepEqual(audit.torrent, { v1: built.v1, v2: null })
  const provenance: Row[] = JSON.parse(
    f.store.one('SELECT provenance FROM acquisition_torrent_identities WHERE job_id=?', jobId)!
      .provenance,
  )
  assert.ok(provenance.some((p) => p.source === 'deluge' && p.field === 'v1' && p.verified))
  // A repeated dispatch after import does not submit another copy.
  await api(f, 'acquisition/sintel/dispatch', 'POST', { candidateId: await candidate(f) })
  assert.equal(adds(f), 1)
  assertNoSecrets(f, dump(f.store) + JSON.stringify([a, refreshed, details, imported]))
})

test('hybrid and v2-only .torrent payloads are addressed by truncated v2 but proven only by typed full hashes', async (t) => {
  for (const version of ['hybrid', 'v2'] as const) {
    const f = await delugeFixture(t)
    const built = await payload(f, version)
    f.serve(built)
    f.state.release.infoHash = built.v2!
    const job = await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)
    assert.equal(job.state, 'downloading')
    const entry = f.state.torrents[0]
    // Deluge's TorrentID is libtorrent's get_best(): the truncated v2 hash.
    assert.equal(entry.key, built.v2!.slice(0, 40))
    const refreshed = await refreshJob(f.store, f.pedro, job.id)
    assert.deepEqual(
      [refreshed.torrent?.version, refreshed.torrent?.v1, refreshed.torrent?.v2],
      [version, built.v1, built.v2],
    )
    assert.equal(refreshed.torrent?.downloaderId, built.v2!.slice(0, 40))
    const provenance: Row[] = JSON.parse(
      f.store.one('SELECT provenance FROM acquisition_torrent_identities WHERE job_id=?', job.id)!
        .provenance,
    )
    const proof = provenance.filter((p) => p.source === 'deluge')
    assert.deepEqual(
      proof.map((p) => [p.field, p.value, p.verified]),
      version === 'hybrid'
        ? [
            ['v1', built.v1, true],
            ['v2', built.v2, true],
          ]
        : [['v2', built.v2, true]],
    )
    f.complete(entry)
    await refreshJob(f.store, f.pedro, job.id)
    // libtorrent lists BEP 47 pad files; only media is offered for import.
    if (version === 'hybrid') assert.ok(entry.files.some((x) => x.path.includes('/.pad/')))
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
    assert.deepEqual(audit.torrent, { v1: built.v1, v2: built.v2 })
    assert.equal(adds(f), 1)
    methodsAreSafe(f)
  }
})

test('magnet classes Deluge cannot track are refused before any add; btih magnets are proven after metadata', async (t) => {
  const f = await delugeFixture(t)
  const hybrid = await payload(f, 'hybrid')
  f.state.known.push(hybrid)
  f.state.release.mode = 'magnet-url'
  // btmh-only: Deluge's magnet parser reads only btih.
  f.state.magnet = magnetFor(hybrid, ['btmh'])
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null),
    /btih.*Nothing was submitted/,
  )
  // btih+btmh: a declared hybrid would be keyed by v1 and lost after metadata.
  f.state.magnet = magnetFor(hybrid, ['btih', 'btmh'])
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null),
    /hybrid torrent added from a magnet.*Nothing was submitted/,
  )
  // A btih magnet whose release claims a full v2 hash is a declared hybrid too.
  f.state.magnet = magnetFor(hybrid, ['btih'])
  f.state.release.infoHash = hybrid.v2!
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null),
    /hybrid torrent added from a magnet/,
  )
  f.state.release.infoHash = undefined
  assert.equal(adds(f), 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)

  // A v1 btih magnet is added as a magnet and keyed by its v1 hash.
  const g = await delugeFixture(t)
  const v1 = await payload(g)
  g.state.known.push(v1)
  g.state.magnet = magnetFor(v1, ['btih'])
  g.state.release.mode = 'redirect-magnet'
  const job = await dispatchRelease(g.store, g.pedro, 'sintel', await candidate(g), '', null)
  assert.equal(g.state.adds[0].method, 'core.add_torrent_magnet')
  assert.deepEqual(g.state.adds[0].options, { download_location: '/downloads' })
  // Before metadata there are no files and no completion.
  const pending = await refreshJob(g.store, g.pedro, job.id)
  assert.equal(pending.state, 'downloading')
  assert.equal(pending.message, 'Downloader state: metadata.')
  assert.deepEqual((await downloadDetails(g.store, g.pedro, job.id)).files, [])
  g.metadata(g.state.torrents[0])
  g.complete(g.state.torrents[0])
  assert.equal((await refreshJob(g.store, g.pedro, job.id)).state, 'validating')
  const imported = await importDownload(g.store, g.pedro, job.id, [
    { index: videoIndex(g.state.torrents[0]), audioEvidence: '' },
  ])
  assert.equal(imported.state, 'imported')
  assert.equal(adds(g), 1)
})

test('a btih magnet that turns out hybrid stays unimportable across daemon restarts without resubmission', async (t) => {
  const f = await delugeFixture(t)
  const hybrid = await payload(f, 'hybrid')
  f.state.known.push(hybrid)
  f.state.magnet = magnetFor(hybrid, ['btih'])
  f.state.release.mode = 'magnet-url'
  const job = await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)
  const entry = f.state.torrents[0]
  assert.equal(entry.key, hybrid.v1)
  // libtorrent re-keys the handle to the truncated v2; Deluge's key stays v1.
  f.metadata(entry)
  f.complete(entry)
  const stale = await refreshJob(f.store, f.pedro, job.id)
  assert.equal(stale.state, 'downloading')
  // The full v2 hash is learned only from the typed magnet topic.
  assert.equal(stale.torrent?.v2, hybrid.v2)
  await assert.rejects(
    importDownload(f.store, f.pedro, job.id, [{ index: 0, audioEvidence: '' }]),
    /completion/,
  )
  // No metadata/resume file was saved. Restart reloads the original v1 magnet;
  // another metadata arrival repeats the safe stall rather than recovering it.
  f.restart()
  assert.equal(entry.key, hybrid.v1)
  assert.deepEqual(entry.lt, { v1: hybrid.v1, v2: null })
  assert.equal(entry.hasMetadata, false)
  assert.deepEqual(entry.files, [])
  const restarted = await refreshJob(f.store, f.pedro, job.id)
  assert.equal(restarted.state, 'downloading')
  assert.equal(
    restarted.torrent?.v2,
    hybrid.v2,
    'Lantern retains its previously proven full v2 hash',
  )
  await assert.rejects(
    importDownload(f.store, f.pedro, job.id, [{ index: 0, audioEvidence: '' }]),
    /completion/,
  )
  f.metadata(entry)
  f.complete(entry)
  assert.equal((await refreshJob(f.store, f.pedro, job.id)).state, 'downloading')
  await assert.rejects(
    importDownload(f.store, f.pedro, job.id, [{ index: 0, audioEvidence: '' }]),
    /completion/,
  )
  assert.equal(adds(f), 1)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM files')!.n, 0)
})

// ------------------------------------------------------------------ identity conflicts

test('a 40-character TorrentID is never proof: typed full-hash conflicts and truncations stop dispatch and import', async (t) => {
  // An entry at the v1 TorrentID whose typed hashes show only a v2: related by 40 characters only.
  const f = await delugeFixture(t)
  const v1 = buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000) }])
  f.state.known.push(v1)
  f.state.magnet = magnetFor(v1, ['btih'])
  f.state.release.mode = 'magnet-url'
  f.state.torrents.push({
    ...emptyEntry(v1.v1!),
    lt: { v1: null, v2: v1.v1! + 'f'.repeat(24) },
  })
  const truncated = await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)
  assert.equal(truncated.state, 'unknown')
  assert.match(truncated.message, /truncated identifier.*Nothing was submitted/)
  assert.equal(adds(f), 0)
  await assert.rejects(downloadDetails(f.store, f.pedro, truncated.id), /full v2 identity/)
  // A full v1 hash that contradicts the tracked payload is a conflict before any add.
  const g = await delugeFixture(t)
  g.serve(v1)
  g.state.torrents.push({ ...emptyEntry(v1.v1!), lt: { v1: 'c'.repeat(40), v2: null } })
  await assert.rejects(
    dispatchRelease(g.store, g.pedro, 'sintel', await candidate(g), '', null),
    /different full v1 info hash.*Nothing was submitted/,
  )
  // A v2 hash reported for a payload proven v1-only is a conflict.
  g.state.torrents[0].lt = { v1: v1.v1!, v2: 'd'.repeat(64) }
  await assert.rejects(
    dispatchRelease(g.store, g.pedro, 'sintel', await candidate(g), '', null),
    /proven to be v1-only/,
  )
  // A truncated-v2 TorrentID whose full v2 differs is a conflict for a v2-only payload.
  const v2 = buildTorrent('v2', [{ path: 'Sintel.2010.mkv', content: content(40000, 2) }])
  g.serve(v2)
  g.state.torrents = [{ ...emptyEntry(v2.v2!.slice(0, 40)), lt: { v1: null, v2: 'e'.repeat(64) } }]
  await assert.rejects(
    dispatchRelease(g.store, g.pedro, 'sintel', await candidate(g), '', null),
    /different full v2 info hash/,
  )
  // An unparsable or missing typed magnet is never treated as proof or absence.
  g.state.torrents = [{ ...emptyEntry(v2.v2!.slice(0, 40)), lt: { v1: null, v2: null } }]
  await assert.rejects(
    dispatchRelease(g.store, g.pedro, 'sintel', await candidate(g), '', null),
    /invalid metadata/,
  )
  assert.equal(adds(g), 0)
  assert.equal(g.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)
})
function emptyEntry(key: string): DgEntry {
  return {
    key,
    lt: { v1: key, v2: null },
    name: 'operator payload',
    hasMetadata: false,
    tracked: true,
    state: 'Downloading',
    isFinished: false,
    progress: 0,
    totalWanted: 0,
    totalRemaining: 0,
    downloadLocation: '/downloads',
    files: [],
    fileProgress: [],
    filePriorities: [],
    trackers: ['https://tracker.invalid/announce?passkey=operator'],
    owner: 'operator',
    stopRatio: 5,
    addPaused: false,
  }
}

test('duplicates are adopted only after full-hash proof; a different returned TorrentID fails closed', async (t) => {
  const built = buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000) }])
  // An existing payload is adopted with no add at all and no change to it.
  const f = await delugeFixture(t)
  f.serve(built)
  f.state.torrents.push({ ...emptyEntry(built.v1!), lt: { v1: built.v1!, v2: null } })
  const before = JSON.stringify(f.state.torrents[0])
  const adopted = await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)
  assert.match(adopted.message, /existing payload/)
  assert.equal(adopted.torrent?.confirmed, true)
  assert.equal(adds(f), 0)
  assert.equal(JSON.stringify(f.state.torrents[0]), before)
  // Another client adds it between Lantern's lookup and its add: AddTorrentError → re-proof.
  const g = await delugeFixture(t)
  g.serve(built)
  g.state.beforeCall = (method) => {
    if (method !== 'core.add_torrent_file') return
    g.state.beforeCall = null
    g.state.torrents.push({ ...emptyEntry(built.v1!), lt: { v1: built.v1!, v2: null } })
  }
  const raced = await dispatchRelease(g.store, g.pedro, 'sintel', await candidate(g), '', null)
  assert.equal(raced.state, 'downloading')
  assert.match(raced.message, /existing payload/)
  assert.equal(adds(g), 1)
  assert.equal(g.state.torrents.length, 1)
  // A rejected add that cannot be proven afterwards fails without import or a second add.
  const h = await delugeFixture(t)
  h.state.known = []
  h.state.artifact = built.bytes
  const rejected = await dispatchRelease(h.store, h.pedro, 'sintel', await candidate(h), '', null)
  assert.equal(rejected.state, 'failed')
  assert.equal(rejected.message, 'The downloader rejected the torrent.')
  assert.equal(adds(h), 1)
  // An add result naming another TorrentID fails closed.
  const m = await delugeFixture(t)
  m.serve(built)
  m.state.addResult = 'other-id'
  const failed = await dispatchRelease(m.store, m.pedro, 'sintel', await candidate(m), '', null)
  assert.equal(failed.state, 'failed')
  assert.match(failed.message, /different torrent ID/)
  assert.equal(adds(m), 1)
  await assert.rejects(
    importDownload(m.store, m.pedro, failed.id, [{ index: 0, audioEvidence: '' }]),
    /completion/,
  )
  assert.equal(m.store.one('SELECT COUNT(*) n FROM download_files')!.n, 0)
  assertNoSecrets(m, dump(m.store) + JSON.stringify([rejected, failed]))
})

test('a daemon switch during a full-hash lookup is refused before that result can be used', async (t) => {
  const f = await delugeFixture(t)
  const built = buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000) }])
  f.serve(built)
  await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)
  f.state.beforeCall = (method) => {
    if (method === 'core.get_magnet_uri') f.state.connectedHost = DG_OTHER_HOST
  }
  await assert.rejects(
    delugeDownloader(f.store).locate(parseTorrent(built.bytes).identity, { scan: 'always' }),
    /not connected to the configured daemon/,
  )
  assert.equal(adds(f), 1)
})

test('an unknown-method reply to add is a definite non-submission', async (t) => {
  const f = await delugeFixture(t)
  f.serve(buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000) }]))
  f.state.beforeCall = (method) => {
    if (method === 'core.add_torrent_file') f.state.connected = false
  }
  const key = await candidate(f)
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'sintel', key, '', null),
    /not connected to a daemon/,
  )
  assert.equal(f.store.one('SELECT state FROM download_jobs')!.state, 'failed')
  assert.ok(
    f.state.methods.includes('core.add_torrent_file'),
    'the error comes from the sent add RPC',
  )
  assert.equal(f.state.addCalls, 0, 'the server rejected dispatch before invoking the daemon add')
  assert.equal(adds(f), 1, 'one rejected RPC is never retried')
  assert.equal(f.state.adds.length, 0)
})

test('a lost or malformed add response stays unknown and reconciles by full hash after restarts without resubmission', async (t) => {
  const f = await delugeFixture(t, true)
  const built = buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000) }])
  f.serve(built)
  f.state.dropAdd = true
  const key = await candidate(f)
  const job = await dispatchRelease(f.store, f.pedro, 'sintel', key, '', null)
  assert.equal(job.state, 'unknown')
  assert.match(job.message, /do not submit another copy/)
  assert.equal((await dispatchRelease(f.store, f.pedro, 'sintel', key, '', null)).state, 'unknown')
  assert.equal(adds(f), 1)
  // Lantern and the daemon both restart; the Web UI session is gone.
  f.restart()
  const reopened = f.reopen(f.store)
  const recovered = await refreshJob(reopened, f.pedro, job.id)
  assert.equal(recovered.state, 'downloading')
  assert.equal(recovered.torrent?.confirmed, true)
  assert.equal(recovered.downloader?.binding, 'current')
  assert.equal(adds(f), 1)
  for (const result of ['null', 'garbled'] as const) {
    const g = await delugeFixture(t)
    g.serve(buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000, 5) }]))
    g.state.addResult = result
    const outcome = await dispatchRelease(g.store, g.pedro, 'sintel', await candidate(g), '', null)
    assert.equal(outcome.state, 'unknown')
    assert.equal((await refreshJob(g.store, g.pedro, outcome.id)).state, 'downloading')
    assert.equal(adds(g), 1)
  }
  // A Web UI switched to another daemon right after the add leaves the outcome unknown.
  const h = await delugeFixture(t)
  h.serve(buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000, 6) }]))
  h.state.beforeCall = (method) => {
    if (method === 'core.add_torrent_file') h.state.connectedHost = DG_OTHER_HOST
  }
  const switched = await dispatchRelease(h.store, h.pedro, 'sintel', await candidate(h), '', null)
  assert.equal(switched.state, 'unknown')
  assert.equal(adds(h), 1)
})

// ------------------------------------------------------------------ authentication and mutation guards

test('session expiry before the add re-authenticates once and reruns every mutation guard', async (t) => {
  const f = await delugeFixture(t)
  f.serve(buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000) }]))
  const key = await candidate(f)
  let expired = 0
  f.state.beforeCall = (method) => {
    if (method === 'core.add_torrent_file' && !expired++) f.state.sessions.clear()
  }
  const job = await dispatchRelease(f.store, f.pedro, 'sintel', key, '', null)
  assert.equal(job.state, 'downloading')
  // The first add was refused as unauthenticated (never executed); exactly one add ran.
  assert.equal(f.state.addCalls, 1)
  assert.equal(adds(f), 2)
  assert.equal(f.state.torrents.length, 1)

  for (const revoke of ['authority', 'root', 'config', 'daemon'] as const) {
    const g = await delugeFixture(t)
    const mapped = join(g.root, 'mapped')
    await mkdir(mapped)
    g.store.options.downloadRoot = mapped
    g.options.downloadRoot = mapped
    g.serve(buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000) }]))
    const key = await candidate(g)
    // The add is refused as unauthenticated; the change happens during re-login.
    let stage = 0
    g.state.beforeCall = async (method) => {
      if (method === 'core.add_torrent_file' && stage === 0) {
        stage = 1
        g.state.sessions.clear()
      } else if (method === 'auth.login' && stage === 1) {
        stage = 2
        if (revoke === 'authority')
          g.store.run('UPDATE profiles SET is_manager=0 WHERE id=?', g.pedro.id)
        if (revoke === 'root') {
          await rmdir(mapped)
          await mkdir(mapped)
        }
        if (revoke === 'config')
          g.store.options = { ...g.options, delugeHostId: DG_OTHER_HOST } as Store['options']
        if (revoke === 'daemon') g.state.connectedHost = DG_OTHER_HOST
      }
    }
    await assert.rejects(
      dispatchRelease(g.store, g.pedro, 'sintel', key, '', null),
      revoke === 'authority'
        ? /household owner/
        : revoke === 'root'
          ? /download root changed/
          : revoke === 'config'
            ? /configuration changed/
            : /not connected to the configured daemon host/,
    )
    assert.equal(g.state.addCalls, 0, revoke)
    assert.equal(g.state.torrents.length, 0)
    const row = g.store.one('SELECT state,message FROM download_jobs')!
    assert.equal(row.state, 'failed', revoke)
    assertNoSecrets(g, row.message)
  }
  // Re-authentication is bounded: a second refusal is reported, never a third add attempt.
  const h = await delugeFixture(t)
  h.serve(buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000) }]))
  h.state.beforeCall = (method) => {
    if (method === 'core.add_torrent_file') h.state.sessions.clear()
  }
  await assert.rejects(
    dispatchRelease(h.store, h.pedro, 'sintel', await candidate(h), '', null),
    /sign-in failed/,
  )
  assert.equal(adds(h), 2)
  assert.equal(h.state.addCalls, 0)
  assert.equal(h.store.one('SELECT state FROM download_jobs')!.state, 'failed')
  // A wrong password stops before any lookup or add.
  const p = await delugeFixture(t)
  p.serve(buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000) }]))
  p.store.options = { ...p.options, delugePassword: 'wrong' } as Store['options']
  await assert.rejects(
    dispatchRelease(p.store, p.pedro, 'sintel', await candidate(p), '', null),
    /sign-in failed/,
  )
  assert.deepEqual(p.state.methods, ['auth.login'])
})

test('authority and policy changes during Web UI awaits stop dispatch and import', async (t) => {
  const f = await delugeFixture(t)
  const built = await payload(f)
  f.serve(built)
  const key = await candidate(f)
  f.state.beforeCall = (method) => {
    if (method !== 'core.get_torrent_status') return
    f.state.beforeCall = null
    f.store.run('UPDATE profiles SET is_manager=0 WHERE id=?', f.pedro.id)
  }
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'sintel', key, '', null),
    /household owner/,
  )
  assert.equal(adds(f), 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)
  f.store.run('UPDATE profiles SET is_manager=1 WHERE id=?', f.pedro.id)
  const job = await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)
  const entry = f.state.torrents[0],
    index = videoIndex(entry)
  f.complete(entry)
  await refreshJob(f.store, f.pedro, job.id)
  const filesAwait = (change: () => void) => {
    f.state.beforeCall = (method, params) => {
      if (method === 'core.get_torrent_status' && (params[1] as string[]).includes('files')) {
        f.state.beforeCall = null
        change()
      }
    }
  }
  filesAwait(() => f.store.run('UPDATE profiles SET is_manager=0 WHERE id=?', f.pedro.id))
  await assert.rejects(
    importDownload(f.store, f.pedro, job.id, [{ index, audioEvidence: '' }]),
    /household owner/,
  )
  f.store.run('UPDATE profiles SET is_manager=1 WHERE id=?', f.pedro.id)
  filesAwait(() =>
    f.store.run("UPDATE acquisition_policies SET min_height=1080 WHERE title_id='sintel'"),
  )
  await assert.rejects(
    importDownload(f.store, f.pedro, job.id, [{ index, audioEvidence: '' }]),
    /policy changed/,
  )
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_files')!.n, 0)
})

// ------------------------------------------------------------------ completion and file gates

test('import requires fresh finished, at-rest, per-file-complete state in the mapped root', async (t) => {
  const f = await delugeFixture(t)
  const built = await payload(f)
  f.serve(built)
  const job = await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)
  const entry = f.state.torrents[0],
    index = videoIndex(entry),
    path = join(f.root, 'payload/video.mp4'),
    before = await sha256(path)
  const attempt = () =>
    importDownload(f.store, f.pedro, job.id, [{ index, audioEvidence: 'Checked.' }])
  f.complete(entry)
  // Not at rest, unfinished, partially wanted or in error: never completion.
  for (const change of [
    { state: 'Checking' },
    { state: 'Moving' },
    { state: 'Allocating' },
    { isFinished: false },
    { totalRemaining: 1 },
    { progress: 99.5 },
  ] as Partial<DgEntry>[]) {
    const saved = { ...entry }
    Object.assign(entry, change)
    const refreshed = await refreshJob(f.store, f.pedro, job.id)
    assert.notEqual(refreshed.state, 'validating', JSON.stringify(change))
    await assert.rejects(attempt(), /completion/)
    Object.assign(entry, saved)
    // Restore the refreshed state for the next case.
    f.store.run("UPDATE download_jobs SET state='downloading' WHERE id=?", job.id)
  }
  Object.assign(entry, { state: 'Error' })
  assert.equal((await refreshJob(f.store, f.pedro, job.id)).state, 'failed')
  f.store.run("UPDATE download_jobs SET state='downloading' WHERE id=?", job.id)
  f.complete(entry)
  // Paused or queued after finishing (seeding rules) still counts as at rest.
  entry.state = 'Paused'
  assert.equal((await refreshJob(f.store, f.pedro, job.id)).state, 'validating')
  entry.state = 'Seeding'
  // A recheck starting between reconcile and the file listing is caught by the fresh lookup.
  let reads = 0
  f.state.beforeCall = (method) => {
    if (method === 'core.get_torrent_status' && ++reads === 2) {
      entry.state = 'Checking'
      entry.totalRemaining = 100
    }
  }
  await assert.rejects(attempt(), /no longer reports verified completion/)
  f.state.beforeCall = null
  f.complete(entry)
  // The reported save path must equal the configured client path, before and after listing.
  entry.downloadLocation = '/elsewhere'
  await assert.rejects(downloadDetails(f.store, f.pedro, job.id), /save path/)
  entry.downloadLocation = '/downloads/'
  assert.equal((await downloadDetails(f.store, f.pedro, job.id)).files!.length, 1)
  f.state.beforeCall = (method, params) => {
    if (method === 'core.get_torrent_status' && (params[1] as string[]).includes('files')) {
      f.state.beforeCall = null
      entry.downloadLocation = '/moved'
    }
  }
  await assert.rejects(downloadDetails(f.store, f.pedro, job.id), /save path changed/)
  entry.downloadLocation = '/downloads'
  // The listing must re-prove the same full hashes.
  f.state.beforeCall = (method, params) => {
    if (method === 'core.get_torrent_status' && (params[1] as string[]).includes('files')) {
      f.state.beforeCall = null
      entry.lt = { v1: entry.lt.v1, v2: 'a'.repeat(64) }
    }
  }
  await assert.rejects(downloadDetails(f.store, f.pedro, job.id), /full info hash/)
  entry.lt = { v1: built.v1, v2: null }
  // Per-file completeness and selection come from the fresh listing.
  entry.fileProgress[index] = 0.999
  await assert.rejects(attempt(), /not completely downloaded/)
  entry.fileProgress[index] = 1
  entry.filePriorities[index] = 0
  assert.equal((await downloadDetails(f.store, f.pedro, job.id)).files![0].selected, false)
  entry.filePriorities[index] = 4
  // Names that escape the root, absolute names and symlinks out of the root are refused.
  const outside = await mkdtemp(join(resolve('.data/test-tmp'), 'deluge-outside-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  await writeFile(join(outside, 'secret.mp4'), await readFile(path))
  await symlink(join(outside, 'secret.mp4'), join(f.root, 'payload/link.mp4'))
  for (const name of ['../outside.mp4', join(outside, 'secret.mp4'), 'payload/link.mp4']) {
    entry.files[index].path = name
    await assert.rejects(attempt(), /outside/)
  }
  entry.files[index].path = 'payload/video.mp4'
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_files')!.n, 0)
  assert.equal(await sha256(path), before)
  assert.equal((await attempt()).state, 'imported')
  methodsAreSafe(f)
})

// ------------------------------------------------------------------ bindings

test('jobs stay bound to backend, Web UI endpoint and daemon host across config and Web UI changes', async (t) => {
  const f = await delugeFixture(t, true)
  f.store.run("UPDATE interests SET withdrawn=1 WHERE title_id<>'sintel'")
  const built = await payload(f)
  f.serve(built)
  const job = await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)
  f.complete(f.state.torrents[0])
  assert.equal((await refreshJob(f.store, f.pedro, job.id)).state, 'validating')
  const frozen = async (store: Store) => {
    const calls = f.state.methods.length
    const changed = await refreshJob(store, f.pedro, job.id)
    assert.equal(changed.downloader?.binding, 'changed')
    assert.match(changed.message, /bound to a different downloader configuration \(Deluge\)/)
    assert.equal(changed.state, 'validating')
    await assert.rejects(downloadDetails(store, f.pedro, job.id), /bound to a different/)
    await assert.rejects(
      importDownload(store, f.pedro, job.id, [
        { index: videoIndex(f.state.torrents[0]), audioEvidence: '' },
      ]),
      /bound to a different/,
    )
    assert.equal(f.state.methods.length, calls)
  }
  // Another backend, another Web UI endpoint or another configured daemon host.
  f.store.options = { ...f.options, downloader: 'transmission' } as Store['options']
  await frozen(f.store)
  f.store.options = {
    ...f.options,
    delugeUrl: `http://127.0.0.1:${f.port}/second/deluge/json`,
  } as Store['options']
  await frozen(f.store)
  f.store.options = { ...f.options, delugeHostId: DG_OTHER_HOST } as Store['options']
  await frozen(f.store)
  // Background automation sends it to review instead of resubmitting.
  configureAutomation(f.store, f.pedro, automation)
  await new BackgroundWorker(f.store).runOnce()
  const queue = f.store.one("SELECT * FROM background_jobs WHERE kind='acquire'")!
  assert.equal(queue.state, 'review')
  assert.match(queue.message, /bound to a different downloader/)
  assert.deepEqual(f.state.otherRequests, [])
  // The Web UI itself switched to another daemon (or disconnected): fail closed, retain state.
  f.store.options = { ...f.options } as Store['options']
  for (const change of [
    () => (f.state.connectedHost = DG_OTHER_HOST),
    () => (f.state.connected = false),
  ]) {
    change()
    const calls = adds(f)
    await assert.rejects(refreshJob(f.store, f.pedro, job.id), /Web UI is not connected/)
    await assert.rejects(downloadDetails(f.store, f.pedro, job.id), /Web UI is not connected/)
    assert.equal(
      f.store.one('SELECT state FROM download_jobs WHERE id=?', job.id)!.state,
      'validating',
    )
    assert.equal(adds(f), calls)
    f.state.connectedHost = DG_HOST
    f.state.connected = true
  }
  // Lantern never asks the Web UI to connect or switch daemons.
  assert.ok(!f.state.methods.some((m) => /^web\.(connect|disconnect)$/.test(m)))
  // Restarting with the original configuration resumes the same job.
  const reopened = f.reopen(f.store)
  assert.equal((await refreshJob(reopened, f.pedro, job.id)).downloader?.binding, 'current')
  assert.equal(
    (
      await importDownload(reopened, f.pedro, job.id, [
        { index: videoIndex(f.state.torrents[0]), audioEvidence: '' },
      ])
    ).state,
    'imported',
  )
  assert.equal(adds(f), 1)
  methodsAreSafe(f)
})

test('legacy and Transmission rows are never touched by Deluge and keep their binding', async (t) => {
  const f = await delugeFixture(t)
  const title = f.store.one('SELECT * FROM titles WHERE id=?', 'sintel')!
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
  // A job dispatched to Transmission stays Transmission's, frozen under Deluge.
  f.store.run(
    "INSERT INTO download_jobs (id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,state,selected_by) VALUES ('tr','sintel',?,'Sintel 2010 English 720p',7,'Public',?,'downloading','pedro')",
    'b'.repeat(40),
    JSON.stringify(acquisitionPolicy(f.store, title)),
  )
  bindJob(f.store, 'tr', { kind: 'transmission', endpoint: 'd'.repeat(32) })
  const tr = await refreshJob(f.store, f.pedro, 'tr')
  assert.deepEqual(tr.downloader, {
    backend: 'transmission',
    label: 'Transmission',
    binding: 'changed',
    legacy: false,
  })
  assert.match(tr.message, /\(Transmission\)/)
  await assert.rejects(downloadDetails(f.store, f.pedro, 'tr'), /bound to a different/)
  assert.deepEqual(f.state.methods, [])
  // Re-dispatching the same failed payload on Deluge is refused before any downloader call.
  f.serve(buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000) }]))
  f.store.run(
    "UPDATE download_jobs SET state='failed',info_hash=? WHERE id='legacy'",
    f.state.known[0].v1,
  )
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null),
    /bound to a different downloader configuration \(qBittorrent\)/,
  )
  assert.ok(
    !(f.state.methods as string[]).some(
      (m) => m === 'core.get_torrent_status' || m.startsWith('core.add_'),
    ),
  )
  assert.deepEqual(f.state.otherRequests, [])
  assert.equal(
    f.store.one("SELECT COUNT(*) n FROM acquisition_downloader_bindings WHERE job_id='legacy'")!.n,
    0,
  )
})

// ------------------------------------------------------------------ automatic acquisition

test('automatic acquisition dispatches, reconciles and imports through Deluge exactly once', async (t) => {
  const f = await delugeFixture(t)
  f.store.run("UPDATE interests SET withdrawn=1 WHERE title_id<>'sintel'")
  const built = await payload(f)
  f.serve(built)
  const worker = new BackgroundWorker(f.store)
  configureAutomation(f.store, f.pedro, automation)
  assert.equal(await worker.runOnce(), true)
  assert.equal(adds(f), 1)
  const background = () =>
    f.store.one("SELECT * FROM background_jobs WHERE kind='acquire' AND target='sintel'")!
  assert.equal(background().state, 'waiting')
  f.complete(f.state.torrents[0])
  f.store.run('UPDATE background_jobs SET next_at=0')
  await worker.runOnce()
  assert.equal(background().state, 'completed')
  assert.equal(f.store.one('SELECT state FROM download_jobs')!.state, 'imported')
  assert.equal(f.store.one('SELECT info_hash FROM download_jobs')!.info_hash, built.v1)
  assert.equal(adds(f), 1)
  methodsAreSafe(f)
  assertNoSecrets(f, dump(f.store))
})

// ------------------------------------------------------------------ transport safety

test('redirects, errors, versions and unsupported daemons leak nothing and submit nothing', async (t) => {
  const f = await delugeFixture(t)
  f.serve(buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000) }]))
  const key = await candidate(f)
  const messages: string[] = []
  const refused = async (pattern: RegExp) =>
    assert.rejects(dispatchRelease(f.store, f.pedro, 'sintel', key, '', null), (e: Error) => {
      messages.push(e.message)
      return pattern.test(e.message)
    })
  f.state.redirect = true
  await refused(/redirect/)
  assert.equal(f.state.redirectHits, 0)
  f.state.redirect = false
  f.state.status500 = true
  await refused(/could not complete/)
  f.state.status500 = false
  f.state.wrongId = true
  await refused(/invalid metadata/)
  f.state.wrongId = false
  f.state.loginFails = true
  await refused(/sign-in failed/)
  f.state.loginFails = false
  for (const [deluge, lt] of [
    ['2.0.5', '2.0.11.0'],
    ['3.0.0', '2.0.11.0'],
    ['2.2.0', '1.2.20.0'],
    ['2.2.0', '2.0.4.0'],
    ['2.2.0', 'garbage'],
  ]) {
    f.state.delugeVersion = deluge
    f.state.ltVersion = lt
    await refused(/not a supported version/)
  }
  f.state.delugeVersion = '2.2.0'
  f.state.ltVersion = '2.0.11.0'
  f.state.connected = false
  await refused(/not connected to a daemon/)
  f.state.connected = true
  f.state.connectedHost = DG_OTHER_HOST
  await refused(/not connected to the configured daemon host/)
  f.state.connectedHost = DG_HOST
  f.store.options = { ...f.options, delugeHostId: 'f'.repeat(32) } as Store['options']
  await refused(/not connected to the configured daemon host/)
  f.store.options = { ...f.options } as Store['options']
  assert.equal(adds(f), 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)
  // Oversized replies are bounded and refused.
  const g = await delugeFixture(t)
  g.serve(buildTorrent('v1', [{ path: 'Sintel.2010.mkv', content: content(40000) }]))
  g.state.torrents.push(emptyEntry(g.state.known[0].v1!))
  g.state.oversize = true
  await assert.rejects(
    dispatchRelease(g.store, g.pedro, 'sintel', await candidate(g), '', null),
    /too large/,
  )
  assert.equal(adds(g), 0)
  // Supported 2.1 daemons work; nothing leaked along the way.
  f.state.delugeVersion = '2.1.1'
  f.state.ltVersion = '2.0.5.0'
  assert.equal(
    (await dispatchRelease(f.store, f.pedro, 'sintel', key, '', null)).state,
    'downloading',
  )
  assert.equal(adds(f), 1)
  assertNoSecrets(f, messages.join('\n') + dump(f.store))
  methodsAreSafe(f)
})
