import { useState, type FormEvent } from 'react'
import { ApiError, useApp, useData } from '../lib/client'
import {
  JOB_EVENT_RETENTION_LIMITS as LIMITS,
  type JobEventRetentionConfirmation,
  type JobEventRetentionPreview,
  type JobEventRetentionStatus,
} from '../lib/job-retention'
import { ErrorState, Loading, Modal } from './ui'

const PATH = 'manage/job-event-retention'
const local = (ms: number) => new Date(ms).toLocaleString()
const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`
const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`
/** No answer, or a server failure: the change may or may not have been applied. */
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500

/**
 * Native-administrator control for trimming older events of finished
 * background jobs. Jobs themselves and all other history are never removed.
 */
export function JobEventRetentionSection() {
  const status = useData<JobEventRetentionStatus>('job-event-retention', PATH, {
    refetchInterval: 30000,
  })
  return (
    <section className="job-event-retention" aria-labelledby="job-event-retention-heading">
      <h3 id="job-event-retention-heading">Job event retention</h3>
      {status.isPending ? (
        <Loading message="Checking job event retention…" />
      ) : status.error ? (
        <ErrorState error={status.error} retry={() => void status.refetch()} />
      ) : (
        <RetentionControls
          status={status.data}
          reload={async () => {
            const latest = await status.refetch()
            if (latest.error) throw latest.error
            return latest.data ?? status.data
          }}
        />
      )}
    </section>
  )
}

function describe(status: JobEventRetentionStatus) {
  const { policy } = status
  if (policy.state === 'off') return 'Off. Lantern keeps every job event.'
  const by = policy.confirmedByYou ? 'you' : (policy.confirmedBy ?? 'an administrator')
  const since = policy.confirmedAt ? ` on ${local(policy.confirmedAt)}` : ''
  if (policy.state === 'paused') return `Paused. It was confirmed by ${by}${since}.`
  return `On, confirmed by ${by}${since}. Events older than ${plural(policy.retentionDays, 'day')} are permanently deleted from finished jobs, keeping each job’s latest ${policy.keepPerJob}. This keeps running automatically until it is turned off.`
}
function lastPass(status: JobEventRetentionStatus) {
  const pass = status.lastPass
  if (!pass) return status.policy.state === 'on' ? 'The first pass runs shortly.' : null
  if (pass.outcome === 'paused') return `Last pass ${local(pass.at)} paused; nothing was removed.`
  return `Last pass ${local(pass.at)} removed ${plural(pass.deleted, 'older event')}${pass.outcome === 'more' ? '; more remain, so the next pass runs shortly' : ''}.`
}

type Unknown = { kind: 'confirm'; preview: JobEventRetentionPreview } | { kind: 'disable' } | null

function RetentionControls({
  status,
  reload,
}: {
  status: JobEventRetentionStatus
  reload: () => Promise<JobEventRetentionStatus>
}) {
  const app = useApp()
  const { policy } = status
  // The draft survives background refreshes and failed reviews.
  const [draft, setDraft] = useState(() => ({
    retentionDays: String(policy.retentionDays),
    keepPerJob: String(policy.keepPerJob),
  }))
  const [review, setReview] = useState<JobEventRetentionPreview | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const [busy, setBusy] = useState<'preview' | 'confirm' | 'disable' | null>(null)
  const [error, setError] = useState('')
  const [unknown, setUnknown] = useState<Unknown>(null)

  const closeReview = () => {
    setReview(null)
    setAcknowledged(false)
    setUnknown((u) => (u?.kind === 'confirm' ? null : u))
  }
  const start = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setBusy('preview')
    setError('')
    try {
      const preview = await app.request<JobEventRetentionPreview>(`${PATH}/previews`, {
        method: 'POST',
        body: JSON.stringify({
          retentionDays: Number(draft.retentionDays),
          keepPerJob: Number(draft.keepPerJob),
          expectedRevision: policy.revision,
        }),
      })
      setAcknowledged(false)
      setUnknown(null)
      setReview(preview)
    } catch (e) {
      setError(
        uncertain(e)
          ? 'Lantern could not prepare the review. Nothing was changed; try again.'
          : (e as Error).message,
      )
      if (e instanceof ApiError && e.status === 409) await reload().catch(() => {})
    } finally {
      setBusy(null)
    }
  }
  /** Sends exactly this review. Repeating it is safe: the server answers once. */
  const confirm = async (preview: JobEventRetentionPreview) => {
    setBusy('confirm')
    setError('')
    try {
      const confirmation = await app.request<JobEventRetentionConfirmation>(
        `${PATH}/previews/${preview.id}/confirm`,
        {
          method: 'POST',
          body: JSON.stringify({ digest: preview.digest, acknowledge: true }),
        },
      )
      setUnknown(null)
      setReview(null)
      setAcknowledged(false)
      const latest = await reload().catch(() => confirmation.status)
      app.notify(
        confirmation.replayed
          ? `This review was already confirmed. Job event retention is currently ${latest.policy.state}.`
          : latest.policy.state !== 'on'
            ? `Job event retention is currently ${latest.policy.state}.`
            : preview.change
              ? 'Job event retention change saved.'
              : 'Job event retention is on.',
      )
    } catch (e) {
      if (uncertain(e)) setUnknown({ kind: 'confirm', preview })
      else {
        setUnknown(null)
        setReview(null)
        setAcknowledged(false)
        setError((e as Error).message)
        await reload().catch(() => {})
      }
    } finally {
      setBusy(null)
    }
  }
  const disable = async () => {
    setBusy('disable')
    setError('')
    try {
      await app.request<JobEventRetentionStatus>(`${PATH}/disable`, {
        method: 'POST',
        body: '{}',
      })
      setUnknown(null)
      await reload().catch(() => {})
      app.notify('Job event retention is off. Nothing was deleted.')
    } catch (e) {
      if (uncertain(e)) setUnknown({ kind: 'disable' })
      else {
        setUnknown(null)
        setError((e as Error).message)
        await reload().catch(() => {})
      }
    } finally {
      setBusy(null)
    }
  }
  const reloadAfterUnknown = async () => {
    setUnknown(null)
    closeReview()
    await reload().catch(() => {})
  }
  const pass = lastPass(status)

  return (
    <>
      <p>{describe(status)}</p>
      {policy.message && <p>{policy.message}</p>}
      {pass && <p className="field-hint">{pass}</p>}
      <p className="field-hint">
        {plural(status.counts.events, 'job event')} across {plural(status.counts.jobs, 'job')}{' '}
        stored now
        {status.totalDeleted ? ` · ${plural(status.totalDeleted, 'older event')} removed` : ''}.
        Only events of completed, failed or cancelled jobs can be removed. Jobs, their current
        status, downloads, requests, recordings and viewing history are always kept.
      </p>
      <form className="automation-intervals" onSubmit={start}>
        <label>
          Keep events for (days)
          <input
            type="number"
            name="retentionDays"
            min={LIMITS.retentionDays.min}
            max={LIMITS.retentionDays.max}
            step={1}
            required
            value={draft.retentionDays}
            onChange={(e) => {
              const value = e.target.value
              setDraft((d) => ({ ...d, retentionDays: value }))
            }}
          />
        </label>
        <label>
          Always keep each job’s latest
          <input
            type="number"
            name="keepPerJob"
            min={LIMITS.keepPerJob.min}
            max={LIMITS.keepPerJob.max}
            step={1}
            required
            value={draft.keepPerJob}
            onChange={(e) => {
              const value = e.target.value
              setDraft((d) => ({ ...d, keepPerJob: value }))
            }}
          />
        </label>
        <button className="button secondary compact" disabled={busy !== null}>
          {busy === 'preview'
            ? 'Preparing review…'
            : policy.state === 'on'
              ? 'Review change'
              : 'Review retention'}
        </button>
        {policy.state !== 'off' ? (
          <button
            type="button"
            className="button secondary compact"
            disabled={busy !== null}
            onClick={() => void disable()}
          >
            {busy === 'disable' ? 'Turning off…' : 'Turn off'}
          </button>
        ) : null}
      </form>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {unknown?.kind === 'disable' ? (
        <div role="alert">
          <p>
            Lantern did not confirm whether retention was turned off. Turning it off again is safe
            and deletes nothing.
          </p>
          <button
            type="button"
            className="button secondary compact"
            disabled={busy !== null}
            onClick={() => void disable()}
          >
            Turn off again
          </button>{' '}
          <button
            type="button"
            className="button secondary compact"
            disabled={busy !== null}
            onClick={() => void reloadAfterUnknown()}
          >
            Reload status
          </button>
        </div>
      ) : null}
      {review ? (
        <RetentionReview
          review={review}
          acknowledged={acknowledged}
          busy={busy !== null}
          confirming={busy === 'confirm'}
          unknown={unknown?.kind === 'confirm'}
          onAcknowledge={setAcknowledged}
          onConfirm={() => void confirm(review)}
          onReload={() => void reloadAfterUnknown()}
          // Keep an unconfirmed outcome visible until the exact retry or a status reload.
          onClose={busy === 'confirm' || unknown?.kind === 'confirm' ? () => {} : closeReview}
        />
      ) : null}
    </>
  )
}

function RetentionReview({
  review,
  acknowledged,
  busy,
  confirming,
  unknown,
  onAcknowledge,
  onConfirm,
  onReload,
  onClose,
}: {
  review: JobEventRetentionPreview
  acknowledged: boolean
  busy: boolean
  confirming: boolean
  unknown: boolean
  onAcknowledge: (value: boolean) => void
  onConfirm: () => void
  onReload: () => void
  onClose: () => void
}) {
  const { counts, proposal } = review
  return (
    <Modal
      title={review.change ? 'Review retention change' : 'Turn on job event retention'}
      onClose={onClose}
    >
      <p>
        Lantern will permanently delete events older than {plural(proposal.retentionDays, 'day')}{' '}
        from completed, failed or cancelled jobs, always keeping each job’s latest{' '}
        {proposal.keepPerJob}. This is ongoing: Lantern keeps deleting events automatically as they
        age, until retention is turned off. Deleted events can only be recovered from a backup.
      </p>
      <p>
        Kept regardless: every job and its current status, message, attempts and controls; every
        event of queued, running, waiting, retrying or needs-review jobs; downloads, requests,
        recordings and viewing history.
      </p>
      <ul aria-label="Retention review counts">
        <li>Job events stored now: {counts.events.toLocaleString()}</li>
        <li>
          Would be removed now: {plural(counts.eligibleEvents, 'event')} from{' '}
          {plural(counts.eligibleJobs, 'finished job')}
        </li>
        <li>Kept for active or running jobs: {counts.protectedActive.toLocaleString()}</li>
        <li>
          Kept as newer than {utc(review.cutoff)}: {counts.protectedRecent.toLocaleString()}
        </li>
        <li>
          Kept as each job’s latest {proposal.keepPerJob}: {counts.protectedLatest.toLocaleString()}
        </li>
      </ul>
      <p className="field-hint">
        {counts.eligibleEvents
          ? `Deletion runs in passes of at most ${review.batch} events, about ${plural(review.estimatedPasses, 'pass', 'passes')} for this backlog, one every ${plural(review.backlogMinutes, 'minute')} while older events remain, then about every ${plural(review.passMinutes, 'minute')}.`
          : `Nothing is old enough yet. Passes run about every ${plural(review.passMinutes, 'minute')} and remove events as they pass ${plural(proposal.retentionDays, 'day')}.`}{' '}
        Counts are from {local(review.createdAt)}; each pass rechecks job states and the policy
        before deleting, so totals change as jobs run. This review expires at{' '}
        {local(review.expiresAt)}.
      </p>
      <label className="toggle-row">
        <input
          type="checkbox"
          checked={acknowledged}
          disabled={busy}
          onChange={(e) => onAcknowledge(e.target.checked)}
        />
        I understand older job events will be permanently deleted, now and automatically from now
        on.
      </label>
      {unknown ? (
        <div role="alert">
          <p>
            Lantern did not confirm whether this was saved. Confirming this same review again is
            safe; it is applied at most once.
          </p>
          <button
            type="button"
            className="button secondary compact"
            disabled={busy}
            onClick={onReload}
          >
            Reload status
          </button>
        </div>
      ) : null}
      <div className="inbox-actions">
        <button
          type="button"
          className="button primary compact"
          disabled={!acknowledged || busy}
          onClick={onConfirm}
        >
          {confirming
            ? 'Confirming…'
            : unknown
              ? 'Confirm this review again'
              : review.change
                ? 'Save retention change'
                : 'Turn on retention'}
        </button>
        <button
          type="button"
          className="button secondary compact"
          disabled={confirming || unknown}
          onClick={onClose}
        >
          Cancel
        </button>
      </div>
    </Modal>
  )
}
