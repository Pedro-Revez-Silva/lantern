// Browser-safe helpers for the Samsung TV Activity pages (inbox, private
// viewing history and personal media reports). They only format server data
// and plan user-chosen actions; the server stays authoritative for ownership,
// age limits, read state and report status. See docs/tizen-activity.md.
import type { ActivityPage, InboxItem } from '../../src/lib/activity-pages.ts'
import type { MediaIssue, Title, ViewingSession } from '../../src/lib/types.ts'
import { requestDate } from '../../src/lib/requests.ts'

export type ActivityTab = 'inbox' | 'history' | 'reports'
export const activityTabs: { id: ActivityTab; label: string }[] = [
  { id: 'inbox', label: 'Inbox' },
  { id: 'history', label: 'Viewing history' },
  { id: 'reports', label: 'My reports' },
]
/** The page size the TV asks for; the server caps and validates it. */
export const TV_ACTIVITY_PAGE = 20

export const issueCategories: Record<MediaIssue['category'], string> = {
  playback: 'Playback',
  audio: 'Audio',
  subtitles: 'Subtitles',
  quality: 'Video quality',
  missing: 'Missing media',
  other: 'Something else',
}
const statusNames: Record<string, string> = {
  open: 'Open',
  'in-progress': 'In progress',
  resolved: 'Resolved',
  closed: 'Closed',
}
export const issueStatus = (state: string) => statusNames[state] ?? state.replace('-', ' ')
export const activityDate = (value: string) => requestDate(value, true)

/** Minutes:seconds, or hours:minutes:seconds for long titles. */
export function positionLabel(seconds: number) {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0)),
    hours = Math.floor(total / 3600),
    minutes = Math.floor((total % 3600) / 60),
    rest = String(total % 60).padStart(2, '0')
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`
}

export const unreadLabel = (unread: number) =>
  unread === 0 ? 'No unread notifications' : `${unread} unread`

/**
 * Where an inbox notification leads. Report notifications open that exact
 * report by ID; request and availability updates open this profile's request.
 * The destination page re-checks access on the server.
 */
export function inboxTarget(item: InboxItem) {
  if (item.issueId) return { kind: 'report' as const, id: item.issueId, label: 'View report' }
  if (item.kind === 'request' || item.kind === 'available')
    return { kind: 'request' as const, id: item.titleId, label: 'View request' }
  return { kind: 'title' as const, id: item.titleId, label: 'Title details' }
}

/** Where a viewing-history row came from. Imported history never appears here. */
export const historyOrigin = (session: ViewingSession) =>
  session.source === 'manual' ? 'Changed by hand' : 'From playback'

/**
 * What the session recorded. A playback position is the last position the
 * player reported, not how long anyone watched.
 */
export function historyOutcome(session: ViewingSession) {
  if (session.source === 'manual') return session.completed ? 'Marked watched' : 'Marked unwatched'
  return session.completed
    ? 'Playback completed'
    : `Last reported position ${positionLabel(session.position)}`
}

export function historyEpisode(session: ViewingSession) {
  if (!session.episodeName && session.season == null) return ''
  const code =
    session.season == null
      ? ''
      : `S${session.season}${session.episode == null ? '' : ` E${session.episode}`}`
  return [code, session.episodeName].filter(Boolean).join(' · ')
}

export function historyLabel(session: ViewingSession) {
  const episode = historyEpisode(session)
  return [
    session.titleName,
    episode,
    historyOrigin(session),
    historyOutcome(session),
    activityDate(session.updatedAt),
  ]
    .filter(Boolean)
    .join(' · ')
}

export function reportLabel(issue: MediaIssue) {
  return [
    issue.titleName,
    issue.episodeName,
    issueCategories[issue.category] ?? issue.category,
    issueStatus(issue.state),
    `Updated ${activityDate(issue.updatedAt)}`,
  ]
    .filter(Boolean)
    .join(' · ')
}

/**
 * Status choices a reporter may make on their own report, matching the web
 * reporter form and the server rule: keep the status, close it, or reopen a
 * closed or resolved report. Administrator status management stays on the web.
 */
export function ownStatusChoices(issue: MediaIssue): MediaIssue['state'][] {
  const choices: MediaIssue['state'][] = [issue.state]
  if (issue.state !== 'closed') choices.push('closed')
  if (['closed', 'resolved'].includes(issue.state)) choices.push('open')
  return choices
}
export function statusChoiceLabel(issue: MediaIssue, state: MediaIssue['state']) {
  if (state === issue.state) return `Keep ${issueStatus(state).toLowerCase()}`
  if (state === 'closed') return 'Close report'
  if (state === 'open') return 'Reopen report'
  return issueStatus(state)
}

export const REPLY_MAX = 4000
/**
 * The reply the viewer chose. Nothing is sent unless there is a reply or a
 * status change; the body only includes `state` when it changes.
 */
export function replyPlan(issue: MediaIssue, draft: string, state: MediaIssue['state']) {
  const message = draft.trim(),
    changes = state !== issue.state
  const body: { message: string; state?: MediaIssue['state'] } = {
    message,
    ...(changes ? { state } : {}),
  }
  if (message.length > REPLY_MAX)
    return { body, blocked: `Use a reply up to ${REPLY_MAX} characters.`, label: 'Send reply' }
  if (!message && !changes)
    return { body, blocked: 'Write a reply or choose a status change.', label: 'Send reply' }
  const action = changes ? (state === 'closed' ? 'close' : 'reopen') : ''
  const label = !changes
    ? 'Send reply'
    : message
      ? `Send reply and ${action} report`
      : `${action === 'close' ? 'Close' : 'Reopen'} report`
  return { body, blocked: null, label }
}
export function replyNotice(plan: ReturnType<typeof replyPlan>) {
  if (!plan.body.state) return 'Reply sent.'
  const verb = plan.body.state === 'closed' ? 'closed' : 'reopened'
  return plan.body.message ? `Reply sent and report ${verb}.` : `Report ${verb}.`
}

/**
 * Accumulates server pages in order. Only server cursors are followed; a row
 * already shown keeps its first position, so a mutable row that moved between
 * requests is never listed twice.
 */
export class PagedList<T extends { id: string }> {
  readonly items: T[] = []
  cursor: string | null = null
  private seen = new Set<string>()
  add(page: ActivityPage<T>) {
    const added: T[] = []
    for (const item of page.items) {
      if (this.seen.has(item.id)) continue
      this.seen.add(item.id)
      this.items.push(item)
      added.push(item)
    }
    this.cursor = page.more ? page.nextCursor : null
    return added
  }
}

export const REPORT_MIN = 5
export const REPORT_MAX = 4000
/** The order the TV offers problem types, matching the web report dialog. */
export const reportCategories = Object.keys(issueCategories) as MediaIssue['category'][]

/** What a report can be about: a film, a series in general or one known episode. */
export type ReportTarget = { episodeId: string | null; label: string }
/**
 * A film is reported as a whole. A series can be reported in general or for
 * one episode the title already lists, whether or not that episode has a
 * playable file. The server checks that the episode belongs to the series.
 */
export function reportTargets(title: Title): ReportTarget[] {
  if (title.kind !== 'series') return [{ episodeId: null, label: 'This film' }]
  return [
    { episodeId: null, label: 'The series in general' },
    ...title.episodes.map((episode) => ({
      episodeId: episode.id,
      label: `S${episode.season} E${episode.number} · ${episode.name}${episode.fileId ? '' : ' · Unavailable'}`,
    })),
  ]
}

/**
 * The report the viewer chose, matching `POST /api/issues`: a category, a
 * trimmed description of 5 to 4000 characters and, only for an episode, its
 * ID. Nothing is sent while the plan is blocked.
 */
export function reportPlan(
  title: Title,
  category: MediaIssue['category'],
  episodeId: string | null,
  draft: string,
) {
  const description = draft.trim()
  const episode = title.kind === 'series' && episodeId ? episodeId : null
  const body: {
    titleId: string
    category: MediaIssue['category']
    description: string
    episodeId?: string
  } = { titleId: title.id, category, description, ...(episode ? { episodeId: episode } : {}) }
  const blocked =
    episode && !title.episodes.some((item) => item.id === episode)
      ? 'Choose an episode from this series.'
      : description.length < REPORT_MIN
        ? `Describe the problem in at least ${REPORT_MIN} characters.`
        : description.length > REPORT_MAX
          ? `Use a description up to ${REPORT_MAX} characters.`
          : null
  return { body, blocked, label: 'Send report' }
}
