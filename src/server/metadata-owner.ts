import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import type { Store } from './store.ts'

const season = /^metadata\/[^/]+\/seasons\/\d{1,3}$/
const presentation = /^titles\/[^/]+\/presentation(?:\/seasons\/\d{1,3})?$/
const ownershipError = 'Node could not acquire the database metadata ownership lock.'

export const metadataMoved = 'Metadata is served by Lantern’s native backend.'

export function metadataOwnedByGo(routes: string | undefined) {
  return routes?.split(',').some((value) => value.trim() === 'metadata') ?? false
}

export function nativeMetadataPath(method: string, path: string) {
  return (
    path === 'manage/metadata-sources' ||
    path.startsWith('manage/metadata-sources/') ||
    path.startsWith('metadata-attachment/') ||
    (method === 'GET' && (path === 'discovery' || presentation.test(path))) ||
    (method === 'POST' && (path === 'metadata/import' || season.test(path)))
  )
}

export async function ownNodeMetadata(store: Store, database: string) {
  if (process.platform !== 'linux' || database === ':memory:') {
    if (store.options.nativeMetadata)
      throw new Error('Metadata cutover needs Linux and a persistent database.')
    return
  }
  const role = store.options.nativeMetadata ? 'parked-node' : 'writer'
  const { dev, ino } = statSync(database, { bigint: true })
  const path = createHash('sha256').update(realpathSync(database)).digest('base64url')
  const keys = [`lantern-metadata-path-v1-${path}`, `lantern-metadata-v1-${dev}-${ino}`]
  const releases: (() => void)[] = []
  try {
    for (const key of keys) releases.push(await metadataListener(`\0${key}-${role}`))
    if (store.options.nativeMetadata) {
      const sockets = readFileSync('/proc/net/unix', 'utf8').split('\n')
      const parkedGo = sockets.some((line) => {
        const fields = line.trim().split(/\s+/)
        return fields.length === 8 && keys.some((key) => fields[7].startsWith(`@${key}-parked-go-`))
      })
      if (parkedGo) throw new Error(ownershipError)
    }
  } catch (error) {
    for (const release of releases) release()
    throw error
  }
  for (const release of releases) store.disposers.add(release)
}

async function metadataListener(address: string) {
  const owner = createServer((socket) => socket.destroy())
  await new Promise<void>((resolve, reject) => {
    owner.once('error', reject)
    owner.listen(address, () => {
      owner.removeListener('error', reject)
      resolve()
    })
  }).catch(() => {
    throw new Error(ownershipError)
  })
  owner.unref()
  return () => owner.close()
}
