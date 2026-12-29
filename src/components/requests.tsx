import { useState, type FormEvent } from 'react'
import { Link } from '@tanstack/react-router'
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Clock3,
  FlaskConical,
  LoaderCircle,
  Play,
  RefreshCw,
  Search,
  Ticket,
  TriangleAlert,
  Users,
} from 'lucide-react'
import { useApp, useData } from '../lib/client'
import type { RequestAllowance, RequestItem, RequestStatus } from '../lib/types'
import {
  eventLabel,
  requestDate,
  requestDescription,
  requestEpisode,
  requestStages,
  statusLabel,
} from '../lib/requests'
import { Artwork, Meta } from './media'
import { RequestButton, WithdrawRequest } from './request-actions'
import { Shell } from './shell'
import { Empty, ErrorState, Loading } from './ui'
import { importHoldText } from '../lib/seerr-migration'

const requestFilters = [
  ['all', 'Active'],
  ['ready', 'Ready to watch'],
  ['pending', 'In progress'],
  ['failed', 'Needs attention'],
  ['pending-approval', 'Awaiting approval'],
  ['declined', 'Declined'],
  ['history', 'History'],
] as const
type Filter = (typeof requestFilters)[number][0]
function matches(request: RequestItem, filter: Filter) {
  if (filter === 'history') return request.status === 'withdrawn'
  if (filter === 'all') return request.status !== 'withdrawn'
  if (filter === 'pending')
    return ['requested', 'searching', 'downloading', 'validating', 'partial'].includes(
      request.status,
    )
  return request.status === filter
}
function Status({ request }: { request: RequestItem }) {
  const Icon =
    request.status === 'ready' ? CheckCircle2 : request.status === 'failed' ? TriangleAlert : Clock3
  return (
    <span className={`request-status status-${request.status}`}>
      <Icon size={15} />
      {statusLabel(request.status)}
      {request.simulated && request.status !== 'withdrawn' && <small>Demo</small>}
    </span>
  )
}
function DownloadProgress({ request }: { request: RequestItem }) {
  return request.status === 'downloading' && request.progress != null ? (
    <div className="request-download">
      <div
        className="request-download-track"
        role="progressbar"
        aria-label="Demo download progress"
        aria-valuenow={request.progress}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <span style={{ width: `${request.progress}%` }} />
      </div>
      <span>{request.progress}%</span>
    </div>
  ) : null
}
export function RequestsPage() {
  return (
    <Shell>
      <RequestsContent />
    </Shell>
  )
}
function RequestsContent() {
  const app = useApp()
  const requests = useData<RequestItem[]>('requests', 'requests?history=true', {
    refetchInterval: 15000,
  })
  const allowance = useData<RequestAllowance>('request-allowance', 'requests/allowance', {
    refetchInterval: 15000,
  })
  const [filter, setFilter] = useState<Filter>('all')
  const [q, setQ] = useState('')
  const [sort, setSort] = useState('newest')
  const [withdraw, setWithdraw] = useState<RequestItem | null>(null)
  const all = requests.data ?? []
  const filtered = all
    .filter(
      (r) =>
        matches(r, filter) &&
        r.title.name.toLocaleLowerCase().includes(q.trim().toLocaleLowerCase()),
    )
    .sort((a, b) =>
      sort === 'title'
        ? a.title.name.localeCompare(b.title.name)
        : sort === 'oldest'
          ? a.requestedAt.localeCompare(b.requestedAt)
          : b.requestedAt.localeCompare(a.requestedAt),
    )
  const ready = all.filter((r) => r.status === 'ready').length
  return (
    <div className="page-content requests-page">
      <div className="page-heading">
        <span className="eyebrow">GOOD THINGS TO LOOK FORWARD TO</span>
        <h1>Your next movie nights.</h1>
        <p>Follow a request from your first “yes” to your next press of play.</p>
      </div>
      <div className="request-summary">
        <span className="request-summary-icon">
          <Ticket size={25} />
        </span>
        <div>
          <strong>
            {ready
              ? `${ready} ${ready === 1 ? 'story is' : 'stories are'} ready for you.`
              : 'Your next favourite might be one request away.'}
          </strong>
          <p>Requests belong to {app.profile?.name}. The library belongs to everyone.</p>
        </div>
        <Link to="/discover" className="text-button">
          Find something new
          <ArrowRight size={17} />
        </Link>
      </div>
      {allowance.data && (
        <div className="request-quota-line">
          <Users size={15} />
          <span>
            <strong>
              {allowance.data.remaining} of {allowance.data.limit}
            </strong>{' '}
            household requests remaining in the rolling 24-hour allowance.
          </span>
        </div>
      )}
      {allowance.error && (
        <p className="field-hint">
          Household allowance could not be refreshed. It will be checked before you request.
        </p>
      )}
      <div className="request-tabs" role="group" aria-label="Filter requests">
        {requestFilters.map(([value, label]) => (
          <button
            key={value}
            aria-pressed={filter === value}
            className={filter === value ? 'selected' : ''}
            onClick={() => setFilter(value)}
          >
            {label}
            <span>{all.filter((r) => matches(r, value)).length}</span>
          </button>
        ))}
      </div>
      <div className="request-list-tools">
        <label className="search-field">
          <Search size={18} />
          <input
            aria-label="Search your requests"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search your requests…"
          />
          {q && (
            <button className="inline-button" onClick={() => setQ('')}>
              Clear
            </button>
          )}
        </label>
        <label className="request-sort">
          Sort
          <select aria-label="Sort requests" value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="newest">Newest first</option>
            <option value="oldest">Oldest first</option>
            <option value="title">Title A–Z</option>
          </select>
        </label>
        <button
          className="icon-button"
          aria-label="Refresh requests"
          onClick={() => {
            requests.refetch()
            allowance.refetch()
          }}
          disabled={requests.isFetching}
        >
          <RefreshCw size={17} className={requests.isFetching ? 'spin' : ''} />
        </button>
      </div>
      {requests.isPending ? (
        <Loading />
      ) : requests.error ? (
        <ErrorState error={requests.error} retry={() => requests.refetch()} />
      ) : filtered.length ? (
        <div className="request-list">
          {filtered.map((r) => (
            <article className="request-row" key={r.id}>
              <Link
                to="/request/$id"
                params={{ id: r.title.id }}
                className="request-art"
                aria-label={`Track ${r.title.name}`}
              >
                <Artwork title={r.title} />
              </Link>
              <div className="request-info">
                <Link to="/request/$id" params={{ id: r.title.id }}>
                  <h2>{r.title.name}</h2>
                </Link>
                <span>
                  {r.title.year} · {r.title.kind === 'movie' ? 'Film' : 'Series'} ·{' '}
                  {requestDate(r.requestedAt)}
                </span>
                <div className="request-row-status">
                  <Status request={r} />
                  <DownloadProgress request={r} />
                </div>
                <p className="request-short-description">
                  {requestDescription(r, Boolean(app.data?.acquisition))}
                </p>
              </div>
              <div className="request-row-actions">
                {(r.title.kind === 'movie' ? r.title.available : !!requestEpisode(r)) &&
                r.status !== 'withdrawn' ? (
                  <Link
                    to="/watch/$id"
                    params={{ id: r.title.id }}
                    search={{ episode: requestEpisode(r) }}
                    className="button secondary compact"
                  >
                    <Play size={15} fill="currentColor" />
                    {r.title.sample && r.title.kind === 'movie'
                      ? 'Play trailer'
                      : r.availability === 'partial'
                        ? 'Watch available'
                        : 'Watch'}
                  </Link>
                ) : (
                  <Link to="/request/$id" params={{ id: r.title.id }} className="text-button">
                    {r.status === 'withdrawn' ? 'View history' : 'Track request'}
                    <ArrowRight size={15} />
                  </Link>
                )}
                {r.status !== 'withdrawn' && (
                  <button
                    className="subtle-button"
                    onClick={() => setWithdraw(r)}
                    aria-label={`Withdraw ${r.title.name}`}
                  >
                    Withdraw
                  </button>
                )}
              </div>
            </article>
          ))}
        </div>
      ) : (
        <Empty
          title={
            q
              ? 'No requests match your search.'
              : filter === 'history'
                ? 'Your history stays with you.'
                : filter === 'failed'
                  ? 'Nothing needs your attention.'
                  : filter === 'ready'
                    ? 'Something to look forward to.'
                    : 'Your next movie night starts here.'
          }
          description={
            q
              ? 'Try a different title, or clear your search.'
              : filter === 'history'
                ? 'Withdrawn requests appear here. You can revisit them and request again.'
                : filter === 'failed'
                  ? 'Any request that needs another look will appear here.'
                  : filter === 'ready'
                    ? 'Your requested titles appear here when a playable file becomes available.'
                    : 'Discover a story and request it for this profile.'
          }
        >
          <Link to="/discover" className="button primary">
            Discover something
            <ArrowRight size={17} />
          </Link>
        </Empty>
      )}
      {withdraw && <WithdrawRequest request={withdraw} onClose={() => setWithdraw(null)} />}
    </div>
  )
}

export function RequestDetailPage({ id }: { id: string }) {
  return (
    <Shell>
      <RequestDetail id={id} />
    </Shell>
  )
}
function RequestDetail({ id }: { id: string }) {
  const app = useApp()
  const query = useData<RequestItem>('request-detail', `requests/${id}`, { refetchInterval: 10000 })
  const [withdraw, setWithdraw] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (query.isPending) return <Loading />
  if (query.error)
    return (
      <div className="page-content">
        <Link to="/requests" className="back-link">
          <ArrowLeft size={16} />
          Back to requests
        </Link>
        <ErrorState error={query.error} retry={() => query.refetch()} />
      </div>
    )
  const request = query.data
  const retry = async () => {
    setBusy(true)
    setError('')
    try {
      await app.request(`requests/${id}/retry`, { method: 'POST', body: '{}' })
      await app.refresh()
      app.notify('Demo request queued again.')
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="page-content request-detail-page">
      <Link to="/requests" className="back-link">
        <ArrowLeft size={16} />
        Back to requests
      </Link>
      <section className="request-detail-heading">
        <Link
          to="/title/$id"
          params={{ id }}
          className="request-detail-art"
          aria-label={`About ${request.title.name}`}
        >
          <Artwork title={request.title} />
        </Link>
        <div>
          <span className="eyebrow">
            {request.status === 'withdrawn' ? 'YOUR REQUEST HISTORY' : 'YOUR NEXT GOOD WATCH'}
          </span>
          <h1>{request.title.name}</h1>
          <Meta title={request.title} />
          <Status request={request} />
          <p>{requestDescription(request, Boolean(app.data?.acquisition))}</p>
          <DownloadProgress request={request} />
          <div className="request-detail-actions">
            {(request.title.kind === 'movie'
              ? request.title.available
              : !!requestEpisode(request)) &&
              request.status !== 'withdrawn' && (
                <Link
                  to="/watch/$id"
                  params={{ id }}
                  search={{ episode: requestEpisode(request) }}
                  className="button primary"
                >
                  <Play size={17} fill="currentColor" />
                  {request.title.sample && request.title.kind === 'movie'
                    ? 'Play trailer'
                    : 'Watch now'}
                </Link>
              )}
            <RequestButton
              title={request.title}
              label="Request again"
              hideTracking
              force={request.status === 'declined'}
            />
            {request.status === 'failed' && request.canSimulate && (
              <button className="button primary" onClick={retry} disabled={busy}>
                <RefreshCw size={17} />
                {busy ? 'Queuing…' : 'Retry demo request'}
              </button>
            )}
            <Link to="/title/$id" params={{ id }} className="button secondary">
              About this title
              <ArrowRight size={16} />
            </Link>
            {request.status !== 'withdrawn' && (
              <button className="subtle-button" onClick={() => setWithdraw(true)}>
                Withdraw request
              </button>
            )}
          </div>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
        </div>
      </section>
      <div className="request-detail-grid">
        <section>
          <h2>Your request</h2>
          <dl className="request-facts">
            {request.title.kind === 'series' && (
              <div>
                <dt>Requested scope</dt>
                <dd>
                  {request.seasons === null
                    ? 'All seasons, including future additions'
                    : request.seasons.map((s) => (s === 0 ? 'Specials' : `Season ${s}`)).join(', ')}
                </dd>
              </div>
            )}
            <div>
              <dt>Review</dt>
              <dd>
                {request.review.state === 'pending'
                  ? 'Awaiting approval'
                  : request.review.state === 'declined'
                    ? 'Declined'
                    : 'Approved'}
                {request.review.note && <p>{request.review.note}</p>}
              </dd>
            </div>
            {request.importHold && (
              <div>
                <dt>Moved from Seerr</dt>
                <dd>{importHoldText(request.importHold)}</dd>
              </div>
            )}
            <div>
              <dt>Requested for</dt>
              <dd>
                {app.profile?.name} · {app.profile?.accountName}
              </dd>
            </div>
            <div>
              <dt>Last requested</dt>
              <dd>{requestDate(request.requestedAt, true)}</dd>
            </div>
            <div>
              <dt>Other interest</dt>
              <dd>
                {request.alsoWanted
                  ? `${request.alsoWanted} other ${request.alsoWanted === 1 ? 'profile wants' : 'profiles want'} this`
                  : 'You’re the first interested profile'}
              </dd>
            </div>
            <div>
              <dt>Availability</dt>
              <dd>
                {request.title.available
                  ? request.title.sample
                    ? 'Demo trailer available'
                    : 'In the shared library'
                  : 'No playable file yet'}
              </dd>
            </div>
            {request.automation && (
              <div>
                <dt>Automatic acquisition · {request.automation.state}</dt>
                <dd>{request.automation.message}</dd>
              </div>
            )}
          </dl>
          <h2>Activity</h2>
          <ol className="request-timeline">
            {request.events.map((event) => (
              <li key={event.id}>
                <span className={`timeline-dot ${event.simulated ? 'simulated' : ''}`} />
                <div>
                  <strong>{eventLabel(event)}</strong>
                  <time dateTime={`${event.at.replace(' ', 'T')}Z`}>
                    {requestDate(event.at, true)}
                  </time>
                </div>
              </li>
            ))}
          </ol>
        </section>
        <section>
          <h2>Request journey</h2>
          <ol className="request-milestones">
            {requestStages.map(([stage, label]) => {
              const reported =
                stage === 'ready'
                  ? request.title.available
                  : request.events.some((event) => event.kind === stage)
              const current = request.status === stage
              return (
                <li key={stage} className={current ? 'current' : reported ? 'reported' : ''}>
                  <span>{reported ? <Check size={16} /> : <span className="milestone-dot" />}</span>
                  <div>
                    <strong>{label}</strong>
                    <small>
                      {current
                        ? request.simulated
                          ? 'Demo stage'
                          : stage === 'ready'
                            ? 'Playable file present'
                            : 'Interest saved'
                        : reported
                          ? stage === 'ready'
                            ? 'Playable file present'
                            : 'Recorded in activity'
                          : 'Not reported'}
                    </small>
                  </div>
                </li>
              )
            })}
          </ol>
          <p className="field-hint">
            Only reported stages are marked. A playable file does not establish that audio or
            subtitles have been verified.
          </p>
          {request.canSimulate && !request.title.available && request.status !== 'withdrawn' && (
            <DemoControls key={id} request={request} />
          )}
        </section>
      </div>
      {withdraw && <WithdrawRequest request={request} onClose={() => setWithdraw(false)} />}
    </div>
  )
}
function DemoControls({ request }: { request: RequestItem }) {
  const app = useApp()
  const [status, setStatus] = useState<RequestStatus>('searching')
  const [progress, setProgress] = useState(45)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      await app.request(`requests/${request.title.id}/demo`, {
        method: 'PATCH',
        body: JSON.stringify({ status, progress: status === 'downloading' ? progress : null }),
      })
      await app.refresh()
      app.notify('Demo request stage updated.')
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <details className="request-demo-controls">
      <summary>
        <FlaskConical size={17} />
        PoC controls · simulate acquisition
      </summary>
      <p>
        These controls change demo state only. No files are downloaded, checked or made playable.
        Progress is shared with other profiles requesting this title.
      </p>
      <form onSubmit={submit}>
        <label>
          Demo stage
          <select value={status} onChange={(e) => setStatus(e.target.value as RequestStatus)}>
            <option value="requested">Queued</option>
            <option value="searching">Finding a copy</option>
            <option value="downloading">Downloading</option>
            <option value="validating">Checking files</option>
            <option value="failed">Needs attention</option>
          </select>
        </label>
        {status === 'downloading' && (
          <label>
            Demo progress (%)
            <input
              type="number"
              min={0}
              max={99}
              required
              value={progress}
              onChange={(e) => setProgress(Number(e.target.value))}
            />
          </label>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button className="button secondary compact" disabled={busy}>
          {busy ? <LoaderCircle size={16} className="spin" /> : <FlaskConical size={16} />}
          {busy ? 'Applying…' : 'Apply demo stage'}
        </button>
      </form>
    </details>
  )
}
