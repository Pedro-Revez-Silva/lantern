/**
 * Isolated private router for reviewed library retention
 * (docs/library-retention.md). Unrestricted native server administrators
 * only: everyone else receives one uniform refusal before any query, body,
 * name or count is read. Authority is checked again after the body, inside
 * every write and just before the response. Accepts only server-issued ids;
 * never a path, device or inode.
 */
import { LIBRARY_RETENTION_PATH } from '../lib/library-retention.ts'
import type { Profile } from '../lib/types.ts'
import { Store, fail } from './store.ts'
import { strictRecordingLifecycleBody } from './recording-lifecycle-http.ts'
import {
  confirmLibraryRetentionMove,
  confirmLibraryRetentionPolicy,
  dismissLibraryRetentionProposal,
  libraryRetentionAdministrator,
  libraryRetentionLibraries,
  libraryRetentionPolicyReview,
  libraryRetentionProposal,
  libraryRetentionProposals,
  libraryRetentionReview,
  libraryRetentionStatus,
  pauseLibraryRetentionIfNeeded,
  previewLibraryRetentionMove,
  previewLibraryRetentionPolicy,
} from './library-retention.ts'

const BASE = LIBRARY_RETENTION_PATH

/** Only `cursor`, once, and only where an endpoint pages. */
function cursorOnly(query: URLSearchParams, allowed: boolean) {
  const keys = [...query.keys()]
  if (!keys.length) return null
  if (!allowed || keys.length !== 1 || keys[0] !== 'cursor')
    fail(400, 'Check the library retention request.')
  const value = query.get('cursor')!
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) fail(400, 'Check the library retention request.')
  return value
}

export async function routeLibraryRetention(context: {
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
    libraryRetentionAdministrator(store, fresh)
    const rest = path.slice(BASE.length + 1)
    const answer = (status: number, body: unknown) => {
      libraryRetentionAdministrator(store, fresh)
      return { status, body }
    }
    if (method === 'GET') {
      if (rest === 'status') {
        cursorOnly(query, false)
        return answer(200, libraryRetentionStatus(store, fresh))
      }
      if (rest === 'libraries')
        return answer(200, libraryRetentionLibraries(store, fresh, cursorOnly(query, true)))
      if (rest === 'proposals')
        return answer(200, libraryRetentionProposals(store, fresh, cursorOnly(query, true)))
      const proposal = rest.match(/^proposals\/([a-f0-9]{32})$/)
      if (proposal)
        return answer(
          200,
          libraryRetentionProposal(store, fresh, proposal[1], cursorOnly(query, true)),
        )
      cursorOnly(query, false)
      const policy = rest.match(/^policy-previews\/([a-f0-9]{32})$/)
      if (policy) return answer(200, libraryRetentionPolicyReview(store, fresh, policy[1]))
      const review = rest.match(/^reviews\/([a-f0-9]{32})$/)
      if (review) return answer(200, libraryRetentionReview(store, fresh, review[1]))
      return fail(404, 'Unknown library retention endpoint.')
    }
    if (method !== 'POST') return fail(404, 'Unknown library retention endpoint.')
    if ([...query.keys()].length) fail(400, 'Library retention writes take no query parameters.')
    const routes: [
      RegExp,
      (match: RegExpMatchArray, input: unknown) => Promise<unknown> | unknown,
      number,
    ][] = [
      [/^policy-previews$/, (_, input) => previewLibraryRetentionPolicy(store, fresh, input), 201],
      [
        /^policy-previews\/([a-f0-9]{32})\/confirm$/,
        (m, input) => confirmLibraryRetentionPolicy(store, fresh, m[1], input),
        200,
      ],
      [/^review-previews$/, (_, input) => previewLibraryRetentionMove(store, fresh, input), 201],
      [
        /^review-previews\/([a-f0-9]{32})\/confirm$/,
        (m, input) => confirmLibraryRetentionMove(store, fresh, m[1], input),
        200,
      ],
      [
        /^proposals\/([a-f0-9]{32})\/dismiss$/,
        (m, input) => dismissLibraryRetentionProposal(store, fresh, m[1], input),
        200,
      ],
    ]
    for (const [pattern, run, status] of routes) {
      const match = rest.match(pattern)
      if (!match) continue
      const input = await strictRecordingLifecycleBody(request)
      // Fresh again after the streamed body.
      libraryRetentionAdministrator(store, fresh)
      const body = await run(match, input)
      return answer(status, body)
    }
    return fail(404, 'Unknown library retention endpoint.')
  } finally {
    // A refusal after a streamed body can precede the producer cleanup. Keep
    // the stored policy revision paused when its dependency loss was observed,
    // without creating schema or replacing the original response.
    try {
      pauseLibraryRetentionIfNeeded(store)
    } catch {}
  }
}
