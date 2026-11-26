import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import { Store, fail } from './store.ts'
import { requireManager } from './domain.ts'
import { confirmKeepRelease, keepMedia, mediaKeepStatus, previewKeepRelease } from './media-keep.ts'

/** Metadata-only routes. No lifecycle worker or filesystem operation is started. */
export async function routeMediaKeep(context: {
  store: Store
  fresh: () => Profile
  method: string
  path: string
  query: URLSearchParams
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
}): Promise<{ body: unknown; status: number } | null> {
  const { store, fresh, method, path, query, parse } = context
  const base = 'manage/media-keep'
  if (path !== base && !path.startsWith(`${base}/`)) return null
  // Refuse before consuming a body. Each write repeats fresh authority inside
  // its transaction after the body/SQLite lock wait.
  const actor = fresh()
  if (actor.accountId === 'demo-household')
    fail(403, 'Demo profiles cannot manage permanent media protections.')
  requireManager(store, actor, true)
  if (method === 'GET' && path === base) {
    const keys = [...query.keys()]
    if (
      keys.length !== 2 ||
      query.getAll('kind').length !== 1 ||
      query.getAll('id').length !== 1 ||
      keys.some((key) => key !== 'kind' && key !== 'id')
    )
      fail(400, 'Choose one native media protection scope.')
    return {
      status: 200,
      body: mediaKeepStatus(store, fresh, { kind: query.get('kind'), id: query.get('id') }),
    }
  }
  if ([...query.keys()].length) fail(400, 'Media protection writes take no query parameters.')
  if (method === 'POST' && path === `${base}/keep`) {
    const input = await parse(z.unknown())
    const receipt = keepMedia(store, fresh, input)
    return { status: receipt.replayed ? 200 : 201, body: receipt }
  }
  if (method === 'POST' && path === `${base}/release-previews`) {
    const input = await parse(z.unknown())
    return { status: 201, body: previewKeepRelease(store, fresh, input) }
  }
  const confirm = path.match(/^manage\/media-keep\/release-previews\/([a-f0-9]{32})\/confirm$/)
  if (method === 'POST' && confirm) {
    const input = await parse(z.unknown())
    return { status: 200, body: confirmKeepRelease(store, fresh, confirm[1], input) }
  }
  return fail(404, 'Unknown media protection endpoint.')
}
