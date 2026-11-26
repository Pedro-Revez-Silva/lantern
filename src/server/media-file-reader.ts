import fs, { type FileHandle } from 'node:fs/promises'
import { constants, type BigIntStats } from 'node:fs'
import { acquireMediaClaim, type MediaClaimResource } from './media-claims.ts'
import { fail, type Store } from './store.ts'

/** A stat identity, not a content hash or permission to read the file. */
export function sameReadIdentity(a: BigIntStats, b: BigIntStats) {
  return (
    b.isFile() && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs
  )
}

/**
 * Optional owner hooks. `delivered` runs immediately before bytes are handed
 * to the consumer and may refuse them by throwing. `closed` runs exactly once,
 * only after the descriptor really closed (or none was ever opened); a failed
 * close never calls it, so its owner stays protective.
 */
export type FileBodyHooks = { delivered?: () => void; closed?: () => void }

/**
 * A demand-driven body for an already-authorized path. The caller owns any
 * claim; `check` runs after every wait and before each delivered chunk. With
 * no `identity`, the opened descriptor's own stat becomes the identity.
 */
export async function openFileBody(
  path: string,
  identity: BigIntStats | null,
  signal: AbortSignal,
  validate: () => void,
  range: { start: number; end: number } | null,
  hooks: FileBodyHooks = {},
) {
  const check = () => {
    if (signal.aborted) fail(499, 'The media read stopped.')
    validate()
  }
  let expected = identity
  const checkIdentity = (now: BigIntStats) => {
    if (!expected || !sameReadIdentity(expected, now))
      fail(409, 'The media file changed. Open it again.')
  }
  let file: FileHandle | undefined
  try {
    check()
    file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    check()
    const opened = await file.stat({ bigint: true })
    if (!expected && opened.isFile()) expected = opened
    checkIdentity(opened)
    check()
  } catch (error) {
    // If open is still pending we cannot get here yet. A close failure leaves
    // its owner protective; neither cancellation nor an error proves closure.
    if (file) await file.close()
    hooks.closed?.()
    throw error
  }
  const handle = file
  let position = range?.start ?? 0
  const end = range ? range.end + 1 : Number(expected!.size)
  let stopped = false
  let pending: Promise<{ bytesRead: number; buffer: Buffer }> | undefined
  let closing: Promise<void> | undefined
  let controller: ReadableStreamDefaultController<Uint8Array>
  const close = () => {
    if (closing) return closing
    stopped = true
    signal.removeEventListener('abort', abort)
    const io = pending
    closing = (async () => {
      await io?.catch(() => {})
      await handle.close()
      hooks.closed?.()
    })()
    return closing
  }
  const abort = () => {
    if (stopped) return
    controller.error(new Error('The media read stopped.'))
    // The stream is already errored; handle the cleanup rejection while its
    // failed owner remains protective for later explicit reconciliation.
    void close().catch(() => {})
  }
  return new ReadableStream<Uint8Array>(
    {
      start(value) {
        controller = value
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
      },
      async pull() {
        if (stopped) return
        try {
          check()
          if (position === end) {
            await close()
            controller.close()
            return
          }
          const io = (async () => {
            checkIdentity(await handle.stat({ bigint: true }))
            check()
            const result = await handle.read(
              Buffer.alloc(Math.min(64 * 1024, end - position)),
              0,
              Math.min(64 * 1024, end - position),
              position,
            )
            checkIdentity(await handle.stat({ bigint: true }))
            check()
            return result
          })()
          pending = io
          let result
          try {
            result = await io
          } finally {
            if (pending === io) pending = undefined
          }
          if (stopped) return
          check()
          if (!result.bytesRead) fail(409, 'The media file changed. Open it again.')
          hooks.delivered?.()
          position += result.bytesRead
          controller.enqueue(result.buffer.subarray(0, result.bytesRead))
          if (position === end) {
            await close()
            controller.close()
          }
        } catch (error) {
          if (!stopped) controller.error(error)
          await close()
        }
      },
      cancel() {
        return close()
      },
    },
    // With no consumer demand, issue no read and retain no prefetched chunk.
    { highWaterMark: 0 },
  )
}

/**
 * A demand-driven file body. Its claim spans opening through actual descriptor
 * closure, including a pending read at cancellation. It is not a viewer lease;
 * `hooks` let a session or raw-read owner follow the same actual closure.
 */
export async function claimedFileBody(
  store: Store,
  resources: MediaClaimResource[],
  path: string,
  identity: BigIntStats,
  requestSignal: AbortSignal,
  validate: () => void,
  range: { start: number; end: number } | null,
  hooks: FileBodyHooks = {},
) {
  let claim
  try {
    claim = acquireMediaClaim(store, 'playback', resources)
  } catch (error) {
    hooks.closed?.()
    throw error
  }
  const held = claim
  return openFileBody(
    path,
    identity,
    AbortSignal.any([held.signal, requestSignal]),
    () => {
      held.check()
      validate()
    },
    range,
    {
      delivered: hooks.delivered,
      closed() {
        held.release()
        hooks.closed?.()
      },
    },
  )
}
