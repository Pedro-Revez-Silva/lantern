import { useEffect, useState } from 'react'
import { Link } from '@tanstack/react-router'
import { MessageSquare } from 'lucide-react'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, useApp } from '../lib/client'
import type { MediaIssue, Title } from '../lib/types'
import {
  activityPagePath,
  mergeActivityPages,
  type ActivityList,
  type ActivityPage,
  type HistoryPage,
  type InboxPage,
  type IssuePage,
} from '../lib/activity-pages'
import { Shell } from './shell'
import { Empty, ErrorState, Loading, Modal, timeLabel } from './ui'
import { requestDate } from '../lib/requests'
import { HistoryExportButton } from './history-export'

const categories = {
  playback: 'Playback',
  audio: 'Audio',
  subtitles: 'Subtitles',
  quality: 'Video quality',
  missing: 'Missing media',
  other: 'Something else',
}
const statusLabel = (state: string) => state.replace('-', ' ')
export function ReportDialog({ title, close }: { title: Title; close: () => void }) {
  const app = useApp()
  const [category, setCategory] = useState<MediaIssue['category']>('playback'),
    [description, setDescription] = useState(''),
    [episode, setEpisode] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [saved, setSaved] = useState(false)
  return (
    <Modal
      title={saved ? 'Your report is saved.' : `Report a problem with ${title.name}`}
      onClose={() => {
        if (!busy) close()
      }}
    >
      {saved ? (
        <>
          <p>
            An administrator can reply in your activity inbox. Your report belongs to{' '}
            {app.profile?.name}.
          </p>
          <Link className="button primary" to="/activity" onClick={close}>
            View my activity
          </Link>
        </>
      ) : (
        <form
          className="issue-form"
          onSubmit={async (e) => {
            e.preventDefault()
            setBusy(true)
            setError('')
            try {
              await app.request('issues', {
                method: 'POST',
                body: JSON.stringify({
                  titleId: title.id,
                  category,
                  description,
                  ...(episode ? { episodeId: episode } : {}),
                }),
              })
              setSaved(true)
              await app.refresh()
            } catch (err) {
              setError((err as Error).message)
            } finally {
              setBusy(false)
            }
          }}
        >
          <p>
            Describe what happened so an administrator can investigate. Reports and replies are
            private to your profile and administrators.
          </p>
          <label>
            Problem type
            <select
              value={category}
              onChange={(e) => setCategory(e.target.value as MediaIssue['category'])}
            >
              {Object.entries(categories).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {title.kind === 'series' && (
            <label>
              Episode
              <select value={episode} onChange={(e) => setEpisode(e.target.value)}>
                <option value="">The series in general</option>
                {title.episodes.map((ep) => (
                  <option key={ep.id} value={ep.id}>
                    S{ep.season} E{ep.number} · {ep.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            What went wrong?
            <textarea
              required
              minLength={5}
              maxLength={4000}
              rows={5}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What were you trying to watch? What happened instead?"
            />
          </label>
          {error && <p role="alert">{error}</p>}
          <div className="modal-actions">
            <button type="button" className="button secondary" onClick={close} disabled={busy}>
              Cancel
            </button>
            <button className="button primary" disabled={busy}>
              {busy ? 'Saving…' : 'Send report'}
            </button>
          </div>
        </form>
      )}
    </Modal>
  )
}
export function ActivityPage() {
  const app = useApp()
  return (
    <Shell>
      {/* Remounting per profile drops every local filter, focus and draft state. */}
      <ActivityContent key={app.profile?.id ?? 'no-profile'} />
    </Shell>
  )
}
type ActivityContext = {
  profileId: string | undefined
  ageLimit: number | null | undefined
  manager: boolean
  admin: boolean
}
/**
 * Keyset-paged activity list. The query key carries the profile, its age limit
 * and administrator state, so any permission or filter change starts a fresh
 * list immediately and in-flight results for an older context are discarded.
 * Refetches re-read every loaded page from the newest, so read state and
 * mutable report/session rows stay truthful.
 */
function useActivityList<P extends ActivityPage<{ id: string }>>(
  list: ActivityList,
  context: ActivityContext,
  options: { all?: boolean; refetchInterval?: number } = {},
) {
  const app = useApp()
  const queryKey = [
    list,
    context.profileId,
    'activity-pages',
    context.ageLimit ?? null,
    context.manager,
    context.admin,
    list === 'issues' ? !!options.all : null,
  ]
  const query = useInfiniteQuery({
    queryKey,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      app.request<P>(activityPagePath(list, { cursor: pageParam, all: options.all }), { signal }),
    getNextPageParam: (last) => (last.more && last.nextCursor ? last.nextCursor : undefined),
    enabled: !!app.profile && !app.needsPicker,
    refetchInterval: options.refetchInterval,
  })
  return { query, queryKey }
}
function LoadOlder({
  state,
  noun,
  count,
}: {
  state: ReturnType<typeof useActivityList>
  noun: string
  count: number
}) {
  const app = useApp(),
    client = useQueryClient()
  const { query, queryKey } = state
  if (!query.data) return null
  const pages = query.data.pages.length
  const busy = query.isFetchingNextPage
  const error = query.isFetchNextPageError ? query.error : null
  return (
    <div className="discovery-pagination activity-more">
      <p role="status" aria-live="polite">
        {busy
          ? `Loading older ${noun}…`
          : !query.hasNextPage && pages > 1
            ? `Showing all ${count} ${noun}. There is nothing older.`
            : ''}
      </p>
      {error && (
        <p role="alert">
          Older {noun} could not be loaded. {error.message}
        </p>
      )}
      {query.hasNextPage && (
        <button
          className="button secondary compact"
          aria-busy={busy}
          disabled={busy || query.isRefetching}
          onClick={async () => {
            const result = await query.fetchNextPage()
            if (result.isFetchNextPageError && (result.error as ApiError)?.status === 409) {
              await client.resetQueries({ queryKey, exact: true })
              app.notify(`This list changed, so ${noun} were reloaded from the newest.`)
            }
          }}
        >
          {busy ? 'Loading…' : error ? `Try loading older ${noun} again` : `Load older ${noun}`}
        </button>
      )}
    </div>
  )
}
function RefreshError({ state }: { state: ReturnType<typeof useActivityList> }) {
  const { query } = state
  if (!query.data || !query.isRefetchError || query.isFetchNextPageError) return null
  return <p role="alert">This list could not be refreshed. {query.error?.message}</p>
}
function ActivityContent() {
  const app = useApp(),
    client = useQueryClient(),
    [all, setAll] = useState(false),
    [focusIssue, setFocusIssue] = useState<string | null>(null),
    [pinned, setPinned] = useState<string | null>(null)
  const admin =
    !!app.profile?.isManager &&
    !!app.data?.accounts.find((a) => a.id === app.profile?.accountId)?.isAdmin
  const context: ActivityContext = {
    profileId: app.profile?.id,
    ageLimit: app.profile?.ageLimit,
    manager: !!app.profile?.isManager,
    admin,
  }
  const notifications = useActivityList<InboxPage>('notifications', context, {
    refetchInterval: 30000,
  })
  const issues = useActivityList<IssuePage>('issues', context, {
    all: all && admin,
    refetchInterval: 30000,
  })
  const history = useActivityList<HistoryPage>('history', context)
  // A report opened from the inbox is read by ID, so it is found even when it is
  // older than every loaded page. It uses the same authorization as replying.
  const pinnedIssue = useQuery({
    queryKey: [
      'issues',
      context.profileId,
      'activity-issue',
      pinned,
      context.ageLimit ?? null,
      context.admin,
    ],
    queryFn: ({ signal }) =>
      app.request<MediaIssue>(`activity/issues/${encodeURIComponent(pinned!)}`, { signal }),
    enabled: !!pinned && !!app.profile && !app.needsPicker,
    refetchInterval: 30000,
    retry: false,
  })
  const inboxItems = mergeActivityPages(notifications.query.data?.pages)
  const unread = notifications.query.data?.pages[0]?.unread ?? 0
  const issueItems = mergeActivityPages(issues.query.data?.pages, pinned)
  const historyItems = mergeActivityPages(history.query.data?.pages)
  useEffect(() => {
    if (!focusIssue) return
    if (pinnedIssue.isError) {
      setFocusIssue(null)
      return
    }
    const target = document.getElementById(`issue-${focusIssue}`)
    if (target instanceof HTMLDetailsElement) {
      // Focus happens once per explicit inbox choice; background refreshes never reopen threads.
      target.open = true
      target.scrollIntoView?.({ block: 'start' })
      target.querySelector('summary')?.focus()
      setFocusIssue(null)
    }
  }, [focusIssue, pinnedIssue.data, pinnedIssue.isError])
  const [busy, setBusy] = useState(false)
  const mark = async (ids?: string[]) => {
    setBusy(true)
    try {
      await app.request('notifications/read', {
        method: 'POST',
        body: JSON.stringify(ids ? { ids } : { all: true }),
      })
      // Refreshes the paged inbox and the Shell badge, which share the root key.
      await client.invalidateQueries({ queryKey: ['notifications'] })
    } catch (e) {
      app.notify((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="page-content activity-page">
      <div className="page-heading">
        <span className="eyebrow">YOUR STORIES, IN THE LOOP</span>
        <h1>Your activity.</h1>
        <p>Request updates, availability and help with the things you watch.</p>
      </div>
      <section aria-labelledby="activity-inbox-heading">
        <div className="section-heading">
          <h2 id="activity-inbox-heading">Inbox {unread ? `(${unread} unread)` : ''}</h2>
          <button
            className="button secondary compact"
            disabled={busy || !unread}
            onClick={() => mark()}
          >
            Mark all read
          </button>
        </div>
        {notifications.query.isPending ? (
          <Loading />
        ) : notifications.query.error && !notifications.query.data ? (
          <ErrorState error={notifications.query.error} />
        ) : !inboxItems.length ? (
          <Empty
            title="All quiet for now."
            description="Updates to your requests and reports will appear here."
          />
        ) : (
          <>
            <RefreshError state={notifications} />
            <div className="inbox-list">
              {inboxItems.map((item) => (
                <article className={`inbox-item ${item.read ? '' : 'unread'}`} key={item.id}>
                  <div>
                    <strong>{item.titleName}</strong>
                    <p>{item.message}</p>
                    <time>{requestDate(item.at)}</time>
                  </div>
                  <div className="inbox-actions">
                    {item.issueId ? (
                      <a
                        className="text-button"
                        href={`#issue-${item.issueId}`}
                        onClick={() => {
                          if (admin) setAll(true)
                          setPinned(item.issueId)
                          setFocusIssue(item.issueId)
                        }}
                      >
                        View report
                      </a>
                    ) : (
                      <Link className="text-button" to="/request/$id" params={{ id: item.titleId }}>
                        View request
                      </Link>
                    )}
                    {!item.read && (
                      <button
                        className="text-button"
                        disabled={busy}
                        onClick={() => mark([item.id])}
                      >
                        Mark read
                      </button>
                    )}
                  </div>
                </article>
              ))}
            </div>
            <LoadOlder state={notifications} noun="inbox updates" count={inboxItems.length} />
          </>
        )}
      </section>
      <section className="history-section" aria-labelledby="activity-history-heading">
        <div className="section-heading">
          <div>
            <h2 id="activity-history-heading">Recent viewing</h2>
            <p>
              Your viewing sessions and played-state changes recorded by Lantern, newest first. Load
              older entries to browse further back. History imported in Settings is listed there and
              never creates viewing sessions.
            </p>
          </div>
        </div>
        <HistoryExportButton />
        {history.query.isPending ? (
          <Loading />
        ) : history.query.error && !history.query.data ? (
          <ErrorState error={history.query.error} />
        ) : !historyItems.length ? (
          <p>Your viewing activity will appear here.</p>
        ) : (
          <>
            <RefreshError state={history} />
            <div className="viewing-history">
              {historyItems.map((item) => (
                <article key={item.id}>
                  <div>
                    <Link to="/title/$id" params={{ id: item.titleId }}>
                      <strong>{item.titleName}</strong>
                    </Link>
                    {item.episodeName && (
                      <p>
                        S{item.season} E{item.episode} · {item.episodeName}
                      </p>
                    )}
                    <p>
                      {item.source === 'manual'
                        ? item.completed
                          ? 'Marked watched'
                          : 'Marked unwatched'
                        : item.completed
                          ? 'Playback completed'
                          : `Playback position: ${timeLabel(item.position)}`}
                    </p>
                  </div>
                  <time>{requestDate(item.updatedAt)}</time>
                </article>
              ))}
            </div>
            <LoadOlder state={history} noun="viewing entries" count={historyItems.length} />
          </>
        )}
      </section>
      <section className="issues-section" aria-labelledby="activity-issues-heading">
        <div className="section-heading">
          <div>
            <h2 id="activity-issues-heading">Media reports</h2>
            <p>Report playback, audio or subtitle problems from a title’s page.</p>
          </div>
          {admin && (
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={all}
                onChange={(e) => {
                  setPinned(null)
                  setFocusIssue(null)
                  setAll(e.target.checked)
                }}
              />
              All profiles
            </label>
          )}
        </div>
        {pinned && (
          <div className="activity-pinned-report" aria-label="Report opened from your inbox">
            <div className="section-heading">
              <p>Opened from your inbox</p>
              <button
                className="text-button"
                onClick={() => {
                  setPinned(null)
                  setFocusIssue(null)
                }}
              >
                Close report
              </button>
            </div>
            {pinnedIssue.isPending ? (
              <Loading message="Opening the report…" />
            ) : pinnedIssue.error && !pinnedIssue.data ? (
              <p role="alert">{pinnedIssue.error.message}</p>
            ) : pinnedIssue.data ? (
              <IssueThread
                key={`${app.profile?.id}:pinned:${pinnedIssue.data.id}`}
                issue={pinnedIssue.data}
                admin={admin}
              />
            ) : null}
          </div>
        )}
        {issues.query.isPending ? (
          <Loading />
        ) : issues.query.error && !issues.query.data ? (
          <ErrorState error={issues.query.error} />
        ) : !issueItems.length ? (
          <p>{pinned ? 'No other reports in this view.' : 'No reports in this view.'}</p>
        ) : (
          <>
            <RefreshError state={issues} />
            {issueItems.map((issue) => (
              <IssueThread key={`${app.profile?.id}:${issue.id}`} issue={issue} admin={admin} />
            ))}
            <LoadOlder state={issues} noun="reports" count={issueItems.length} />
          </>
        )}
      </section>
    </div>
  )
}
function IssueThread({ issue, admin }: { issue: MediaIssue; admin: boolean }) {
  const app = useApp(),
    [message, setMessage] = useState(''),
    [stateChoice, setState] = useState<MediaIssue['state'] | undefined>(undefined),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const state = stateChoice ?? issue.state
  return (
    <details className="issue-thread" id={`issue-${issue.id}`}>
      <summary>
        <MessageSquare size={19} />
        <span>
          <strong>
            {issue.titleName}
            {issue.episodeName ? ` · ${issue.episodeName}` : ''}
          </strong>
          <small>
            {categories[issue.category]} · {statusLabel(issue.state)} · {issue.reportedBy}
          </small>
        </span>
      </summary>
      <div className="issue-thread-body">
        <Link className="text-button" to="/title/$id" params={{ id: issue.titleId }}>
          About this title
        </Link>
        <p className="issue-message">{issue.description}</p>
        <time>{requestDate(issue.createdAt)}</time>
        {issue.comments.map((comment) => (
          <article className="issue-comment" key={comment.id}>
            <strong>{comment.author}</strong>
            <small>
              {statusLabel(comment.state)} · {requestDate(comment.at)}
            </small>
            <p className="issue-message">{comment.message || 'Status updated.'}</p>
          </article>
        ))}
        <form
          className="issue-form"
          onSubmit={async (e) => {
            e.preventDefault()
            setBusy(true)
            setError('')
            try {
              await app.request(`issues/${issue.id}`, {
                method: 'POST',
                body: JSON.stringify({ message, ...(stateChoice ? { state: stateChoice } : {}) }),
              })
              setMessage('')
              setState(undefined)
              await app.refresh()
            } catch (err) {
              setError((err as Error).message)
            } finally {
              setBusy(false)
            }
          }}
        >
          <label>
            Reply
            <textarea
              aria-label={`Reply about ${issue.titleName}`}
              maxLength={4000}
              rows={3}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
            />
          </label>
          <label>
            Status
            <select value={state} onChange={(e) => setState(e.target.value as MediaIssue['state'])}>
              {(admin
                ? ['open', 'in-progress', 'resolved', 'closed']
                : [
                    ...new Set([
                      issue.state,
                      'closed',
                      ...(['closed', 'resolved'].includes(issue.state) ? ['open'] : []),
                    ]),
                  ]
              ).map((value) => (
                <option key={value} value={value}>
                  {statusLabel(value)}
                </option>
              ))}
            </select>
          </label>
          {error && <p role="alert">{error}</p>}
          <button
            className="button secondary compact"
            disabled={busy || (!message.trim() && state === issue.state)}
          >
            {busy ? 'Saving…' : 'Update report'}
          </button>
        </form>
      </div>
    </details>
  )
}
