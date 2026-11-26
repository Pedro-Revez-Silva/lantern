import { useState } from 'react'
import { ApiError, useApp } from '../lib/client'
import { JELLYFIN_MIGRATION_PATH as PATH, type MigrationItem } from '../lib/jellyfin-migration'
import {
  ATTACHMENT_BATCH_LIMIT,
  type AttachmentPlan,
  type AttachmentReceipt,
} from '../lib/source-episode-attachment'

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const unknownOutcome = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const minutes = (seconds: number | null) =>
  seconds ? `${Math.max(1, Math.round(seconds / 60))} min` : 'length unknown'

export function EpisodeAttachment({
  migrationId,
  items,
}: {
  migrationId: string
  items: MigrationItem[]
}) {
  const app = useApp()
  const [added, setAdded] = useState<string[]>([])
  const candidates = items.filter((item) => item.attachable && !added.includes(item.ref))
  const [chosen, setChosen] = useState<string[]>([])
  const [plan, setPlan] = useState<AttachmentPlan | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [unknown, setUnknown] = useState(false)
  const [receipt, setReceipt] = useState<AttachmentReceipt | null>(null)
  if (!candidates.length && !receipt) return null

  const next = () => {
    setReceipt(null)
    setPlan(null)
    setChosen([])
    setError('')
  }

  const toggle = (ref: string) => {
    setPlan(null)
    setChosen((current) =>
      current.includes(ref)
        ? current.filter((value) => value !== ref)
        : current.length < ATTACHMENT_BATCH_LIMIT
          ? [...current, ref]
          : current,
    )
  }

  const review = async () => {
    setBusy(true)
    setError('')
    try {
      setPlan(
        await app.request<AttachmentPlan>(`${PATH}/migrations/${migrationId}/attachments/preview`, {
          method: 'POST',
          body: JSON.stringify({ refs: chosen }),
        }),
      )
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Lantern could not check these files.')
    } finally {
      setBusy(false)
    }
  }

  const confirm = async () => {
    if (!plan) return
    setBusy(true)
    setError('')
    try {
      const done = await app.request<AttachmentReceipt>(
        `${PATH}/migrations/${migrationId}/attachments`,
        {
          method: 'POST',
          body: JSON.stringify({ refs: plan.entries.map((e) => e.ref), digest: plan.digest }),
        },
      )
      setAdded((current) => [...current, ...done.attached.map((a) => a.ref)])
      setReceipt(done)
      setUnknown(false)
    } catch (e) {
      setUnknown(unknownOutcome(e))
      setError(
        unknownOutcome(e)
          ? 'Lantern did not answer. Confirm again: each batch is added at most once.'
          : e instanceof Error
            ? e.message
            : 'Lantern could not add these files.',
      )
    } finally {
      setBusy(false)
    }
  }

  if (receipt)
    return (
      <div className="title-consolidation" role="status">
        <p>
          {plural(receipt.attached.length, 'file')} added to Lantern
          {receipt.alreadyApplied ? ' (this batch was already added earlier)' : ''}.
        </p>
        <p className="field-hint">
          You can add more files from this review. When you have added all you want, cancel it and
          start a new migration to bring their watched state across.
        </p>
        {candidates.length ? (
          <button type="button" className="button secondary compact" onClick={next}>
            Choose more files
          </button>
        ) : null}
      </div>
    )

  return (
    <div className="title-consolidation">
      <p className="field-hint">
        Lantern could not number these files from their names. Jellyfin gives each one season and
        episode. Choose up to {ATTACHMENT_BATCH_LIMIT} to check; Lantern reads each file with its
        own prober, and nothing is moved, renamed or copied.
      </p>
      <fieldset disabled={busy}>
        <legend>Files to add to Lantern</legend>
        {candidates.map((item) => (
          <label key={item.ref} className="title-consolidation-choice">
            <input
              type="checkbox"
              checked={chosen.includes(item.ref)}
              onChange={() => toggle(item.ref)}
            />{' '}
            <span>
              {item.seriesName} · S{item.season} E{item.episode} · {item.name}
            </span>
          </label>
        ))}
      </fieldset>
      <button
        type="button"
        className="button secondary compact"
        disabled={!chosen.length || busy}
        onClick={() => void review()}
      >
        Check {plural(chosen.length, 'file')}
      </button>
      {plan ? (
        <div className="title-consolidation-plan">
          <ul>
            {plan.entries.map((entry) => (
              <li key={entry.ref}>
                <strong>
                  S{entry.season ?? '?'} E{entry.episode ?? '?'} · {entry.file}
                </strong>
                {entry.target ? (
                  <span>
                    {' '}
                    → {entry.target.titleName} · {entry.target.creates ? 'new episode ' : ''}
                    {entry.target.episodeName} · {minutes(entry.duration)}
                    {entry.resolution ? ` · ${entry.resolution}` : ''}
                  </span>
                ) : null}
                {entry.refusal ? <p className="field-hint">{entry.refusal}</p> : null}
              </li>
            ))}
          </ul>
          {plan.canConfirm ? (
            <button
              type="button"
              className="button compact"
              disabled={busy}
              onClick={() => void confirm()}
            >
              {unknown
                ? 'Confirm this batch again'
                : `Add ${plural(plan.entries.length, 'file')} to Lantern`}
            </button>
          ) : (
            <p className="field-hint">Remove the files Lantern refuses, then check again.</p>
          )}
        </div>
      ) : null}
      {error ? (
        <p className="field-hint" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  )
}
