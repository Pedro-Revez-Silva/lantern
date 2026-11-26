/**
 * Isolated private router for reviewed recording media hide and recovery
 * (docs/recording-lifecycle.md). Unrestricted native server administrators
 * only; everyone else receives one uniform refusal before any body is read.
 * Accepts only server-issued ids: never paths, asset hashes or claim owners.
 */
import { RECORDING_LIFECYCLE_LIMITS, RECORDING_LIFECYCLE_PATH } from '../lib/recording-lifecycle.ts'
import type { Profile } from '../lib/types.ts'
import { Store, fail } from './store.ts'
import {
  confirmRecordingLifecyclePolicy,
  confirmRecordingReview,
  previewRecordingHide,
  previewRecordingLifecyclePolicy,
  previewRecordingRecovery,
  recordingLifecycleAdministrator,
  recordingLifecycleOperation,
  pauseRecordingLifecycleIfNeeded,
  recordingLifecycleRecording,
  recordingLifecycleStatus,
} from './recording-lifecycle.ts'

const BASE = RECORDING_LIFECYCLE_PATH
const LIMIT = RECORDING_LIFECYCLE_LIMITS.body

/** Actual UTF-8 bytes, bounded while streaming (Content-Length is not trusted); malformed or empty bodies refuse. */
export async function strictRecordingLifecycleBody(request: Request): Promise<unknown> {
  const declared = request.headers.get('content-length')
  if (declared !== null && (!/^\d{1,9}$/.test(declared) || Number(declared) > LIMIT))
    fail(413, 'Request too large.')
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = request.body?.getReader()
  if (reader)
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > LIMIT) {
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
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes))
  } catch {
    return fail(400, 'Check the recording media action fields.')
  }
}

type Context = {
  store: Store
  fresh: () => Profile
  method: string
  path: string
  query: URLSearchParams
  request: Request
}
export async function routeRecordingLifecycle(
  context: Context,
): Promise<{ body: unknown; status: number } | null> {
  const { store, fresh, method, path } = context
  if (path !== BASE && !path.startsWith(`${BASE}/`)) return null
  let result
  try {
    result = await dispatch(context)
  } finally {
    // A body or authority refusal can precede the producer's policy check.
    // Keep the refusal intact if the pause write fails; its revision stays
    // remembered for the next attempt. This never settles media claims.
    try {
      pauseRecordingLifecycleIfNeeded(store)
    } catch {}
  }
  // The policy-only write can wait for another process. Refresh read authority
  // afterwards without turning an already committed POST into a false refusal.
  if (method === 'GET') recordingLifecycleAdministrator(store, fresh)
  return result
}

async function dispatch(context: Context): Promise<{ body: unknown; status: number }> {
  const { store, fresh, method, path, query, request } = context
  // Uniform refusal before consuming a body; every action repeats fresh
  // authority after the body, after the write lock and at commit.
  recordingLifecycleAdministrator(store, fresh)
  const rest = path.slice(BASE.length + 1)
  if ([...query.keys()].length) fail(400, 'Recording media requests take no query parameters.')
  if (method === 'GET') {
    if (rest === 'status') return { status: 200, body: recordingLifecycleStatus(store, fresh) }
    const recording = rest.match(/^recordings\/([a-f0-9]{32})$/)
    if (recording)
      return { status: 200, body: recordingLifecycleRecording(store, fresh, recording[1]) }
    const operation = rest.match(/^operations\/([a-f0-9]{32})$/)
    if (operation)
      return { status: 200, body: recordingLifecycleOperation(store, fresh, operation[1]) }
    return fail(404, 'Unknown recording media endpoint.')
  }
  if (method !== 'POST') return fail(404, 'Unknown recording media endpoint.')
  const routes: [
    RegExp,
    (match: RegExpMatchArray, input: unknown) => Promise<unknown> | unknown,
    number,
  ][] = [
    [/^policy-previews$/, (_, input) => previewRecordingLifecyclePolicy(store, fresh, input), 201],
    [
      /^policy-previews\/([a-f0-9]{32})\/confirm$/,
      (m, input) => confirmRecordingLifecyclePolicy(store, fresh, m[1], input),
      200,
    ],
    [/^hide-previews$/, (_, input) => previewRecordingHide(store, fresh, input), 201],
    [
      /^hide-previews\/([a-f0-9]{32})\/confirm$/,
      (m, input) => confirmRecordingReview(store, fresh, 'hide', m[1], input),
      200,
    ],
    [/^recovery-previews$/, (_, input) => previewRecordingRecovery(store, fresh, input), 201],
    [
      /^recovery-previews\/([a-f0-9]{32})\/confirm$/,
      (m, input) => confirmRecordingReview(store, fresh, 'recover', m[1], input),
      200,
    ],
  ]
  for (const [pattern, run, status] of routes) {
    const match = rest.match(pattern)
    if (!match) continue
    const input = await strictRecordingLifecycleBody(request)
    return { status, body: await run(match, input) }
  }
  return fail(404, 'Unknown recording media endpoint.')
}
