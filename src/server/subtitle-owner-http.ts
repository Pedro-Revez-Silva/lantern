import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import { SUBTITLE_OWNER_PATH } from '../lib/subtitle-owner.ts'
import { Store, fail } from './store.ts'
import { requireManager } from './domain.ts'
import {
  cancelSubtitleOwnerRequest,
  confirmSubtitleOwnerReview,
  createSubtitleOwnerReview,
  reconcileSubtitleOwnerRequest,
  setSubtitleOwnerPolicy,
  subtitleOwnerChoices,
  subtitleOwnerRequest,
  subtitleOwnerRequests,
  subtitleOwnerStatus,
} from './subtitle-owner.ts'

const ID = /^[a-zA-Z0-9._:-]{1,100}$/

/**
 * Native administrator routes. Clients send native ids only: never a path,
 * executable, flag, credential, owner identifier or trusted purpose.
 */
export async function routeSubtitleOwner(context: {
  store: Store
  fresh: () => Profile
  method: string
  path: string
  query: URLSearchParams
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
}): Promise<{ body: unknown; status: number } | null> {
  const { store, fresh, method, path, query, parse } = context
  const base = SUBTITLE_OWNER_PATH
  if (path !== base && !path.startsWith(`${base}/`)) return null
  // Refuse before consuming a body; every operation repeats fresh authority.
  const actor = fresh()
  if (actor.accountId === 'demo-household')
    fail(403, 'Demo profiles cannot manage subtitle owner requests.')
  requireManager(store, actor, true)
  const keys = [...query.keys()]
  const only = (...allowed: string[]) => {
    if (keys.some((k) => !allowed.includes(k)) || keys.some((k) => query.getAll(k).length !== 1))
      fail(400, 'Check the fields and try again.')
  }
  if (method === 'GET' && path === base) {
    only()
    return { status: 200, body: await subtitleOwnerStatus(store, fresh) }
  }
  if (method === 'GET' && path === `${base}/files`) {
    only('title', 'episode', 'file')
    const titleId = query.get('title'),
      episodeId = query.get('episode'),
      fileId = query.get('file')
    if (
      !titleId ||
      !ID.test(titleId) ||
      !fileId ||
      !ID.test(fileId) ||
      (episodeId !== null && !ID.test(episodeId))
    )
      fail(400, 'Choose a version.')
    return {
      status: 200,
      body: await subtitleOwnerChoices(store, fresh, {
        titleId: titleId!,
        episodeId,
        fileId: fileId!,
      }),
    }
  }
  if (method === 'GET' && path === `${base}/requests`) {
    only('file', 'cursor')
    const fileId = query.get('file')
    if (!fileId || !ID.test(fileId)) fail(400, 'Choose a version.')
    return {
      status: 200,
      body: subtitleOwnerRequests(store, fresh, { fileId: fileId!, cursor: query.get('cursor') }),
    }
  }
  const one = path.match(
    /^manage\/subtitle-owner\/requests\/([a-f0-9]{32})(?:\/(confirm|cancel|reconcile))?$/,
  )
  if (method === 'GET' && one && !one[2]) {
    only()
    return { status: 200, body: subtitleOwnerRequest(store, fresh, one[1]) }
  }
  only()
  if (method === 'POST' && path === `${base}/policy`)
    return {
      status: 200,
      body: await setSubtitleOwnerPolicy(store, fresh, await parse(z.unknown())),
    }
  if (method === 'POST' && path === `${base}/reviews`)
    return await createSubtitleOwnerReview(store, fresh, await parse(z.unknown()))
  if (method === 'POST' && one?.[2] === 'confirm')
    return await confirmSubtitleOwnerReview(store, fresh, one[1], await parse(z.unknown()))
  if (method === 'POST' && one?.[2] === 'cancel')
    return {
      status: 200,
      body: await cancelSubtitleOwnerRequest(store, fresh, one[1], await parse(z.unknown())),
    }
  if (method === 'POST' && one?.[2] === 'reconcile')
    return {
      status: 200,
      body: await reconcileSubtitleOwnerRequest(store, fresh, one[1], await parse(z.unknown())),
    }
  return fail(404, 'Unknown subtitle owner endpoint.')
}
