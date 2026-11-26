import { test } from 'node:test'
import assert from 'node:assert/strict'
import { HISTORY_SNAPSHOT_FORMAT } from '../src/lib/history-import.ts'
import { mediaVersions } from '../src/server/media-versions.ts'
import { upgradeFixture, reviewAndConfirm, work, sha256 } from './helpers/acquisition-upgrades.ts'

const OLD = { size: '1280x720', seconds: 2 }
const NEW = { size: '1920x1080', seconds: 4, color: 'blue' }
type Fixture = Awaited<ReturnType<typeof upgradeFixture>>
const upload = (items: unknown[]) => ({
  sourceUser: 'generated-user',
  snapshot: {
    format: HISTORY_SNAPSHOT_FORMAT,
    source: {
      kind: 'jellyfin',
      server: 'generated-offline-source',
      user: 'generated-user',
      exportedAt: new Date(Date.now() - 60000).toISOString(),
    },
    items,
  },
})
const movie = (key: string, tmdb: number, played = false) => ({
  key,
  type: 'movie',
  name: key,
  providerIds: { tmdb: String(tmdb) },
  runtimeTicks: 20000000,
  userData: {
    played,
    playCount: played ? 1 : 0,
    positionTicks: played ? 0 : 10000000,
    favorite: true,
    lastPlayedAt: null,
  },
})
async function film(f: Fixture, id: string, name: string, tmdb: number) {
  const file = await f.film(id, name, 2026, OLD)
  f.store.run('UPDATE titles SET external_ids=? WHERE id=?', JSON.stringify({ tmdb }), id)
  return file
}
async function promote(f: Fixture, id: string, name: string) {
  f.offer(`${name} 2026 English 1080p`)
  await reviewAndConfirm(f, id)
  f.enableAutomation()
  await work(f.store, 3)
  await f.finish(f.state.torrents.at(-1)!, NEW)
  await work(f.store, 3)
}
const personal = (f: Fixture) =>
  JSON.stringify(
    [
      'progress',
      'viewing_sessions',
      'media_version_progress',
      'media_default_resume_associations',
    ].map((n) => f.store.all(`SELECT * FROM ${n} ORDER BY rowid`)),
  )

test('partial imported history never borrows the upgraded default; ordinary progress and favourites still import', async (t) => {
  const f = await upgradeFixture(t)
  const former = await film(f, 'upgraded', 'Imported Fixture', 881)
  const plain = await film(f, 'plain', 'Ordinary Fixture', 882)
  await promote(f, 'upgraded', 'Imported Fixture')
  const hashes = await Promise.all([former.path, plain.path].map(sha256))
  const before = mediaVersions(f.store, f.owner(), 'upgraded', null)
  const preview = await f.call(
    'history-import/previews',
    'POST',
    upload([movie('former-copy', 881), movie('ordinary-copy', 882)]),
  )
  assert.equal(preview.status, 201, preview.text)
  const skipped = preview.json.entries.find(
    (e: { kind: string; target?: { titleId: string } }) =>
      e.kind === 'progress' && e.target?.titleId === 'upgraded',
  )
  assert.equal(skipped.status, 'skipped')
  assert.match(skipped.reason, /version|source/i)
  const confirmed = await f.call(`history-import/previews/${preview.json.id}/commit`, 'POST', {
    digest: preview.json.digest,
    confirmBinding: true,
  })
  assert.equal(confirmed.status, 200, confirmed.text)
  assert.equal(confirmed.json.applied.progress, 1)
  assert.equal(confirmed.json.applied.favorites, 2)
  assert.equal(f.store.one("SELECT 1 FROM progress WHERE item_id='upgraded'"), undefined)
  assert.equal(
    f.store.one(
      "SELECT 1 FROM history_import_entries WHERE item_id='upgraded' AND kind='progress'",
    ),
    undefined,
  )
  assert.equal(f.store.one("SELECT position FROM progress WHERE item_id='plain'")!.position, 1)
  const after = mediaVersions(f.store, f.owner(), 'upgraded', null)
  assert.equal(after.selectedVersionKey, before.selectedVersionKey)
  assert.ok(after.versions.every((v) => v.resume.position === 0))
  assert.deepEqual(await Promise.all([former.path, plain.path].map(sha256)), hashes)
})

test('a history preview made before promotion cannot apply a partial position after the source default changes', async (t) => {
  const f = await upgradeFixture(t)
  await film(f, 'upgraded', 'Stale Import Fixture', 883)
  const preview = await f.call(
    'history-import/previews',
    'POST',
    upload([movie('former-copy', 883)]),
  )
  assert.equal(preview.status, 201, preview.text)
  assert.equal(
    preview.json.entries.find((e: { kind: string }) => e.kind === 'progress').status,
    'ready',
  )
  await promote(f, 'upgraded', 'Stale Import Fixture')
  const before = personal(f)
  const confirm = await f.call(`history-import/previews/${preview.json.id}/commit`, 'POST', {
    digest: preview.json.digest,
    confirmBinding: true,
  })
  assert.equal(confirm.status, 409, confirm.text)
  assert.equal(personal(f), before)
  const refreshed = await f.call(`history-import/previews/${preview.json.id}`)
  assert.equal(
    refreshed.json.entries.find((e: { kind: string }) => e.kind === 'progress').status,
    'skipped',
  )
})

test('a completed imported title remains watched without creating native playback sessions', async (t) => {
  const f = await upgradeFixture(t)
  await film(f, 'upgraded', 'Watched Import Fixture', 884)
  await promote(f, 'upgraded', 'Watched Import Fixture')
  const preview = await f.call(
    'history-import/previews',
    'POST',
    upload([movie('completed-title', 884, true)]),
  )
  assert.equal(preview.status, 201, preview.text)
  assert.equal(
    preview.json.entries.find((e: { kind: string }) => e.kind === 'progress').status,
    'ready',
  )
  const confirm = await f.call(`history-import/previews/${preview.json.id}/commit`, 'POST', {
    digest: preview.json.digest,
    confirmBinding: true,
  })
  assert.equal(confirm.status, 200, confirm.text)
  assert.equal(confirm.json.applied.progress, 1)
  assert.equal(f.store.one("SELECT completed FROM progress WHERE item_id='upgraded'")!.completed, 1)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM viewing_sessions')!.n, 0)
})
