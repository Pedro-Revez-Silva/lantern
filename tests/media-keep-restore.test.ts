import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { id, digest, Store } from '../src/server/store.ts'
import { attachAccount, selectProfile } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import {
  MEDIA_KEEP_RESTORE_SQL,
  keepMedia,
  confirmKeepRelease,
  previewKeepRelease,
} from '../src/server/media-keep.ts'
import { bindingFixture, snapshot, sha256 } from './helpers/file-bindings.ts'

test('production backup/restore keeps protections and receipts but invalidates pending removals without touching library bytes', async (t) => {
  const f = await bindingFixture(t, { persistent: true })
  const legacyBackup = join(f.root, 'before-keep')
  await createBackup({ database: f.database, destination: legacyBackup })
  const legacy = await restoreBackup({
    source: legacyBackup,
    destination: join(f.root, 'restored-legacy'),
  })
  const legacyDb = new DatabaseSync(legacy.database, { readOnly: true })
  try {
    assert.equal(
      legacyDb.prepare("SELECT 1 FROM sqlite_master WHERE name='media_keep_current'").get(),
      undefined,
    )
  } finally {
    legacyDb.close()
  }

  const scope = { kind: 'file' as const, id: f.files.alpha.id }
  keepMedia(f.store, f.owner, { scope, expectedRevision: 0, requestId: id() })
  const confirmed = previewKeepRelease(f.store, f.owner, { scope, expectedRevision: 1 })
  confirmKeepRelease(f.store, f.owner, confirmed.id, {
    digest: confirmed.digest,
    acknowledge: true,
  })
  keepMedia(f.store, f.owner, { scope, expectedRevision: 2, requestId: id() })
  const pending = previewKeepRelease(f.store, f.owner, { scope, expectedRevision: 3 })
  const protectedRows = snapshot(f.store)
  const keepRows = digest(
    JSON.stringify(f.store.all('SELECT * FROM media_keep_current ORDER BY scope,scope_id')),
  )
  const audit = digest(
    JSON.stringify(f.store.all('SELECT * FROM media_keep_changes ORDER BY rowid')),
  )
  const bytes = await sha256(f.paths.alpha)
  const backup = join(f.root, 'with-keep')
  await createBackup({ database: f.database, destination: backup })
  const restored = await restoreBackup({
    source: backup,
    destination: join(f.root, 'restored-keep'),
  })
  const store = new Store(restored.database, f.storeOptions)
  t.after(() => store.close())
  assert.equal(
    digest(JSON.stringify(store.all('SELECT * FROM media_keep_current ORDER BY scope,scope_id'))),
    keepRows,
  )
  assert.equal(
    digest(JSON.stringify(store.all('SELECT * FROM media_keep_changes ORDER BY rowid'))),
    audit,
  )
  assert.equal(store.one('SELECT id FROM media_keep_previews WHERE id=?', pending.id), undefined)
  assert.equal(
    store.one(
      'SELECT id FROM media_keep_previews WHERE id=? AND confirmed_at IS NOT NULL',
      confirmed.id,
    )!.id,
    confirmed.id,
  )
  assert.deepEqual(snapshot(store), protectedRows)
  assert.equal(await sha256(f.paths.alpha), bytes)

  // Restore clears devices. A fresh authorized session can recover an old,
  // confirmed receipt, which must describe the newer protection as still on.
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices(token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, f.account)
  await selectProfile(store, device, f.ownerId)
  const retry = (review: { id: string; digest: string }) =>
    handleRequest(
      store,
      new Request(
        `http://lantern.local/api/manage/media-keep/release-previews/${review.id}/confirm`,
        {
          method: 'POST',
          headers: {
            Cookie: `lantern_device=${raw}`,
            Origin: 'http://lantern.local',
            'X-Lantern-Request': '1',
            'X-Lantern-Profile': f.ownerId,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ digest: review.digest, acknowledge: true }),
        },
      ),
    )
  const response = await retry(confirmed)
  assert.equal(response.status, 200)
  const receipt = await response.json()
  assert.equal(receipt.replayed, true)
  assert.equal(receipt.superseded, true)
  assert.equal(receipt.status.kept, true)
  assert.equal(receipt.status.revision, 3)
  assert.equal((await retry(pending)).status, 404)
  assert.equal(
    f.store.one('SELECT id FROM media_keep_previews WHERE id=?', pending.id)!.id,
    pending.id,
    'source database is unchanged',
  )
  const operations = await readFile(new URL('../src/server/operations.ts', import.meta.url), 'utf8')
  assert.equal(
    operations.includes(`db.prepare('${MEDIA_KEEP_RESTORE_SQL}').run()`),
    true,
    'standalone restore SQL follows the reference rule',
  )
})
