/**
 * Discovered candidates feed the UNCHANGED reviewed staging workflow
 * (docs/recording-orphan-candidates.md) with the real compiled native helper,
 * on-disk SQLite and generated archives. The second test decodes a genuinely
 * captured, FFmpeg-generated recording before, while and after a discovered
 * abandoned write is private. FFmpeg decoding in Node is not browser or
 * device playback acceptance.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { id } from '../src/server/store.ts'
import { handleRequest } from '../src/server/http.ts'
import { recordingStorage } from '../src/server/dvr-storage.ts'
import {
  confirmRecordingLifecyclePolicy,
  previewRecordingLifecyclePolicy,
  recordingLifecycleCutoverState,
} from '../src/server/recording-lifecycle.ts'
import {
  confirmRecordingOrphanPolicy,
  confirmRecordingOrphanRecovery,
  confirmRecordingOrphanStage,
  previewRecordingOrphanPolicy,
  previewRecordingOrphanRecovery,
  previewRecordingOrphanStage,
  recordingOrphanIdle,
  setRecordingOrphanTestHooks,
} from '../src/server/recording-orphan-workflow.ts'
import {
  recordingOrphanCandidates,
  recordingOrphanCandidatesSettled,
} from '../src/server/recording-orphan-candidates.ts'
import { capturedFixture, frameNumbers, trackBytes } from './helpers/dvr-edits.ts'
import { releaseHelper } from './helpers/library-quarantine.ts'
import { orphanWorkflowFixture } from './helpers/recording-orphan-workflow.ts'

after(releaseHelper)

/** Every listed hash of one complete browse of a static fixture directory. */
async function listed(browse: (cursor: string | null) => Promise<any>) {
  const out: string[] = []
  let page = await browse(null)
  for (;;) {
    out.push(...page.items.map((i: any) => i.hash))
    if (!page.next) return out
    page = await browse(page.next)
  }
}
/** A separate OS process publishes a recording reference into the same database. */
function referenceFromAnotherProcess(database: string, track: string, hash: string) {
  const script = `
    import { DatabaseSync } from 'node:sqlite'
    const [database, fragment, track, hash] = process.argv.slice(1)
    const db = new DatabaseSync(database)
    db.exec('PRAGMA busy_timeout = 5000')
    db.prepare("INSERT INTO dvr_fragments VALUES(?,?,'other-process',?,?,4,0,0,NULL,NULL,NULL,0)")
      .run(fragment, track, 'other-' + fragment, hash)
    db.close()
  `
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', script, database, id(), track, hash],
    { encoding: 'utf8', timeout: 30000 },
  )
  assert.equal(result.status, 0, result.stderr)
}

test('a discovered orphan goes through the unchanged staging review and returns identically', async (t) => {
  const f = await orphanWorkflowFixture(t)
  t.after(() => recordingOrphanCandidatesSettled(f.store))
  await f.prepare()
  const browse = async (cursor: string | null) => {
    const r = await f.orphan(
      cursor ? `candidates?cursor=${encodeURIComponent(cursor)}` : 'candidates',
    )
    assert.equal(r.status, 200, r.text)
    return r.body
  }
  const found = await listed(browse)
  assert.deepEqual(new Set(found), new Set(Object.values(f.orphans)))
  for (const hash of Object.values(f.hashes)) assert.equal(found.includes(hash), false)
  // Choose from the browse, never from the fixture's own list.
  const chosen = found.find((h) => h === f.orphans.one)!
  const bytes = await readFile(f.published(chosen)),
    inode = (await lstat(f.published(chosen), { bigint: true })).ino
  const native = f.native()
  const staged = await f.stage(chosen)
  assert.deepEqual(
    staged.review.items.map((i: any) => i.hash),
    [chosen],
  )
  assert.equal(staged.operation.state, 'complete')
  const during = await listed(browse)
  assert.equal(during.includes(chosen), false, 'a private file is no longer a published name')
  await f.recover(staged.operation.id)
  assert.deepEqual(await readFile(f.published(chosen)), bytes)
  assert.equal((await lstat(f.published(chosen), { bigint: true })).ino, inode)
  assert.deepEqual(f.native(), native, 'recordings, progress and history unchanged')
  // A reference published by another process protects the next browse and an
  // already prepared review of the same file.
  const review = await f.ok('stage-previews', { hashes: [f.orphans.three] }, 201)
  referenceFromAnotherProcess(f.database, f.tracks.K, f.orphans.three)
  referenceFromAnotherProcess(f.database, f.tracks.K, f.orphans.two)
  const protectedNow = await listed(browse)
  assert.equal(protectedNow.includes(f.orphans.two), false)
  assert.equal(protectedNow.includes(f.orphans.three), false)
  const three = (await lstat(f.published(f.orphans.three), { bigint: true })).ino
  const refused = await f.confirm('stage', review)
  await recordingOrphanIdle(f.store)
  assert.notEqual(refused.status, 200, refused.text)
  assert.equal((await lstat(f.published(f.orphans.three), { bigint: true })).ino, three)
  const fresh = await f.orphan('stage-previews', 'POST', { hashes: [f.orphans.two] })
  assert.equal(fresh.status, 409, fresh.text)
})

test(
  'a captured recording decodes identically while a discovered abandoned write is staged and returned',
  { timeout: 400000 },
  async (t) => {
    const f = await capturedFixture(t)
    const { mediaHelper } = await import('./helpers/library-quarantine.ts')
    f.store.options.mediaFilesystemHelper = (await mediaHelper()).helper
    setRecordingOrphanTestHooks(f.store, { replyWaitMs: 60000 })
    t.after(() => recordingOrphanIdle(f.store))
    t.after(() => recordingOrphanCandidatesSettled(f.store))
    const fresh = f.active
    const A = f.recording
    const decode = async () => {
      const viewer = await handleRequest(f.store, f.request(`recordings/${A}/viewer`, 'POST', {}))
      assert.equal(viewer.status, 201, await viewer.clone().text())
      const viewerId = (await viewer.json()).id
      try {
        const master = await (
          await handleRequest(f.store, f.request(`recordings/${A}/master.m3u8?viewer=${viewerId}`))
        ).text()
        const track = master
          .split('\n')
          .find((l) => l.startsWith('/api/recordings/') && l.includes('/track/'))!
        const { bytes } = await trackBytes(f.store, (p) => f.request(p), track)
        const file = join(f.root, `decoded-${Date.now()}.ts`)
        await writeFile(file, bytes)
        return frameNumbers(file)
      } finally {
        await handleRequest(f.store, f.request(`recordings/${A}/viewer/${viewerId}`, 'DELETE', {}))
      }
    }
    const abandoned = Buffer.from(Array.from({ length: 188 * 64 }, (_, n) => (n * 37) % 256))
    const orphan = await recordingStorage(f.store).put(abandoned)
    const assets = join(f.store.options.recordingsRoot!, 'assets')
    const published = async () => {
      const out: Record<string, string> = {}
      for (const name of (await readdir(assets)).sort()) {
        const path = join(assets, name)
        out[name] =
          String((await lstat(path)).ino) +
          ':' +
          createHash('sha256')
            .update(await readFile(path))
            .digest('hex')
      }
      return out
    }
    const rows = () =>
      JSON.stringify(
        ['dvr_recordings', 'dvr_tracks', 'dvr_fragments', 'dvr_events', 'dvr_progress'].map((n) =>
          f.store.all(`SELECT * FROM ${n} ORDER BY rowid`),
        ),
      )
    const frames = await decode()
    assert.ok(frames.length > 100)
    const before = await published(),
      native = rows()
    const real = Date.now.bind(Date)
    t.mock.method(Date, 'now', () => real() + 72 * 3600 * 1000)
    const browse = (cursor: string | null) =>
      recordingOrphanCandidates(f.store, fresh, new URLSearchParams(cursor ? { cursor } : {}))
    // Discovery works while every policy is off.
    const referenced = new Set(
      f.store
        .all(
          `SELECT asset h FROM dvr_fragments UNION SELECT init_asset FROM dvr_fragments
           UNION SELECT key_asset FROM dvr_fragments`,
        )
        .map((r) => r.h as string),
    )
    const found = await listed(browse)
    assert.ok(found.includes(orphan), 'the abandoned write is listed')
    for (const hash of found) assert.equal(referenced.has(hash), false, 'never a referenced asset')
    assert.deepEqual(await decode(), frames, 'browsing changes nothing a player reads')
    const life = previewRecordingLifecyclePolicy(f.store, fresh, {
      action: 'enable',
      expectedRevision: 0,
    })
    await confirmRecordingLifecyclePolicy(f.store, fresh, life.id, {
      digest: life.digest,
      acknowledge: true,
    })
    while (recordingLifecycleCutoverState(f.store) !== 'complete')
      await new Promise((r) => setTimeout(r, 10))
    const policy = previewRecordingOrphanPolicy(f.store, fresh, {
      action: 'enable',
      expectedRevision: 0,
    })
    confirmRecordingOrphanPolicy(f.store, fresh, policy.id, {
      digest: policy.digest,
      acknowledge: true,
    })
    const review = await previewRecordingOrphanStage(f.store, fresh, {
      hashes: [found.find((h) => h === orphan)!],
    })
    assert.deepEqual(
      review.items.map((i) => i.hash),
      [orphan],
    )
    const staged = await confirmRecordingOrphanStage(f.store, fresh, review.id, {
      digest: review.digest,
      acknowledge: true,
    })
    await recordingOrphanIdle(f.store)
    assert.equal(staged.operation!.state, 'complete')
    assert.deepEqual(
      await published(),
      Object.fromEntries(Object.entries(before).filter(([name]) => name !== orphan + '.bin')),
    )
    assert.equal((await listed(browse)).includes(orphan), false)
    assert.deepEqual(await decode(), frames, 'decodes identically while the orphan is private')
    const recovery = await previewRecordingOrphanRecovery(f.store, fresh, {
      operationId: staged.operation!.id,
    })
    const returned = await confirmRecordingOrphanRecovery(f.store, fresh, recovery.id, {
      digest: recovery.digest,
      acknowledge: true,
    })
    await recordingOrphanIdle(f.store)
    assert.equal(returned.operation!.state, 'complete')
    assert.deepEqual(await published(), before, 'same names, inodes and bytes')
    assert.deepEqual(await readFile(join(assets, orphan + '.bin')), abandoned)
    assert.deepEqual(await decode(), frames, 'decodes identically after the return')
    assert.equal(rows(), native)
  },
)
