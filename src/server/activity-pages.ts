/**
 * Bounded keyset pages for the Activity inbox, private viewing sessions and
 * media reports. Every page applies the current profile's ownership, age limit
 * and administrator checks in SQL before LIMIT, orders by (timestamp DESC, id
 * DESC) and returns an opaque cursor bound to that context. Paging never marks
 * anything read, never creates viewing sessions and never deletes rows. The
 * legacy list endpoints are unchanged. See docs/activity-paging.md.
 */
import type { MediaIssue, Profile } from '../lib/types.ts'
import {
  ACTIVITY_PAGE_DEFAULT,
  ACTIVITY_PAGE_MAX,
  type HistoryPage,
  type InboxPage,
  type IssuePage,
} from '../lib/activity-pages.ts'
import { Store, digest, fail, type Row } from './store.ts'
import { requireManager } from './domain.ts'
import { titleScopeSql } from './library-access.ts'
import { inboxItem, issueDto, issueRow, materializeInbox } from './activity.ts'
import { viewingSession } from './history.ts'

const CURSOR_VERSION = 1
const MAX_CURSOR_LENGTH = 512
const TIMESTAMP = /^[0-9][0-9T:.Z+\- ]{0,39}$/
const ROW_ID = /^[A-Za-z0-9_-]{1,100}$/

type Cursor = { at: string; id: string }
type Context = Record<string, unknown>

/** Accepts only an absent value (default page size) or an integer 1..100 written plainly. */
export function activityLimit(raw: string | null): number {
  if (raw === null) return ACTIVITY_PAGE_DEFAULT
  if (!/^[1-9][0-9]{0,2}$/.test(raw) || Number(raw) > ACTIVITY_PAGE_MAX)
    return fail(400, `Choose a page size between 1 and ${ACTIVITY_PAGE_MAX}.`)
  return Number(raw)
}
function scope(list: string, context: Context) {
  return digest(JSON.stringify([CURSOR_VERSION, list, context]))
}
function encodeCursor(list: string, context: Context, at: string, rowId: string) {
  return Buffer.from(
    JSON.stringify({ v: CURSOR_VERSION, s: scope(list, context), at, id: rowId }),
  ).toString('base64url')
}
/**
 * A malformed or tampered cursor is a 400. A well-formed cursor issued for a
 * different profile, age limit, administrator state or filter is a 409, so the
 * client restarts from the newest page instead of mixing contexts.
 */
function decodeCursor(list: string, context: Context, raw: string | null): Cursor | null {
  if (raw === null) return null
  let parsed: Record<string, unknown>
  try {
    if (!raw || raw.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error()
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      Object.keys(parsed).sort().join(',') !== 'at,id,s,v' ||
      parsed.v !== CURSOR_VERSION ||
      typeof parsed.s !== 'string' ||
      !/^[a-f0-9]{64}$/.test(parsed.s) ||
      typeof parsed.at !== 'string' ||
      !TIMESTAMP.test(parsed.at) ||
      typeof parsed.id !== 'string' ||
      !ROW_ID.test(parsed.id)
    )
      throw new Error()
  } catch {
    return fail(400, 'This activity page link is not valid. Start again from the newest entries.')
  }
  if (parsed.s !== scope(list, context))
    return fail(
      409,
      'This activity list changed for the current profile or filters. Start again from the newest entries.',
    )
  return { at: parsed.at as string, id: parsed.id as string }
}
/** `rows` holds up to limit+1 rows; the probe row only decides `more` and is never mapped. */
function page<T>(
  list: string,
  context: Context,
  rows: Row[],
  column: string,
  limit: number,
  map: (row: Row) => T,
) {
  const kept = rows.slice(0, limit),
    last = kept[kept.length - 1]
  const more = rows.length > limit
  return {
    items: kept.map(map),
    more,
    nextCursor: more && last ? encodeCursor(list, context, last[column], last.id) : null,
  }
}
const AGE = '(? IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?))'
const before = (column: string, key: string) =>
  `(? IS NULL OR ${column}<? OR (${column}=? AND ${key}<?))`
const cursorArgs = (cursor: Cursor | null) => [
  cursor?.at ?? null,
  cursor?.at ?? null,
  cursor?.at ?? null,
  cursor?.id ?? '',
]

/**
 * Inbox page. Only the first page materializes native events (as the legacy
 * inbox read does); older pages read existing rows. Nothing is marked read.
 */
export function inboxPage(
  store: Store,
  profile: Profile,
  options: { limit: number; cursor: string | null },
): InboxPage {
  const context = { profile: profile.id, ageLimit: profile.ageLimit }
  const cursor = decodeCursor('notifications', context, options.cursor)
  if (!cursor) materializeInbox(store, profile)
  const scope = titleScopeSql(store, profile)
  const rows = store.all(
    `SELECT n.*,t.name title_name FROM notifications n JOIN titles t ON t.id=n.title_id
    WHERE n.profile_id=? AND ${AGE} AND ${scope.sql} AND ${before('n.created_at', 'n.id')}
    ORDER BY n.created_at DESC,n.id DESC LIMIT ?`,
    profile.id,
    profile.ageLimit,
    profile.ageLimit,
    ...scope.params,
    ...cursorArgs(cursor),
    options.limit + 1,
  )
  const unread = store.one(
    `SELECT COUNT(*) n FROM notifications n JOIN titles t ON t.id=n.title_id WHERE n.profile_id=? AND n.read_at IS NULL AND ${AGE} AND ${scope.sql}`,
    profile.id,
    profile.ageLimit,
    profile.ageLimit,
    ...scope.params,
  )!.n as number
  return {
    unread,
    ...page('notifications', context, rows, 'created_at', options.limit, inboxItem),
  }
}

/** The current profile's own viewing sessions only; there is no administrator view. */
export function historyPage(
  store: Store,
  profile: Profile,
  options: { limit: number; cursor: string | null },
): HistoryPage {
  const context = { profile: profile.id, ageLimit: profile.ageLimit }
  const cursor = decodeCursor('history', context, options.cursor)
  const scope = titleScopeSql(store, profile)
  const rows = store.all(
    `SELECT v.*,t.name title_name,e.name episode_name,e.season,e.number FROM viewing_sessions v
    JOIN titles t ON t.id=v.title_id LEFT JOIN episodes e ON e.id=v.item_id
    WHERE v.profile_id=? AND ${AGE} AND ${scope.sql} AND ${before('v.updated_at', 'v.id')}
    ORDER BY v.updated_at DESC,v.id DESC LIMIT ?`,
    profile.id,
    profile.ageLimit,
    profile.ageLimit,
    ...scope.params,
    ...cursorArgs(cursor),
    options.limit + 1,
  )
  return page('history', context, rows, 'updated_at', options.limit, viewingSession)
}

/**
 * Reporter view (own reports) or, with `all`, the administrator view; the
 * administrator requirement is re-checked on every page.
 */
export function issuePage(
  store: Store,
  profile: Profile,
  options: { all: boolean; limit: number; cursor: string | null },
): IssuePage {
  if (options.all) requireManager(store, profile, true)
  const context = {
    profile: profile.id,
    account: profile.accountId,
    ageLimit: profile.ageLimit,
    all: options.all,
  }
  const cursor = decodeCursor('issues', context, options.cursor)
  const scope = titleScopeSql(store, profile)
  const rows = store.all(
    `SELECT i.id,i.updated_at FROM issues i JOIN titles t ON t.id=i.title_id
    WHERE (?=1 OR i.profile_id=?) AND ${AGE} AND ${scope.sql} AND ${before('i.updated_at', 'i.id')}
    ORDER BY i.updated_at DESC,i.id DESC LIMIT ?`,
    options.all ? 1 : 0,
    profile.id,
    profile.ageLimit,
    profile.ageLimit,
    ...scope.params,
    ...cursorArgs(cursor),
    options.limit + 1,
  )
  return {
    all: options.all,
    ...page('issues', context, rows, 'updated_at', options.limit, (r) =>
      issueDto(store, profile, issueRow(store, profile, r.id)),
    ),
  }
}

/** One report by ID with the same authorization as replying to it. */
export function issueDetail(store: Store, profile: Profile, issueId: string): MediaIssue {
  if (!ROW_ID.test(issueId)) fail(404, 'This report is not available for this profile.')
  return issueDto(store, profile, issueRow(store, profile, issueId))
}

/**
 * HTTP adapter for `GET /api/activity/{notifications,history,issues,issues/:id}`.
 * Returns null for paths outside `activity/`.
 */
export function routeActivityPages(context: {
  store: Store
  current: Profile
  method: string
  path: string
  query: URLSearchParams
}): { status: number; body: unknown } | null {
  const { store, current, method, path, query } = context
  if (path !== 'activity' && !path.startsWith('activity/')) return null
  const parts = path.split('/')
  if (method !== 'GET' || parts.length < 2 || parts.length > 3)
    return fail(404, 'Unknown endpoint.')
  if (parts.length === 3) {
    if (parts[1] !== 'issues') return fail(404, 'Unknown endpoint.')
    return { status: 200, body: issueDetail(store, current, parts[2]) }
  }
  const limit = activityLimit(query.get('limit'))
  const cursor = query.get('cursor')
  if (parts[1] === 'notifications')
    return { status: 200, body: inboxPage(store, current, { limit, cursor }) }
  if (parts[1] === 'history')
    return { status: 200, body: historyPage(store, current, { limit, cursor }) }
  if (parts[1] === 'issues') {
    const all = query.get('all')
    if (all !== null && all !== 'true' && all !== 'false')
      return fail(400, 'Choose whether to show all profiles’ reports.')
    return { status: 200, body: issuePage(store, current, { all: all === 'true', limit, cursor }) }
  }
  return fail(404, 'Unknown endpoint.')
}
