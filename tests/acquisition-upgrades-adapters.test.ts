import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { id, digest, type Row, type Store } from '../src/server/store.ts'
import { attachAccount, createAccount, selectProfile } from '../src/server/domain.ts'
import { updateAcquisitionPolicy } from '../src/server/acquisition-policy.ts'
import { handleRequest } from '../src/server/http.ts'
import { ensureAcquisitionUpgradeSchema } from '../src/server/acquisition-upgrades.ts'
import { transmissionFixture } from './helpers/transmission.ts'
import { delugeFixture } from './helpers/deluge.ts'
import { buildTorrent } from './helpers/bittorrent-v2.ts'
import {
  attempt,
  qualityIntent,
  upgradeFixture,
  upgradeMedia,
  work,
} from './helpers/acquisition-upgrades.ts'

const HD = { size: '1920x1080', color: 'blue', frequency: 880 }

/** A native administrator, a generated 720p film and an HTTP caller on a fixture store. */
async function native(store: Store, root: string) {
  ensureAcquisitionUpgradeSchema(store)
  // Only the upgrade under test runs: the demo seed's ordinary requests are withdrawn.
  store.run('UPDATE interests SET withdrawn=1')
  const account = await createAccount(
    store,
    `native-${id().slice(0, 6)}`,
    'fixture-native-pass',
    'Native',
  )
  const profile = store.one('SELECT id FROM profiles WHERE account_id=?', account)!.id as string
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 864e5)
  attachAccount(store, device, account)
  await selectProfile(store, device, profile)
  store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating,genres) VALUES ('adapter','Adapter Fixture','movie',2026,16,'[]')",
  )
  // Inside the readable download root: these fixtures configure no media library.
  const path = await upgradeMedia(join(root, 'library', 'adapter-old.mp4'))
  store.run(
    "INSERT INTO files (id,title_id,path,mime,duration,resolution,source) VALUES ('adapter-old','adapter',?,'video/mp4',2,'720p','library')",
    path,
  )
  updateAcquisitionPolicy(store, store.one("SELECT * FROM titles WHERE id='adapter'")!, {
    audioMode: 'auto',
    originalLanguage: 'en',
    minHeight: 0,
    maxHeight: null,
    note: '',
  })
  store.run(
    "INSERT INTO settings (key,value) VALUES ('automation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    JSON.stringify({
      acquisition: true,
      library: false,
      iptv: false,
      searchMinutes: 30,
      libraryMinutes: 60,
      iptvMinutes: 360,
      actorId: profile,
      revision: id(),
    }),
  )
  const call = async (path: string, body: unknown) => {
    const response = await handleRequest(
      store,
      new Request(`http://lantern.local/api/${path}`, {
        method: 'POST',
        headers: {
          Cookie: `lantern_device=${raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'X-Lantern-Profile': profile,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
    )
    return { status: response.status, json: (await response.json()) as Row }
  }
  const review = await call('manage/acquisition-upgrades/reviews', {
    titleId: 'adapter',
    episodeId: null,
    intent: qualityIntent(),
  })
  assert.equal(review.status, 201, JSON.stringify(review.json))
  const confirmed = await call(`manage/acquisition-upgrades/reviews/${review.json.id}/confirm`, {
    digest: review.json.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json))
}
const destination = (store: Store) => store.one('SELECT * FROM acquisition_upgrade_destinations')!
const promoted = (store: Store) => store.one('SELECT * FROM media_default_promotions')

test('Transmission receives the bound child download_dir; its observed directory is required before promotion', async (t) => {
  const f = await transmissionFixture(t)
  f.state.release.title = 'Adapter Fixture 2026 English 1080p'
  f.serve(
    buildTorrent('hybrid', [
      { path: 'Adapter.Fixture.2026.1080p.mp4', content: Buffer.from('tr') },
    ]),
  )
  await native(f.store, f.root)
  await work(f.store, 3)
  assert.equal(f.state.addCalls, 1)
  const bound = destination(f.store)
  assert.equal(f.state.adds[0].download_dir, bound.client_path)
  assert.match(bound.client_path, /^\/downloads\/lantern-upgrades\//)
  const entry = f.state.torrents[0]
  await upgradeMedia(join(f.root, bound.relative, entry.files[0].name), HD)
  // A backend that moved the payload elsewhere cannot promote it.
  f.complete(entry, '/downloads')
  await work(f.store, 2)
  assert.equal(promoted(f.store), undefined)
  assert.match(attempt(f.store)!.message, /reviewed destination/)
  assert.equal(f.state.addCalls, 1)
})

test('Transmission promotion succeeds only from its reviewed child; v2-only artifacts are refused before any add', async (t) => {
  const f = await transmissionFixture(t)
  f.state.release.title = 'Adapter Fixture 2026 English 1080p'
  f.serve(
    buildTorrent('v2', [{ path: 'Adapter.Fixture.2026.1080p.mp4', content: Buffer.from('v2') }]),
  )
  await native(f.store, f.root)
  await work(f.store, 2)
  assert.equal(f.state.addCalls, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)
  assert.match(
    f.store.one("SELECT message FROM background_jobs WHERE kind='upgrade'")!.message,
    /v2-only/,
  )
  f.serve(
    buildTorrent('v1', [{ path: 'Adapter.Fixture.2026.1080p.mp4', content: Buffer.from('v1') }]),
  )
  // A refused attempt needs a fresh review; the background job is retried explicitly.
  f.store.run("UPDATE background_jobs SET state='queued',next_at=0 WHERE kind='upgrade'")
  await work(f.store, 2)
  assert.equal(f.state.addCalls, 1)
  const bound = destination(f.store),
    entry = f.state.torrents[0]
  await upgradeMedia(join(f.root, bound.relative, entry.files[0].name), HD)
  f.complete(entry, bound.client_path)
  await work(f.store, 2)
  assert.ok(promoted(f.store), JSON.stringify(attempt(f.store)))
})

test('Deluge receives the bound child download_location and promotes a verified hybrid from it', async (t) => {
  const f = await delugeFixture(t)
  f.state.release.title = 'Adapter Fixture 2026 English 1080p'
  f.serve(
    buildTorrent('hybrid', [
      { path: 'Adapter.Fixture.2026.1080p.mp4', content: Buffer.from('dg') },
    ]),
  )
  await native(f.store, f.root)
  await work(f.store, 3)
  assert.equal(f.state.addCalls, 1)
  const bound = destination(f.store)
  assert.equal(
    f.state.adds[0].options?.download_location ?? f.state.adds[0].download_location,
    bound.client_path,
  )
  const entry = f.state.torrents[0]
  await upgradeMedia(join(f.root, bound.relative, entry.files[0].path), HD)
  f.complete(entry, bound.client_path)
  await work(f.store, 3)
  assert.ok(promoted(f.store), JSON.stringify(attempt(f.store)))
  assert.equal(f.state.addCalls, 1)
})

test('qBittorrent receives the bound child savepath for a v2-only artifact and keeps autoTMM off', async (t) => {
  const f = await upgradeFixture(t)
  await f.film('film', 'V2 Fixture', 2026)
  f.offer('V2 Fixture 2026 English 1080p', 'v2')
  const review = await f.call('manage/acquisition-upgrades/reviews', 'POST', {
    titleId: 'film',
    episodeId: null,
    intent: qualityIntent(),
  })
  await f.call(`manage/acquisition-upgrades/reviews/${review.json.id}/confirm`, 'POST', {
    digest: review.json.digest,
    acknowledge: true,
  })
  f.enableAutomation()
  await work(f.store, 3)
  assert.equal(f.state.adds.length, 1)
  assert.equal(f.state.adds[0].savepath, destination(f.store).client_path)
  const identity = f.store.one('SELECT * FROM acquisition_torrent_identities')!
  assert.equal(identity.v1, null)
  assert.match(identity.v2, /^[a-f0-9]{64}$/)
  await f.finish(f.state.torrents[0], HD)
  await work(f.store, 3)
  assert.ok(promoted(f.store))
})
