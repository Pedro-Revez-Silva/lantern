/**
 * Isolated private router for reviewed recording retention
 * (docs/recording-retention.md). Unrestricted native server administrators
 * only: everyone else receives one uniform refusal before any query, body,
 * name or count is read. Authority is checked again after the body, inside
 * every write and just before the response. Accepts only server-issued ids.
 */
import { RECORDING_RETENTION_PATH } from '../lib/recording-retention.ts'
import type { Profile } from '../lib/types.ts'
import { Store, fail } from './store.ts'
import { strictRecordingLifecycleBody } from './recording-lifecycle-http.ts'
import {
  confirmRecordingRetentionHide,
  confirmRecordingRetentionPolicy,
  dismissRecordingRetentionProposal,
  previewRecordingRetentionHide,
  previewRecordingRetentionPolicy,
  recordingRetentionAdministrator,
  recordingRetentionOwners,
  pauseRecordingRetentionIfNeeded,
  recordingRetentionPolicyReview,
  recordingRetentionProposal,
  recordingRetentionProposals,
  recordingRetentionReview,
  recordingRetentionStatus,
} from './recording-retention.ts'

const BASE = RECORDING_RETENTION_PATH

/** Only `cursor`, once, and only where an endpoint pages. */
function cursorOnly(query: URLSearchParams, allowed: boolean) {
  const keys = [...query.keys()]
  if (!keys.length) return null
  if (!allowed || keys.length !== 1 || keys[0] !== 'cursor')
    fail(400, 'Check the recording retention request.')
  const value = query.get('cursor')!
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) fail(400, 'Check the recording retention request.')
  return value
}

export async function routeRecordingRetention(context: {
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
    // Uniform refusal before consuming a query, a body or any fact.
    recordingRetentionAdministrator(store, fresh)
    const rest = path.slice(BASE.length + 1)
    const answer = (status: number, body: unknown) => {
      recordingRetentionAdministrator(store, fresh)
      return { status, body }
    }
    if (method === 'GET') {
      if (rest === 'status') {
        cursorOnly(query, false)
        return answer(200, recordingRetentionStatus(store, fresh))
      }
      if (rest === 'owners')
        return answer(200, recordingRetentionOwners(store, fresh, cursorOnly(query, true)))
      if (rest === 'proposals')
        return answer(200, recordingRetentionProposals(store, fresh, cursorOnly(query, true)))
      const proposal = rest.match(/^proposals\/([a-f0-9]{32})$/)
      if (proposal)
        return answer(
          200,
          recordingRetentionProposal(store, fresh, proposal[1], cursorOnly(query, true)),
        )
      cursorOnly(query, false)
      const policy = rest.match(/^policy-previews\/([a-f0-9]{32})$/)
      if (policy) return answer(200, recordingRetentionPolicyReview(store, fresh, policy[1]))
      const review = rest.match(/^reviews\/([a-f0-9]{32})$/)
      if (review) return answer(200, recordingRetentionReview(store, fresh, review[1]))
      return fail(404, 'Unknown recording retention endpoint.')
    }
    if (method !== 'POST') return fail(404, 'Unknown recording retention endpoint.')
    if ([...query.keys()].length) fail(400, 'Recording retention writes take no query parameters.')
    const routes: [
      RegExp,
      (match: RegExpMatchArray, input: unknown) => Promise<unknown> | unknown,
      number,
    ][] = [
      [
        /^policy-previews$/,
        (_, input) => previewRecordingRetentionPolicy(store, fresh, input),
        201,
      ],
      [
        /^policy-previews\/([a-f0-9]{32})\/confirm$/,
        (m, input) => confirmRecordingRetentionPolicy(store, fresh, m[1], input),
        200,
      ],
      [/^review-previews$/, (_, input) => previewRecordingRetentionHide(store, fresh, input), 201],
      [
        /^review-previews\/([a-f0-9]{32})\/confirm$/,
        (m, input) => confirmRecordingRetentionHide(store, fresh, m[1], input),
        200,
      ],
      [
        /^proposals\/([a-f0-9]{32})\/dismiss$/,
        (m, input) => dismissRecordingRetentionProposal(store, fresh, m[1], input),
        200,
      ],
    ]
    for (const [pattern, run, status] of routes) {
      const match = rest.match(pattern)
      if (!match) continue
      const input = await strictRecordingLifecycleBody(request)
      // Fresh again after the streamed body.
      recordingRetentionAdministrator(store, fresh)
      const body = await run(match, input)
      return answer(status, body)
    }
    return fail(404, 'Unknown recording retention endpoint.')
  } finally {
    // Authority/body refusals can happen before a producer observes dependencies.
    // Persist the matching policy pause without creating schema or replacing
    // the original response; a failed write keeps the existing observation.
    try {
      pauseRecordingRetentionIfNeeded(store)
    } catch {}
  }
}
