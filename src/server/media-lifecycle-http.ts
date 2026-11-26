/**
 * Isolated private router for reviewed library quarantine and recovery
 * (docs/library-quarantine.md). Unrestricted native server administrators
 * only; everyone else receives one uniform refusal before any body is read.
 * HTTP is never deletion permission and accepts no paths or coordinates.
 */
import { LIBRARY_ID_PATTERN } from '../lib/library-sources.ts'
import type { Profile } from '../lib/types.ts'
import { Store, fail } from './store.ts'
import { resolveLibraries } from './library-sources.ts'
import {
  confirmLifecyclePolicy,
  lifecycleAdministrator,
  previewLifecyclePolicy,
} from './media-lifecycle-policy.ts'
import {
  confirmLibraryAction,
  lifecycleOperation,
  lifecycleOperations,
  previewLibraryQuarantine,
  previewLibraryRecovery,
  quarantineCandidates,
} from './media-quarantine.ts'
import {
  confirmReconciliation,
  lifecycleStatus,
  previewReconciliation,
} from './media-quarantine-reconcile.ts'
import {
  confirmLibraryPurge,
  confirmPurgePolicy,
  previewLibraryPurge,
  previewPurgePolicy,
  purgePolicy,
  withPurgeFields,
} from './media-purge.ts'

export const LIFECYCLE_BODY_BYTES = 16384
const BASE = 'manage/media-lifecycle'

/** Actual UTF-8 bytes, bounded while streaming; malformed or empty bodies refuse. */
async function strictBody(request: Request): Promise<unknown> {
  const declared = request.headers.get('content-length')
  if (declared !== null && (!/^\d{1,9}$/.test(declared) || Number(declared) > LIFECYCLE_BODY_BYTES))
    fail(413, 'Request too large.')
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = request.body?.getReader()
  if (reader)
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > LIFECYCLE_BODY_BYTES) {
        await reader.cancel().catch(() => {})
        fail(413, 'Request too large.')
      }
      chunks.push(value)
    }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    return JSON.parse(text)
  } catch {
    return fail(400, 'Check the library recovery fields.')
  }
}
/** Exactly the named query keys, each at most once; required keys must be present. */
function strictQuery(query: URLSearchParams, required: string[], optional: string[] = []) {
  const keys = [...query.keys()]
  const allowed = new Set([...required, ...optional])
  if (
    keys.some((key) => !allowed.has(key)) ||
    new Set(keys).size !== keys.length ||
    required.some((key) => query.getAll(key).length !== 1)
  )
    fail(400, 'Check the library recovery query.')
  return (key: string) => query.get(key)
}
function library(store: Store, value: string | null) {
  if (!value || !LIBRARY_ID_PATTERN.test(value))
    return fail(400, 'Check the library recovery query.')
  if (!resolveLibraries(store).libraries.some((l) => l.id === value))
    fail(404, 'Library recovery is unavailable.')
  return value
}

export async function routeMediaLifecycle(context: {
  store: Store
  fresh: () => Profile
  method: string
  path: string
  query: URLSearchParams
  request: Request
}): Promise<{ body: unknown; status: number } | null> {
  const { store, fresh, method, path, query, request } = context
  if (path !== BASE && !path.startsWith(`${BASE}/`)) return null
  // Uniform refusal before consuming a body; every action repeats fresh
  // authority after the body and inside its own transactions.
  lifecycleAdministrator(store, fresh)
  const rest = path.slice(BASE.length + 1)
  if (method === 'GET') {
    if (rest === 'status') {
      strictQuery(query, [])
      const status = await lifecycleStatus(store, fresh)
      return { status: 200, body: { ...status, purge: purgePolicy(store) } }
    }
    if (rest === 'candidates') {
      const get = strictQuery(query, ['library'], ['cursor'])
      return {
        status: 200,
        body: quarantineCandidates(store, fresh, library(store, get('library')), get('cursor')),
      }
    }
    if (rest === 'operations') {
      const get = strictQuery(query, ['library'], ['cursor'])
      const page = lifecycleOperations(store, fresh, library(store, get('library')), get('cursor'))
      return {
        status: 200,
        body: { ...page, items: page.items.map((op) => withPurgeFields(store, op)) },
      }
    }
    const operation = rest.match(/^operations\/([a-f0-9]{32})$/)
    if (operation) {
      strictQuery(query, [])
      return {
        status: 200,
        body: withPurgeFields(store, lifecycleOperation(store, fresh, operation[1])),
      }
    }
    return fail(404, 'Unknown library recovery endpoint.')
  }
  if (method !== 'POST') return fail(404, 'Unknown library recovery endpoint.')
  if ([...query.keys()].length) fail(400, 'Library recovery writes take no query parameters.')
  const routes: [
    RegExp,
    (match: RegExpMatchArray, input: unknown) => Promise<unknown> | unknown,
    number,
  ][] = [
    [/^policy-previews$/, (_, input) => previewLifecyclePolicy(store, fresh, input), 201],
    [
      /^policy-previews\/([a-f0-9]{32})\/confirm$/,
      (m, input) => confirmLifecyclePolicy(store, fresh, m[1], input),
      200,
    ],
    [/^quarantine-previews$/, (_, input) => previewLibraryQuarantine(store, fresh, input), 201],
    [
      /^quarantine-previews\/([a-f0-9]{32})\/confirm$/,
      (m, input) => confirmLibraryAction(store, fresh, 'quarantine', m[1], input),
      200,
    ],
    [/^recovery-previews$/, (_, input) => previewLibraryRecovery(store, fresh, input), 201],
    [
      /^recovery-previews\/([a-f0-9]{32})\/confirm$/,
      (m, input) => confirmLibraryAction(store, fresh, 'recover', m[1], input),
      200,
    ],
    [/^purge-policy-previews$/, (_, input) => previewPurgePolicy(store, fresh, input), 201],
    [
      /^purge-policy-previews\/([a-f0-9]{32})\/confirm$/,
      (m, input) => confirmPurgePolicy(store, fresh, m[1], input),
      200,
    ],
    [/^purge-previews$/, (_, input) => previewLibraryPurge(store, fresh, input), 201],
    [
      /^purge-previews\/([a-f0-9]{32})\/confirm$/,
      (m, input) => confirmLibraryPurge(store, fresh, m[1], input),
      200,
    ],
    [/^reconciliation-previews$/, (_, input) => previewReconciliation(store, fresh, input), 201],
    [
      /^reconciliation-previews\/([a-f0-9]{32})\/confirm$/,
      (m, input) => confirmReconciliation(store, fresh, m[1], input),
      200,
    ],
  ]
  for (const [pattern, run, status] of routes) {
    const match = rest.match(pattern)
    if (!match) continue
    const input = await strictBody(request)
    return { status, body: await run(match, input) }
  }
  return fail(404, 'Unknown library recovery endpoint.')
}
