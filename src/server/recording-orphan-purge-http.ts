/**
 * Isolated private router for reviewed permanent removal of staged recording
 * orphan media (docs/recording-orphan-purge.md). Unrestricted native server
 * administrators only; everyone else receives one uniform refusal before any
 * body is read. Accepts exact asset ids and server-issued ids, revisions and
 * digests only: never paths, devices, owners, journals, helper commands,
 * identities or purposes. No query parameters.
 */
import { RECORDING_ORPHAN_PURGE_PATH } from '../lib/recording-orphan-purge.ts'
import type { Profile } from '../lib/types.ts'
import { Store, fail } from './store.ts'
import { recordingLifecycleAdministrator } from './recording-lifecycle.ts'
import { strictRecordingLifecycleBody } from './recording-lifecycle-http.ts'
import {
  confirmRecordingOrphanPurge,
  confirmRecordingOrphanPurgePolicy,
  confirmRecordingOrphanPurgeReconcile,
  previewRecordingOrphanPurge,
  previewRecordingOrphanPurgePolicy,
  previewRecordingOrphanPurgeReconcile,
  recordingOrphanPurgeCandidates,
  recordingOrphanPurgeOperation,
  recordingOrphanPurgeOperations,
  recordingOrphanPurgePolicy,
  recordingOrphanPurgeStatus,
} from './recording-orphan-purge.ts'

const BASE = RECORDING_ORPHAN_PURGE_PATH

export async function routeRecordingOrphanPurge(context: {
  store: Store
  fresh: () => Profile
  method: string
  path: string
  query: URLSearchParams
  request: Request
}): Promise<{ body: unknown; status: number } | null> {
  const { store, fresh, method, path, query, request } = context
  if (path !== BASE && !path.startsWith(`${BASE}/`)) return null
  try {
    // Uniform refusal before consuming a body; every action repeats fresh
    // authority after the body, the archive lock, claim waits and the reply.
    recordingLifecycleAdministrator(store, fresh)
    const rest = path.slice(BASE.length + 1)
    if ([...query.keys()].length)
      fail(400, 'Orphan media removal requests take no query parameters.')
    if (method === 'GET') {
      if (rest === 'status') return { status: 200, body: recordingOrphanPurgeStatus(store, fresh) }
      if (rest === 'operations')
        return { status: 200, body: recordingOrphanPurgeOperations(store, fresh) }
      if (rest === 'candidates')
        return { status: 200, body: recordingOrphanPurgeCandidates(store, fresh) }
      const operation = rest.match(/^operations\/([a-f0-9]{32})$/)
      if (operation)
        return { status: 200, body: recordingOrphanPurgeOperation(store, fresh, operation[1]) }
      return fail(404, 'Unknown orphan media removal endpoint.')
    }
    if (method !== 'POST') return fail(404, 'Unknown orphan media removal endpoint.')
    const routes: [RegExp, (m: RegExpMatchArray, input: unknown) => unknown, number][] = [
      [
        /^policy-previews$/,
        (_, input) => previewRecordingOrphanPurgePolicy(store, fresh, input),
        201,
      ],
      [
        /^policy-previews\/([a-f0-9]{32})\/confirm$/,
        (m, input) => confirmRecordingOrphanPurgePolicy(store, fresh, m[1], input),
        200,
      ],
      [/^purge-previews$/, (_, input) => previewRecordingOrphanPurge(store, fresh, input), 201],
      [
        /^purge-previews\/([a-f0-9]{32})\/confirm$/,
        (m, input) => confirmRecordingOrphanPurge(store, fresh, m[1], input),
        200,
      ],
      [
        /^reconcile-previews$/,
        (_, input) => previewRecordingOrphanPurgeReconcile(store, fresh, input),
        201,
      ],
      [
        /^reconcile-previews\/([a-f0-9]{32})\/confirm$/,
        (m, input) => confirmRecordingOrphanPurgeReconcile(store, fresh, m[1], input),
        200,
      ],
    ]
    for (const [pattern, run, status] of routes) {
      const match = rest.match(pattern)
      if (!match) continue
      const input = await strictRecordingLifecycleBody(request)
      // The body read can wait on the client: authority again before any work.
      recordingLifecycleAdministrator(store, fresh)
      const body = await run(match, input)
      recordingLifecycleAdministrator(store, fresh)
      return { status, body }
    }
    return fail(404, 'Unknown orphan media removal endpoint.')
  } finally {
    // Even an authority refusal before dispatch must remember a dependency
    // loss observed during the body read. This checks the stored activating
    // administrator, creates no schema when off, and never enables a policy.
    // A failed pause write retains its revision-bound observation for retry;
    // preserve the original request's result in that case.
    try {
      recordingOrphanPurgePolicy(store)
    } catch {}
  }
}
