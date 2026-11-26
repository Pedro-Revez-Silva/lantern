import { HttpError } from './store.ts'

/**
 * A downloader adapter refused a reviewed add before sending it: the daemon,
 * session or artifact did not allow it. Unlike a lost or malformed add response
 * this is never an ambiguous outcome, so the dispatch records it as failed.
 */
export class NotSubmitted extends HttpError {}

/** Re-throw an adapter error raised before any add request was sent as `NotSubmitted`. */
export function notSubmitted(error: unknown): never {
  if (error instanceof NotSubmitted) throw error
  if (error instanceof HttpError) throw new NotSubmitted(error.status, error.message)
  throw new NotSubmitted(502, 'The downloader could not be prepared for this submission.')
}
