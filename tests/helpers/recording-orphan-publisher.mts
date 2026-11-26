import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Store, id } from '../../src/server/store.ts'
import { RecordingStorage, type HeldRecordingAsset } from '../../src/server/dvr-storage.ts'

const [database, recordingsRoot, hash, mode] = process.argv.slice(2)
const store = new Store(database, { demo: false, recordingsRoot })
const storage = new RecordingStorage(store)
let held: HeldRecordingAsset | undefined
const close = () => {
  held?.release()
  store.close()
  process.exit(0)
}
process.on('disconnect', close)
process.on('message', async (message) => {
  if (message === 'stop') close()
  if (message !== 'publish') return
  try {
    held = await storage.putHeld(
      await readFile(join(recordingsRoot, 'assets', hash + '.bin')),
      'capture',
    )
    if (mode === 'reference') {
      store.run(
        'INSERT INTO dvr_fragments VALUES(?,?,?,?,?,1,0,0,NULL,NULL,NULL,0)',
        id(),
        'track',
        'run',
        id(),
        hash,
      )
      held.release()
      held = undefined
    }
    process.send?.({ published: true })
  } catch (error) {
    process.send?.({ error: error instanceof Error ? error.message : 'fixture failure' })
  }
})
process.send?.({ ready: true })
