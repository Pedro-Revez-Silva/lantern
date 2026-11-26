/**
 * A separate process for joined-episode races (real SQLite locks and claims).
 *
 *   confirm <db> <device> <reviewId> <digest> <options> <pauseMs>
 *     confirms through the production function; pauses INSIDE its write
 *     transaction (before COMMIT) and prints IN_TRANSACTION first.
 *   claim <db> <options> <kind> <scopeJson> <releaseFile>
 *     holds a media claim (another process's owner) until releaseFile exists.
 *   write <db> <options> <pauseMs> <sql...>
 *     BEGIN IMMEDIATE, runs the statements, prints LOCKED, pauses, COMMIT.
 */
import { existsSync, writeSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../../src/server/store.ts'
import { active } from '../../src/server/domain.ts'
import { confirmParts } from '../../src/server/episode-parts-review.ts'
import { acquireMediaClaim } from '../../src/server/media-claims.ts'

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const say = (value: unknown) =>
  writeSync(1, (typeof value === 'string' ? value : JSON.stringify(value)) + '\n')
const [mode, database, ...rest] = process.argv.slice(2)

if (mode === 'confirm') {
  const [device, reviewId, digest, options, pause] = rest
  const store = new Store(database, JSON.parse(options))
  const transaction = store.transaction.bind(store)
  store.transaction = <T,>(fn: () => T) =>
    transaction(() => {
      const result = fn()
      if (result && typeof result === 'object' && 'partsId' in (result as object)) {
        say('IN_TRANSACTION')
        sleep(Number(pause))
      }
      return result
    })
  try {
    const r = confirmParts(store, () => active(store, device), reviewId, {
      digest,
      acknowledged: true,
    })
    say({ ok: true, replayed: r.replayed, partsId: r.partsId })
  } catch (error) {
    say({
      ok: false,
      status: (error as { status?: number }).status,
      message: (error as Error).message,
    })
  } finally {
    store.close()
  }
} else if (mode === 'claim') {
  const [options, kind, scope, release] = rest
  const store = new Store(database, JSON.parse(options))
  const claim = acquireMediaClaim(store, kind as 'playback', JSON.parse(scope), 60000)
  say('READY')
  const deadline = Date.now() + 60000
  while (!existsSync(release) && Date.now() < deadline) sleep(20)
  claim.release()
  store.close()
  say({ ok: true })
} else if (mode === 'write') {
  const [, pause, ...statements] = rest
  const db = new DatabaseSync(database)
  db.exec('PRAGMA busy_timeout=20000')
  db.exec('BEGIN IMMEDIATE')
  for (const sql of statements) db.exec(sql)
  say('LOCKED')
  sleep(Number(pause))
  db.exec('COMMIT')
  db.close()
  say({ ok: true })
}
