import { RecordingArchiveLock } from '../../src/server/recording-archive-lock.ts'

const [root, identity, mode] = process.argv.slice(2)
if (mode === 'inherited') {
  // fd 3 was inherited from the owner. Do not unlock or close it early.
  process.send?.({ ready: true })
} else {
  const lock = new RecordingArchiveLock(root, identity, mode as 'backup' | 'removal')
  process.send?.({ ready: true })
  process.on('message', () => {
    lock.close()
    process.exit(0)
  })
}
process.on('disconnect', () => process.exit(0))
