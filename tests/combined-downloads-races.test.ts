/**
 * Combined-download import races with real separate-process SQLite locks
 * (docs/combined-download-review.md): review expiry, administrator/age rights
 * and the downloader binding change while a confirmation waits for the write
 * lock; a competing ordinary import; two processes confirming one review.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { handleRequest } from '../src/server/http.ts'
import type { CombinedDownloadReview } from '../src/lib/combined-downloads.ts'
import { RANGE_A, RANGE_B, sha256 } from './helpers/combined-episodes.ts'
import { PATH, downloadFixture, type DownloadFixture } from './helpers/combined-downloads.ts'

const CHILD = fileURLToPath(new URL('./helpers/combined-download-child.mts', import.meta.url))
const two = [
  { episodeId: 'pack-e1', ...RANGE_A },
  { episodeId: 'pack-e2', ...RANGE_B },
]
function child(args: string[]) {
  const proc = spawn(process.execPath, ['--experimental-strip-types', CHILD, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  const done = new Promise<string>((resolve, reject) => {
    proc.on('error', reject)
    proc.on('close', (code) =>
      code === 0 ? resolve(output) : reject(new Error(`child exited ${code}: ${output}`)),
    )
  })
  void done.catch(() => {})
  const until = (marker: string) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no ${marker}: ${output}`)), 20000)
      const check = () => {
        if (output.includes(marker)) {
          clearTimeout(timer)
          resolve()
        }
      }
      proc.stdout!.on('data', (b) => {
        output += b.toString()
        check()
      })
      proc.stderr!.on('data', (b) => {
        output += b.toString()
      })
      proc.once('close', () => {
        clearTimeout(timer)
        if (!output.includes(marker)) reject(new Error(`no ${marker}: ${output}`))
      })
    })
  return { proc, done, until }
}
/** Confirms through the production handler; a separate writer locks the database at body read. */
async function confirmWhileLocked(
  f: DownloadFixture,
  review: CombinedDownloadReview,
  statements: string[],
  pause = 1600,
) {
  const req = new Request(`http://lantern.local/api/${PATH}/reviews/${review.id}/confirm`, {
    method: 'POST',
    headers: {
      Cookie: `lantern_device=${f.raw}`,
      Origin: 'http://lantern.local',
      'X-Lantern-Request': '1',
      'X-Lantern-Profile': f.ownerId,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ digest: review.digest, acknowledge: true }),
  })
  const parse = req.arrayBuffer.bind(req)
  let writer: ReturnType<typeof child> | undefined
  // Every write transaction this process starts after the body is read: the
  // confirmation's source-claim acquisition first, then its commit.
  const writes: number[] = []
  let bodyRead = false
  const transaction = f.store.transaction.bind(f.store)
  f.store.transaction = <T>(fn: () => T) =>
    transaction(() => {
      if (bodyRead) writes.push(Date.now())
      return fn()
    })
  req.arrayBuffer = async () => {
    writer = child(['write', f.database, String(pause), ...statements])
    await writer.until('LOCKED')
    bodyRead = true
    return parse()
  }
  const started = Date.now()
  try {
    const response = await handleRequest(f.store, req)
    const text = await response.text()
    const output = await writer!.done
    const { committedAt } = JSON.parse(output.trim().split('\n').at(-1)!)
    // The wait happened at the confirmation's own first write (its claim), not in
    // the HTTP prelude: no write of this request began before the writer committed.
    assert.ok(writes.length >= 1, 'the confirmation reached its claim transaction')
    assert.ok(writes[0] >= committedAt, `first write ${writes[0]} after commit ${committedAt}`)
    return { status: response.status, text, waited: Date.now() - started, writes }
  } finally {
    f.store.transaction = transaction
  }
}
const imported = (f: DownloadFixture) => f.count('combined_download_imports')

for (const mode of ['valid-after-wait', 'expires-during-wait'] as const)
  test(`review ${mode}: the deadline is read under the committing lock`, async (t) => {
    const f = await downloadFixture(t)
    const review = await f.review(two)
    const expires = Date.now() + (mode === 'valid-after-wait' ? 30000 : 500)
    f.store.run('UPDATE combined_download_staging SET expires_at=? WHERE id=?', expires, review.id)
    const result = await confirmWhileLocked(f, review, ['SELECT 1'])
    assert.ok(result.waited >= 1500, `the confirmation waited (${result.waited} ms)`)
    assert.equal(result.status, mode === 'valid-after-wait' ? 200 : 409, result.text)
    assert.equal(imported(f), mode === 'valid-after-wait' ? 1 : 0)
    if (mode === 'expires-during-wait') assert.match(result.text, /expired/)
    else {
      // Expiry never invalidates a committed receipt.
      f.store.run('UPDATE combined_download_staging SET expires_at=? WHERE id=?', 1, review.id)
      assert.equal((await f.confirm(review)).replayed, true)
    }
  })

test('rights and the downloader binding are rechecked after the lock wait', async (t) => {
  const f = await downloadFixture(t)
  const review = await f.review(two)
  const cases: [string[], number, string[]][] = [
    [
      [`UPDATE profiles SET is_manager=0 WHERE id='${f.ownerId}'`],
      403,
      [`UPDATE profiles SET is_manager=1 WHERE id='${f.ownerId}'`],
    ],
    [
      [`UPDATE profiles SET age_limit=6 WHERE id='${f.ownerId}'`],
      404,
      [`UPDATE profiles SET age_limit=NULL WHERE id='${f.ownerId}'`],
    ],
    [
      [
        `UPDATE acquisition_downloader_bindings SET endpoint='0123456789abcdef0123456789abcdef' WHERE job_id='${f.job.id}'`,
      ],
      409,
      [],
    ],
  ]
  const binding = f.store.one(
    'SELECT endpoint FROM acquisition_downloader_bindings WHERE job_id=?',
    f.job.id,
  )!
  cases[2][2].push(
    `UPDATE acquisition_downloader_bindings SET endpoint='${binding.endpoint}' WHERE job_id='${f.job.id}'`,
  )
  for (const [change, status, undo] of cases) {
    const result = await confirmWhileLocked(f, review, change)
    assert.equal(result.status, status, `${change}: ${result.text}`)
    assert.equal(imported(f), 0)
    for (const sql of undo) f.store.run(sql)
  }
  // Every refusal was its own: the unchanged review still confirms once.
  assert.equal((await f.confirm(review)).replayed, false)
  assert.equal(imported(f), 1)
})

test('a competing ordinary import of the same file never splits its associations', async (t) => {
  const f = await downloadFixture(t)
  const review = await f.review(two)
  const [ordinary, reviewed] = await Promise.all([
    f.request('POST', `downloads/${f.job.id}/import`, {
      files: [{ index: f.index, episodeId: 'pack-e5', audioEvidence: '' }],
    }),
    f.request('POST', `${PATH}/reviews/${review.id}/confirm`, {
      digest: review.digest,
      acknowledge: true,
    }),
  ])
  assert.deepEqual(
    [ordinary.status, reviewed.status].filter((s) => s === 200).length,
    1,
    `${ordinary.status} ${JSON.stringify(ordinary.data)} / ${reviewed.status} ${JSON.stringify(reviewed.data)}`,
  )
  const rows = f.store.all('SELECT * FROM files WHERE path=?', f.combined)
  assert.equal(rows.length, 1)
  const ranges = f.count('combined_episode_sets')
  if (reviewed.status === 200) assert.deepEqual([rows[0].episode_id, ranges], [null, 1])
  else assert.deepEqual([rows[0].episode_id, ranges], ['pack-e5', 0])
  assert.equal(f.count(`download_files WHERE job_id='${f.job.id}' AND file_index=${f.index}`), 1)
  assert.equal(await sha256(f.combined), f.hashes.combined)
})

test('two processes confirming one review apply it once; the other answers with the same receipt', async (t) => {
  const f = await downloadFixture(t)
  const review = await f.review(two)
  const other = child([
    'confirm',
    f.database,
    f.device,
    review.id,
    review.digest,
    JSON.stringify(f.storeOptions),
    '1500',
  ])
  await other.until('IN_TRANSACTION')
  const mine = await f.confirm(review)
  const output = await other.done
  const theirs = JSON.parse(output.trim().split('\n').at(-1)!)
  assert.equal(theirs.ok, true, output)
  assert.equal(theirs.replayed, false)
  assert.equal(mine.replayed, true)
  assert.equal(mine.setId, theirs.setId)
  assert.equal(imported(f), 1)
  assert.equal(f.count('episode_file_segments'), 2)
})
