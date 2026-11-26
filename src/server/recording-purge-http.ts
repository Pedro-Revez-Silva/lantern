/**
 * Isolated private router for reviewed recording permanent removal
 * (docs/recording-purge.md). Unrestricted native server administrators only;
 * everyone else receives one uniform refusal before any body is read. Accepts
 * only server-issued ids: never paths, asset hashes, journal facts or owners.
 */
import { RECORDING_PURGE_PATH } from '../lib/recording-purge.ts'
import type { Profile } from '../lib/types.ts'
import { Store, fail } from './store.ts'
import { recordingLifecycleAdministrator } from './recording-lifecycle.ts'
import { strictRecordingLifecycleBody } from './recording-lifecycle-http.ts'
import {
  confirmRecordingPurge,
  confirmRecordingPurgePolicy,
  confirmRecordingPurgeReconcile,
  previewRecordingPurge,
  previewRecordingPurgeContinuation,
  previewRecordingPurgePolicy,
  previewRecordingPurgeReconcile,
  recordingPurgeOperation,
  recordingPurgeRecording,
  recordingPurgeStatus,
} from './recording-purge.ts'
import {
  confirmRecordingPurgeReturn,
  previewRecordingPurgeReturn,
  recordingPurgeReturn,
} from './recording-purge-return.ts'

const BASE = RECORDING_PURGE_PATH

export async function routeRecordingPurge(context: {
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
  // authority after the body, the archive lock, claim waits and at commit.
  recordingLifecycleAdministrator(store, fresh)
  const rest = path.slice(BASE.length + 1)
  if ([...query.keys()].length) fail(400, 'Recording removal requests take no query parameters.')
  if (method === 'GET') {
    if (rest === 'status') return { status: 200, body: recordingPurgeStatus(store, fresh) }
    const recording = rest.match(/^recordings\/([a-f0-9]{32})$/)
    if (recording) return { status: 200, body: recordingPurgeRecording(store, fresh, recording[1]) }
    const operation = rest.match(/^operations\/([a-f0-9]{32})$/)
    if (operation) return { status: 200, body: recordingPurgeOperation(store, fresh, operation[1]) }
    const returned = rest.match(/^returns\/([a-f0-9]{32})$/)
    if (returned) return { status: 200, body: recordingPurgeReturn(store, fresh, returned[1]) }
    return fail(404, 'Unknown recording removal endpoint.')
  }
  if (method !== 'POST') return fail(404, 'Unknown recording removal endpoint.')
  const routes: [RegExp, (m: RegExpMatchArray, input: unknown) => unknown, number][] = [
    [/^policy-previews$/, (_, input) => previewRecordingPurgePolicy(store, fresh, input), 201],
    [
      /^policy-previews\/([a-f0-9]{32})\/confirm$/,
      (m, input) => confirmRecordingPurgePolicy(store, fresh, m[1], input),
      200,
    ],
    [/^purge-previews$/, (_, input) => previewRecordingPurge(store, fresh, input), 201],
    [
      /^purge-previews\/([a-f0-9]{32})\/confirm$/,
      (m, input) => confirmRecordingPurge(store, fresh, 'purge', m[1], input),
      200,
    ],
    [
      /^continue-previews$/,
      (_, input) => previewRecordingPurgeContinuation(store, fresh, input),
      201,
    ],
    [
      /^continue-previews\/([a-f0-9]{32})\/confirm$/,
      (m, input) => confirmRecordingPurge(store, fresh, 'continue', m[1], input),
      200,
    ],
    [/^return-previews$/, (_, input) => previewRecordingPurgeReturn(store, fresh, input), 201],
    [
      /^return-previews\/([a-f0-9]{32})\/confirm$/,
      (m, input) => confirmRecordingPurgeReturn(store, fresh, m[1], input),
      200,
    ],
    [
      /^reconcile-previews$/,
      (_, input) => previewRecordingPurgeReconcile(store, fresh, input),
      201,
    ],
    [
      /^reconcile-previews\/([a-f0-9]{32})\/confirm$/,
      (m, input) => confirmRecordingPurgeReconcile(store, fresh, m[1], input),
      200,
    ],
  ]
  for (const [pattern, run, status] of routes) {
    const match = rest.match(pattern)
    if (!match) continue
    const input = await strictRecordingLifecycleBody(request)
    return { status, body: await run(match, input) }
  }
  return fail(404, 'Unknown recording removal endpoint.')
}
