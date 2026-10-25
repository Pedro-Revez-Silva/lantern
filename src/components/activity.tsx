import { useEffect, useState } from 'react'
import { Link } from '@tanstack/react-router'
import { Flag, MessageSquare } from 'lucide-react'
import { useApp, useData } from '../lib/client'
import type { Inbox, MediaIssue, Title, ViewingSession } from '../lib/types'
import { Shell } from './shell'
import { Empty, ErrorState, Loading, Modal, timeLabel } from './ui'
import { requestDate } from '../lib/requests'

const categories = {
  playback: 'Playback',
  audio: 'Audio',
  subtitles: 'Subtitles',
  quality: 'Video quality',
  missing: 'Missing media',
  other: 'Something else',
}
const statusLabel = (state: string) => state.replace('-', ' ')
export function ReportProblem({ title }: { title: Title }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button className="text-button" onClick={() => setOpen(true)}>
        <Flag size={16} /> Report a problem
      </button>
      {open && <ReportDialog key={title.id} title={title} close={() => setOpen(false)} />}
    </>
  )
}
function ReportDialog({ title, close }: { title: Title; close: () => void }) {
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
  return (
    <Shell>
      <ActivityContent />
    </Shell>
  )
}
function ActivityContent() {
  const app = useApp(),
    [all, setAll] = useState(false),
    [focusIssue, setFocusIssue] = useState<string | null>(null)
  const admin =
    !!app.profile?.isManager &&
    !!app.data?.accounts.find((a) => a.id === app.profile?.accountId)?.isAdmin
  const notifications = useData<Inbox>('notifications', 'notifications', { refetchInterval: 30000 })
  const issues = useData<MediaIssue[]>('issues', `issues?all=${all && admin}`, {
    refetchInterval: 30000,
  })
  useEffect(() => {
    if (!focusIssue) return
    const target = document.getElementById(`issue-${focusIssue}`)
    if (target instanceof HTMLDetailsElement) {
      target.open = true
      target.scrollIntoView({ block: 'start' })
      setFocusIssue(null)
    }
  }, [focusIssue, issues.data])
  const history = useData<ViewingSession[]>('history')
  const [busy, setBusy] = useState(false)
  const mark = async (ids?: string[]) => {
    setBusy(true)
    try {
      await app.request('notifications/read', {
        method: 'POST',
        body: JSON.stringify(ids ? { ids } : { all: true }),
      })
      await notifications.refetch()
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
      <section>
        <div className="section-heading">
          <h2>Inbox {notifications.data?.unread ? `(${notifications.data.unread} unread)` : ''}</h2>
          <button
            className="button secondary compact"
            disabled={busy || !notifications.data?.unread}
            onClick={() => mark()}
          >
            Mark all read
          </button>
        </div>
        {notifications.isPending ? (
          <Loading />
        ) : notifications.error ? (
          <ErrorState error={notifications.error} />
        ) : !notifications.data.items.length ? (
          <Empty
            title="All quiet for now."
            description="Updates to your requests and reports will appear here."
          />
        ) : (
          <div className="inbox-list">
            {notifications.data.items.map((item) => (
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
                    <button className="text-button" disabled={busy} onClick={() => mark([item.id])}>
                      Mark read
                    </button>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
      <section className="history-section">
        <div className="section-heading">
          <div>
            <h2>Recent viewing</h2>
            <p>
              Your latest 100 viewing sessions and played-state changes recorded by Lantern. Older
              viewing history has not been imported.
            </p>
          </div>
        </div>
        {history.isPending ? (
          <Loading />
        ) : history.error ? (
          <ErrorState error={history.error} />
        ) : !history.data.length ? (
          <p>Your viewing activity will appear here.</p>
        ) : (
          <div className="viewing-history">
            {history.data.map((item) => (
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
        )}
      </section>
      <section className="issues-section">
        <div className="section-heading">
          <div>
            <h2>Media reports</h2>
            <p>Report playback, audio or subtitle problems from a title’s page.</p>
          </div>
          {admin && (
            <label className="checkbox-label">
              <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
              All profiles
            </label>
          )}
        </div>
        {issues.isPending ? (
          <Loading />
        ) : issues.error ? (
          <ErrorState error={issues.error} />
        ) : !issues.data.length ? (
          <p>No reports in this view.</p>
        ) : (
          issues.data.map((issue) => (
            <IssueThread key={`${app.profile?.id}:${issue.id}`} issue={issue} admin={admin} />
          ))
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
