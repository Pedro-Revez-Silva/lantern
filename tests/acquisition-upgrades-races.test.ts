import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { confirmUpgrade } from '../src/server/acquisition-upgrades.ts'
import {
  attempt,
  qualityIntent,
  reviewAndConfirm,
  upgradeFixture,
  work,
} from './helpers/acquisition-upgrades.ts'

const HD = { size: '1920x1080', color: 'blue', frequency: 880 }
const CHILD = new URL('./helpers/acquisition-upgrade-child.mts', import.meta.url).pathname
type F = Awaited<ReturnType<typeof upgradeFixture>>

function signal() {
  let resolve!: () => void
  const promise = new Promise<void>((complete) => (resolve = complete))
  return { promise, resolve }
}

/** One child process with its own Store/SQLite connection; resolves with its JSON lines. */
function child(
  f: F,
  command: string,
  env: Record<string, string>,
  onLine?: (line: Record<string, unknown>) => void,
) {
  return new Promise<Record<string, unknown>[]>((resolve, reject) => {
    const proc = spawn(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', CHILD, command],
      {
        env: {
          ...process.env,
          LANTERN_UPGRADE_DB: f.database,
          LANTERN_UPGRADE_OPTIONS: JSON.stringify(f.storeOptions),
          ...env,
        },
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    )
    const lines: Record<string, unknown>[] = []
    let buffer = ''
    proc.stdout.on('data', (chunk) => {
      buffer += chunk
      for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
        const line = JSON.parse(buffer.slice(0, i))
        buffer = buffer.slice(i + 1)
        lines.push(line)
        onLine?.(line)
      }
    })
    proc.on('error', reject)
    proc.on('close', (code) => (code ? reject(new Error(`child exited ${code}`)) : resolve(lines)))
  })
}

test('two processes evaluating one policy at once reserve one attempt and send exactly one add', async (t) => {
  const f = await upgradeFixture(t)
  await f.film('film', 'Race Fixture', 2026)
  f.offer('Race Fixture 2026 English 1080p')
  const { policy } = await reviewAndConfirm(f, 'film')
  const bothSearching = signal()
  f.state.beforeSearchReply = () => {
    if (f.state.searches.length === 2) bothSearching.resolve()
    return bothSearching.promise
  }
  t.after(() => bothSearching.resolve())
  const results = await Promise.all(
    [0, 1].map(() => child(f, 'step', { LANTERN_UPGRADE_POLICY: policy.id })),
  )
  assert.equal(f.state.searches.length, 2, 'both processes searched concurrently')
  assert.equal(f.state.adds.length, 1, JSON.stringify(results))
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 1)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM acquisition_upgrade_attempts')!.n, 1)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM acquisition_upgrade_destinations')!.n, 1)
  const messages = results.flat().map((result) => {
    const outcome = result.outcome as { message?: string } | undefined
    return String(result.error ?? outcome?.message ?? '')
  })
  const refusals = messages.filter((message) => message !== 'Upgrade download sent.')
  assert.equal(refusals.length, 1, JSON.stringify(results))
  assert.match(
    refusals[0],
    /Another (worker already handled|download for this title started)|Nothing was submitted|already holds that release outside a reviewed upgrade destination/,
  )
})

test('two processes validating one finished download commit exactly one import and promotion', async (t) => {
  const f = await upgradeFixture(t)
  await f.film('film', 'Commit Fixture', 2026)
  f.offer('Commit Fixture 2026 English 1080p')
  const { policy } = await reviewAndConfirm(f, 'film')
  f.enableAutomation()
  await work(f.store, 2)
  assert.equal(f.state.adds.length, 1)
  await f.finish(f.state.torrents[0], HD)
  const at = String(Date.now() + 1500)
  const results = await Promise.all(
    [0, 1].map(() =>
      child(f, 'step', { LANTERN_UPGRADE_POLICY: policy.id, LANTERN_UPGRADE_AT: at }),
    ),
  )
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM media_default_promotions')!.n,
    1,
    JSON.stringify(results),
  )
  assert.equal(f.store.one("SELECT COUNT(*) n FROM files WHERE source='download'")!.n, 1)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_files')!.n, 1)
  assert.equal(
    f.store.one("SELECT COUNT(*) n FROM acquisition_audit WHERE action='upgrade-promote'")!.n,
    1,
  )
  assert.equal(attempt(f.store)!.state, 'promoted')
  assert.equal(f.state.adds.length, 1)
})

test('authority is read again after a lock wait: a demotion committed by another process refuses confirmation', async (t) => {
  const f = await upgradeFixture(t)
  await f.film('film', 'Lock Fixture', 2026)
  const review = (
    await f.call('manage/acquisition-upgrades/reviews', 'POST', {
      titleId: 'film',
      episodeId: null,
      intent: qualityIntent(),
    })
  ).json
  const ready = signal()
  const holder = child(
    f,
    'lock',
    {
      LANTERN_UPGRADE_SQL: `UPDATE accounts SET is_admin=0 WHERE id='${f.account}'`,
      LANTERN_UPGRADE_HOLD: '700',
    },
    (line) => line.locked && ready.resolve(),
  )
  await ready.promise
  const started = Date.now()
  assert.throws(
    () => confirmUpgrade(f.store, f.owner, review.id, { digest: review.digest, acknowledge: true }),
    /household owner|administrator|Server administration|manage/i,
  )
  assert.ok(Date.now() - started >= 500, 'the confirmation waited for the other writer')
  await holder
  assert.equal(f.store.one('SELECT COUNT(*) n FROM acquisition_upgrade_policies')!.n, 0)
  assert.equal(
    f.store.one('SELECT confirmed_at FROM acquisition_upgrade_reviews WHERE id=?', review.id)!
      .confirmed_at,
    null,
  )
})

test('a policy paused by another process during a provider wait sends nothing', async (t) => {
  const f = await upgradeFixture(t)
  await f.film('film', 'Pause Fixture', 2026)
  f.offer('Pause Fixture 2026 English 1080p')
  const { policy } = await reviewAndConfirm(f, 'film')
  const searching = signal()
  const reply = signal()
  f.state.beforeSearchReply = () => {
    searching.resolve()
    return reply.promise
  }
  t.after(() => reply.resolve())
  f.enableAutomation()
  const running = work(f.store, 1)
  try {
    await Promise.race([
      searching.promise,
      running.then(() => assert.fail('the worker finished without searching')),
    ])
    await child(f, 'lock', {
      LANTERN_UPGRADE_SQL: `UPDATE acquisition_upgrade_policies SET state='paused',reason='operator' WHERE id='${policy.id}'`,
      LANTERN_UPGRADE_HOLD: '1',
    })
  } finally {
    reply.resolve()
  }
  await running
  assert.equal(f.state.adds.length, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM acquisition_upgrade_destinations')!.n, 0)
})
