import { useState } from 'react'
import { AlertTriangle, BellRing, CheckCircle2, Send } from 'lucide-react'
import { useApp, useData } from '../lib/client'
import {
  NOTIFICATION_WEBHOOK_TEXT,
  type NotificationDeliveryEntry,
  type NotificationDeliveryStatus,
} from '../lib/notification-delivery'
import { requestDate } from '../lib/requests'
import { ErrorState, Loading } from './ui'

const stateLabels: Record<NotificationDeliveryEntry['state'], string> = {
  queued: 'Waiting',
  sending: 'Sending',
  retry: 'Retrying',
  delivered: 'Delivered',
  dead: 'Not delivered',
  cancelled: 'Cancelled',
  held: 'Held for review',
}
const at = (ms: number) => requestDate(new Date(ms).toISOString(), true)

function History({ entries }: { entries: NotificationDeliveryEntry[] }) {
  if (!entries.length)
    return <p className="settings-note">No alerts have been sent for this profile yet.</p>
  return (
    <ul className="settings-note" aria-label="Recent alerts">
      {entries.map((entry) => (
        <li key={entry.id}>
          <strong>
            {entry.kind === 'test' ? 'Test alert' : 'Alert'} · {stateLabels[entry.state]}
          </strong>{' '}
          <span className="muted">
            {at(entry.createdAt)}
            {entry.attempts > 1 ? ` · ${entry.attempts} attempts` : ''}
            {entry.nextAt ? ` · next try ${at(entry.nextAt)}` : ''}
          </span>
          <br />
          <small className="muted">
            {entry.outcome} Delivery ID <code>{entry.id.slice(0, 8)}</code>
          </small>
        </li>
      ))}
    </ul>
  )
}

/**
 * Current-profile opt-in for the operator's external alert webhook. The
 * destination is configured on the server and never shown here.
 */
export function NotificationDeliverySection() {
  const app = useApp()
  const status = useData<NotificationDeliveryStatus>('notification-delivery')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const act = async (action: string, done: string) => {
    setBusy(action)
    setError('')
    try {
      await app.request(`notification-delivery/${action}`, { method: 'POST', body: '{}' })
      await status.refetch()
      app.notify(done)
    } catch (e) {
      setError((e as Error).message)
      await status.refetch().catch(() => {})
    } finally {
      setBusy(null)
    }
  }
  const data = status.data
  const describe = (s: NotificationDeliveryStatus) => {
    if (s.server === 'off')
      return 'External alerts are not set up on this server. Your Lantern inbox still shows every notification.'
    if (s.server === 'unavailable')
      return 'External alerts are switched on but the server configuration needs attention, so nothing is sent.'
    if (!s.eligible) return 'This profile cannot send external alerts.'
    return `When something new arrives in ${app.profile?.name}’s inbox, Lantern sends “${NOTIFICATION_WEBHOOK_TEXT}” to ${s.label}. Alerts never include titles, names, messages or your profile${s.includesAppLink ? ', only a link to Lantern' : ''}. Your inbox is not marked read.`
  }
  return (
    <section className="settings-section" aria-labelledby="notification-delivery-heading">
      <div className="settings-section-title">
        <BellRing size={21} />
        <h2 id="notification-delivery-heading">External alerts</h2>
      </div>
      <div className="settings-card">
        {status.isPending ? (
          <Loading message="Checking alert settings…" />
        ) : status.error ? (
          <ErrorState error={status.error} retry={() => void status.refetch()} />
        ) : data ? (
          <>
            <div className="setting-row">
              <div>
                <h3>Alerts for {app.profile?.name}</h3>
                <p>{describe(data)}</p>
                {data.problem && <p>{data.problem}</p>}
                {data.message && !data.optedIn && <p>{data.message}</p>}
                {data.optedIn && data.optedInAt && (
                  <p>
                    On since {at(data.optedInAt)}. Earlier notifications are not sent. Delivery is
                    at-least-once, so the same alert can occasionally arrive twice.
                  </p>
                )}
              </div>
              <div className="inbox-actions">
                {data.server !== 'ready' || !data.eligible ? (
                  <span className="setting-badge neutral">
                    <AlertTriangle size={14} aria-hidden="true" />
                    {data.server === 'off'
                      ? 'Not configured'
                      : data.server === 'unavailable'
                        ? 'Unavailable'
                        : 'Not available'}
                  </span>
                ) : data.optedIn ? (
                  <>
                    <span className="setting-badge">
                      <CheckCircle2 size={14} aria-hidden="true" />
                      On
                    </span>
                    <button
                      className="button secondary compact"
                      disabled={!!busy}
                      onClick={() => void act('test', 'Test alert queued.')}
                    >
                      <Send size={15} aria-hidden="true" />
                      {busy === 'test' ? 'Queuing…' : 'Send test'}
                    </button>
                    <button
                      className="button secondary compact"
                      disabled={!!busy}
                      onClick={() =>
                        void act('opt-out', 'External alerts turned off for this profile.')
                      }
                    >
                      {busy === 'opt-out' ? 'Turning off…' : 'Turn off'}
                    </button>
                  </>
                ) : (
                  <button
                    className="button secondary compact"
                    disabled={!!busy}
                    onClick={() =>
                      void act('opt-in', 'External alerts turned on for this profile.')
                    }
                  >
                    {busy === 'opt-in' ? 'Turning on…' : 'Turn on alerts'}
                  </button>
                )}
              </div>
            </div>
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            {data.counts.held > 0 && (
              <div className="setting-row">
                <div>
                  <h3>
                    {data.counts.held} {data.counts.held === 1 ? 'alert is' : 'alerts are'} held
                  </h3>
                  <p>
                    The server’s alert destination changed after these were queued. Send them to the
                    current destination, or discard them.
                  </p>
                </div>
                <div className="inbox-actions">
                  <button
                    className="button secondary compact"
                    disabled={!!busy || !data.optedIn || data.server !== 'ready'}
                    onClick={() => void act('held/send', 'Held alerts queued.')}
                  >
                    Send held
                  </button>
                  <button
                    className="button secondary compact"
                    disabled={!!busy}
                    onClick={() => void act('held/discard', 'Held alerts discarded.')}
                  >
                    Discard held
                  </button>
                </div>
              </div>
            )}
            {(data.optedIn || data.history.length > 0) && (
              <div className="setting-row">
                <div>
                  <h3>Recent alerts</h3>
                  <p>
                    {data.counts.delivered} delivered · {data.counts.pending} waiting ·{' '}
                    {data.counts.failed} not delivered · {data.counts.cancelled} cancelled
                  </p>
                  <History entries={data.history} />
                </div>
              </div>
            )}
          </>
        ) : null}
      </div>
    </section>
  )
}
