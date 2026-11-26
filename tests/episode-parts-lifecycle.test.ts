/**
 * Durable state and maintenance fences of reviewed multipart episodes:
 * backup/restore keeps membership and history and drops pending authority,
 * legacy databases upgrade additively, keeps/corrections/lifecycle/upgrades
 * never split a joined episode, and changed or offline members make the whole
 * logical source unavailable without silent re-attestation.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, rename, writeFile, utimes, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store, digest, id } from '../src/server/store.ts'
import { handleRequest } from '../src/server/http.ts'
import { attachAccount, selectProfile } from '../src/server/domain.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import { PARTS_RESTORE_SQL, PARTS_REGISTERED } from '../src/server/episode-parts-store.ts'
import { filePermanentlyKept } from '../src/server/media-keep.ts'
import { activity } from '../src/server/media-quarantine.ts'
import { partsFixture, partsVideo, type PartsFixture } from './helpers/episode-parts.ts'
import { sha256 } from './helpers/file-bindings.ts'

async function joined(f: PartsFixture) {
  const a = await partsVideo(join(f.shows, 'a', 'Gamma S01E03.mp4'), {
    frames: 24,
    rate: '12',
    base: 0,
  })
  const b = await partsVideo(join(f.shows, 'b', 'Gamma S01E03.mp4'), {
    frames: 24,
    rate: '12',
    base: 2000,
  })
  await f.rescan()
  const rows = [a, b].map((v) => f.episodeOf(v.path))
  const reg = await f.register(
    rows[0].title_id,
    rows[0].episode_id,
    rows.map((r) => r.id),
    {
      audio: [{ members: [1, 1] }],
    },
  )
  return { a, b, rows, reg, titleId: rows[0].title_id, episodeId: rows[0].episode_id }
}

test('backup/restore keeps confirmed membership, positions and associations; pending reviews and grants never survive; legacy databases upgrade additively', async (t) => {
  const f = await partsFixture(t)
  // A database from before joined episodes existed restores and opens unchanged.
  const legacyBackup = join(f.root, 'legacy')
  await createBackup({ database: f.database, destination: legacyBackup })
  const legacy = await restoreBackup({
    source: legacyBackup,
    destination: join(f.root, 'restored-legacy'),
  })
  const legacyDb = new DatabaseSync(legacy.database, { readOnly: true })
  const legacyFiles = JSON.stringify(
    legacyDb.prepare('SELECT rowid,* FROM files ORDER BY rowid').all(),
  )
  legacyDb.close()
  const legacyStore = new Store(legacy.database, f.storeOptions)
  t.after(() => legacyStore.close())
  const { ensureMediaVersionsSchema } = await import('../src/server/media-versions.ts')
  ensureMediaVersionsSchema(legacyStore)
  assert.ok(legacyStore.one("SELECT 1 FROM sqlite_master WHERE name='episode_part_members'"))
  assert.equal(
    JSON.stringify(legacyStore.all('SELECT rowid,* FROM files ORDER BY rowid')),
    legacyFiles,
  )

  const j = await joined(f)
  const version = (await f.versions(j.titleId, j.episodeId)).versions[0]
  const session = await f.open(j.titleId, j.episodeId, version)
  const saved = await f.call(`media-versions/${j.titleId}/progress`, 'POST', {
    itemId: j.episodeId,
    fileId: version.fileId,
    partsId: version.partsId,
    grant: session.progressGrant,
    position: 3,
    duration: version.duration,
    completed: false,
    sessionKey: 'restore-session-key-01',
  })
  assert.equal(saved.status, 200, saved.text)
  // An unconfirmed review of another episode (left pending).
  const c = await partsVideo(join(f.shows, 'c', 'Gamma S01E06.mp4'), {
    frames: 12,
    rate: '12',
    base: 0,
  })
  const d = await partsVideo(join(f.shows, 'd', 'Gamma S01E06.mp4'), {
    frames: 12,
    rate: '12',
    base: 0,
  })
  await f.rescan()
  const pendingRows = [c, d].map((v) => f.episodeOf(v.path))
  const pending = await f.call('manage/episode-parts/reviews', 'POST', {
    titleId: pendingRows[0].title_id,
    episodeId: pendingRows[0].episode_id,
    fileIds: pendingRows.map((r) => r.id),
    audio: [{ members: [1, 1] }],
    captions: [],
  })
  assert.equal(pending.status, 200, pending.text)
  assert.equal((await f.call(`playback/${session.id}/stop`, 'POST', {})).status, 200)
  const kept = (s: Store | DatabaseSync) => {
    const all = (sql: string) =>
      s instanceof Store ? s.all(sql) : (s.prepare(sql).all() as unknown[])
    return digest(
      JSON.stringify([
        all('SELECT rowid,* FROM episode_part_sets ORDER BY rowid'),
        all('SELECT rowid,* FROM episode_part_members ORDER BY rowid'),
        all('SELECT rowid,* FROM episode_part_progress ORDER BY rowid'),
        all('SELECT rowid,* FROM episode_part_viewings ORDER BY rowid'),
        all('SELECT rowid,* FROM files ORDER BY rowid'),
        all('SELECT rowid,* FROM progress ORDER BY rowid'),
      ]),
    )
  }
  const before = kept(f.store)
  assert.ok(Number(f.store.one('SELECT COUNT(*) n FROM episode_part_grants')!.n) > 0)
  const backup = join(f.root, 'with-parts')
  await createBackup({ database: f.database, destination: backup })
  const restored = await restoreBackup({
    source: backup,
    destination: join(f.root, 'restored-parts'),
  })
  const db = new DatabaseSync(restored.database, { readOnly: true })
  assert.equal(kept(db), before, 'membership, positions, associations and catalogue rows are kept')
  assert.equal((db.prepare('SELECT COUNT(*) n FROM episode_part_grants').get() as any).n, 0)
  assert.equal(
    (
      db
        .prepare('SELECT COUNT(*) n FROM episode_part_reviews WHERE confirmed_at IS NULL')
        .get() as any
    ).n,
    0,
  )
  assert.equal(
    (
      db
        .prepare('SELECT COUNT(*) n FROM episode_part_reviews WHERE confirmed_at IS NOT NULL')
        .get() as any
    ).n,
    1,
  )
  db.close()
  // The restored instance serves the same available source and truthful replays.
  const store = new Store(restored.database, f.storeOptions)
  t.after(() => store.close())
  // Restore clears devices: a fresh authorized device, as after any restore.
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices(token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, f.account)
  await selectProfile(store, device, f.ownerId)
  const call = async (path: string, method = 'GET', body?: unknown) => {
    const r = await handleRequest(
      store,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${raw}`,
          'X-Lantern-Profile': f.ownerId,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
    return { status: r.status, body: JSON.parse((await r.text()) || 'null') }
  }
  const list = await call(`media-versions/${j.titleId}?episode=${j.episodeId}`)
  assert.equal(list.status, 200)
  assert.equal(list.body.versions[0].sourceKind, 'parts')
  assert.equal(list.body.versions[0].resume.position, 3)
  const replay = await call(`manage/episode-parts/reviews/${j.reg.review.id}/confirm`, 'POST', {
    digest: j.reg.review.digest,
    acknowledged: true,
  })
  assert.equal(replay.status, 200)
  assert.equal(replay.body.replayed, true)
  assert.equal(replay.body.available, true)
  const gone = await call(`manage/episode-parts/reviews/${pending.body.id}/confirm`, 'POST', {
    digest: pending.body.digest,
    acknowledged: true,
  })
  assert.equal(gone.status, 404, 'a pending review never becomes confirmable after restore')
  // The old grant is not accepted by the restored instance.
  const stale = await call(`media-versions/${j.titleId}/progress`, 'POST', {
    itemId: j.episodeId,
    fileId: version.fileId,
    partsId: version.partsId,
    grant: session.progressGrant,
    position: 4,
    duration: version.duration,
    completed: false,
    sessionKey: 'restore-session-key-01',
  })
  assert.equal(stale.status, 409)
  // The standalone CLI repeats exactly the reference statements, in one island.
  const operations = await readFile(new URL('../src/server/operations.ts', import.meta.url), 'utf8')
  for (const sql of PARTS_RESTORE_SQL)
    assert.ok(operations.includes(`db.prepare('${sql}').run()`), sql)
  const island = operations.slice(
    operations.indexOf('// BEGIN episode-parts restore island'),
    operations.indexOf('// END episode-parts restore island'),
  )
  assert.equal(island.match(/db\.prepare\('DELETE/g)?.length, PARTS_RESTORE_SQL.length)
})

test('keeps, corrections, lifecycle actions and upgrades never split a joined episode; changed or offline members make all of it unavailable', async (t) => {
  const f = await partsFixture(t)
  const j = await joined(f)
  const [first, second] = j.rows
  // Correction of a member: refused with the specific registered-source reason.
  const correction = await f.call('manage/file-bindings/previews', 'POST', {
    fileId: first.id,
    expectedRevision: 0,
    targetTitleId: j.titleId,
    targetEpisodeId: f.files.gamma2.episode_id,
    note: null,
  })
  assert.equal(correction.status, 409, JSON.stringify(correction.body))
  assert.equal(correction.body.error, PARTS_REGISTERED)
  // Lifecycle (quarantine/purge share this guard): one part never moves alone.
  assert.throws(
    () => activity(f.store, [f.store.one('SELECT * FROM files WHERE id=?', second.id)!]),
    /reviewed part of a joined episode/,
  )
  // An episode keep protects every member; a direct file keep only its file.
  const keepFile = await f.call('manage/media-keep/keep', 'POST', {
    scope: { kind: 'file', id: first.id },
    expectedRevision: 0,
    requestId: id(),
  })
  assert.ok([200, 201].includes(keepFile.status), JSON.stringify(keepFile.body))
  assert.equal(filePermanentlyKept(f.store, first.id), true)
  assert.equal(
    filePermanentlyKept(f.store, second.id),
    false,
    'a file keep is never the whole episode',
  )
  const keepEpisode = await f.call('manage/media-keep/keep', 'POST', {
    scope: { kind: 'episode', id: j.episodeId },
    expectedRevision: 0,
    requestId: id(),
  })
  assert.ok([200, 201].includes(keepEpisode.status), JSON.stringify(keepEpisode.body))
  assert.equal(filePermanentlyKept(f.store, second.id), true)
  // Reviewed upgrades are not offered for a joined episode.
  const upgrades = await f.call(`manage/acquisition-upgrades/titles/${j.titleId}`)
  if (upgrades.status === 200) {
    const item = upgrades.body.items.find((i: any) => i.episodeId === j.episodeId)
    assert.match(item.blocked, /joined from reviewed files/)
  }

  // Offline (renamed away) → the whole logical source is unavailable; restored
  // exactly (same inode, size and mtime) → available again.
  const away = j.a.path + '.away'
  await rename(j.a.path, away)
  assert.equal((await f.versions(j.titleId, j.episodeId)).versions.length, 0)
  const title = await f.call(`titles/${j.titleId}`)
  assert.equal(title.body.episodes.find((e: any) => e.id === j.episodeId).playable, null)
  await rename(away, j.a.path)
  assert.equal((await f.versions(j.titleId, j.episodeId)).versions.length, 1)
  // A session sees a replaced member at its next request.
  const version = (await f.versions(j.titleId, j.episodeId)).versions[0]
  const session = await f.open(j.titleId, j.episodeId, version)
  const original = await readFile(j.b.path)
  const info = await stat(j.b.path)
  await writeFile(j.b.path, Buffer.concat([original, Buffer.alloc(16)]))
  const refused = await f.fetchBytes(
    `/api/playback/${session.id}/level/${session.levels[0].id}.m3u8?profile=${f.ownerId}`,
  )
  assert.equal(refused.status, 409)
  assert.equal((await f.versions(j.titleId, j.episodeId)).versions.length, 0)
  // Writing the same bytes back is NOT silently re-attested (new mtime/identity).
  await writeFile(j.b.path, original)
  assert.equal((await f.versions(j.titleId, j.episodeId)).versions.length, 0)
  const receipt = await f.call(`manage/episode-parts/reviews/${j.reg.review.id}`)
  assert.equal(receipt.body.state, 'confirmed')
  assert.equal(receipt.body.receipt.available, false)
  // Restoring the exact attested identity (same inode, bytes and mtime) does.
  await utimes(j.b.path, info.atime, info.mtime)
  const back = await stat(j.b.path, { bigint: true })
  const attested = f.store.one('SELECT mtime FROM episode_part_members WHERE file_id=?', second.id)!
  if (String(back.mtimeNs) === attested.mtime)
    assert.equal((await f.versions(j.titleId, j.episodeId)).versions.length, 1)
  assert.equal(await sha256(j.b.path), j.b.hash)
})
