import { DatabaseSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'

const [database, ready, outcome, statements] = process.argv.slice(2)
const db = new DatabaseSync(database)
try {
  db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
  for (const sql of JSON.parse(statements) as string[]) db.exec(sql)
  writeFileSync(ready, 'locked')
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350)
  const committingAt = Date.now()
  db.exec('COMMIT')
  writeFileSync(outcome, JSON.stringify({ committingAt, committedAt: Date.now() }))
} finally {
  db.close()
}
