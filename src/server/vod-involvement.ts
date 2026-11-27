import { lstat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { dirname, isAbsolute, normalize } from 'node:path'
import { acquireMediaClaim, type MediaClaim } from './media-claims.ts'
import { sourceScope, type ClaimedSource } from './source-claims.ts'
import { fail, type Store } from './store.ts'

export type InvolvementQuery = {
  fileIds?: string[]
  paths?: string[]
  episodeIds?: string[]
}

export function nativeVodSelected() {
  return (process.env.LANTERN_NATIVE_ROUTES ?? '').split(',').some((name) => name.trim() === 'vod')
}

async function isFree(path: string, query: InvolvementQuery) {
  if (!isAbsolute(path) || normalize(path) !== path || Buffer.byteLength(path) > 107) return false
  const uid = process.geteuid?.()
  const [directory, socket] = await Promise.all([lstat(dirname(path)), lstat(path)])
  if (
    uid === undefined ||
    !directory.isDirectory() ||
    directory.uid !== uid ||
    (directory.mode & 0o7777) !== 0o700 ||
    !socket.isSocket() ||
    socket.uid !== uid ||
    (socket.mode & 0o7777) !== 0o600
  )
    return false
  const body = Buffer.from(JSON.stringify(query))
  if (body.length > 65536) return false
  return new Promise<boolean>((resolve) => {
    const connection = createConnection(path)
    let reply = ''
    const done = (free: boolean) => {
      clearTimeout(timeout)
      connection.destroy()
      resolve(free)
    }
    const timeout = setTimeout(() => done(false), 750)
    connection.once('connect', () => connection.end(body))
    connection.on('data', (chunk: Buffer) => {
      if (chunk.length + reply.length > 4) done(false)
      else reply += chunk.toString('latin1')
    })
    connection.once('end', () => done(reply === 'no\n'))
    connection.once('error', () => done(false))
    connection.once('close', () => done(false))
  })
}

export function recheckNativePlayback(query: InvolvementQuery, message: string) {
  if (!nativeVodSelected()) return undefined
  return isFree(process.env.LANTERN_VOD_INVOLVEMENT_SOCKET ?? '', query)
    .catch(() => false)
    .then((free) => {
      if (!free) fail(409, message)
    })
}

export function finishAfterPlaybackCheck<T>(
  check: Promise<void> | undefined,
  commit: (involved: boolean) => T,
  release: () => void,
): T | Promise<T> {
  if (check) {
    return check
      .then(
        () => commit(false),
        () => commit(true),
      )
      .finally(release)
  }
  try {
    return commit(false)
  } finally {
    release()
  }
}

export function withNativePlaybackClaim<T>(
  store: Store,
  source: ClaimedSource,
  query: InvolvementQuery,
  message: string,
  commit: (owner: { claim: MediaClaim; source: ClaimedSource }, involved: boolean) => T,
) {
  const claim = acquireMediaClaim(store, 'conversion', sourceScope(source))
  return finishAfterPlaybackCheck(
    recheckNativePlayback(query, message),
    (involved) => commit({ claim, source }, involved),
    () => {
      claim.release()
    },
  )
}
