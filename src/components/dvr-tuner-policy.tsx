import { useRef, useState, type FormEvent } from 'react'
import { ApiError, useApp, useData } from '../lib/client'
import {
  TUNER_POLICY_LIMITS as LIMITS,
  TUNER_POLICY_MODE_DETAILS,
  TUNER_POLICY_MODE_LABELS,
  leadText,
  type TunerPolicyConfirmation,
  type TunerPolicyDisable,
  type TunerPolicyImpact,
  type TunerPolicyMode,
  type TunerPolicyPreview,
  type TunerPolicyStatus,
} from '../lib/dvr-tuner-policy'
import { ErrorState, Loading, Modal } from './ui'

const PATH = 'manage/tuner-policy'
const MODES: TunerPolicyMode[] = ['share', 'reserve', 'preempt']
const local = (ms: number) => new Date(ms).toLocaleString()
const count = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`
/** No answer, or a server failure: the change may or may not have been applied. */
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500

/**
 * Native-administrator control for the global tuner reservation policy
 * (docs/dvr-tuner-policy.md). Mounted for native server administrators only;
 * the server refuses everyone else, including the demo household.
 */
export function TunerPolicySection() {
  const status = useData<TunerPolicyStatus>('tuner-policy', PATH, { refetchInterval: 15000 })
  return (
    <section className="settings-section" aria-labelledby="tuner-policy-heading">
      <h2 id="tuner-policy-heading">Recordings and live TV tuners</h2>
      {status.isPending ? (
        <Loading message="Checking the tuner policy…" />
      ) : status.error ? (
        <ErrorState error={status.error} retry={() => void status.refetch()} />
      ) : (
        <PolicyControls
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

function describe(status: TunerPolicyStatus) {
  const { policy } = status
  if (policy.state === 'off')
    return `${TUNER_POLICY_MODE_LABELS.share} (the original behaviour). Nothing is reserved and no live channel is stopped for a recording.`
  const by = policy.confirmedByYou ? 'you' : (policy.confirmedBy ?? 'an administrator')
  const since = policy.confirmedAt ? ` on ${local(policy.confirmedAt)}` : ''
  if (policy.state === 'paused')
    return `Paused: ${TUNER_POLICY_MODE_LABELS[policy.savedMode]} was confirmed by ${by}${since}. Tuners are shared without reservations until it is reviewed again.`
  return `On: ${TUNER_POLICY_MODE_LABELS[policy.mode]}, ${leadText(policy.leadSeconds)} ahead, confirmed by ${by}${since}. It applies to every household’s live TV until it is turned off.`
}
function impactLines(impact: TunerPolicyImpact, mode: TunerPolicyMode) {
  return [
    `Live channels open now on this server: ${impact.liveChannels} (${count(impact.liveViewers, 'viewer')})`,
    `Channels a recording is using now (always kept): ${impact.recordingChannels}`,
    impact.complete
      ? `Eligible recordings due within the lead time: ${impact.imminentCaptures}`
      : 'The upcoming schedule could not be fully checked; new live channels would be refused until it can be.',
    ...(mode === 'preempt'
      ? [`Live-only channels a due recording could stop right now: ${impact.stoppableChannels}`]
      : []),
  ]
}

type Unknown =
  { kind: 'confirm'; preview: TunerPolicyPreview } | { kind: 'disable'; revision: number } | null

function PolicyControls({
  status,
  reload,
}: {
  status: TunerPolicyStatus
  reload: () => Promise<TunerPolicyStatus>
}) {
  const app = useApp()
  const { policy } = status
  // The draft survives background refreshes, refusals and unknown outcomes.
  const [draft, setDraft] = useState(() => ({
    mode: (policy.state === 'on' ? policy.mode : 'reserve') as TunerPolicyMode,
    lead: String(policy.leadSeconds),
  }))
  const [review, setReview] = useState<TunerPolicyPreview | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const [busy, setBusy] = useState<'preview' | 'confirm' | 'disable' | null>(null)
  const [error, setError] = useState('')
  const [unknown, setUnknown] = useState<Unknown>(null)
  // A press while a request is in flight is ignored, not queued.
  const inFlight = useRef(false)
  const guard = async (kind: NonNullable<typeof busy>, work: () => Promise<void>) => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(kind)
    setError('')
    try {
      await work()
    } finally {
      inFlight.current = false
      setBusy(null)
    }
  }
  const closeReview = () => {
    setReview(null)
    setAcknowledged(false)
    setUnknown((u) => (u?.kind === 'confirm' ? null : u))
  }
  const start = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (draft.mode === 'share') return void disable(policy.revision)
    void guard('preview', async () => {
      try {
        const preview = await app.request<TunerPolicyPreview>(`${PATH}/previews`, {
          method: 'POST',
          body: JSON.stringify({
            mode: draft.mode,
            leadSeconds: Number(draft.lead),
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
      }
    })
  }
  /** Sends exactly this review. Repeating it is safe: the server applies it once. */
  const confirm = (preview: TunerPolicyPreview) =>
    guard('confirm', async () => {
      try {
        const result = await app.request<TunerPolicyConfirmation>(
          `${PATH}/previews/${preview.id}/confirm`,
          { method: 'POST', body: JSON.stringify({ digest: preview.digest, acknowledge: true }) },
        )
        setUnknown(null)
        setReview(null)
        setAcknowledged(false)
        const latest = await reload().catch(() => result.status)
        const now = describe(latest)
        app.notify(
          result.superseded
            ? `This review was already confirmed, but a later decision replaced it. Current policy: ${now}`
            : result.replayed
              ? `This review was already confirmed. Current policy: ${now}`
              : latest.policy.state === 'on'
                ? `Tuner policy saved: ${TUNER_POLICY_MODE_LABELS[latest.policy.mode]}.`
                : `Current policy: ${now}`,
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
      }
    })
  /** Turns off the exact revision the administrator saw; a retry repeats it. */
  const disable = (revision: number) =>
    guard('disable', async () => {
      try {
        const result = await app.request<TunerPolicyDisable>(`${PATH}/disable`, {
          method: 'POST',
          body: JSON.stringify({ expectedRevision: revision }),
        })
        setUnknown(null)
        setDraft((d) => (d.mode === 'share' ? { ...d, mode: 'reserve' } : d))
        const latest = await reload().catch(() => result.status)
        app.notify(
          result.outcome === 'replayed' && result.superseded
            ? `It was already turned off, and a later decision has since changed it. Current policy: ${describe(latest)}`
            : 'Tuners are shared without reservations. Channels already playing and recordings already running are unchanged.',
        )
      } catch (e) {
        if (uncertain(e)) setUnknown({ kind: 'disable', revision })
        else {
          setUnknown(null)
          setError((e as Error).message)
          await reload().catch(() => {})
        }
      }
    })
  const reloadAfterUnknown = async () => {
    setUnknown(null)
    closeReview()
    await reload().catch(() => {})
  }
  const lead = Number(draft.lead)

  return (
    <>
      <p role="status">{describe(status)}</p>
      {policy.message && <p>{policy.message}</p>}
      <p className="field-hint">
        This server has {count(status.tuners.limit, 'live channel tuner')}
        {status.tuners.tunerGroups ? ', with provider tuner-group budgets' : ''}. Budgets count
        distinct channels, not network connections. Viewers of the same channel always share one
        tuner.
      </p>
      <form className="access-form" onSubmit={start} aria-label="Tuner policy">
        <fieldset disabled={busy !== null}>
          <legend>When recordings and live TV need the same tuners</legend>
          {MODES.map((mode) => (
            <label className="toggle-row" key={mode}>
              <input
                type="radio"
                name="tuner-policy-mode"
                value={mode}
                checked={draft.mode === mode}
                onChange={() => setDraft((d) => ({ ...d, mode }))}
              />
              <span>
                <strong>{TUNER_POLICY_MODE_LABELS[mode]}</strong>
                <span className="field-hint"> {TUNER_POLICY_MODE_DETAILS[mode]}</span>
              </span>
            </label>
          ))}
          {draft.mode !== 'share' && (
            <label>
              Keep tuners free this many seconds before a recording starts ({LIMITS.leadSeconds.min}
              –{LIMITS.leadSeconds.max})
              <input
                type="number"
                name="leadSeconds"
                min={LIMITS.leadSeconds.min}
                max={LIMITS.leadSeconds.max}
                step={1}
                required
                value={draft.lead}
                onChange={(e) => {
                  const value = e.target.value
                  setDraft((d) => ({ ...d, lead: value }))
                }}
              />
            </label>
          )}
          {draft.mode !== 'share' && (
            <p className="field-hint">
              Recording padding is already part of each saved window and is not added again.
              {Number.isInteger(lead) && lead === 0
                ? ' With 0, nothing is kept free ahead of time; recordings only get preference once they are due.'
                : ''}
            </p>
          )}
          <button className="button secondary compact">
            {busy === 'preview'
              ? 'Preparing review…'
              : busy === 'disable'
                ? 'Turning off…'
                : draft.mode === 'share'
                  ? policy.state === 'off'
                    ? 'Already sharing'
                    : 'Turn off tuner policy'
                  : policy.state === 'on'
                    ? 'Review change'
                    : 'Review tuner policy'}
          </button>
        </fieldset>
      </form>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {unknown?.kind === 'disable' ? (
        <div role="alert">
          <p>
            Lantern did not confirm whether the tuner policy was turned off. Turning it off again is
            safe: it never overrides a newer decision by another administrator.
          </p>
          <button
            type="button"
            className="button secondary compact"
            disabled={busy !== null}
            onClick={() => void disable(unknown.revision)}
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
        <PolicyReview
          review={review}
          acknowledged={acknowledged}
          busy={busy !== null}
          confirming={busy === 'confirm'}
          unknown={unknown?.kind === 'confirm'}
          onAcknowledge={setAcknowledged}
          onConfirm={() => void confirm(review)}
          onReload={() => void reloadAfterUnknown()}
          // Keep an unconfirmed outcome visible until the exact retry or a reload.
          onClose={busy === 'confirm' || unknown?.kind === 'confirm' ? () => {} : closeReview}
        />
      ) : null}
    </>
  )
}

function PolicyReview({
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
  review: TunerPolicyPreview
  acknowledged: boolean
  busy: boolean
  confirming: boolean
  unknown: boolean
  onAcknowledge: (value: boolean) => void
  onConfirm: () => void
  onReload: () => void
  onClose: () => void
}) {
  const keep = useRef<HTMLButtonElement>(null)
  const { proposal, impact } = review
  return (
    <Modal
      title={review.change ? 'Review tuner policy change' : 'Turn on the tuner policy'}
      onClose={onClose}
      initialFocusRef={keep}
    >
      <p>
        <strong>{TUNER_POLICY_MODE_LABELS[proposal.mode]}</strong>,{' '}
        {proposal.leadSeconds
          ? `keeping tuners free from ${leadText(proposal.leadSeconds)} before a recording starts`
          : 'with no tuners kept free ahead of time'}
        . {TUNER_POLICY_MODE_DETAILS[proposal.mode]}
      </p>
      <p>
        This affects live TV for every household on this server, from now on, until it is turned
        off. A refused live channel says a recording needs the tuner; nothing is retried
        automatically.
        {proposal.mode === 'preempt'
          ? ' A stopped channel loses its pause and rewind buffer, and its viewers must choose Retry.'
          : ' Channels already playing are never stopped.'}
      </p>
      <p>
        Recordings already running keep their tuner, and a recording is never stopped for another
        one, whatever its priority. This is headroom, not a guarantee: a source failure, a late
        schedule change or too few tuners can still prevent a capture.
      </p>
      <ul aria-label="Tuner policy impact">
        {impactLines(impact, proposal.mode).map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <p className="field-hint">
        Counts are from {local(review.createdAt)} and change as people watch and record. Only totals
        are shown; no household’s programmes or channels. This review expires at{' '}
        {local(review.expiresAt)}.
      </p>
      <label className="toggle-row">
        <input
          type="checkbox"
          checked={acknowledged}
          disabled={busy}
          onChange={(e) => onAcknowledge(e.target.checked)}
        />
        I understand this changes live TV for every household
        {proposal.mode === 'preempt' ? ' and can stop live channels and their pause buffers' : ''}.
      </label>
      {unknown ? (
        <div role="alert">
          <p>
            Lantern did not confirm whether this was saved. Confirming this same review again is
            safe; it is applied at most once and never replaces a newer decision.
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
        {unknown ? null : (
          <button
            type="button"
            className="button primary compact"
            disabled={confirming}
            onClick={onClose}
            ref={keep}
          >
            Keep current policy
          </button>
        )}
        <button
          type="button"
          className="button secondary compact"
          disabled={!acknowledged || busy}
          onClick={onConfirm}
        >
          {confirming
            ? 'Confirming…'
            : unknown
              ? 'Confirm this review again'
              : review.change
                ? 'Save tuner policy change'
                : 'Turn on tuner policy'}
        </button>
      </div>
    </Modal>
  )
}
