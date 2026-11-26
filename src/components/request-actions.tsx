import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import { ArrowRight, CheckCircle2, LoaderCircle, Plus, Ticket } from 'lucide-react'
import { useApp, useData } from '../lib/client'
import type { RequestContext, RequestItem, Title } from '../lib/types'
import { requestDate } from '../lib/requests'
import { isPlayable } from '../lib/combined-episodes'
import { Avatar, ErrorState, Modal } from './ui'

export function RequestButton({
  title,
  label,
  hideTracking = false,
  force = false,
}: {
  title: Title
  label?: string
  hideTracking?: boolean
  force?: boolean
}) {
  const app = useApp()
  const [open, setOpen] = useState(false)
  return (
    <>
      {title.requested && !force ? (
        hideTracking ? null : (
          <Link to="/request/$id" params={{ id: title.id }} className="button requested">
            <CheckCircle2 size={18} /> Track request
          </Link>
        )
      ) : (
        <button
          className="button primary"
          onClick={() => setOpen(true)}
          disabled={!app.profile?.canRequest}
        >
          <Plus size={18} />
          {label ?? 'Request to watch'}
        </button>
      )}
      {!title.requested && !app.profile?.canRequest && (
        <span className="request-permission-note">Requests are disabled for this profile.</span>
      )}
      {open && (
        <RequestDialog
          key={`${app.profile?.id}:${title.id}`}
          title={title}
          force={force}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}

function RequestDialog({
  title,
  onClose,
  force,
}: {
  title: Title
  onClose: () => void
  force: boolean
}) {
  const app = useApp()
  const context = useData<RequestContext>('request-context', `requests/${title.id}/context`)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState<RequestItem | null>(null)
  const [seasonChoice, setSeasonChoice] = useState<number[] | null | undefined>(undefined)
  const existing = context.data?.existing
  const chosen = seasonChoice === undefined ? (existing?.seasons ?? null) : seasonChoice
  const knownSeasons = title.seasons.map((s) => s.number)
  const complete =
    saved || (!force && existing && !['withdrawn', 'declined'].includes(existing.status))
  const submit = async () => {
    setBusy(true)
    setError('')
    try {
      const result = await app.request<RequestItem>(`requests/${title.id}`, {
        method: 'POST',
        body: JSON.stringify({ seasons: title.kind === 'series' ? chosen : null }),
      })
      setSaved(result)
      await app.refresh()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={
        complete
          ? saved?.review.state === 'pending'
            ? 'Your request is awaiting approval.'
            : 'It’s on your request list.'
          : 'Make room for a good story.'
      }
      onClose={() => {
        if (!busy) onClose()
      }}
    >
      <div className="request-confirm-title">
        <Ticket size={24} />
        <div>
          <h3>{title.name}</h3>
          <p>
            {title.year} ·{' '}
            {title.kind === 'series'
              ? chosen === null
                ? 'Series · all seasons'
                : `Series · ${chosen.map((s) => (s === 0 ? 'Specials' : `Season ${s}`)).join(', ')}`
              : 'Film'}
          </p>
        </div>
      </div>
      <div className="request-profile">
        <Avatar profile={app.profile!} />
        <div>
          <strong>For {app.profile?.name}</strong>
          <span>{app.profile?.accountName}</span>
        </div>
      </div>
      {context.isPending ? (
        <p className="request-loading" role="status">
          <LoaderCircle className="spin" size={18} /> Checking your household allowance…
        </p>
      ) : context.error ? (
        <ErrorState error={context.error} retry={() => context.refetch()} />
      ) : complete ? (
        <>
          <p className="modal-description">
            {saved?.review.state === 'pending'
              ? 'Your interest is saved and an administrator must approve the acquisition request.'
              : 'Your interest is saved for this profile.'}{' '}
            You’ll find this story in your requests and on your home screen when a playable version
            is available.
          </p>
          <p className="request-connection-note">
            {app.data?.acquisition
              ? 'Approved requests follow the configured acquisition policy. Your request page shows automatic progress or any review still needed.'
              : 'Acquisition is not connected in this PoC. Saving a request does not start a download.'}
          </p>
          <div className="modal-actions">
            <button className="button secondary" onClick={onClose}>
              Keep exploring
            </button>
            <Link
              to="/request/$id"
              params={{ id: title.id }}
              onClick={onClose}
              className="button primary"
            >
              Track request
              <ArrowRight size={17} />
            </Link>
          </div>
        </>
      ) : (
        <>
          <p className="modal-description">
            This request belongs to {app.profile?.name}. Once available, the title is shared with
            everyone who can access it.
          </p>
          {title.kind === 'series' && (
            <fieldset className="request-season-picker">
              <legend>Which seasons?</legend>
              <label className="checkbox-label">
                <input
                  type="radio"
                  name="request-scope"
                  checked={chosen === null}
                  onChange={() => setSeasonChoice(null)}
                />
                All seasons, including future additions
              </label>
              <label className="checkbox-label">
                <input
                  type="radio"
                  name="request-scope"
                  checked={chosen !== null}
                  disabled={!knownSeasons.length}
                  onChange={() => setSeasonChoice(existing?.seasons ?? knownSeasons)}
                />
                Choose seasons
              </label>
              {chosen !== null &&
                knownSeasons.map((s) => {
                  const episodes = title.episodes.filter((e) => e.season === s),
                    available = episodes.filter(isPlayable).length
                  return (
                    <label className="checkbox-label" key={s}>
                      <input
                        type="checkbox"
                        checked={chosen.includes(s)}
                        onChange={(e) =>
                          setSeasonChoice(
                            e.target.checked ? [...chosen, s] : chosen.filter((v) => v !== s),
                          )
                        }
                      />
                      {s === 0 ? 'Specials' : `Season ${s}`}
                      <span className="field-hint">
                        {available} of{' '}
                        {title.seasons.find((season) => season.number === s)?.episodeCount ??
                          episodes.length}{' '}
                        episodes available
                      </span>
                    </label>
                  )
                })}
            </fieldset>
          )}
          {context.data!.requiresApproval && (
            <p className="request-connection-note">
              New or changed requests in this household need administrator approval.
            </p>
          )}
          {context.data!.alsoWanted > 0 && (
            <p className="request-shared-note">
              {context.data!.alsoWanted} other{' '}
              {context.data!.alsoWanted === 1 ? 'profile wants' : 'profiles want'} this too. Your
              interest will be kept separately.
            </p>
          )}
          <div className="request-allowance">
            <strong>
              {context.data!.allowance.remaining} of {context.data!.allowance.limit} household
              requests remaining
            </strong>
            <span>
              Across all profiles, over the last 24 hours.{' '}
              {context.data!.countsAgainstAllowance
                ? 'This title uses one request.'
                : 'This title is already counted; adding your interest uses no extra request.'}
            </span>
          </div>
          {context.data!.reason && (
            <p className="form-error" role="alert">
              {context.data!.reason}
            </p>
          )}
          {context.data!.allowance.remaining === 0 && context.data!.allowance.resetsAt && (
            <p className="field-hint">
              The next allowance becomes available{' '}
              {requestDate(context.data!.allowance.resetsAt, true)}.
            </p>
          )}
          <p className="request-connection-note">
            {app.data?.acquisition
              ? 'This saves your request. Approved requests follow automatic acquisition settings or recorded administrator review.'
              : 'PoC · This saves your request. Acquisition is not connected yet.'}
          </p>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="modal-actions">
            <button className="button secondary" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <button
              className="button primary"
              onClick={submit}
              disabled={busy || !context.data!.canRequest || (chosen !== null && !chosen.length)}
            >
              {busy ? <LoaderCircle className="spin" size={17} /> : <Plus size={17} />}
              {busy
                ? 'Saving request…'
                : force && existing && !['declined', 'withdrawn'].includes(existing.status)
                  ? 'Update request'
                  : existing
                    ? 'Request again'
                    : 'Confirm request'}
            </button>
          </div>
        </>
      )}
    </Modal>
  )
}

export function WithdrawRequest({
  request,
  onClose,
}: {
  request: RequestItem
  onClose: () => void
}) {
  const app = useApp()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const withdraw = async () => {
    setBusy(true)
    setError('')
    try {
      await app.request(`requests/${request.title.id}`, { method: 'DELETE', body: '{}' })
      await app.refresh()
      app.notify('Request withdrawn. You can find it in your request history.')
      onClose()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={`Withdraw ${request.title.name}?`}
      onClose={() => {
        if (!busy) onClose()
      }}
    >
      <p className="modal-description">
        This removes {app.profile?.name}’s active request. Your history stays available, and you can
        request it again later. It does not delete media or withdraw anyone else’s interest.
      </p>
      {request.alsoWanted > 0 && (
        <p className="request-shared-note">
          {request.alsoWanted} other {request.alsoWanted === 1 ? 'profile is' : 'profiles are'}{' '}
          still interested.
        </p>
      )}
      <p className="field-hint">Withdrawing does not refund a request used in the last 24 hours.</p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="modal-actions">
        <button className="button secondary" onClick={onClose} disabled={busy}>
          Keep request
        </button>
        <button className="button secondary danger-button" onClick={withdraw} disabled={busy}>
          {busy ? 'Withdrawing…' : 'Withdraw request'}
        </button>
      </div>
    </Modal>
  )
}
