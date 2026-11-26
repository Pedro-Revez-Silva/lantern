/**
 * Isolated private router for reviewed orphan staging, recovery and
 * reconciliation of recording archive media (docs/recording-orphan-workflow.md).
 * Unrestricted native server administrators only; everyone else receives one
 * uniform refusal before any body is read. Accepts exact asset ids and
 * server-issued ids only: never paths, devices, owners, journals or purposes.
 */
import { RECORDING_ORPHAN_PATH } from '../lib/recording-orphans.ts'
import type { Profile } from '../lib/types.ts'
import { Store, fail } from './store.ts'
import { recordingLifecycleAdministrator } from './recording-lifecycle.ts'
import { strictRecordingLifecycleBody } from './recording-lifecycle-http.ts'
// candidate-browser island import (docs/recording-orphan-candidates.md)
import { recordingOrphanCandidates } from './recording-orphan-candidates.ts'
import {
  confirmRecordingOrphanPolicy,
  confirmRecordingOrphanReconcile,
  confirmRecordingOrphanRecovery,
  confirmRecordingOrphanStage,
  previewRecordingOrphanPolicy,
  previewRecordingOrphanReconcile,
  previewRecordingOrphanRecovery,
  previewRecordingOrphanStage,
  recordingOrphanOperation,
  recordingOrphanOperations,
  recordingOrphanPolicy,
  recordingOrphanStatus,
} from './recording-orphan-workflow.ts'

const BASE = RECORDING_ORPHAN_PATH

export async function routeRecordingOrphans(context: {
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
    // Only bounded archive browsing takes a query (its opaque cursor), parsed
    // after authority by its own strict reader; every other request takes none.
    const browse = method === 'GET' && rest === 'candidates'
    if (!browse && [...query.keys()].length)
      fail(400, 'Orphan media requests take no query parameters.')
    if (method === 'GET') {
      if (browse) return { status: 200, body: await recordingOrphanCandidates(store, fresh, query) }
      if (rest === 'status') return { status: 200, body: recordingOrphanStatus(store, fresh) }
      if (rest === 'operations')
        return { status: 200, body: recordingOrphanOperations(store, fresh) }
      const operation = rest.match(/^operations\/([a-f0-9]{32})$/)
      if (operation)
        return { status: 200, body: recordingOrphanOperation(store, fresh, operation[1]) }
      return fail(404, 'Unknown orphan media endpoint.')
    }
    if (method !== 'POST') return fail(404, 'Unknown orphan media endpoint.')
    const routes: [RegExp, (m: RegExpMatchArray, input: unknown) => unknown, number][] = [
      [/^policy-previews$/, (_, input) => previewRecordingOrphanPolicy(store, fresh, input), 201],
      [
        /^policy-previews\/([a-f0-9]{32})\/confirm$/,
        (m, input) => confirmRecordingOrphanPolicy(store, fresh, m[1], input),
        200,
      ],
      [/^stage-previews$/, (_, input) => previewRecordingOrphanStage(store, fresh, input), 201],
      [
        /^stage-previews\/([a-f0-9]{32})\/confirm$/,
        (m, input) => confirmRecordingOrphanStage(store, fresh, m[1], input),
        200,
      ],
      [
        /^recovery-previews$/,
        (_, input) => previewRecordingOrphanRecovery(store, fresh, input),
        201,
      ],
      [
        /^recovery-previews\/([a-f0-9]{32})\/confirm$/,
        (m, input) => confirmRecordingOrphanRecovery(store, fresh, m[1], input),
        200,
      ],
      [
        /^reconcile-previews$/,
        (_, input) => previewRecordingOrphanReconcile(store, fresh, input),
        201,
      ],
      [
        /^reconcile-previews\/([a-f0-9]{32})\/confirm$/,
        (m, input) => confirmRecordingOrphanReconcile(store, fresh, m[1], input),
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
    return fail(404, 'Unknown orphan media endpoint.')
  } finally {
    // A refusal after waiting for the request body can precede the producer's
    // own cleanup. Record the activating administrator's observed dependency
    // loss even then, without creating a schema or masking the original reply.
    // Failed writes keep the existing revision-bound pause observation.
    try {
      recordingOrphanPolicy(store)
    } catch {}
  }
}
