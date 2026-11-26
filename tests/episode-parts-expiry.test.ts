import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { handleRequest } from '../src/server/http.ts'
import { partsFixture, partsVideo, type PartsFixture } from './helpers/episode-parts.ts'

async function reviewed(t: TestContext) {
  const f = await partsFixture(t)
  const paths = ['a', 'b'].map((name) => join(f.shows, name, 'Gamma S01E03.mp4'))
  for (const [i, path] of paths.entries())
    await partsVideo(path, { frames: 24, rate: '12', base: i * 2000 })
  await f.rescan()
  const rows = paths.map(f.episodeOf)
  const review = await f.call('manage/episode-parts/reviews', 'POST', {
    titleId: rows[0].title_id,
    episodeId: rows[0].episode_id,
    fileIds: rows.map((r) => r.id),
    audio: [{ members: [1, 1] }],
    captions: [],
  })
  assert.equal(review.status, 200, review.text)
  return { f, rows, review: review.body }
}

/** Start after authentication/body parsing begins so touchGrant cannot absorb the wait. */
async function request(f: PartsFixture, path: string, body: unknown, hold: boolean) {
  const req = new Request(`http://lantern.local/api/${path}`, {
    method: 'POST',
    headers: {
      Cookie: `lantern_device=${f.raw}`,
      Origin: 'http://lantern.local',
      'X-Lantern-Request': '1',
      'X-Lantern-Profile': f.ownerId,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  const parse = req.arrayBuffer.bind(req)
  let writer: ReturnType<typeof spawn> | undefined
  let done: Promise<void> | undefined
  req.arrayBuffer = async () => {
    if (hold) {
      writer = spawn(
        process.execPath,
        [
          '--experimental-strip-types',
          fileURLToPath(new URL('./helpers/episode-parts-child.mts', import.meta.url)),
          'write',
          f.database,
          JSON.stringify(f.store.options),
          '1600',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      )
      const child = writer
      let output = ''
      done = new Promise<void>((resolve, reject) => {
        child.on('error', reject)
        child.on('close', (code) =>
          code === 0 ? resolve() : reject(new Error(`Writer exited ${code}: ${output}`)),
        )
      })
      // Attach a rejection handler immediately; the handler itself can wait synchronously.
      void done.catch(() => {})
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Writer never acquired its lock')), 10000)
        const settle = (error?: Error) => {
          clearTimeout(timer)
          error ? reject(error) : resolve()
        }
        child.once('error', settle)
        child.stdout!.on('data', (bytes) => {
          output += bytes.toString()
          if (output.includes('LOCKED')) settle()
        })
        child.stderr!.on('data', (bytes) => {
          output += bytes.toString()
        })
        child.once('close', () => {
          if (!output.includes('LOCKED')) settle(new Error(`Writer did not lock: ${output}`))
        })
      })
    }
    return parse()
  }
  try {
    const response = await handleRequest(f.store, req)
    const text = await response.text()
    await done
    return { status: response.status, text }
  } finally {
    if (writer && writer.exitCode === null) writer.kill('SIGKILL')
    await done?.catch(() => {})
  }
}

for (const mode of ['expired-before', 'valid-after-wait', 'expires-during-wait'] as const) {
  test(`multipart review ${mode}: expiry is checked under the committing lock`, async (t) => {
    const { f, review } = await reviewed(t)
    const expires =
      Date.now() + (mode === 'expired-before' ? -1 : mode === 'valid-after-wait' ? 30000 : 500)
    f.store.run('UPDATE episode_part_reviews SET expires_at=? WHERE id=?', expires, review.id)
    const path = `manage/episode-parts/reviews/${review.id}/confirm`
    const input = { digest: review.digest, acknowledged: true }
    const result = await request(f, path, input, mode !== 'expired-before')
    assert.equal(result.status, mode === 'valid-after-wait' ? 200 : 409, result.text)
    assert.equal(
      f.store.one('SELECT COUNT(*) n FROM episode_part_sets')!.n,
      mode === 'valid-after-wait' ? 1 : 0,
    )
    if (mode === 'valid-after-wait') {
      f.store.run(
        'UPDATE episode_part_reviews SET expires_at=? WHERE id=?',
        Date.now() - 1,
        review.id,
      )
      const replay = await f.call(path, 'POST', input)
      assert.equal(replay.status, 200, replay.text)
      assert.equal(replay.body.replayed, true, 'expiry never invalidates a committed receipt')
      assert.equal(f.store.one('SELECT COUNT(*) n FROM episode_part_sets')!.n, 1)
    }
  })

  test(`multipart progress ${mode}: an expired grant writes no progress or history`, async (t) => {
    const { f, rows, review } = await reviewed(t)
    const confirm = await f.call(`manage/episode-parts/reviews/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledged: true,
    })
    assert.equal(confirm.status, 200, confirm.text)
    const row = rows[0]
    const version = (await f.versions(row.title_id, row.episode_id)).versions[0]
    const session = await f.open(row.title_id, row.episode_id, version)
    const path = `media-versions/${row.title_id}/progress`
    const input = {
      itemId: row.episode_id,
      fileId: row.id,
      partsId: confirm.body.partsId,
      grant: session.progressGrant,
      position: 1,
      duration: 4,
      completed: false,
      sessionKey: 'multipart-expiry-regression',
    }
    assert.equal((await f.call(path, 'POST', input)).status, 200)
    assert.equal((await f.call(path, 'POST', { ...input, grant: 'f'.repeat(48) })).status, 409)
    const snapshot = () =>
      ['progress', 'viewing_sessions', 'episode_part_progress', 'episode_part_viewings'].map(
        (table) => f.store.all(`SELECT * FROM ${table}`),
      )
    const before = snapshot()
    const expires =
      Date.now() + (mode === 'expired-before' ? -1 : mode === 'valid-after-wait' ? 30000 : 500)
    f.store.run('UPDATE episode_part_grants SET expires_at=?', expires)
    const result = await request(f, path, { ...input, position: 2 }, mode !== 'expired-before')
    assert.equal(result.status, mode === 'valid-after-wait' ? 200 : 409, result.text)
    if (mode === 'valid-after-wait')
      assert.equal(f.store.one('SELECT position FROM episode_part_progress')!.position, 2)
    else
      assert.deepEqual(
        snapshot(),
        before,
        'refused writes preserve all progress and viewing history',
      )
  })
}
