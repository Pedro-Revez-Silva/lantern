import { createHash } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import type { Store } from './store.ts'

const season = /^metadata\/[^/]+\/seasons\/\d{1,3}$/
const presentation = /^titles\/[^/]+\/presentation(?:\/seasons\/\d{1,3})?$/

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
  const role = store.options.nativeMetadata ? 'parked' : 'writer'
  const { dev, ino } = statSync(database, { bigint: true })
  const path = createHash('sha256').update(realpathSync(database)).digest('hex')
  const releasePath = await metadataListener(`\0lantern-metadata-path-v1-${path}-${role}`)
  try {
    const releaseFile = await metadataListener(`\0lantern-metadata-v1-${dev}-${ino}-${role}`)
    store.disposers.add(releasePath)
    store.disposers.add(releaseFile)
  } catch (error) {
    releasePath()
    throw error
  }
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
    throw new Error('Node could not acquire the database metadata ownership lock.')
  })
  owner.unref()
  return () => owner.close()
}
