/**
 * Joined-episode confirmation and starts racing SEPARATE processes on the same
 * on-disk SQLite: at-most-once confirmation, another process's media owner or
 * scan, history/actor/source changes committed while confirmation waits for
 * the write lock, and a whole-file start racing a registration.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { partsFixture, partsVideo, type PartsFixture } from './helpers/episode-parts.ts'

const CHILD = new URL('./helpers/episode-parts-child.mts', import.meta.url).pathname
function child(f: PartsFixture, args: string[]) {
  const proc = spawn(
    process.execPath,
    ['--experimental-strip-types', '--max-old-space-size=2048', CHILD, ...args],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  let out = '',
    err = ''
  const waiters: [string, () => void][] = []
  proc.stdout.on('data', (d) => {
    out += d
    for (const [marker, done] of waiters) if (out.includes(marker)) done()
  })
  proc.stderr.on('data', (d) => (err += d))
  const result = new Promise<any>((done, reject) =>
    proc.on('close', () => {
      try {
        done(JSON.parse(out.trim().split('\n').at(-1)!))
      } catch {
        reject(new Error(out + err))
      }
    }),
  )
  const reached = (marker: string) =>
    Promise.race([
      new Promise<void>((done) => {
        if (out.includes(marker)) done()
        else waiters.push([marker, done])
      }),
      result.then((r) => {
        throw new Error(`child ended before ${marker}: ${JSON.stringify(r)} ${err}`)
      }),
    ])
  void f
  return { reached, result }
}
async function reviewed(f: PartsFixture) {
  const a = await partsVideo(join(f.shows, 'a', 'Gamma S01E03.mp4'), {
    frames: 12,
    rate: '12',
    base: 0,
  })
  const b = await partsVideo(join(f.shows, 'b', 'Gamma S01E03.mp4'), {
    frames: 12,
    rate: '12',
    base: 2000,
  })
  await f.rescan()
  const rows = [a, b].map((v) => f.episodeOf(v.path))
  const review = await f.call('manage/episode-parts/reviews', 'POST', {
    titleId: rows[0].title_id,
    episodeId: rows[0].episode_id,
    fileIds: rows.map((r) => r.id),
    audio: [{ members: [1, 1] }],
    captions: [],
  })
  assert.equal(review.status, 200, review.text)
  return { rows, review: review.body, a, b }
}
const confirm = (f: PartsFixture, review: { id: string; digest: string }) =>
  f.call(`manage/episode-parts/reviews/${review.id}/confirm`, 'POST', {
    digest: review.digest,
    acknowledged: true,
  })
const options = (f: PartsFixture) => JSON.stringify(f.store.options)

test('two processes confirming one review: exactly one registration, the other is its replay', async (t) => {
  const f = await partsFixture(t)
  const { review } = await reviewed(f)
  const other = child(f, [
    'confirm',
    f.database,
    f.device,
    review.id,
    review.digest,
    options(f),
    '1500',
  ])
  await other.reached('IN_TRANSACTION')
  // This process waits for the other's write lock, then re-reads everything.
  const mine = await confirm(f, review)
  const theirs = await other.result
  assert.equal(theirs.ok, true, JSON.stringify(theirs))
  assert.equal(theirs.replayed, false)
  assert.equal(mine.status, 200, mine.text)
  assert.equal(mine.body.replayed, true)
  assert.equal(mine.body.partsId, theirs.partsId)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM episode_part_sets')!.n, 1)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM episode_part_members')!.n, 2)
})

test('another process owning a member, or scanning its library, refuses confirmation; after release it applies', async (t) => {
  const f = await partsFixture(t)
  const { rows, review } = await reviewed(f)
  const file = f.store.one('SELECT * FROM files WHERE id=?', rows[1].id)!
  const release = join(f.root, 'release-owner')
  const owner = child(f, [
    'claim',
    f.database,
    options(f),
    'playback',
    JSON.stringify([{ kind: 'file', id: file.id, libraryId: file.library_id }]),
    release,
  ])
  await owner.reached('READY')
  const refused = await confirm(f, review)
  assert.equal(refused.status, 409)
  assert.match(refused.body.error, /another media operation/)
  await writeFile(release, 'go')
  await owner.result
  const scanRelease = join(f.root, 'release-scan')
  const scan = child(f, [
    'claim',
    f.database,
    options(f),
    'scan',
    JSON.stringify([{ kind: 'library', id: file.library_id }]),
    scanRelease,
  ])
  await scan.reached('READY')
  assert.equal((await confirm(f, review)).status, 409)
  await writeFile(scanRelease, 'go')
  await scan.result
  const applied = await confirm(f, review)
  assert.equal(applied.status, 200, applied.text)
  assert.equal(applied.body.replayed, false)
})

test('history, actor and source changes committed by another process during the lock wait refuse confirmation', async (t) => {
  for (const change of ['history', 'actor', 'source'] as const) {
    await t.test(change, async (t) => {
      const f = await partsFixture(t)
      const { rows, review, b } = await reviewed(f)
      const sql =
        change === 'history'
          ? [
              `INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed) VALUES ('${f.guestId}','${rows[0].episode_id}','${rows[0].title_id}',0,0,0)`,
            ]
          : change === 'actor'
            ? [`UPDATE accounts SET is_admin=0 WHERE id='${f.account}'`]
            : [`UPDATE library_probes SET size='1' WHERE path='${b.path.replaceAll("'", "''")}'`]
      const writer = child(f, ['write', f.database, options(f), '1200', ...sql])
      await writer.reached('LOCKED')
      const r = await confirm(f, review)
      await writer.result
      assert.notEqual(r.status, 200, r.text)
      assert.equal(f.store.one('SELECT COUNT(*) n FROM episode_part_sets')!.n, 0)
      assert.equal(
        f.store.one('SELECT confirmed_at FROM episode_part_reviews WHERE id=?', review.id)!
          .confirmed_at,
        null,
      )
    })
  }
})

test('a whole-file start racing a registration in another process rechecks under its own ownership and opens nothing', async (t) => {
  const f = await partsFixture(t)
  const { rows, review } = await reviewed(f)
  const other = child(f, [
    'confirm',
    f.database,
    f.device,
    review.id,
    review.digest,
    options(f),
    '1500',
  ])
  await other.reached('IN_TRANSACTION')
  // The start's owner acquisition waits for the registering process's lock,
  // then its fresh source check sees the committed membership.
  const start = await f.call(`media-versions/${rows[0].title_id}/playback`, 'POST', {
    episodeId: rows[0].episode_id,
    fileId: rows[0].id,
    mode: 'auto',
  })
  const registered = await other.result
  assert.equal(registered.ok, true, JSON.stringify(registered))
  assert.ok([404, 409].includes(start.status), start.text)
  const { partsPlaybackState } = await import('../src/server/episode-parts-playback.ts')
  assert.equal(partsPlaybackState(f.store).sessions, 0)
  assert.equal(
    f.store.one("SELECT COUNT(*) n FROM media_claims WHERE kind='playback'")!.n,
    0,
    'no owner leaked',
  )
})

test('a registration committed by another process DURING a start’s owner acquisition is seen by the start’s fresh recheck', async (t) => {
  const f = await partsFixture(t)
  const { rows, review } = await reviewed(f)
  const { execFileSync } = await import('node:child_process')
  const { startPlayback } = await import('../src/server/playback.ts')
  const { active } = await import('../src/server/domain.ts')
  const transaction = f.store.transaction.bind(f.store)
  let armed = true,
    committed: { ok: boolean } | null = null
  f.store.transaction = <T>(fn: () => T) => {
    if (armed) {
      // The start's first write transaction is its owner acquisition: the
      // other process commits the registration exactly before it.
      armed = false
      const out = execFileSync(
        process.execPath,
        [
          '--experimental-strip-types',
          '--max-old-space-size=2048',
          CHILD,
          'confirm',
          f.database,
          f.device,
          review.id,
          review.digest,
          options(f),
          '0',
        ],
        { encoding: 'utf8' },
      )
      committed = JSON.parse(out.trim().split('\n').at(-1)!)
    }
    return transaction(fn)
  }
  try {
    await assert.rejects(
      startPlayback(f.store, active(f.store, f.device), f.device, {
        fileId: rows[0].id,
        mode: 'auto',
        expect: { titleId: rows[0].title_id, episodeId: rows[0].episode_id },
      }),
      (e: { status?: number }) => e.status === 404 || e.status === 409,
    )
  } finally {
    f.store.transaction = transaction
  }
  assert.equal(committed!.ok, true)
  assert.equal(f.store.one("SELECT COUNT(*) n FROM media_claims WHERE kind='playback'")!.n, 0)
})
