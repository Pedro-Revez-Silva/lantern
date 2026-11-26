import { useState, type FormEvent } from 'react'
import { Link } from '@tanstack/react-router'
import { useApp, useData } from '../lib/client'
import { incompletePlanMessage, type DvrPlan } from '../lib/dvr-plan'
import { tunerPolicyLine } from '../lib/dvr-tuner-policy'

export { incompletePlanMessage } from '../lib/dvr-plan'
import { ErrorState, Loading } from './ui'

const time = (at: number) =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })
export function RecordingPriority({ id, priority }: { id: string; priority: number }) {
  const app = useApp(),
    [value, setValue] = useState(priority),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const save = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      await app.request(`recordings/${id}/priority`, {
        method: 'POST',
        body: JSON.stringify({ priority: value, expectedPriority: priority }),
      })
      await app.refresh()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form className="access-form" onSubmit={save}>
      <label>
        Recording priority (0–100)
        <input
          type="number"
          min={0}
          max={100}
          required
          value={value}
          onChange={(e) => setValue(Number(e.target.value))}
        />
      </label>
      <p className="field-hint">
        Higher numbers go first when recordings are due together. Captures already running keep
        their tuner.
      </p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <button className="button secondary compact" disabled={busy || value === priority}>
        {busy ? 'Saving…' : 'Save priority'}
      </button>
    </form>
  )
}

export function DvrPlanSection() {
  const data = useData<DvrPlan>('dvr-plan', 'recordings/plan', { refetchInterval: 5000 })
  if (data.isPending) return <Loading message="Checking the recording schedule…" />
  if (data.error) return <ErrorState error={data.error} />
  const plan = data.data
  if (plan.complete && !plan.items.length) return null
  return (
    <section className="settings-section" aria-label="Recording conflicts and priorities">
      <div className="section-heading">
        <div>
          <h2>Recording schedule</h2>
          <p>
            {plan.tuners} shared TV {plan.tuners === 1 ? 'tuner' : 'tuners'}. Forecast includes
            scheduled captures and padding.
            {plan.tunerGroups && ' Provider tuner-group budgets also apply.'} Live viewers, source
            failures and retry delays can change the result.
          </p>
          {plan.tunerPolicy && <p className="field-hint">{tunerPolicyLine(plan.tunerPolicy)}</p>}
        </div>
      </div>
      {!plan.complete ? (
        <p role="status">{incompletePlanMessage(plan)}</p>
      ) : (
        <div className="settings-card">
          {plan.items.map((item) => (
            <div className="setting-row" key={item.id}>
              <div>
                <h3>
                  <Link to="/recording/$id" params={{ id: item.id }}>
                    {item.title}
                  </Link>
                </h3>
                <p>
                  {item.channelName} · {time(item.startsAt)}–{time(item.endsAt)} · Priority{' '}
                  {item.priority}
                </p>
                <p
                  role={
                    item.state === 'conflict' || item.state === 'delayed' ? 'status' : undefined
                  }
                >
                  {item.state === 'capturing'
                    ? 'Capturing now; keeps its tuner.'
                    : item.state === 'conflict'
                      ? 'Tuner conflict: other captures occupy the full window.'
                      : item.state === 'delayed'
                        ? `Tuner conflict: earliest estimated start ${time(item.captureStartsAt!)}. Part of this recording may be missed.`
                        : 'A tuner is expected to be available.'}
                </p>
                {item.canEdit && (
                  <RecordingPriority
                    key={`${item.id}:${item.priority}`}
                    id={item.id}
                    priority={item.priority}
                  />
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
