/**
 * A separate process for combined-download import races (real SQLite locks).
 *
 *   confirm <db> <device> <reviewId> <digest> <options> <pauseMs>
 *     confirms through the production function; pauses INSIDE its write
 *     transaction (before COMMIT) and prints IN_TRANSACTION first.
 *   write <db> <pauseMs> <sql...>
 *     BEGIN IMMEDIATE, runs the statements, prints LOCKED, pauses, COMMIT.
 */
import { writeSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../../src/server/store.ts'
import { active } from '../../src/server/domain.ts'
import { confirmCombinedDownload } from '../../src/server/combined-downloads.ts'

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
      if (result && typeof result === 'object' && 'importId' in (result as object)) {
        say('IN_TRANSACTION')
        sleep(Number(pause))
      }
      return result
    })
  try {
    const r = await confirmCombinedDownload(store, () => active(store, device), reviewId, {
      digest,
      acknowledge: true,
    })
    say({ ok: true, replayed: r.replayed, setId: r.setId })
  } catch (error) {
    say({
      ok: false,
      status: (error as { status?: number }).status,
      message: (error as Error).message,
    })
  } finally {
    store.close()
  }
} else if (mode === 'write') {
  const [pause, ...statements] = rest
  const db = new DatabaseSync(database)
  db.exec('PRAGMA busy_timeout=20000')
  db.exec('BEGIN IMMEDIATE')
  for (const sql of statements) db.exec(sql)
  say('LOCKED')
  sleep(Number(pause))
  db.exec('COMMIT')
  const committedAt = Date.now()
  db.close()
  say({ ok: true, committedAt })
}
