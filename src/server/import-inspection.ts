/** Import probes retain their owner's source hold until all child output closes. */
import { spawn } from 'node:child_process'
import { checkpoint, executionSignal } from './execution.ts'
import { LOCAL_MEDIA_FORMATS } from './media-paths.ts'
import type { MediaClaim } from './media-claims.ts'
import { fail, HttpError, type Row, type Store } from './store.ts'

export async function inspectImportedMedia(
  store: Store,
  path: string,
  claim: MediaClaim,
): Promise<Row> {
  checkpoint(store)
  claim.check()
  const signal = AbortSignal.any([executionSignal(store, 15000), claim.signal])
  if (signal.aborted) fail(499, 'Media inspection was cancelled.')
  return new Promise((resolve, reject) => {
    const child = spawn(
      'ffprobe',
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'file,pipe',
        '-format_whitelist',
        LOCAL_MEDIA_FORMATS,
        '-show_streams',
        '-show_format',
        '-of',
        'json',
        path,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    )
    const chunks: Buffer[] = []
    let bytes = 0
    let failure: Error | undefined
    let closed = false
    const stop = (error: Error) => {
      if (closed) return
      failure ??= error
      child.kill('SIGKILL')
      // A kill request is not closure. Reject only on close, including output
      // inherited by descendants, so the caller cannot release the source early.
    }
    const abort = () => {
      try {
        checkpoint(store)
        claim.check()
      } catch (error) {
        stop(error instanceof Error ? error : new HttpError(499, 'Media inspection was cancelled.'))
        return
      }
      stop(
        new HttpError(
          signal.reason?.name === 'TimeoutError' ? 409 : 499,
          signal.reason?.name === 'TimeoutError'
            ? 'Media inspection timed out.'
            : 'Media inspection was cancelled.',
        ),
      )
    }
    const timer = setTimeout(() => stop(new HttpError(409, 'Media inspection timed out.')), 15000)
    timer.unref()
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    child.stdout.on('data', (chunk: Buffer) => {
      if (failure) return
      bytes += chunk.length
      if (bytes > 1000000) stop(new HttpError(409, 'Media inspection exceeded its response limit.'))
      else chunks.push(chunk)
    })
    child.on('error', () => {
      failure ??= new HttpError(503, 'FFprobe is required for media import.')
    })
    child.on('close', (code) => {
      closed = true
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      try {
        if (failure) throw failure
        if (code) fail(409, 'FFprobe could not validate this media file.')
        checkpoint(store)
        claim.check()
        resolve(JSON.parse(Buffer.concat(chunks, bytes).toString()))
      } catch (error) {
        reject(
          error instanceof SyntaxError
            ? new HttpError(409, 'The media file could not be inspected.')
            : error,
        )
      }
    })
  })
}
