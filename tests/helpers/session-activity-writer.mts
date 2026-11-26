import { DatabaseSync } from 'node:sqlite'

const [path, device, account] = process.argv.slice(2)
const db = new DatabaseSync(path)
db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0; BEGIN IMMEDIATE')
const watchdog = setTimeout(() => {
  db.exec('ROLLBACK')
  db.close()
  process.exit(2)
}, 12000)
process.on('message', (message) => {
  if (message !== 'release' && message !== 'revoke') return
  if (message === 'revoke')
    db.prepare('DELETE FROM device_accounts WHERE device_token=? AND account_id=?').run(
      device,
      account,
    )
  db.exec('COMMIT')
  db.close()
  clearTimeout(watchdog)
  process.disconnect?.()
})
process.send?.('held')
