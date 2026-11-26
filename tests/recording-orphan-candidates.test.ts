/**
 * Bounded recording-orphan candidate browsing (docs/recording-orphan-candidates.md)
 * through the production handler, on-disk SQLite and a generated archive. No
 * native helper, FFmpeg or decoding. Complete-walk assertions below are facts
 * about this static fixture directory, never claims the API makes.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rename, mkdir, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import { id } from '../src/server/store.ts'
import { RecordingArchiveLock } from '../src/server/recording-archive-lock.ts'
import {
  recordingOrphanCandidateHandles,
  recordingOrphanCandidatesSettled,
  setRecordingOrphanCandidateTestHooks,
} from '../src/server/recording-orphan-candidates.ts'
import { RECORDING_ORPHAN_CANDIDATE_LIMITS as LIMITS } from '../src/lib/recording-orphan-candidates.ts'
import {
  candidateFixture,
  CANDIDATES,
  type CandidateFixture,
} from './helpers/recording-orphan-candidates.ts'

const hashesOf = (pages: any[]) => pages.flatMap((p) => p.items.map((i: any) => i.hash))
const settled = async (f: CandidateFixture) => {
  await recordingOrphanCandidatesSettled(f.store)
  return recordingOrphanCandidateHandles(f.store)
}
const SECRET_KEYS = ['path', 'root', 'device', 'inode', 'dev', 'ino', 'archive', 'owner', 'claim']

test('off and schema-free: an unrestricted administrator browses; nothing is created, enabled or changed', async (t) => {
  const f = await candidateFixture(t)
  const orphans = await f.plant(3)
  const schema = f.schema(),
    settings = f.settings(),
    tree = await f.tree(),
    native = f.native()
  const status = await f.get('manage/recording-orphans/status')
  assert.equal(status.status, 200)
  assert.equal(status.body.policy.state, 'off')
  const r = await f.browse()
  assert.equal(r.status, 200, r.text)
  const p = r.body
  assert.equal(p.browseOnly, true)
  assert.equal(p.cursor, null)
  assert.equal(p.page, 1)
  assert.equal(p.replayed, false)
  assert.equal(p.next, null, 'a small static directory ends on the first page')
  assert.deepEqual(new Set(hashesOf([p])), new Set(orphans), JSON.stringify(p))
  for (const item of p.items) {
    assert.deepEqual(Object.keys(item).sort(), ['bytes', 'hash'])
    assert.ok(item.bytes > 0)
  }
  // Every generated recording asset (payload, init, key, shared) protects itself.
  assert.equal(p.counts.referenced, Object.keys(f.hashes).length, JSON.stringify(p.counts))
  for (const key of SECRET_KEYS) assert.equal(r.text.includes(`"${key}"`), false, key)
  assert.equal(r.text.includes(f.recordingsRoot), false)
  // Read-only: no schema/index, setting, policy, history, progress or byte changed.
  assert.deepEqual(f.schema(), schema)
  assert.deepEqual(f.settings(), settings)
  assert.deepEqual(await f.tree(), tree)
  assert.deepEqual(f.native(), native)
  assert.equal((await f.get('manage/recording-orphans/status')).body.policy.state, 'off')
  assert.deepEqual(await settled(f), { browses: 1, open: 0, closing: 0 }, 'EOF closes handles')
})

test('authority before input: limited, viewer and other-household profiles learn nothing', async (t) => {
  const f = await candidateFixture(t)
  await f.plant(1)
  const owner = await f.browse()
  assert.equal(owner.status, 200)
  const refused = new Set<string>()
  for (const profile of [f.child.id, f.viewer, f.otherManager])
    for (const path of [
      CANDIDATES,
      `${CANDIDATES}?bogus=1`,
      `${CANDIDATES}?cursor=${'A'.repeat(43)}`,
      `${CANDIDATES}?cursor=x&cursor=y`,
    ]) {
      const r = await f.get(path, profile)
      assert.equal(r.status, 403, `${profile} ${path}`)
      refused.add(r.text)
    }
  assert.equal(refused.size, 1, 'one uniform refusal')
  assert.equal(recordingOrphanCandidateHandles(f.store).browses, 1, 'refusals open nothing')
})

test('strict query: only one opaque cursor; every other endpoint keeps its no-query contract', async (t) => {
  const f = await candidateFixture(t)
  await f.junk(LIMITS.pageNames + 10)
  for (const path of [
    `${CANDIDATES}?x=1`,
    `${CANDIDATES}?cursor=short`,
    `${CANDIDATES}?cursor=${'A'.repeat(43)}&x=1`,
    `${CANDIDATES}?cursor=${'A'.repeat(43)}&cursor=${'B'.repeat(43)}`,
    `${CANDIDATES}?cursor=`,
    `${CANDIDATES}?path=/etc`,
    `${CANDIDATES}?limit=1000`,
  ])
    assert.equal((await f.get(path)).status, 400, path)
  for (const path of ['status', 'operations'])
    assert.equal(
      (await f.get(`manage/recording-orphans/${path}?cursor=${'A'.repeat(43)}`)).status,
      400,
    )
  assert.equal((await f.get(CANDIDATES, f.owner.id, 'POST')).status, 404)
  assert.equal((await f.get(`${CANDIDATES}/more`)).status, 404)
  const unknown = await f.browse('A'.repeat(43))
  assert.equal(unknown.status, 410)
  assert.equal(recordingOrphanCandidateHandles(f.store).browses, 0)
})

test('bounded pages across many invalid and referenced names; continuation never rescans', async (t) => {
  const f = await candidateFixture(t)
  const orphans = await f.plant(40)
  await f.junk(600)
  const [hardlinked] = await f.plant(1, 'hardlinked')
  await f.hardlink(hardlinked, 'hardlink-alias.tmp')
  await f.symlink(join(f.assets, orphans[0] + '.bin'), 'f'.repeat(64) + '.bin')
  await f.directory('e'.repeat(64) + '.bin')
  await f.sparse('d'.repeat(64) + '.bin', LIMITS.assetBytes + 1)
  const total = await f.entries()
  const pages = await f.all()
  let examined = 0
  pages.forEach((p, n) => {
    assert.equal(p.page, n + 1)
    assert.ok(p.counts.examined <= LIMITS.pageNames, JSON.stringify(p.counts))
    assert.ok(p.items.length <= LIMITS.pageItems)
    assert.equal(p.cursor, n ? pages[n - 1].next : null)
    examined += p.counts.examined
  })
  assert.ok(pages.length >= Math.ceil(total / LIMITS.pageNames), 'mixed entries consume the budget')
  // Fixture fact: one walk of this static directory saw each name exactly once.
  assert.equal(examined, total, 'no prefix is examined twice')
  const listed = hashesOf(pages)
  assert.equal(new Set(listed).size, listed.length, 'no name is listed twice')
  assert.deepEqual(new Set(listed), new Set(orphans))
  const unresolved = pages.reduce((n, p) => n + p.counts.unresolved, 0)
  assert.ok(unresolved >= 4, 'hardlink, symlink, directory and oversized are unresolved')
  assert.equal((await settled(f)).open, 0)
})

test('a lost reply replays the same page; older, foreign and expired continuations are refused', async (t) => {
  const f = await candidateFixture(t)
  await f.plant(30)
  await f.junk(LIMITS.pageNames * 3)
  const p1 = (await f.browse()).body
  assert.ok(p1.next)
  const p2 = await f.browse(p1.next)
  assert.equal(p2.status, 200)
  assert.equal(p2.body.page, 2)
  // The reply to p1.next was "lost": the same continuation returns the same page.
  const again = await f.browse(p1.next)
  assert.equal(again.status, 200)
  assert.equal(again.body.replayed, true)
  assert.deepEqual(
    { ...again.body, replayed: false, expiresAt: 0 },
    { ...p2.body, expiresAt: 0 },
    'never advanced',
  )
  const p3 = await f.browse(p2.body.next)
  assert.equal(p3.status, 200)
  assert.equal(p3.body.page, 3)
  const older = await f.browse(p1.next)
  assert.equal(older.status, 410, 'an older continuation is refused, never reinterpreted')
  // Another unrestricted administrator learns nothing about this browse.
  const second = await f.admin()
  const foreign = await f.browse(p3.body.next, second)
  const unknown = await f.browse('Z'.repeat(43), second)
  assert.equal(foreign.status, 410)
  assert.equal(foreign.text, unknown.text)
  assert.equal((await f.browse(p3.body.next)).status, 200, 'the owner continues unaffected')
  // Expiry: an abandoned browse closes; using it is refused.
  const p = (await f.browse()).body
  f.clock.offset += LIMITS.idleMs + 1000
  assert.equal((await f.browse(p.next)).status, 410)
  assert.equal((await settled(f)).open, 0)
})

test('handle caps: a new browse closes the same profile’s oldest; the Store refuses beyond its cap', async (t) => {
  const f = await candidateFixture(t)
  await f.junk(LIMITS.pageNames * 2)
  const first = (await f.browse()).body
  const second = (await f.browse()).body
  const third = (await f.browse()).body
  assert.equal((await f.browse(first.next)).status, 410, 'oldest closed')
  assert.equal((await f.browse(second.next)).status, 200)
  assert.equal((await f.browse(third.next)).status, 200)
  assert.equal((await settled(f)).open, LIMITS.perProfile)
  const others: string[] = []
  while (recordingOrphanCandidateHandles(f.store).browses < LIMITS.perStore) {
    const profile = await f.admin(`Admin ${others.length}`)
    others.push(profile)
    for (let n = 0; n < LIMITS.perProfile; n++)
      assert.equal((await f.browse(null, profile)).status, 200)
  }
  const extra = await f.admin('Extra')
  const refused = await f.browse(null, extra)
  assert.equal(refused.status, 429, refused.text)
  assert.equal(recordingOrphanCandidateHandles(f.store).browses, LIMITS.perStore)
})

test('archive identity: a replaced directory or reconfigured root invalidates; maintenance excludes a page', async (t) => {
  const f = await candidateFixture(t)
  await f.plant(2)
  await f.junk(LIMITS.pageNames * 2)
  // Replaced assets directory.
  let p = (await f.browse()).body
  await rename(f.assets, f.assets + '-held')
  await mkdir(f.assets)
  const swapped = await f.browse(p.next)
  assert.equal(swapped.status, 410, swapped.text)
  await rmdir(f.assets)
  await rename(f.assets + '-held', f.assets)
  assert.equal((await settled(f)).open, 0)
  // Reconfigured root.
  p = (await f.browse()).body
  const root = f.store.options.recordingsRoot
  f.store.options.recordingsRoot = join(f.root, 'elsewhere')
  const moved = await f.browse(p.next)
  f.store.options.recordingsRoot = root
  assert.notEqual(moved.status, 200)
  assert.equal((await f.browse(p.next)).status, 410, 'never resumed after a change')
  // No lock is held between pages: an exclusive maintainer can start, and a
  // page during maintenance is refused without advancing the browse.
  p = (await f.browse()).body
  const identity = f.store.one("SELECT value FROM settings WHERE key='recording_storage_id'")!.value
  const lock = new RecordingArchiveLock(f.recordingsRoot, identity, 'removal')
  let busy
  try {
    busy = await f.browse(p.next)
  } finally {
    lock.close()
  }
  assert.equal(busy.status, 409, busy.text)
  const resumed = await f.browse(p.next)
  assert.equal(resumed.status, 200)
  assert.equal(resumed.body.page, 2)
  assert.equal(resumed.body.replayed, false)
})

test('authority after real read waits; a reference published mid-page protects earlier names', async (t) => {
  const f = await candidateFixture(t)
  const orphans = await f.plant(5)
  await f.junk(40)
  // Demotion while the page is reading: refused, and the browse is gone.
  let demote = true
  setRecordingOrphanCandidateTestHooks(f.store, {
    point: (name) => {
      if (name === 'read' && demote) {
        demote = false
        f.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', f.owner.accountId)
      }
    },
  })
  const refused = await f.browse()
  assert.equal(refused.status, 403)
  f.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', f.owner.accountId)
  assert.deepEqual(await settled(f), { browses: 0, open: 0, closing: 0 })
  // A recording starts referencing an orphan after it was examined: the final
  // snapshot protects it.
  setRecordingOrphanCandidateTestHooks(f.store, {
    point: (name) => {
      if (name !== 'examined') return
      setRecordingOrphanCandidateTestHooks(f.store, {})
      for (const hash of orphans)
        f.store.run(
          'INSERT INTO dvr_fragments VALUES(?,?,?,?,?,4,0,0,NULL,NULL,NULL,0)',
          id(),
          f.tracks.K,
          'late',
          'late-' + hash,
          hash,
        )
    },
  })
  const page = await f.browse()
  assert.equal(page.status, 200, page.text)
  assert.deepEqual(page.body.items, [], JSON.stringify(page.body))
  assert.ok(page.body.counts.referenced >= orphans.length + Object.keys(f.hashes).length)
})

test('Store closure closes every browse handle', async (t) => {
  const f = await candidateFixture(t)
  await f.junk(LIMITS.pageNames * 2)
  assert.equal(await f.descriptors(), 0)
  const p = (await f.browse()).body
  assert.ok(p.next)
  assert.ok((await f.descriptors()) > 0, 'a continuing browse holds its directory')
  f.store.close()
  await recordingOrphanCandidatesSettled(f.store)
  assert.deepEqual(recordingOrphanCandidateHandles(f.store), { browses: 0, open: 0, closing: 0 })
  assert.equal(await f.descriptors(), 0, 'no directory descriptor survives closure')
})

test('large pending-work and removal histories stay index-bound; missing indexes refuse without scanning or creating', async (t) => {
  const f = await candidateFixture(t)
  const orphans = await f.plant(4)
  const { ensureRecordingOrphanWorkflowSchema } =
    await import('../src/server/recording-orphan-workflow.ts')
  const { ensureRecordingPurgeSchema } = await import('../src/server/recording-purge.ts')
  // Fixture setup (never done by browsing): both features' tables, then large
  // histories for unrelated hashes.
  await f.enable()
  ensureRecordingOrphanWorkflowSchema(f.store)
  ensureRecordingPurgeSchema(f.store)
  const other = (n: number) => (n + 1).toString(16).padStart(64, 'c')
  f.store.transaction(() => {
    for (let op = 0; op < 2500; op++) {
      const operation = id()
      f.store.run(
        "INSERT INTO recording_orphan_operations VALUES (?,'stage',0,?,NULL,?,?,'',0)",
        operation,
        id(),
        f.owner.id,
        f.owner.accountId,
      )
      f.store.run("INSERT INTO recording_orphan_progress VALUES (?,'complete',1,0)", operation)
      for (let n = 0; n < 8; n++) {
        const hash = other(op * 8 + n)
        f.store.run(
          "INSERT INTO recording_orphan_operation_items VALUES (?,?,?,'o','i','{}',1)",
          operation,
          n,
          hash,
        )
        f.store.run(
          "INSERT INTO recording_orphan_outcomes VALUES (?,?,'returned','published',0)",
          operation,
          hash,
        )
      }
      const removal = id()
      f.store.run(
        "INSERT INTO recording_purge_operations VALUES (?,'purge',?,NULL,?,?,'',0)",
        removal,
        id(),
        f.owner.id,
        f.owner.accountId,
      )
      for (let n = 0; n < 8; n++)
        f.store.run(
          "INSERT INTO recording_purge_assets(operation_id,ordinal,hash,outcome,updated_at) VALUES (?,?,?,'removed',0)",
          removal,
          n,
          other(op * 8 + n),
        )
    }
  })
  const plan = (sql: string) =>
    f.store
      .all(`EXPLAIN QUERY PLAN ${sql}`, orphans[0])
      .map((r) => String(r.detail))
      .join(' | ')
  // Verbatim from orphanPending (recording-orphan-workflow.ts): hash lookup by index.
  const pending = plan(`SELECT 1 FROM recording_orphan_operation_items i
     JOIN recording_orphan_progress p ON p.operation_id=i.operation_id
     JOIN recording_orphan_outcomes o ON o.operation_id=i.operation_id AND o.hash=i.hash
     WHERE i.hash=? AND i.operation_id IS NOT NULL
       AND (p.state IN ('running','interrupted') OR p.verified=0 OR o.outcome IN ('pending','unknown')
            OR o.location IN ('private','both','unknown'))
     LIMIT 1`)
  assert.match(
    pending,
    /SEARCH i USING (COVERING )?INDEX recording_orphan_items_hash \(hash=\?\)/,
    pending,
  )
  assert.doesNotMatch(pending, /SCAN/, pending)
  // Removal history without the orphan-created hash index: the fence refuses
  // ("could not be checked"); browsing creates no index and lists nothing.
  const schema = f.schema()
  let pages = await f.all()
  assert.deepEqual(hashesOf(pages), [])
  assert.ok(pages[0].counts.unresolved >= orphans.length, JSON.stringify(pages[0].counts))
  assert.deepEqual(f.schema(), schema, 'no index or table created by browsing')
  // Once a staging action has created it (simulated with the same DDL), the
  // lookup is an index search and the unrelated history does not protect.
  f.store.db.exec(
    'CREATE INDEX IF NOT EXISTS recording_orphan_purge_asset_hash ON recording_purge_assets(hash,operation_id)',
  )
  const removal = plan(
    'SELECT 1 FROM recording_purge_assets INDEXED BY recording_orphan_purge_asset_hash WHERE hash=? LIMIT 1',
  )
  assert.match(
    removal,
    /SEARCH recording_purge_assets USING COVERING INDEX recording_orphan_purge_asset_hash \(hash=\?\)/,
    removal,
  )
  pages = await f.all()
  assert.deepEqual(new Set(hashesOf(pages)), new Set(orphans))
  // Removal evidence for an exact hash protects it.
  const evidence = id()
  f.store.run(
    "INSERT INTO recording_purge_operations VALUES (?,'purge',?,NULL,?,?,'',0)",
    evidence,
    id(),
    f.owner.id,
    f.owner.accountId,
  )
  f.store.run(
    "INSERT INTO recording_purge_assets(operation_id,ordinal,hash,outcome,updated_at) VALUES (?,0,?,'retained',0)",
    evidence,
    orphans[0],
  )
  pages = await f.all()
  assert.equal(hashesOf(pages).includes(orphans[0]), false, 'removal evidence protects')
  // Without the pending-work hash index the page refuses rather than scan.
  f.store.db.exec('DROP INDEX recording_orphan_items_hash')
  const dropped = f.schema()
  pages = await f.all()
  assert.deepEqual(hashesOf(pages), [])
  assert.deepEqual(f.schema(), dropped, 'browsing never recreates it')
})
