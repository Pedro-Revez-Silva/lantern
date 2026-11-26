/**
 * Isolated routes for provider catch-up (docs/provider-catchup.md).
 *
 * Viewer:  GET  tv/catchup/:channelId            past airings page + status
 *          POST tv/catchup/playback              {channelId, programmeId, qualityCap?}
 *          POST/DELETE tv/catchup/session/:id    renew (playing or paused) / close
 *          GET/HEAD tv/catchup/stream/:id        lease-bound playlists and media
 * Admin:   GET  manage/tv-catchup                status (no provider contact)
 *          GET  manage/tv-catchup/reviews/:id    one review's state (exact retry)
 *          POST manage/tv-catchup/reviews        {channelId, revision, windowHours}
 *          POST manage/tv-catchup/reviews/:id/confirm|cancel   {}
 *          POST manage/tv-catchup/decisions/:id/disable        {}
 */
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import { Store, fail } from './store.ts'
import {
  cancelCatchupReview,
  catchupAdministrator,
  catchupManagement,
  catchupPage,
  catchupReview,
  catchupStream,
  confirmCatchup,
  disableCatchup,
  reviewCatchup,
  startCatchup,
  touchCatchup,
} from './tv-catchup.ts'

const ID = /^[a-f0-9]{32}$/
const CHANNEL = /^(?:tv|demo)-[a-z0-9-]{1,40}$/
export function isCatchupPath(path: string) {
  return (
    path.startsWith('tv/catchup/') ||
    path === 'manage/tv-catchup' ||
    path.startsWith('manage/tv-catchup/')
  )
}
export async function routeCatchup(context: {
  store: Store
  current: Profile
  fresh: () => Profile
  device: string
  method: string
  path: string
  query: URLSearchParams
  request: Request
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
}): Promise<{ body: unknown; status: number } | Response | null> {
  const { store, current, fresh, device, method, path, query, request, parse } = context
  if (!isCatchupPath(path)) return null
  const ok = (body: unknown, status = 200) => ({ body, status })
  if (path.startsWith('manage/tv-catchup')) {
    // Uniform refusal before any body is read; every write repeats it after.
    catchupAdministrator(store, fresh)
    const rest = path.slice('manage/tv-catchup'.length).replace(/^\//, '')
    if (method === 'GET' && !rest) return ok(await catchupManagement(store, fresh, query))
    if ([...query.keys()].length) fail(400, 'Catch-up settings requests take no query parameters.')
    const review = /^reviews\/([a-f0-9]{32})(?:\/(confirm|cancel))?$/.exec(rest)
    if (method === 'GET' && review && !review[2]) return ok(catchupReview(store, fresh, review[1]))
    if (method !== 'POST') return fail(404, 'Unknown catch-up settings endpoint.')
    if (rest === 'reviews') {
      const input = await parse(
        z
          .object({
            channelId: z.string().regex(CHANNEL),
            revision: z.string().regex(ID),
            windowHours: z.number().int().min(1).max(720),
          })
          .strict(),
      )
      return ok(reviewCatchup(store, fresh, input), 201)
    }
    if (review?.[2]) {
      await parse(z.object({}).strict())
      return ok(
        review[2] === 'confirm'
          ? confirmCatchup(store, fresh, review[1])
          : cancelCatchupReview(store, fresh, review[1]),
      )
    }
    const disable = /^decisions\/([a-f0-9]{32})\/disable$/.exec(rest)
    if (disable) {
      await parse(z.object({}).strict())
      return ok(disableCatchup(store, fresh, disable[1]))
    }
    return fail(404, 'Unknown catch-up settings endpoint.')
  }
  const [, , section, target, extra] = path.split('/')
  if (extra !== undefined) return fail(404, 'Unknown catch-up endpoint.')
  if (section === 'playback' && !target && method === 'POST') {
    const input = await parse(
      z
        .object({
          channelId: z.string().regex(CHANNEL),
          programmeId: z.string().min(1).max(200),
          qualityCap: z.number().int().min(1).max(2160).nullable().optional(),
        })
        .strict(),
    )
    // The profile is re-resolved after the body: never the pre-await one.
    return ok(await startCatchup(store, fresh, device, input, request.signal))
  }
  if (section === 'session' && target && ID.test(target) && ['POST', 'DELETE'].includes(method)) {
    if (method === 'POST') await parse(z.object({}).strict())
    return ok(touchCatchup(store, fresh(), device, target, method === 'DELETE'))
  }
  if (section === 'stream' && target && ID.test(target) && ['GET', 'HEAD'].includes(method))
    return catchupStream(store, current, device, target, request)
  if (section && CHANNEL.test(section) && !target && method === 'GET')
    return ok(await catchupPage(store, fresh, section, query))
  return fail(404, 'Unknown catch-up endpoint.')
}
