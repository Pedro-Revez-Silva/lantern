/**
 * Metadata sources (docs/metadata-sources.md) through the production
 * `handleRequest`, on-disk SQLite, real scanned synthetic libraries and
 * loopback fake Jellyfin/TMDB servers. No real service or credential.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { stat, writeFile } from 'node:fs/promises'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { Store, id, digest } from '../src/server/store.ts'
import { attachAccount, selectProfile } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import { setMetadataSourcesClock, setMetadataSourcesStat } from '../src/server/metadata-sources.ts'
import {
  JF,
  KEY,
  MOVIES,
  TMDB_TOKEN,
  png,
  sourcesFixture,
  type SourcesFixture,
} from './helpers/metadata-sources.ts'

const PATH = 'manage/metadata-sources'
const both = { artwork: true, details: true }
const review = (fx: SourcesFixture, body: Record<string, unknown> = {}) =>
  fx.call(`${PATH}/reviews`, 'POST', {
    library: 'films',
    kind: 'movie',
    start: 0,
    fields: both,
    ...body,
  })
const confirm = (fx: SourcesFixture, r: { id: string; digest: string }) =>
  fx.call(`${PATH}/reviews/${r.id}/confirm`, 'POST', { digest: r.digest, acknowledge: true })
const item = (r: { items: { sourceName: string }[] }, name: string) =>
  r.items.find((i) => i.sourceName === name) as Record<string, any>
const changes = (fx: SourcesFixture) =>
  fx.store.one("SELECT COUNT(*) n FROM sqlite_master WHERE name='metadata_source_changes'")!.n
    ? fx.store.one('SELECT COUNT(*) n FROM metadata_source_changes')!.n
    : 0
const imageBytes = async (response: Response) => new Uint8Array(await response.arrayBuffer())

test('movie batch matches exact catalogued files and corrects a wrong filename title', async (t) => {
  const fx = await sourcesFixture(t)
  const before = fx.snapshot()
  const blade = fx.titleOf('Blade Runner')
  assert.equal(blade.year, 2049, 'the native filename parse is wrong on purpose')

  const status = await fx.call(PATH)
  assert.equal(status.status, 200)
  assert.equal(status.body.tmdb.configured, false)
  assert.equal(status.body.jellyfin.configured, true)
  assert.equal(status.body.jellyfin.problem, null)
  assert.deepEqual(
    status.body.jellyfin.libraries.map((l: { id: string }) => l.id),
    ['films', 'series'],
  )
  const checked = await fx.call(`${PATH}/jellyfin/check`, 'POST', {})
  assert.equal(checked.body.jellyfin.check.ok, true)
  assert.equal(checked.body.jellyfin.check.server.name, 'Fixture Jellyfin')

  // Browse is read-only and creates nothing.
  const browse = await fx.call(`${PATH}/jellyfin/items?library=films&kind=movie&start=0`)
  assert.equal(browse.status, 200)
  assert.equal(browse.body.total, 6)
  const hint = (name: string) => browse.body.items.find((i: { name: string }) => i.name === name)
  assert.deepEqual(
    [hint('Blade Runner 2049').match, hint('Blade Runner 2049').titleName],
    ['catalogued', 'Blade Runner'],
  )
  assert.equal(hint('Outside Folder').match, 'outside')
  assert.equal(hint('No Path Film').match, 'no-path')
  assert.equal(hint('Uncatalogued Link').match, 'not-catalogued')
  assert.equal(
    fx.store.one("SELECT COUNT(*) n FROM sqlite_master WHERE name='metadata_source_reviews'")!.n,
    0,
  )

  const created = await review(fx)
  assert.equal(created.status, 201, created.text)
  const r = created.body
  for (const secret of [KEY, MOVIES, fx.root, '/mnt/'])
    assert.equal(created.text.includes(secret), false, `review leaks ${secret}`)
  const br = item(r, 'Blade Runner 2049')
  assert.equal(br.state, 'ready')
  assert.deepEqual(br.title, { id: blade.id, name: 'Blade Runner', year: 2049 })
  assert.deepEqual(
    br.changes.map((c: { field: string; after: string }) => [c.field, c.after]).slice(0, 2),
    [
      ['name', 'Blade Runner 2049'],
      ['year', '2017'],
    ],
  )
  assert.deepEqual([br.artwork.poster.state, br.artwork.backdrop.state], ['new', 'new'])
  // Hard links: the exact path decides; the same inode under another path is not a match.
  const heat = item(r, 'Heat Copy')
  assert.equal(heat.state, 'ready')
  assert.equal(heat.title.name, 'Heat Copy')
  assert.equal(item(r, 'Uncatalogued Link').state, 'unmatched')
  assert.equal(item(r, 'Outside Folder').state, 'unmatched')
  assert.equal(item(r, 'No Path Film').state, 'unavailable')
  assert.equal(item(r, 'Arrival').artwork.backdrop.state, 'none')
  assert.equal(r.counts.ready, 3)

  // The staged image is the administrator's own preview; nothing is published yet.
  const preview = await handleRequest(fx.store, fx.request(br.artwork.poster.preview.slice(5)))
  assert.equal(preview.status, 200)
  assert.deepEqual(await imageBytes(preview), fx.jellyfin.images.get('p1')!.bytes)
  assert.equal(fx.titleOf('Blade Runner').poster, '')

  assert.equal(
    (await fx.call(`${PATH}/reviews/${r.id}/confirm`, 'POST', { digest: r.digest })).status,
    400,
  )
  assert.equal(
    (
      await fx.call(`${PATH}/reviews/${r.id}/confirm`, 'POST', {
        digest: 'f'.repeat(64),
        acknowledge: true,
      })
    ).status,
    409,
  )
  const done = await confirm(fx, r)
  assert.equal(done.status, 200, done.text)
  assert.deepEqual(
    [
      done.body.titles,
      done.body.posters,
      done.body.backdrops,
      done.body.details,
      done.body.duplicate,
    ],
    [3, 3, 1, 3, false],
  )
  const again = await confirm(fx, r)
  assert.deepEqual([again.status, again.body.duplicate, again.body.at], [200, true, done.body.at])
  assert.equal(changes(fx), 3, 'a replayed confirmation writes nothing')

  const after = fx.store.one('SELECT * FROM titles WHERE id=?', blade.id)!
  assert.deepEqual([after.name, after.year], ['Blade Runner 2049', 2017])
  assert.deepEqual(JSON.parse(after.genres), ['Science Fiction', 'Drama'])
  assert.match(after.poster, new RegExp(`^/api/artwork/${blade.id}/poster/[a-f0-9]{32}$`))
  // Native identity, files, episodes, history, provider identity and classification are untouched.
  assert.deepEqual(fx.snapshot(), before)
  const catalogue = await fx.call('catalogue')
  const card = catalogue.body.find((c: { id: string }) => c.id === blade.id)
  assert.deepEqual([card.name, card.year, card.poster], ['Blade Runner 2049', 2017, after.poster])

  // The served picture is exactly Jellyfin's bytes, behind Lantern's own route.
  const art = await handleRequest(fx.store, fx.request(after.poster.slice(5)))
  assert.equal(art.status, 200)
  assert.equal(art.headers.get('content-type'), 'image/png')
  assert.equal(art.headers.get('cache-control'), 'private, no-cache')
  assert.equal(art.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(await imageBytes(art), fx.jellyfin.images.get('p1')!.bytes)
  const head = await handleRequest(fx.store, fx.request(after.poster.slice(5), 'HEAD'))
  assert.deepEqual([head.status, (await head.arrayBuffer()).byteLength], [200, 0])
  const etag = art.headers.get('etag')!
  const cached = await handleRequest(
    fx.store,
    fx.request(after.poster.slice(5), 'GET', undefined, { 'If-None-Match': etag }),
  )
  assert.equal(cached.status, 304)
  const wrong = await fx.call(after.poster.slice(5).replace(/[a-f0-9]{32}$/, '0'.repeat(32)))
  assert.equal(wrong.status, 404)

  // Age limits apply to imported art on every request; no implicit child access.
  await fx.select(fx.kid)
  assert.equal((await fx.call(after.poster.slice(5))).status, 404)
  assert.equal((await fx.call(PATH)).status, 403)
  fx.store.run('UPDATE titles SET age_rating=12 WHERE id=?', blade.id)
  assert.equal((await fx.call(after.poster.slice(5))).status, 200)

  // Every Jellyfin request was a credentialed read; the key never appeared in a URL.
  assert.ok(fx.jellyfin.log.length > 5)
  for (const entry of fx.jellyfin.log) {
    assert.equal(entry.method, 'GET')
    assert.ok(entry.url.startsWith('/jf/'))
    assert.ok(entry.authorization.includes(`Token="${KEY}"`))
    assert.equal(entry.url.includes(KEY), false)
  }
})

test('series import is attested by exact episode files and never touches numbering', async (t) => {
  const fx = await sourcesFixture(t)
  const show = fx.titleOf('Show One')
  const episodes = fx.store.all('SELECT * FROM episodes WHERE title_id=? ORDER BY id', show.id)
  assert.equal(episodes.length, 2)

  // A second Jellyfin series that claims the same native files is a conflict for both.
  fx.jellyfin.items.push(
    {
      Id: 'ab'.repeat(16),
      Type: 'Series',
      Name: 'Show One Duplicate',
      Path: '/mnt/media/Torrents/Videos/Show One',
      ImageTags: { Primary: 'p7' },
    },
    {
      Id: 'cd'.repeat(16),
      Type: 'Episode',
      Name: 'Copy',
      SeriesId: 'ab'.repeat(16),
      Path: '/mnt/media/Torrents/Videos/Show One/Season 1/Show.One.S01E01.mkv',
    },
  )
  const conflicted = await review(fx, { library: 'series', kind: 'series' })
  assert.equal(conflicted.status, 201, conflicted.text)
  assert.deepEqual(
    conflicted.body.items.map((i: { state: string }) => i.state),
    ['conflict', 'conflict'],
  )
  assert.equal(conflicted.body.canConfirm, false)
  fx.jellyfin.items.splice(-2)

  const r = (await review(fx, { library: 'series', kind: 'series' })).body
  const s = item(r, 'Show One')
  assert.equal(s.state, 'ready')
  assert.deepEqual([s.files, s.otherEpisodes], [2, 1])
  assert.deepEqual(
    s.changes.map((c: { field: string }) => c.field),
    ['year', 'overview', 'genres'],
  )
  assert.equal(
    (
      await fx.call(`${PATH}/reviews`, 'POST', {
        library: 'films',
        kind: 'series',
        start: 0,
        fields: both,
      })
    ).status,
    400,
  )
  const done = await confirm(fx, r)
  assert.equal(done.status, 200, done.text)
  assert.deepEqual([done.body.posters, done.body.backdrops], [1, 1])
  const after = fx.store.one('SELECT * FROM titles WHERE id=?', show.id)!
  assert.deepEqual([after.name, after.year], ['Show One', 2019])
  // Provider episode coordinates (S03E09…) were never read as native numbering.
  assert.deepEqual(
    fx.store.all('SELECT * FROM episodes WHERE title_id=? ORDER BY id', show.id),
    episodes,
  )
  const backdrop = await handleRequest(fx.store, fx.request(after.backdrop.slice(5)))
  assert.deepEqual(await imageBytes(backdrop), fx.jellyfin.images.get('b7')!.bytes)
})

test('signed mergerfs observations match; changed files refuse before and after review', async (t) => {
  const fx = await sourcesFixture(t)
  const bladePath = join(fx.films, 'Blade Runner 2049 (2017)', 'Blade.Runner.2049.2017.1080p.mkv')
  // A union filesystem (mergerfs) can hash inodes into the top bit. The scan kept
  // that observation signed; the identity read now reports it unsigned.
  const hashed = (1n << 64n) - 12345n
  fx.store.run("UPDATE library_probes SET inode='-12345' WHERE path=?", bladePath)
  setMetadataSourcesStat(fx.store, (path) => {
    const info = statSync(path, { bigint: true })
    return path === bladePath ? { ...info, ino: hashed } : info
  })
  const arrivalPath = join(fx.films, 'Arrival (2016)', 'Arrival.2016.mkv')
  fx.store.run("UPDATE library_probes SET size='999' WHERE path=?", arrivalPath)
  const r = (await review(fx)).body
  assert.equal(item(r, 'Blade Runner 2049').state, 'ready')
  assert.equal(item(r, 'Arrival').state, 'changed')
  // A genuinely different inode is still a different file.
  fx.store.run("UPDATE library_probes SET inode='-12346' WHERE path=?", bladePath)
  const other = (await review(fx)).body
  assert.equal(item(other, 'Blade Runner 2049').state, 'changed')
  fx.store.run("UPDATE library_probes SET inode='-12345' WHERE path=?", bladePath)
  const r2 = (await review(fx)).body
  assert.equal(item(r2, 'Blade Runner 2049').state, 'ready')
  assert.equal((await fx.call(`${PATH}/reviews/${r.id}`)).body.state, 'superseded')
  assert.match(item(r, 'Arrival').reason, /Scan the library/)

  // The reviewed file is replaced before confirmation: nothing is applied.
  await writeFile(bladePath, 'replaced bytes of another film')
  const refused = await confirm(fx, r2)
  assert.equal(refused.status, 409)
  assert.match(refused.body.error, /changed since the review/)
  assert.equal(fx.titleOf('Blade Runner').poster, '')
  assert.equal(changes(fx), 0)
  assert.equal((await fx.call(`${PATH}/reviews/${r2.id}`)).body.state, 'pending')
})

test('authority is rechecked after network, profile, expiry and write-lock waits', async (t) => {
  const fx = await sourcesFixture(t)
  const untouched = () => {
    assert.equal(fx.titleOf('Blade Runner').poster, '')
    assert.equal(changes(fx), 0)
  }
  // Demoted while the request body is still arriving: Jellyfin is never contacted.
  let push!: (chunk: string) => void, end!: () => void
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      push = (chunk) => controller.enqueue(new TextEncoder().encode(chunk))
      end = () => controller.close()
    },
  })
  const contacted = fx.jellyfin.log.length
  const slow = handleRequest(
    fx.store,
    new Request(`http://lantern.local/api/${PATH}/reviews`, {
      method: 'POST',
      headers: {
        Cookie: `lantern_device=${fx.raw}`,
        Origin: 'http://lantern.local',
        'X-Lantern-Request': '1',
        'Content-Type': 'application/json',
      },
      body,
      duplex: 'half',
    } as RequestInit),
  )
  push('{"library":"films","kind":"movie",')
  await new Promise((r) => setTimeout(r, 50))
  fx.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', fx.accountId)
  push('"start":0,"fields":{"artwork":true,"details":true}}')
  end()
  assert.equal((await slow).status, 403)
  assert.equal(fx.jellyfin.log.length, contacted)
  fx.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', fx.accountId)
  // Demoted while Jellyfin is read for a review: no review is kept.
  let held = fx.hold(/\/jf\/Items\?/)
  let pending = review(fx)
  await held.reached
  fx.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', fx.accountId)
  held.release()
  assert.equal((await pending).status, 403)
  fx.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', fx.accountId)
  assert.equal(
    fx.store.one("SELECT COUNT(*) n FROM sqlite_master WHERE name='metadata_source_reviews'")!.n,
    0,
  )
  // Restricted by an age limit while the server identity is read.
  held = fx.hold(/\/jf\/System\/Info/)
  pending = review(fx)
  await held.reached
  fx.store.run('UPDATE profiles SET age_limit=16 WHERE id=?', fx.owner)
  held.release()
  assert.equal((await pending).status, 403)
  fx.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', fx.owner)

  // Demoted while a confirmation pins the server again.
  let r = (await review(fx)).body
  held = fx.hold(/\/jf\/System\/Info/)
  let confirming = confirm(fx, r)
  await held.reached
  fx.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', fx.accountId)
  held.release()
  assert.equal((await confirming).status, 403)
  fx.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', fx.accountId)
  untouched()

  // Profile switched on the device during the wait.
  held = fx.hold(/\/jf\/System\/Info/)
  confirming = confirm(fx, r)
  await held.reached
  await fx.select(fx.kid)
  held.release()
  assert.equal((await confirming).status, 409)
  await fx.select(fx.owner)
  untouched()

  // The review expires during the wait.
  held = fx.hold(/\/jf\/System\/Info/)
  confirming = confirm(fx, r)
  await held.reached
  setMetadataSourcesClock(fx.store, 16 * 60000)
  held.release()
  const expired = await confirming
  assert.equal(expired.status, 409)
  assert.match(expired.body.error, /expired/)
  setMetadataSourcesClock(fx.store, 0)
  untouched()

  // Demoted by another process that holds the write lock at confirmation time.
  r = (await review(fx)).body
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { DatabaseSync } from 'node:sqlite'
       const db = new DatabaseSync(process.argv[1]); db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
       db.prepare('UPDATE accounts SET is_admin=0 WHERE id=?').run(process.argv[2])
       process.stdout.write('locked\\n')
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600)
       db.exec('COMMIT'); db.close()`,
      join(fx.root, 'lantern.sqlite'),
      fx.accountId,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  )
  await new Promise<void>((resolve) => child.stdout!.once('data', () => resolve()))
  const locked = await confirm(fx, r)
  await new Promise((resolve) => child.once('exit', resolve))
  assert.equal(locked.status, 403, locked.text)
  untouched()
})

test('stale configuration or server, and image failures, never mix or lose artwork', async (t) => {
  const fx = await sourcesFixture(t)
  const first = (await review(fx, { fields: { artwork: true, details: false } })).body
  assert.equal((await confirm(fx, first)).status, 200)
  const blade = fx.titleOf('Blade Runner')
  assert.equal(blade.name, 'Blade Runner', 'details were not part of that review')
  const poster = blade.poster

  // Jellyfin no longer has that poster; an SVG, an oversized and a mislabelled image are refused.
  const bladeItem = fx.jellyfin.items.find((i) => i.Id === JF.blade)!
  bladeItem.ImageTags = { Primary: 'gone' }
  fx.jellyfin.images.set('p2', {
    type: 'image/svg+xml',
    bytes: new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'),
  })
  fx.jellyfin.images.set('p3', { type: 'image/jpeg', bytes: fx.jellyfin.images.get('p1')!.bytes })
  const second = (await review(fx)).body
  const br = item(second, 'Blade Runner 2049')
  assert.deepEqual(
    [br.state, br.artwork.poster.state, br.artwork.backdrop.state],
    ['ready', 'unavailable', 'same'],
  )
  assert.equal(item(second, 'Arrival').artwork.poster.state, 'unavailable')
  assert.equal(item(second, 'Heat Copy').artwork.poster.state, 'unavailable')
  const imageRequests = () => fx.jellyfin.log.filter((l) => l.url.includes('/Images/')).length
  const fetched = imageRequests()
  assert.equal((await confirm(fx, second)).status, 200)
  assert.equal(imageRequests(), fetched, 'confirmation downloads nothing')
  const updated = fx.titleOf('Blade Runner 2049')
  assert.equal(updated.poster, poster, 'the previous art stays when the new one cannot be read')
  const served = await handleRequest(fx.store, fx.request(poster.slice(5)))
  assert.equal(served.status, 200)

  // A changed key, mapping or server makes a review stale; nothing is applied.
  const options = fx.store.options.metadataSources!.jellyfin!
  const stale = async (change: () => void, undo: () => void) => {
    const r = (await review(fx)).body
    change()
    const refused = await confirm(fx, r)
    undo()
    assert.equal(refused.status, 409, refused.text)
    assert.match(refused.body.error, /changed since this review/)
  }
  const count = changes(fx)
  bladeItem.Overview = 'A newer overview that would otherwise be applied.'
  await stale(
    () => (options.apiKey = 'anotherFixtureKey0123456789'),
    () => (options.apiKey = KEY),
  )
  const libraries = options.libraries
  await stale(
    () => (options.libraries = JSON.stringify([{ library: 'films', path: '/mnt/media/Other' }])),
    () => (options.libraries = libraries),
  )
  const serverId = fx.jellyfin.serverId
  await stale(
    () => (fx.jellyfin.serverId = '11111111222233334444555555555555'),
    () => (fx.jellyfin.serverId = serverId),
  )
  assert.equal(changes(fx), count)
})

test('read-only transport refuses redirects and malformed answers', async (t) => {
  const fx = await sourcesFixture(t)
  fx.jellyfin.redirect = /\/jf\/Items\?/
  const redirected = await review(fx)
  assert.equal(redirected.status, 502)
  assert.equal(fx.redirectHits(), 0, 'a redirect is never followed')
  fx.jellyfin.redirect = null
  fx.jellyfin.malformed = /\/jf\/Items\?/
  const malformed = await review(fx)
  assert.equal(malformed.status, 502)
  assert.match(malformed.body.error, /could not read/)
  fx.jellyfin.malformed = null
  // Oversized and degenerate images are refused; the item itself stays reviewable.
  fx.jellyfin.images.set('p2', { type: 'image/png', bytes: new Uint8Array(4 * 1048576 + 10) })
  fx.jellyfin.images.set('p3', { type: 'image/png', bytes: png(1, 1, [0, 0, 0]) })
  const bounded = (await review(fx)).body
  assert.deepEqual(
    [item(bounded, 'Arrival').state, item(bounded, 'Arrival').artwork.poster.state],
    ['ready', 'unavailable'],
  )
  assert.equal(item(bounded, 'Heat Copy').artwork.poster.state, 'unavailable')
  assert.equal(item(bounded, 'Blade Runner 2049').artwork.poster.state, 'new')
  for (const bad of [
    { library: 'films', kind: 'movie', start: 0, fields: { artwork: false, details: false } },
    { library: 'films', kind: 'movie', start: 0, fields: both, path: '/etc' },
    { library: 'unknown', kind: 'movie', start: 0, fields: both },
  ])
    assert.notEqual((await fx.call(`${PATH}/reviews`, 'POST', bad)).status, 201)
  assert.equal((await fx.call(`${PATH}/jellyfin/items?library=films&kind=movie&url=x`)).status, 400)
  assert.ok(fx.jellyfin.log.every((l) => l.method === 'GET'))
})

test('unconfigured servers stay graceful and the import never enables Jellyfin sign-in', async (t) => {
  const off = await sourcesFixture(t, { jellyfin: false })
  const status = await off.call(PATH)
  assert.deepEqual(
    [status.body.tmdb.configured, status.body.jellyfin.configured, status.body.jellyfin.libraries],
    [false, false, []],
  )
  assert.equal((await review(off)).status, 503)
  assert.equal(
    off.store.one("SELECT COUNT(*) n FROM sqlite_master WHERE name LIKE 'metadata_source%'")!.n,
    0,
  )
  const blade = off.titleOf('Blade Runner')
  assert.equal((await off.call(`artwork/${blade.id}/poster/${'a'.repeat(32)}`)).status, 404)

  const on = await sourcesFixture(t)
  assert.equal((await on.call('bootstrap')).body.jellyfinMigration, false)
  const login = await on.call('auth/login', 'POST', { username: 'jellyfin-user', password: 'x' })
  assert.equal(login.status, 401)
  assert.equal(
    on.jellyfin.log.some((l) => /Authenticate|Users/i.test(l.url)),
    false,
    'no Jellyfin sign-in or user request',
  )
  on.store.options.metadataSources!.jellyfin!.libraries =
    '[{"library":"missing","path":"/secret/x"}]'
  const invalid = await on.call(PATH)
  assert.match(invalid.body.jellyfin.problem, /library Lantern does not have/)
  assert.equal(invalid.text.includes('/secret/x'), false)
  await on.select(on.kid)
  assert.equal((await on.call(PATH)).status, 403)
})

test('TMDB works on its own with existing discovery and Link metadata', async (t) => {
  const fx = await sourcesFixture(t, { tmdb: true, jellyfin: false })
  const status = await fx.call(PATH)
  assert.deepEqual([status.body.tmdb.configured, status.body.jellyfin.configured], [true, false])
  const checked = await fx.call(`${PATH}/tmdb/check`, 'POST', {})
  assert.equal(checked.body.tmdb.check.ok, true)
  assert.equal(checked.text.includes(TMDB_TOKEN), false)
  assert.ok(
    fx.tmdb.calls.some(
      (c) => c.path === '/3/configuration' && c.authorization === `Bearer ${TMDB_TOKEN}`,
    ),
  )
  const discovery = await fx.call('discovery?q=blade')
  assert.deepEqual(
    [discovery.body.configured, discovery.body.results[0].providerId],
    [true, 335984],
  )
  const blade = fx.titleOf('Blade Runner')
  const linked = await fx.call('metadata/import', 'POST', {
    kind: 'movie',
    providerId: 335984,
    targetId: blade.id,
  })
  assert.equal(linked.status, 200, linked.text)
  assert.deepEqual(
    [linked.body.id, linked.body.name, linked.body.year, linked.body.poster],
    [blade.id, 'Blade Runner 2049', 2017, 'https://image.tmdb.org/t/p/w342/tmdb-poster.jpg'],
  )
  assert.equal(fx.store.all('SELECT * FROM files WHERE title_id=?', blade.id).length, 1)
})

test('backup and restore keep imported artwork; pending reviews do not survive', async (t) => {
  const fx = await sourcesFixture(t)
  const r = (await review(fx)).body
  assert.equal((await confirm(fx, r)).status, 200)
  const poster = fx.titleOf('Blade Runner 2049').poster
  fx.jellyfin.items.find((i) => i.Id === JF.blade)!.Overview = 'A later overview.'
  const pending = (await review(fx, { fields: { artwork: false, details: true } })).body
  assert.deepEqual([pending.state, pending.canConfirm], ['pending', true])
  const backup = join(fx.root, 'backup'),
    restored = join(fx.root, 'restored')
  await createBackup({ database: join(fx.root, 'lantern.sqlite'), destination: backup })
  await restoreBackup({ source: backup, destination: restored })
  const store = new Store(join(restored, 'lantern.sqlite'), fx.store.options)
  t.after(() => store.close())
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, fx.accountId)
  await selectProfile(store, device, fx.owner)
  const get = (path: string, method = 'GET', body?: unknown) =>
    handleRequest(
      store,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
        },
        ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
      }),
    )
  const art = await get(poster.slice(5))
  assert.equal(art.status, 200)
  assert.deepEqual(await imageBytes(art), fx.jellyfin.images.get('p1')!.bytes)
  const after = (await (await get(`${PATH}/reviews/${pending.id}`)).json()) as { state: string }
  assert.equal(after.state, 'restored')
  const refused = await get(`${PATH}/reviews/${pending.id}/confirm`, 'POST', {
    digest: pending.digest,
    acknowledge: true,
  })
  assert.equal(refused.status, 409)
  assert.equal(store.one('SELECT COUNT(*) n FROM metadata_source_review_art')!.n, 0)
})

test('TMDB refresh preserves confirmed Jellyfin details and artwork until another review replaces them', async (t) => {
  const fx = await sourcesFixture(t, { tmdb: true })
  const titleId = fx.titleOf('Blade Runner').id
  const blade = fx.jellyfin.items.find((entry) => entry.Id === JF.blade)!
  const arrival = fx.jellyfin.items.find((entry) => entry.Id === JF.arrival)!
  blade.Name = 'Reviewed Blade Runner'
  blade.ProductionYear = 2018
  blade.BackdropImageTags = []
  arrival.ImageTags = { Primary: 'p1' }
  const created = await review(fx, { fields: { ...both, identity: true } })
  assert.equal(created.status, 201, created.text)
  const confirmed = await confirm(fx, created.body)
  assert.equal(confirmed.status, 200, confirmed.text)
  const before = fx.titleOf(blade.Name)
  const sharedPoster = fx.titleOf('Arrival').poster
  const beforeImage = await imageBytes(
    await handleRequest(fx.store, fx.request(before.poster.slice(5))),
  )

  const refresh = await fx.call('metadata/import', 'POST', {
    kind: 'movie',
    providerId: 335984,
    targetId: titleId,
  })
  assert.equal(refresh.status, 200, refresh.text)
  assert.deepEqual(
    [
      refresh.body.name,
      refresh.body.year,
      refresh.body.overview,
      refresh.body.genres,
      refresh.body.poster,
    ],
    [before.name, before.year, before.overview, JSON.parse(before.genres), before.poster],
  )
  assert.equal(refresh.body.backdrop, 'https://image.tmdb.org/t/p/w1280/tmdb-backdrop.jpg')
  const served = await handleRequest(fx.store, fx.request(before.poster.slice(5)))
  assert.equal(served.status, 200)
  assert.deepEqual(await imageBytes(served), beforeImage)

  blade.Name = 'Revised Blade Runner'
  blade.Overview = 'A deliberate second review.'
  blade.ImageTags = { Primary: 'replacement' }
  fx.jellyfin.images.set('replacement', { type: 'image/png', bytes: png(39, 39, [50, 80, 90]) })
  const next = await review(fx)
  assert.equal(next.status, 201, next.text)
  const replaced = await confirm(fx, next.body)
  assert.equal(replaced.status, 200, replaced.text)
  const changed = fx.titleOf(blade.Name)
  assert.equal(changed.overview, blade.Overview)
  assert.notEqual(changed.poster, before.poster)
  assert.equal((await handleRequest(fx.store, fx.request(before.poster.slice(5)))).status, 404)
  const shared = await handleRequest(fx.store, fx.request(sharedPoster.slice(5)))
  assert.equal(shared.status, 200)
  assert.deepEqual(await imageBytes(shared), beforeImage)
})
