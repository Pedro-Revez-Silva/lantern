/** Integration prerequisites for the pending reviewed library-quarantine consumer. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, link, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { bindingFixture, sha256, snapshot } from './helpers/file-bindings.ts'
import { Store, HttpError, id, fail } from '../src/server/store.ts'
import {
  parseLibraryDescriptors,
  configuredQuarantinePaths,
  librarySourcesStatus,
} from '../src/server/library-sources.ts'
import { mediaRoots, mediaPath } from '../src/server/media-paths.ts'
import {
  ensureQuarantineSchema,
  restoreQuarantineState,
  QUARANTINE_RESTORE_SQL,
} from '../src/server/media-quarantine-state.ts'
import { quarantineConfiguration } from '../src/server/quarantine-config.ts'
import { scanLibrary } from '../src/server/library.ts'
import { lifecycleFileUnavailable } from '../src/server/media-availability.ts'
import {
  acquireMediaClaim,
  mediaClaimConflict,
  type MediaClaimReference,
} from '../src/server/media-claims.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
const code = (n: number) => (e: unknown) => e instanceof HttpError && e.status === n

test('operator staging paths never grant media access, including invalid and offline descriptors', async (t) => {
  const f = await bindingFixture(t),
    q = join(f.root, 'private-recovery')
  await mkdir(q, { mode: 0o700 })
  const libraries = f.store.options.libraries as Exclude<
    Store['options']['libraries'],
    string | undefined
  >
  libraries[0].quarantine = q
  assert.equal(parseLibraryDescriptors(libraries).error, null)
  assert.deepEqual(configuredQuarantinePaths(f.store), [q])
  assert.ok(mediaRoots(f.store).includes(q))
  const secret = join(q, 'private.bin')
  await writeFile(secret, 'private fixture bytes')
  // Even a legacy source spanning the staging directory grants no access.
  f.store.options.mediaRoot = f.root
  assert.throws(() => mediaPath(f.store, secret), code(403))
  delete f.store.options.mediaRoot
  const before = JSON.stringify(librarySourcesStatus(f.store))
  assert.equal(before.includes(q), false)
  libraries[0].kind = 'invalid' as never
  assert.ok(parseLibraryDescriptors(libraries).error)
  assert.ok(mediaRoots(f.store).includes(q), 'invalid descriptors still reserve staging')
  libraries[0].quarantine = join(f.root, 'offline-private-recovery')
  assert.ok(mediaRoots(f.store).includes(libraries[0].quarantine!))
})

test('quarantine configuration requires an explicit private separate source-bound root', async (t) => {
  const f = await bindingFixture(t),
    q = join(f.root, 'private-recovery')
  await assert.rejects(quarantineConfiguration(f.store, 'films'), code(409))
  await mkdir(q, { mode: 0o700 })
  const libraries = f.store.options.libraries as Exclude<
    Store['options']['libraries'],
    string | undefined
  >
  libraries[0].quarantine = q
  const config = await quarantineConfiguration(f.store, 'films')
  assert.equal(config.sourceRoot, f.films)
  assert.equal(config.root, q)
  assert.equal(config.source.device, config.destination.device)
  libraries[1].quarantine = q
  await assert.rejects(quarantineConfiguration(f.store, 'films'), code(503))
  delete libraries[1].quarantine
  await chmod(q, 0o755)
  await assert.rejects(quarantineConfiguration(f.store, 'films'), code(503))
  await chmod(q, 0o700)
  const alias = join(f.root, 'linked-recovery')
  await symlink(q, alias)
  libraries[0].quarantine = alias
  await assert.rejects(quarantineConfiguration(f.store, 'films'), code(503))
  libraries[0].quarantine = join(f.films, 'nested-recovery')
  await mkdir(libraries[0].quarantine!, { mode: 0o700 })
  await assert.rejects(quarantineConfiguration(f.store, 'films'), code(503))
})

test('retained availability blocks raw aliases and rescans without losing probes, bindings or history', async (t) => {
  const f = await bindingFixture(t)
  ensureQuarantineSchema(f.store)
  const file = f.files.alpha,
    bytes = await sha256(f.paths.alpha)
  const probes = f.store.all('SELECT * FROM library_probes WHERE path=?', f.paths.alpha)
  const protectedBefore = snapshot(f.store, [
    'progress',
    'viewing_sessions',
    'episodes',
    'file_episode_sources',
    'media_version_labels',
    'media_version_progress',
  ])
  // Stand-in for a future consumer's committed projection; no move is enabled.
  f.store.run(
    'INSERT INTO media_file_availability VALUES (?,?,?,?)',
    file.id,
    'unknown',
    id(),
    Date.now(),
  )
  f.store.run('UPDATE files SET present=0 WHERE id=?', file.id)
  const alias = join(f.films, 'Alias Alpha (2020).mp4')
  await link(f.paths.alpha, alias)
  assert.equal(lifecycleFileUnavailable(f.store, { fileId: file.id }), true)
  assert.throws(() => mediaPath(f.store, f.paths.alpha), code(404))
  assert.throws(() => mediaPath(f.store, alias), code(404))
  await scanLibrary(f.store)
  assert.equal(f.store.one('SELECT present FROM files WHERE id=?', file.id)!.present, 0)
  assert.equal(f.store.one('SELECT id FROM files WHERE path=?', alias), undefined)
  assert.deepEqual(f.store.all('SELECT * FROM library_probes WHERE path=?', f.paths.alpha), probes)
  const after = snapshot(f.store, [
    'progress',
    'viewing_sessions',
    'episodes',
    'file_episode_sources',
    'media_version_labels',
    'media_version_progress',
  ])
  delete after.files
  delete protectedBefore.files
  assert.deepEqual(after, protectedBefore)
  assert.equal(await sha256(f.paths.alpha), bytes)
})

test('restore invalidates pending lifecycle state without moving files or erasing immutable receipts', async (t) => {
  const f = await bindingFixture(t)
  ensureQuarantineSchema(f.store)
  const file = f.files.alpha,
    bytes = await sha256(f.paths.alpha),
    op = id(),
    preview = id()
  f.store.run(
    'INSERT INTO media_quarantine_previews VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    preview,
    f.owner().id,
    f.owner().accountId,
    'quarantine',
    '{}',
    'a'.repeat(64),
    '',
    Date.now(),
    Date.now() + 10000,
    null,
    null,
  )
  f.store.run(
    'INSERT INTO media_quarantine_operations(id,preview_id,profile_id,account_id,library_id,action,epoch,snapshot,state,message,claim_id,claim_owner,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    op,
    null,
    f.owner().id,
    f.owner().accountId,
    'films',
    'quarantine',
    1,
    '{}',
    'moving',
    '',
    null,
    null,
    Date.now(),
    Date.now(),
  )
  f.store.run(
    'INSERT INTO media_file_availability VALUES (?,?,?,?)',
    file.id,
    'pending',
    op,
    Date.now(),
  )
  f.store.run(
    'INSERT INTO media_quarantine_audit VALUES (?,?,?,?,?,?)',
    id(),
    op,
    f.owner().id,
    'claimed',
    '{}',
    Date.now(),
  )
  restoreQuarantineState(f.store.db)
  assert.equal(
    f.store.one('SELECT * FROM media_quarantine_previews WHERE id=?', preview),
    undefined,
  )
  assert.equal(
    f.store.one('SELECT state FROM media_quarantine_operations WHERE id=?', op)!.state,
    'interrupted',
  )
  assert.equal(
    f.store.one('SELECT state FROM media_file_availability WHERE file_id=?', file.id)!.state,
    'unknown',
  )
  assert.match(
    f.store.one("SELECT value FROM settings WHERE key='media_lifecycle_restored'")!.value,
    /^[a-f0-9]{32}$/,
  )
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_quarantine_audit')!.n, 1)
  assert.throws(
    () => f.store.run('UPDATE media_quarantine_audit SET kind=?', 'changed'),
    /immutable/,
  )
  assert.throws(
    () => f.store.run('UPDATE media_quarantine_operations SET snapshot=?', 'changed'),
    /immutable/,
  )
  assert.equal(await sha256(f.paths.alpha), bytes)
})

test('lifecycle claims bind their durable operation atomically, with rollback and synchronous guards', async (t) => {
  const f = await bindingFixture(t),
    target = { kind: 'file' as const, id: f.files.alpha.id, libraryId: 'films' }
  ensureQuarantineSchema(f.store)
  let ref: MediaClaimReference | undefined
  assert.throws(
    () =>
      acquireMediaClaim(f.store, 'lifecycle', [target], 30000, {
        beforeAcquire() {
          assert.equal(f.store.db.isTransaction, true)
        },
        acquired(reference) {
          ref = reference
          f.store.run(
            "INSERT INTO settings VALUES ('fixture-claim-ref',?)",
            JSON.stringify(reference),
          )
          fail(409, 'stale')
        },
      }),
    code(409),
  )
  assert.ok(ref)
  assert.equal(f.store.one('SELECT 1 FROM media_claims WHERE id=?', ref!.id), undefined)
  assert.equal(f.store.one("SELECT value FROM settings WHERE key='fixture-claim-ref'"), undefined)
  assert.equal(mediaClaimConflict(f.store, 'lifecycle', [target]), false)
  assert.throws(
    () =>
      acquireMediaClaim(f.store, 'lifecycle', [target], 30000, { beforeAcquire: async () => {} }),
    code(500),
  )
  const owner = acquireMediaClaim(f.store, 'lifecycle', [target], 30000, {
    acquired(reference) {
      assert.equal(f.store.db.isTransaction, true)
      f.store.run("INSERT INTO settings VALUES ('fixture-claim-ref',?)", JSON.stringify(reference))
    },
  })
  try {
    const value = JSON.parse(
      f.store.one("SELECT value FROM settings WHERE key='fixture-claim-ref'")!.value,
    )
    assert.ok(
      f.store.one('SELECT 1 FROM media_claims WHERE id=? AND owner=?', value.id, value.owner),
    )
  } finally {
    owner.release()
  }
})

test('the production backup restore invalidates lifecycle reviews without changing source bytes or receipts', async (t) => {
  const f = await bindingFixture(t, { persistent: true })
  ensureQuarantineSchema(f.store)
  const actor = f.owner(),
    op = id(),
    preview = id(),
    file = f.files.alpha,
    bytes = await sha256(f.paths.alpha)
  f.store.run(
    'INSERT INTO media_quarantine_previews VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    preview,
    actor.id,
    actor.accountId,
    'quarantine',
    '{}',
    'a'.repeat(64),
    '',
    Date.now(),
    Date.now() + 10000,
    null,
    null,
  )
  f.store.run(
    'INSERT INTO media_quarantine_operations(id,preview_id,profile_id,account_id,library_id,action,epoch,snapshot,state,message,claim_id,claim_owner,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    op,
    null,
    actor.id,
    actor.accountId,
    'films',
    'quarantine',
    1,
    '{}',
    'moving',
    '',
    null,
    null,
    Date.now(),
    Date.now(),
  )
  f.store.run(
    'INSERT INTO media_file_availability VALUES (?,?,?,?)',
    file.id,
    'pending',
    op,
    Date.now(),
  )
  f.store.run(
    'INSERT INTO media_quarantine_audit VALUES (?,?,?,?,?,?)',
    id(),
    op,
    actor.id,
    'claimed',
    '{}',
    Date.now(),
  )
  const destination = join(f.root, 'backup'),
    restored = join(f.root, 'restored')
  await createBackup({ database: f.database, destination })
  await restoreBackup({ source: destination, destination: restored })
  const db = new DatabaseSync(join(restored, 'lantern.sqlite'), { readOnly: true })
  try {
    assert.equal(
      db.prepare('SELECT state FROM media_quarantine_operations WHERE id=?').get(op)!.state,
      'interrupted',
    )
    assert.equal(
      db.prepare('SELECT id FROM media_quarantine_previews WHERE id=?').get(preview),
      undefined,
    )
    assert.equal(
      db.prepare('SELECT state FROM media_file_availability WHERE file_id=?').get(file.id)!.state,
      'unknown',
    )
    assert.equal(db.prepare('SELECT COUNT(*) n FROM media_quarantine_audit').get()!.n, 1)
    assert.match(
      String(
        db.prepare("SELECT value FROM settings WHERE key='media_lifecycle_restored'").get()!.value,
      ),
      /^[a-f0-9]{32}$/,
    )
  } finally {
    db.close()
  }
  assert.equal(
    f.store.one('SELECT state FROM media_quarantine_operations WHERE id=?', op)!.state,
    'moving',
  )
  assert.equal(await sha256(f.paths.alpha), bytes)
  const source = await readFile(new URL('../src/server/operations.ts', import.meta.url), 'utf8')
  for (const sql of QUARANTINE_RESTORE_SQL)
    assert.ok(source.includes(sql), 'standalone CLI must repeat the exact restore SQL')
})
