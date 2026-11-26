import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { Store, type Row } from '../src/server/store.ts'
import {
  parseTorrent,
  parseMagnet,
  applyReleaseClaim,
  matchTorrent,
  bdecode,
} from '../src/server/torrent-identity.ts'
import {
  searchReleases,
  dispatchRelease,
  refreshJob,
  downloadDetails,
  importDownload,
  acquisitionContext,
} from '../src/server/acquisition.ts'
import { downloadArtifact } from '../src/server/acquisition-connectors.ts'
import { BackgroundWorker, configureAutomation } from '../src/server/jobs.ts'
import { bencode, buildTorrent, magnetFor, v2Fixture, merkle } from './helpers/bittorrent-v2.ts'
import { video } from './helpers/acquisition.ts'

const content = (size: number, seed = 1) => {
  const b = Buffer.alloc(size)
  for (let i = 0; i < size; i++) b[i] = (i * 31 + seed * 7) & 255
  return b
}
const single = (size = 40000, seed = 1) => [
  { path: 'Sintel.2010.mkv', content: content(size, seed) },
]
const rejects = (bytes: Buffer, pattern: RegExp) =>
  assert.throws(() => parseTorrent(bytes), pattern)

// ------------------------------------------------------------------ artifact validation

test('pure v2 and hybrid metainfo hash the raw info bytes and verify BEP 52 piece layers', () => {
  const v2 = buildTorrent('v2', single())
  const parsed = parseTorrent(v2.bytes)
  assert.equal(parsed.version, 'v2')
  assert.equal(parsed.identity.v1, null)
  assert.equal(parsed.identity.v2, createHash('sha256').update(v2.info).digest('hex'))
  assert.equal(parsed.identity.complete, true)
  const hybrid = buildTorrent('hybrid', single())
  const h = parseTorrent(hybrid.bytes)
  assert.equal(h.version, 'hybrid')
  assert.equal(h.identity.v1, createHash('sha1').update(hybrid.info).digest('hex'))
  assert.equal(h.identity.v2, hybrid.v2)
  const multi = buildTorrent('hybrid', [
    { path: 'Sintel.2010.mkv', content: content(40000) },
    { path: 'Extras/sample.mkv', content: content(20000, 2) },
    { path: 'empty.txt', content: Buffer.alloc(0) },
  ])
  assert.deepEqual(
    parseTorrent(multi.bytes).files.map((f) => f.path.join('/')),
    ['payload/Extras/sample.mkv', 'payload/Sintel.2010.mkv', 'payload/empty.txt'],
  )
  // 32 KiB pieces exercise the zero-subtree padding of the piece layer.
  const wide = buildTorrent('v2', single(100000), { pieceLength: 32768 })
  assert.equal(parseTorrent(wide.bytes).identity.v2, wide.v2)
  // A single-block file's root is its leaf hash.
  assert.deepEqual(merkle(Buffer.from('x'), 16384).root, createHash('sha256').update('x').digest())
  // Key order outside info is not identity-bearing; it is tolerated.
  const layers = (bdecode(v2.bytes) as { v: Map<string, { s: number; e: number }> }).v.get(
    'piece layers',
  )!
  const reordered = Buffer.concat([
    Buffer.from('d12:piece layers'),
    v2.bytes.subarray(layers.s, layers.e),
    Buffer.from('4:info'),
    v2.info,
    Buffer.from('8:announce1:xe'),
  ])
  assert.equal(parseTorrent(reordered).identity.v2, v2.v2)
})

test('malformed, non-canonical and conflicting metainfo is rejected before dispatch', () => {
  const base = single()
  // Piece layers: corrupted, wrong length, missing, extraneous.
  const good = buildTorrent('v2', base)
  const decoded = bdecode(good.bytes) as { v: Map<string, { s: number; e: number }> }
  const layers = decoded.v.get('piece layers')!
  const corrupt = Buffer.from(good.bytes)
  corrupt[layers.e - 3] ^= 1
  rejects(corrupt, /piece layer does not match/)
  rejects(
    Buffer.concat([Buffer.from('d4:info'), good.info, Buffer.from('e')]),
    /piece layers are required/,
  )
  const { root, layer } = merkle(base[0].content, 16384)
  rejects(
    buildTorrent('v2', base, {
      outer: { 'piece layers': { [root.toString('latin1')]: layer!.subarray(0, 64) } },
    }).bytes,
    /wrong length/,
  )
  rejects(
    buildTorrent('v2', base, {
      outer: { 'piece layers': { [root.toString('latin1')]: Buffer.alloc(96) } },
    }).bytes,
    /does not match its pieces root/,
  )
  const extra = buildTorrent('v2', [{ path: 'small.mkv', content: content(1000) }], {
    outer: { 'piece layers': { [Buffer.alloc(32, 7).toString('latin1')]: Buffer.alloc(32) } },
  })
  rejects(extra.bytes, /entry for no large file/)
  // meta version handling is checked first (BEP 52).
  rejects(buildTorrent('v2', base, { mutateInfo: (i) => (i['meta version'] = 3) }).bytes, /newer/)
  rejects(
    buildTorrent('v2', base, { mutateInfo: (i) => (i['meta version'] = 1) }).bytes,
    /meta version/,
  )
  // v2 structure.
  rejects(buildTorrent('v2', base, { pieceLength: 24576 }).bytes, /power of two/)
  rejects(
    buildTorrent('v2', base, {
      mutateInfo: (i) => (i['file tree'] = { '': { length: 1 } }),
    }).bytes,
    /root must be a directory/,
  )
  rejects(
    buildTorrent('v2', base, {
      mutateInfo: (i) => (i['file tree']['Sintel.2010.mkv'].extra = { '': { length: 0 } }),
    }).bytes,
    /siblings/,
  )
  rejects(
    buildTorrent('v2', base, {
      mutateInfo: (i) =>
        (i['file tree'] = { '..': { 'x.mkv': i['file tree']['Sintel.2010.mkv'] } }),
    }).bytes,
    /Unsafe file path/,
  )
  rejects(
    buildTorrent('v2', [{ path: 'small.mkv', content: content(1000) }], {
      mutateInfo: (i) =>
        (i['file tree']['small.mkv'][''] = { length: 1000, 'pieces root': 'short' }),
    }).bytes,
    /32 bytes/,
  )
  rejects(
    buildTorrent('v1', base, { mutateInfo: (i) => (i['file tree'] = {}) }).bytes,
    /requires meta version 2/,
  )
  // Hybrid consistency: v1 and v2 must describe identical, piece-aligned content.
  rejects(
    buildTorrent('hybrid', base, { mutateInfo: (i) => (i.length += 1) }).bytes,
    /piece count|differ/,
  )
  rejects(
    buildTorrent('hybrid', base, { mutateInfo: (i) => (i.length = i.length - 100) }).bytes,
    /differ/,
  )
  rejects(
    buildTorrent(
      'hybrid',
      [
        { path: 'a.mkv', content: content(20000) },
        { path: 'b.mkv', content: content(20000, 2) },
      ],
      { mutateInfo: (i) => (i.files = i.files.filter((f: { attr?: string }) => !f.attr)) },
    ).bytes,
    /piece count|aligned/,
  )
  // v1 structure.
  rejects(
    buildTorrent('v1', base, { mutateInfo: (i) => (i.pieces = Buffer.alloc(19)) }).bytes,
    /SHA-1/,
  )
  rejects(
    buildTorrent('v1', base, { mutateInfo: (i) => (i.pieces = Buffer.alloc(20)) }).bytes,
    /piece count/,
  )
  rejects(
    buildTorrent('v1', base, { mutateInfo: (i) => (i.files = [{ length: 1, path: ['x'] }]) }).bytes,
    /exactly one of length or files/,
  )
  // Canonical bencode.
  const v1 = buildTorrent('v1', base)
  const swap = (from: string, to: string) =>
    Buffer.from(v1.bytes.toString('latin1').replace(from, to), 'latin1')
  rejects(
    swap(`6:lengthi${base[0].content.length}e`, `6:lengthi0${base[0].content.length}e`),
    /Non-canonical integer/,
  )
  rejects(swap('4:name', '04:name'), /Non-canonical string length/)
  rejects(Buffer.from('d4:infod6:lengthi-0eee'), /Non-canonical integer/)
  rejects(Buffer.from('d4:infod4:name1:a4:name1:bee'), /Duplicate/)
  rejects(Buffer.concat([v1.bytes, Buffer.from('x')]), /Trailing/)
  rejects(v1.bytes.subarray(0, v1.bytes.length - 5), /truncated|Truncated|Unterminated|Malformed/)
  rejects(Buffer.from('l4:infoe'), /Invalid torrent/)
  const unsorted = bencode(
    { pieces: Buffer.alloc(20), name: 'a', 'piece length': 16384, length: 1 },
    true,
  )
  rejects(Buffer.concat([Buffer.from('d4:info'), unsorted, Buffer.from('e')]), /canonically/)
})

test('BEP 9 magnets keep exact v1, v2 and hybrid identifiers and reject conflicts', () => {
  const t = buildTorrent('hybrid', single())
  assert.deepEqual(parseMagnet(magnetFor(t, ['btmh'])), {
    v1: null,
    v2: t.v2,
    complete: false,
    claims: {},
  })
  const both = parseMagnet(magnetFor(t, ['btih', 'btmh']))
  assert.equal(both.v1, t.v1)
  assert.equal(both.v2, t.v2)
  // 32-character base32 btih (RFC 3548) decodes to the same 40-hex identity.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = '',
    b32 = ''
  for (const byte of Buffer.from(t.v1!, 'hex')) bits += byte.toString(2).padStart(8, '0')
  for (let i = 0; i < bits.length; i += 5) b32 += alphabet[parseInt(bits.slice(i, i + 5), 2)]
  assert.equal(parseMagnet(`magnet:?xt=urn:btih:${b32}`).v1, t.v1)
  assert.throws(
    () => parseMagnet(`magnet:?xt=urn:btih:${t.v1}&xt=urn:btih:${'0'.repeat(40)}`),
    /conflicting/,
  )
  assert.throws(
    () => parseMagnet(`magnet:?xt=urn:btmh:1220${t.v2}&xt.1=urn:btmh:1220${'1'.repeat(64)}`),
    /conflicting/,
  )
  assert.throws(() => parseMagnet(`magnet:?xt=urn:btmh:1114${'0'.repeat(40)}`), /unsupported/)
  assert.throws(() => parseMagnet(`magnet:?xt=urn:btmh:1220${t.v2!.slice(2)}`), /malformed/)
  assert.throws(() => parseMagnet(`magnet:?xt=urn:btih:${t.v1!.slice(1)}`), /malformed/)
  assert.throws(() => parseMagnet('magnet:?dn=nothing'), /required/)
})

test('release claims and downloader reports never turn a 40-character prefix into a different full v2 hash', () => {
  const t = buildTorrent('v2', single())
  const identity = parseTorrent(t.bytes).identity
  assert.throws(() => applyReleaseClaim(identity, '0'.repeat(64)), /does not match/)
  assert.throws(() => applyReleaseClaim(identity, '0'.repeat(40)), /does not match/)
  const prefix = applyReleaseClaim(identity, t.v2!.slice(0, 40))
  assert.equal(prefix.evidence[0].verified, false)
  assert.match(prefix.evidence[0].note!, /Truncated/)
  assert.equal(applyReleaseClaim(identity, `1220${t.v2}`).evidence[0].verified, true)
  const v1Only = parseTorrent(buildTorrent('v1', single()).bytes).identity
  assert.throws(() => applyReleaseClaim(v1Only, t.v2), /does not match/)
  // An unverifiable claim from a btih magnet is recorded and enforced later.
  const magnet = applyReleaseClaim(parseMagnet(`magnet:?xt=urn:btih:${'a'.repeat(40)}`), t.v2)
  assert.equal(magnet.identity.claims.v2, t.v2)
  // Downloader reports.
  const id = t.v2!.slice(0, 40)
  const other = 'f'.repeat(24)
  assert.equal(
    matchTorrent(identity, { hash: id, infohash_v1: '', infohash_v2: id + other }).status,
    'conflict',
  )
  assert.equal(matchTorrent(identity, { hash: id }).status, 'truncated')
  assert.equal(
    matchTorrent(identity, { hash: id, infohash_v1: '', infohash_v2: t.v2 }).status,
    'verified',
  )
  assert.equal(
    matchTorrent(identity, { hash: id, infohash_v1: 'b'.repeat(40), infohash_v2: t.v2 }).status,
    'conflict',
  )
  assert.equal(
    matchTorrent(magnet.identity, {
      hash: id,
      infohash_v1: 'a'.repeat(40),
      infohash_v2: 'c'.repeat(64),
    }).status,
    'conflict',
  )
})

// ------------------------------------------------------------------ reviewed dispatch

async function candidate(f: Awaited<ReturnType<typeof v2Fixture>>) {
  return (await searchReleases(f.store, f.pedro, 'sintel')).results[0].id
}

test('a pure v2 torrent dispatches once, reconciles by truncated TorrentID and imports with its full identity', async (t) => {
  const f = await v2Fixture(t)
  const built = buildTorrent('v2', single())
  f.serve(built)
  f.state.release.infoHash = built.v2!
  const key = await candidate(f)
  const [a, b] = await Promise.all([
    dispatchRelease(f.store, f.pedro, 'sintel', key, '', null),
    dispatchRelease(f.store, f.pedro, 'sintel', key, '', null),
  ])
  assert.equal(a.id, b.id)
  assert.equal(f.state.addCalls, 1)
  assert.ok(f.state.requests.some((p) => p.startsWith('/qb/api/v2/app/buildInfo')))
  const row = f.store.one('SELECT * FROM download_jobs WHERE id=?', a.id)!
  assert.equal(row.info_hash, built.v2)
  assert.equal(f.state.torrents[0].hash, built.v2!.slice(0, 40))
  // qBittorrent cannot filter by a 64-hex value; lookups use the 40-hex TorrentID.
  assert.ok(f.state.infoQueries.every((q) => !q.get('hashes')?.includes(built.v2!)))
  const job = await refreshJob(f.store, f.pedro, a.id)
  assert.equal(job.state, 'downloading')
  assert.deepEqual(
    { version: job.torrent?.version, v2: job.torrent?.v2, confirmed: job.torrent?.confirmed },
    { version: 'v2', v2: built.v2, confirmed: true },
  )
  f.state.files = [await video(f.root)]
  f.complete(f.state.torrents[0])
  assert.equal((await refreshJob(f.store, f.pedro, a.id)).state, 'validating')
  const details = await downloadDetails(f.store, f.pedro, a.id)
  assert.equal(details.files![0].name, 'payload/video.mp4')
  assert.ok(f.state.fileQueries.every((h) => h === built.v2!.slice(0, 40)))
  const imported = await importDownload(f.store, f.pedro, a.id, [{ index: 0, audioEvidence: '' }])
  assert.equal(imported.state, 'imported')
  const audit = JSON.parse(
    f.store.one("SELECT details FROM acquisition_audit WHERE action='file-import'")!.details,
  )
  assert.deepEqual(audit.torrent, { v1: null, v2: built.v2 })
  const provenance = JSON.parse(
    f.store.one('SELECT provenance FROM acquisition_torrent_identities WHERE job_id=?', a.id)!
      .provenance,
  )
  assert.deepEqual(
    provenance.map((p: { source: string; verified: boolean }) => [p.source, p.verified]),
    [
      ['torrent-file', true],
      ['prowlarr-release', true],
    ],
  )
  // A repeated dispatch after import does not submit another copy.
  await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)
  assert.equal(f.state.addCalls, 1)
  assert.ok(f.state.requests.every((p) => !/delete|pause|stop|setShareLimits/.test(p)))
})

test('btmh and btih magnets for one hybrid share one job, learn identifiers only from full downloader hashes', async (t) => {
  const f = await v2Fixture(t)
  const hybrid = buildTorrent('hybrid', single())
  f.state.known.push(hybrid)
  f.state.magnet = magnetFor(hybrid, ['btmh'])
  f.state.release.mode = 'redirect-magnet'
  const job = await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)
  assert.equal(f.state.addCalls, 1)
  assert.match(f.state.posts[0].urls, /urn:btmh:1220/)
  assert.equal(f.store.one('SELECT info_hash FROM download_jobs')!.info_hash, hybrid.v2)
  f.metadata(f.state.torrents[0])
  const refreshed = await refreshJob(f.store, f.pedro, job.id)
  assert.equal(refreshed.torrent?.version, 'hybrid')
  assert.equal(refreshed.torrent?.v1, hybrid.v1)
  // The same hybrid as a .torrent, and as a btih magnet, resolve to the same job.
  f.serve(hybrid)
  assert.equal(
    (await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)).id,
    job.id,
  )
  const upgraded = f.store.one('SELECT * FROM acquisition_torrent_identities')!
  assert.equal(upgraded.complete, 1)
  assert.ok(JSON.parse(upgraded.provenance).some((p: Row) => p.source === 'torrent-file'))
  f.state.magnet = magnetFor(hybrid, ['btih'])
  f.state.release.mode = 'body-magnet'
  assert.equal(
    (await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)).id,
    job.id,
  )
  assert.equal(f.state.addCalls, 1)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 1)
})

test('a hybrid added by btih is followed after qBittorrent re-keys it to the truncated v2 TorrentID', async (t) => {
  const f = await v2Fixture(t)
  const hybrid = buildTorrent('hybrid', single())
  f.state.known.push(hybrid)
  f.state.magnet = magnetFor(hybrid, ['btih'])
  f.state.release.mode = 'magnet-url'
  f.state.addMode = 'json'
  const job = await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)
  assert.equal(job.state, 'downloading')
  assert.equal(f.state.torrents[0].hash, hybrid.v1)
  f.metadata(f.state.torrents[0])
  assert.equal(f.state.torrents[0].hash, hybrid.v2!.slice(0, 40))
  const before = f.state.infoQueries.length
  const found = await refreshJob(f.store, f.pedro, job.id)
  assert.equal(found.state, 'downloading')
  assert.equal(found.torrent?.v2, hybrid.v2)
  assert.ok(
    f.state.infoQueries.slice(before).some((q) => !q.has('hashes') && q.get('limit') === '200'),
  )
  // Once learned, the truncated v2 TorrentID is queried directly without a scan.
  const scanned = f.state.infoQueries.length
  await refreshJob(f.store, f.pedro, job.id)
  assert.equal(f.state.infoQueries.length, scanned + 1)
  assert.ok(f.state.infoQueries.at(-1)!.get('hashes')!.includes(hybrid.v2!.slice(0, 40)))
  f.state.files = [await video(f.root)]
  f.complete(f.state.torrents[0])
  await refreshJob(f.store, f.pedro, job.id)
  assert.equal(
    (await importDownload(f.store, f.pedro, job.id, [{ index: 0, audioEvidence: '' }])).state,
    'imported',
  )
  assert.equal(f.state.addCalls, 1)
})

test('an existing re-keyed hybrid is adopted without a second add, and a btih claim conflict fails closed', async (t) => {
  const f = await v2Fixture(t)
  const hybrid = buildTorrent('hybrid', single())
  f.state.known.push(hybrid)
  f.state.torrents.push({
    hash: hybrid.v2!.slice(0, 40),
    infohash_v1: hybrid.v1!,
    infohash_v2: hybrid.v2!,
    progress: 0.5,
    amount_left: 10,
    state: 'downloading',
    save_path: '/downloads',
  })
  f.state.magnet = magnetFor(hybrid, ['btih'])
  f.state.release.mode = 'body-magnet'
  // The release claims a different full v2 hash than the client reports.
  f.state.release.infoHash = 'e'.repeat(64)
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null),
    /contradicts the release metadata/,
  )
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)
  f.state.release.infoHash = hybrid.v1!
  const job = await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)
  assert.match(job.message, /existing payload/)
  assert.equal(f.state.addCalls, 0)
  assert.equal(job.torrent?.v2, hybrid.v2)
})

test('truncated-only and conflicting downloader identifiers never submit or import', async (t) => {
  const f = await v2Fixture(t)
  const built = buildTorrent('v2', single())
  f.serve(built)
  // Another torrent occupies our truncated TorrentID with a different full v2 hash.
  f.state.torrents.push({
    hash: built.v2!.slice(0, 40),
    infohash_v1: '',
    infohash_v2: built.v2!.slice(0, 40) + '0'.repeat(24),
    progress: 1,
    amount_left: 0,
    state: 'uploading',
    save_path: '/downloads',
  })
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null),
    /different full v2 info hash.*Nothing was submitted/,
  )
  assert.equal(f.state.addCalls, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)
  // An older client reports only the 40-character TorrentID: track, never submit or import.
  f.state.infoFields = false
  const job = await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)
  assert.equal(job.state, 'unknown')
  assert.match(job.message, /truncated identifier/)
  assert.equal(f.state.addCalls, 0)
  assert.equal((await refreshJob(f.store, f.pedro, job.id)).state, 'unknown')
  await assert.rejects(
    importDownload(f.store, f.pedro, job.id, [{ index: 0, audioEvidence: '' }]),
    /completion|full v2/,
  )
  await assert.rejects(downloadDetails(f.store, f.pedro, job.id), /full v2 identity/)
  assert.equal(f.state.fileQueries.length, 0)
})

test('network errors, 409 add responses and a restart reconcile by exact identity without resubmission', async (t) => {
  const f = await v2Fixture(t, true)
  const built = buildTorrent('v2', single())
  f.serve(built)
  f.state.dropAdd = true
  const key = await candidate(f)
  const job = await dispatchRelease(f.store, f.pedro, 'sintel', key, '', null)
  assert.equal(job.state, 'unknown')
  assert.equal((await dispatchRelease(f.store, f.pedro, 'sintel', key, '', null)).state, 'unknown')
  assert.equal(f.state.addCalls, 1)
  f.store.close()
  const reopened = new Store(join(f.root, 'native.sqlite'), f.options)
  t.after(() => reopened.close())
  const recovered = await refreshJob(reopened, f.pedro, job.id)
  assert.equal(recovered.state, 'downloading')
  assert.equal(recovered.torrent?.confirmed, true)
  assert.equal(f.state.addCalls, 1)
  // The payload appears between lookup and add (another client added it). A master-API
  // 409 is uncertain, never a failure; reconciliation adopts the payload without another add.
  const g = await v2Fixture(t)
  const other = buildTorrent('v2', single(40000, 9))
  g.serve(other)
  g.state.addMode = 'json'
  const appear = () => {
    g.state.torrents.push({
      hash: other.v2!.slice(0, 40),
      infohash_v1: '',
      infohash_v2: other.v2!,
      progress: 0.1,
      amount_left: 1,
      state: 'downloading',
      save_path: '/downloads',
    })
  }
  g.state.beforeAdd = appear
  const uncertain = await dispatchRelease(g.store, g.pedro, 'sintel', await candidate(g), '', null)
  assert.equal(uncertain.state, 'unknown')
  assert.equal((await refreshJob(g.store, g.pedro, uncertain.id)).state, 'downloading')
  assert.equal(g.state.addCalls, 1)
  // qBittorrent 5.0 answers a duplicate with `Fails.`: the payload is re-located and adopted.
  const h = await v2Fixture(t)
  const third = buildTorrent('v2', single(40000, 11))
  h.serve(third)
  h.state.beforeAdd = () => {
    h.state.torrents.push({
      hash: third.v2!.slice(0, 40),
      infohash_v1: '',
      infohash_v2: third.v2!,
      progress: 0.1,
      amount_left: 1,
      state: 'downloading',
      save_path: '/downloads',
    })
  }
  const adopted = await dispatchRelease(h.store, h.pedro, 'sintel', await candidate(h), '', null)
  assert.equal(adopted.state, 'downloading')
  assert.match(adopted.message, /existing payload/)
  assert.equal(h.state.addCalls, 1)
})

test('libtorrent 1.2 clients refuse v2-only dispatch before mutation; hybrids keep their v1 path', async (t) => {
  const f = await v2Fixture(t)
  f.state.libtorrent = '1.2.19.0'
  f.serve(buildTorrent('v2', single()))
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null),
    /libtorrent 1\.x/,
  )
  assert.equal(f.state.addCalls, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)
  const hybrid = buildTorrent('hybrid', single(40000, 3))
  f.serve(hybrid)
  // A libtorrent 1.2 client treats the hybrid as v1: its TorrentID is the v1 hash.
  const job = await dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null)
  assert.equal(job.state, 'downloading')
  assert.equal(f.state.torrents[0].hash, hybrid.v1)
  assert.equal(f.store.one('SELECT info_hash FROM download_jobs')!.info_hash, hybrid.v1)
  const refreshed = await refreshJob(f.store, f.pedro, job.id)
  assert.equal(refreshed.state, 'downloading')
  assert.equal(refreshed.torrent?.version, 'hybrid')
  assert.equal(refreshed.torrent?.confirmed, true)
  assert.equal(f.state.requests.filter((p) => p.startsWith('/qb/api/v2/app/buildInfo')).length, 1)
})

test('malformed artifacts and mismatched release hashes are rejected with no job or client mutation', async (t) => {
  const f = await v2Fixture(t)
  const built = buildTorrent('v2', single())
  const corrupt = Buffer.from(built.bytes)
  corrupt[corrupt.length - 4] ^= 1
  f.serve({ ...built, bytes: corrupt })
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null),
    /Invalid torrent metadata/,
  )
  f.serve(built)
  f.state.release.infoHash = '1'.repeat(64)
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null),
    /does not match the selected release/,
  )
  f.state.release.infoHash = undefined
  f.state.magnet = `magnet:?xt=urn:btih:${'a'.repeat(40)}&xt=urn:btih:${'b'.repeat(40)}`
  f.state.release.mode = 'redirect-magnet'
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'sintel', await candidate(f), '', null),
    /conflicting/,
  )
  await assert.rejects(
    downloadArtifact(f.store, { magnetUrl: `magnet:?xt=urn:btmh:1114${'0'.repeat(40)}` }),
    /unsupported/,
  )
  assert.equal(f.state.addCalls, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)
  assert.equal(acquisitionContext(f.store, f.pedro, 'sintel').jobs.length, 0)
})

test('legacy v1-keyed hybrid rows are re-found after a TorrentID change and learn their v2 hash', async (t) => {
  const f = await v2Fixture(t)
  const hybrid = buildTorrent('hybrid', single())
  f.state.known.push(hybrid)
  f.store.run(
    "INSERT INTO download_jobs (id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,state,selected_by) VALUES ('legacy','sintel',?,'Sintel 2010 English 720p',7,'Public',?,'downloading','pedro')",
    hybrid.v1,
    JSON.stringify({ signature: 'old', release: {} }),
  )
  f.state.torrents.push({
    hash: hybrid.v2!.slice(0, 40),
    infohash_v1: hybrid.v1!,
    infohash_v2: hybrid.v2!,
    progress: 0.5,
    amount_left: 10,
    state: 'downloading',
    save_path: '/downloads',
  })
  const job = await refreshJob(f.store, f.pedro, 'legacy')
  assert.equal(job.progress, 50)
  assert.equal(job.torrent?.v2, hybrid.v2)
  const provenance = JSON.parse(
    f.store.one("SELECT provenance FROM acquisition_torrent_identities WHERE job_id='legacy'")!
      .provenance,
  )
  assert.deepEqual(
    provenance.map((p: { source: string; field: string }) => [p.source, p.field]),
    [
      ['legacy', 'v1'],
      ['qbittorrent', 'v2'],
    ],
  )
  assert.equal(
    f.store.one("SELECT info_hash FROM download_jobs WHERE id='legacy'")!.info_hash,
    hybrid.v1,
  )
})

test('automatic acquisition dispatches, reconciles and imports a pure v2 release exactly once', async (t) => {
  const f = await v2Fixture(t)
  f.store.run("UPDATE interests SET withdrawn=1 WHERE title_id<>'sintel'")
  const built = buildTorrent('v2', single())
  f.serve(built)
  const worker = new BackgroundWorker(f.store)
  configureAutomation(f.store, f.pedro, {
    acquisition: true,
    library: false,
    iptv: false,
    searchMinutes: 30,
    libraryMinutes: 60,
    iptvMinutes: 360,
  })
  assert.equal(await worker.runOnce(), true)
  assert.equal(f.state.addCalls, 1)
  const background = () =>
    f.store.one("SELECT * FROM background_jobs WHERE kind='acquire' AND target='sintel'")!
  assert.equal(background().state, 'waiting')
  f.state.files = [await video(f.root)]
  f.complete(f.state.torrents[0])
  f.store.run('UPDATE background_jobs SET next_at=0')
  await worker.runOnce()
  assert.equal(background().state, 'completed')
  assert.equal(f.store.one('SELECT state FROM download_jobs')!.state, 'imported')
  assert.equal(f.store.one('SELECT info_hash FROM download_jobs')!.info_hash, built.v2)
  assert.equal(f.state.addCalls, 1)
})

test('automatic acquisition sends a truncated-only downloader match to review without submitting', async (t) => {
  const f = await v2Fixture(t)
  f.store.run("UPDATE interests SET withdrawn=1 WHERE title_id<>'sintel'")
  const built = buildTorrent('v2', single())
  f.serve(built)
  f.state.infoFields = false
  f.state.torrents.push({
    hash: built.v2!.slice(0, 40),
    infohash_v1: '',
    infohash_v2: '',
    progress: 1,
    amount_left: 0,
    state: 'uploading',
    save_path: '/downloads',
  })
  const worker = new BackgroundWorker(f.store)
  configureAutomation(f.store, f.pedro, {
    acquisition: true,
    library: false,
    iptv: false,
    searchMinutes: 30,
    libraryMinutes: 60,
    iptvMinutes: 360,
  })
  await worker.runOnce()
  f.store.run('UPDATE background_jobs SET next_at=0')
  await worker.runOnce()
  const background = f.store.one(
    "SELECT * FROM background_jobs WHERE kind='acquire' AND target='sintel'",
  )!
  assert.equal(background.state, 'review')
  assert.equal(f.state.addCalls, 0)
  assert.equal(f.state.fileQueries.length, 0)
  assert.equal(f.store.one('SELECT state FROM download_jobs')!.state, 'unknown')
})
