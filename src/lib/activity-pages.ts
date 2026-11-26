/**
 * Shared contracts for bounded, keyset-paged Activity lists (inbox, private
 * viewing sessions and media reports). The legacy `GET /api/notifications`,
 * `/api/history` and `/api/issues` responses are unchanged; these envelopes are
 * served from `GET /api/activity/*`. See docs/activity-paging.md.
 */
import type { Inbox, MediaIssue, ViewingSession } from './types.ts'

export const ACTIVITY_PAGE_MAX = 100
export const ACTIVITY_PAGE_DEFAULT = 50

export type ActivityPage<T> = {
  items: T[]
  /** True when an older page exists for the same profile, limits and filters. */
  more: boolean
  /** Opaque cursor for the next older page; only valid for the same context. */
  nextCursor: string | null
}
export type InboxItem = Inbox['items'][number]
/** `unread` always counts every notification currently visible to the profile. */
export type InboxPage = ActivityPage<InboxItem> & { unread: number }
export type HistoryPage = ActivityPage<ViewingSession>
export type IssuePage = ActivityPage<MediaIssue> & { all: boolean }
export type ActivityList = 'notifications' | 'history' | 'issues'

export function activityPagePath(
  list: ActivityList,
  options: { cursor?: string | null; limit?: number; all?: boolean } = {},
) {
  const query = new URLSearchParams()
  if (list === 'issues') query.set('all', options.all ? 'true' : 'false')
  query.set('limit', String(options.limit ?? ACTIVITY_PAGE_DEFAULT))
  if (options.cursor) query.set('cursor', options.cursor)
  return `activity/${list}?${query}`
}

/**
 * Flattens loaded pages, keeping the first (newest-ordered, most recently
 * fetched) copy of each stable ID. Mutable rows that moved between page
 * requests therefore appear once.
 */
export function mergeActivityPages<T extends { id: string }>(
  pages: readonly ActivityPage<T>[] | undefined,
  exclude?: string | null,
): T[] {
  const seen = new Set<string>()
  const items: T[] = []
  for (const page of pages ?? [])
    for (const item of page.items) {
      if (seen.has(item.id) || item.id === exclude) continue
      seen.add(item.id)
      items.push(item)
    }
  return items
}
