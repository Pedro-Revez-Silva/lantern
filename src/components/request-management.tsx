import { useState, type FormEvent } from 'react'
import { Link } from '@tanstack/react-router'
import { ArrowLeft, Check, Search, ShieldCheck, X } from 'lucide-react'
import { useApp, useData } from '../lib/client'
import type { ManagedRequest, RequestHousehold } from '../lib/types'
import { requestDate, statusLabel } from '../lib/requests'
import { Shell } from './shell'
import { Empty, ErrorState, Loading, Modal } from './ui'
import { AutomationPanel } from './automation'
import { importHoldText } from '../lib/seerr-migration'

export function RequestManagementPage() {
  return (
    <Shell>
      <Management />
    </Shell>
  )
}
function Management() {
  const app = useApp(),
    requests = useData<ManagedRequest[]>('managed-requests', 'manage/requests', {
      refetchInterval: 15000,
    }),
    households = useData<RequestHousehold[]>('request-households', 'manage/households'),
    [filter, setFilter] = useState('pending'),
    [q, setQ] = useState(''),
    [review, setReview] = useState<{
      request: ManagedRequest
      state: 'approved' | 'declined'
    } | null>(null),
    [busy, setBusy] = useState<string | null>(null)
  const policy = async (account: RequestHousehold) => {
    setBusy(account.id)
    try {
      await app.request(`manage/policy/${account.id}`, {
        method: 'POST',
        body: JSON.stringify({ requiresApproval: !account.requiresApproval }),
      })
      await app.refresh()
      app.notify('Request policy updated. Existing decisions are unchanged.')
    } catch (e) {
      app.notify((e as Error).message)
    } finally {
      setBusy(null)
    }
  }
  if (requests.isPending) return <Loading />
  if (requests.error)
    return (
      <div className="page-content">
        <ErrorState error={requests.error} retry={() => requests.refetch()} />
      </div>
    )
  const filtered = requests.data.filter(
    (r) =>
      (filter === 'all' || r.review.state === filter) &&
      `${r.title.name} ${r.requestedBy.name} ${r.requestedBy.accountName}`
        .toLocaleLowerCase()
        .includes(q.toLocaleLowerCase()),
  )
  return (
    <div className="page-content management-page">
      <Link to="/library" className="back-link">
        <ArrowLeft size={16} />
        Library and settings
      </Link>
      <div className="page-heading">
        <span className="eyebrow">A LITTLE CARE BEHIND THE SCENES</span>
        <h1>Make room for their next favourite.</h1>
        <p>
          Review requests across households. Decisions affect acquisition requests; the shared
          library stays shared.
        </p>
      </div>
      <AutomationPanel />
      <div className="request-tabs" role="group" aria-label="Filter managed requests">
        {[
          ['pending', 'Awaiting approval'],
          ['approved', 'Approved'],
          ['declined', 'Declined'],
          ['all', 'All requests'],
        ].map(([value, label]) => (
          <button
            key={value}
            aria-pressed={filter === value}
            className={filter === value ? 'selected' : ''}
            onClick={() => setFilter(value)}
          >
            {label}
            <span>
              {requests.data.filter((r) => value === 'all' || r.review.state === value).length}
            </span>
          </button>
        ))}
      </div>
      <label className="search-field management-search">
        <Search size={19} />
        <input
          aria-label="Search managed requests"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="A title, a person, a household…"
        />
      </label>
      {filtered.length ? (
        <div className="management-list">
          {filtered.map((r) => (
            <article key={r.id}>
              <div>
                <Link to="/title/$id" params={{ id: r.title.id }}>
                  <h2>{r.title.name}</h2>
                </Link>
                <p>
                  {r.requestedBy.name} · {r.requestedBy.accountName}
                </p>
                <small>
                  {requestDate(r.requestedAt)} ·{' '}
                  {r.title.kind === 'series'
                    ? r.seasons === null
                      ? 'All seasons'
                      : r.seasons.map((s) => (s === 0 ? 'Specials' : `Season ${s}`)).join(', ')
                    : 'Film'}{' '}
                  · {statusLabel(r.status)}
                </small>
                {r.review.note && <p className="review-note">{r.review.note}</p>}
                {r.importHold && <p className="review-note">{importHoldText(r.importHold)}</p>}
              </div>
              <div className="management-actions">
                {r.review.state !== 'approved' &&
                  (app.data?.capabilities?.seerrMigration !== false ||
                    r.importHold?.state !== 'held') && (
                    <button
                      className="button secondary compact"
                      onClick={() => setReview({ request: r, state: 'approved' })}
                    >
                      <Check size={16} />
                      Approve
                    </button>
                  )}
                {r.review.state !== 'declined' &&
                  (app.data?.capabilities?.seerrMigration !== false ||
                    r.importHold?.state !== 'held') && (
                    <button
                      className="button secondary compact"
                      onClick={() => setReview({ request: r, state: 'declined' })}
                    >
                      <X size={16} />
                      Decline
                    </button>
                  )}
              </div>
            </article>
          ))}
        </div>
      ) : (
        <Empty
          title="The queue is clear."
          description="Requests matching this view will appear here. Households can be set to require approval below."
        />
      )}
      <details className="household-request-policies">
        <summary>
          <ShieldCheck size={18} />
          Household request policies
        </summary>
        <p>
          Changing a policy applies to future requests and scope changes. It does not change
          existing decisions or playback access.
        </p>
        {households.error ? (
          <ErrorState error={households.error} retry={() => households.refetch()} />
        ) : (
          households.data?.map((account) => (
            <div className="setting-row" key={account.id}>
              <div>
                <h3>{account.name}</h3>
                <p>
                  {account.requiresApproval
                    ? 'New requests need administrator approval.'
                    : 'New requests are approved automatically.'}
                </p>
              </div>
              <button
                className="button secondary compact"
                disabled={busy === account.id}
                onClick={() => policy(account)}
              >
                {busy === account.id
                  ? 'Saving…'
                  : account.requiresApproval
                    ? 'Enable auto-approval'
                    : 'Require approval'}
              </button>
            </div>
          ))
        )}
      </details>
      {review && (
        <ReviewDialog
          key={`${review.request.id}:${review.state}`}
          {...review}
          onClose={() => setReview(null)}
        />
      )}
    </div>
  )
}
function ReviewDialog({
  request,
  state,
  onClose,
}: {
  request: ManagedRequest
  state: 'approved' | 'declined'
  onClose: () => void
}) {
  const app = useApp(),
    [note, setNote] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      await app.request(`manage/review/${request.id}`, {
        method: 'POST',
        body: JSON.stringify({ state, note }),
      })
      await app.refresh()
      app.notify(state === 'approved' ? 'Request approved.' : 'Request declined with your reason.')
      onClose()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={`${state === 'approved' ? 'Approve' : 'Decline'} ${request.title.name}?`}
      onClose={() => {
        if (!busy) onClose()
      }}
    >
      <p className="modal-description">
        Requested by {request.requestedBy.name} in {request.requestedBy.accountName}. This records a
        native Lantern decision.{' '}
        {app.data?.acquisition
          ? 'Approved requests follow the configured acquisition policy and show automatic progress or any review still needed.'
          : 'Acquisition services are not connected yet.'}
      </p>
      <form onSubmit={submit}>
        <label>
          {state === 'declined' ? 'Reason for the requester' : 'Note for the requester (optional)'}
          <textarea
            aria-label="Review note"
            value={note}
            maxLength={1000}
            required={state === 'declined'}
            onChange={(e) => setNote(e.target.value)}
            rows={4}
          />
        </label>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button type="button" className="button secondary" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            className="button primary"
            disabled={busy || (state === 'declined' && !note.trim())}
          >
            {busy ? 'Saving…' : state === 'approved' ? 'Approve request' : 'Decline request'}
          </button>
        </div>
      </form>
    </Modal>
  )
}
