/**
 * Separate process with its own SQLite connection over the same database.
 * Commands (argv[2]): `step` runs one upgrade step for LANTERN_UPGRADE_POLICY;
 * `lock` holds a write transaction, applies LANTERN_UPGRADE_SQL after
 * LANTERN_UPGRADE_HOLD ms and commits. Prints one JSON line per event.
 */
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../../src/server/store.ts'
import { profileDto } from '../../src/server/domain.ts'
import { automaticUpgrade } from '../../src/server/acquisition-upgrades.ts'

const command = process.argv[2]
const database = process.env.LANTERN_UPGRADE_DB!
if (command === 'lock') {
  const db = new DatabaseSync(database)
  db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
  console.log(JSON.stringify({ locked: true }))
  await new Promise((r) => setTimeout(r, Number(process.env.LANTERN_UPGRADE_HOLD ?? 800)))
  db.exec(process.env.LANTERN_UPGRADE_SQL ?? '')
  db.exec('COMMIT')
  db.close()
  console.log(JSON.stringify({ committed: true }))
} else if (command === 'step') {
  const store = new Store(database, JSON.parse(process.env.LANTERN_UPGRADE_OPTIONS!))
  try {
    const policy = store.one(
      'SELECT * FROM acquisition_upgrade_policies WHERE id=?',
      process.env.LANTERN_UPGRADE_POLICY ?? '',
    )!
    const row = store.one(
      'SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?',
      policy.actor_id,
    )!
    const at = process.env.LANTERN_UPGRADE_AT
    if (at)
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(at) - Date.now())))
    const outcome = await automaticUpgrade(store, profileDto(row), policy.id, {})
    console.log(JSON.stringify({ outcome }))
  } catch (error) {
    console.log(JSON.stringify({ error: (error as Error).message }))
  } finally {
    store.close()
  }
}
