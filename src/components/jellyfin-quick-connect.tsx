import { useState, type FormEvent } from 'react'
import { MonitorSmartphone } from 'lucide-react'
import { api, useApp } from '../lib/client'
import type { Bootstrap, Profile } from '../lib/types'
import { Avatar } from './ui'

type PendingApp = {
  Code: string
  AppName: string
  AppVersion: string
  DeviceName: string
  DateAdded: string
  ExpiresAt: string
  Binding: string
  ProfileId: string
  ProfileName: string
}
type Notice = { kind: 'error' | 'success'; text: string }

class QuickConnectError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message)
  }
}

async function quickConnect<T>(
  profile: Profile,
  code: string,
  method: 'GET' | 'POST',
  binding?: string,
): Promise<T> {
  const response = await fetch(`/jellyfin/QuickConnect/Authorize?code=${code}`, {
    method,
    credentials: 'same-origin',
    headers: {
      'X-Lantern-Request': '1',
      'X-Lantern-Profile': profile.id,
      ...(binding ? { 'X-Lantern-Quick-Connect': binding } : {}),
    },
  })
  const text = await response.text()
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = null
  }
  if (!response.ok) {
    const title =
      body && typeof body === 'object' && 'title' in body && typeof body.title === 'string'
        ? body.title
        : 'Lantern could not reach Quick Connect.'
    throw new QuickConnectError(title, response.status)
  }
  return body as T
}

function explain(error: unknown) {
  if (!(error instanceof QuickConnectError)) return 'Lantern could not reach Quick Connect.'
  if (error.status === 404)
    return 'No Jellyfin app is waiting for this code. Codes last 10 minutes; check the code shown on your device.'
  if (error.status === 429) return 'Too many tries for this profile. Wait a minute and try again.'
  if (error.status === 401 && /disabled/i.test(error.message))
    return 'Quick Connect is turned off on this server.'
  return error.message
}

const time = (value: string) =>
  new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

export function JellyfinQuickConnect() {
  const app = useApp()
  if (!app.data?.jellyfinQuickConnect || !app.profile) return null
  return <QuickConnectApproval key={app.profile.id} profile={app.profile} />
}

function QuickConnectApproval({ profile }: { profile: Profile }) {
  const app = useApp()
  const [code, setCode] = useState(''),
    [pending, setPending] = useState<PendingApp | null>(null),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState<Notice | null>(null)
  const recover = async (error: unknown) => {
    if (error instanceof QuickConnectError && [401, 403, 409].includes(error.status)) {
      setPending(null)
      const next = await api<Bootstrap>('bootstrap').catch(() => null)
      if (next && next.activeProfile?.id !== profile.id) app.accept(next)
    }
    setNotice({ kind: 'error', text: explain(error) })
  }
  const lookUp = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setNotice(null)
    try {
      setPending(await quickConnect<PendingApp>(profile, code, 'GET'))
    } catch (error) {
      await recover(error)
    } finally {
      setBusy(false)
    }
  }
  const approve = async () => {
    if (!pending) return
    setBusy(true)
    setNotice(null)
    try {
      await quickConnect<boolean>(profile, pending.Code, 'POST', pending.Binding)
      setNotice({
        kind: 'success',
        text: `${pending.AppName} on ${pending.DeviceName} is approved for ${profile.name}. Finish on that device; it then appears under household devices, where it can be signed out.`,
      })
      setPending(null)
      setCode('')
    } catch (error) {
      await recover(error)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="settings-section" aria-labelledby="jellyfin-quick-connect-heading">
      <div className="settings-section-title">
        <MonitorSmartphone size={21} />
        <h2 id="jellyfin-quick-connect-heading">Connect a Jellyfin app</h2>
      </div>
      <div className="settings-card">
        <div className="setting-row">
          <div className="access-person">
            <Avatar profile={profile} />
            <div>
              <h3>Approving as {profile.name}</h3>
              <p>
                In the Jellyfin app on your TV or phone, choose Quick Connect and enter the
                six-digit code here. The app signs in as {profile.name} only. Approve only codes
                shown on your own device.
              </p>
            </div>
          </div>
        </div>
        {!pending ? (
          <form className="setting-row" onSubmit={lookUp}>
            <label className="field-label">
              Quick Connect code
              <input
                value={code}
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                maxLength={6}
                pattern="\d{6}"
                required
                aria-describedby="jellyfin-quick-connect-status"
                onChange={(e) => {
                  setCode(e.target.value.replace(/\D/g, '').slice(0, 6))
                  setNotice(null)
                }}
              />
            </label>
            <button className="button secondary compact" disabled={busy || code.length !== 6}>
              {busy ? 'Looking…' : 'Find app'}
            </button>
          </form>
        ) : (
          <div className="setting-row">
            <div>
              <h3>
                {pending.AppName} {pending.AppVersion}
              </h3>
              <p>
                On {pending.DeviceName} · asked at {time(pending.DateAdded)} · code expires at{' '}
                {time(pending.ExpiresAt)}
              </p>
              <p>
                Approve this app for <strong>{profile.name}</strong>? It can watch what{' '}
                {profile.name} can watch, with the same age limit.
              </p>
            </div>
            <div className="access-actions">
              <button className="button primary compact" disabled={busy} onClick={approve}>
                {busy ? 'Approving…' : `Approve for ${profile.name}`}
              </button>
              <button
                className="text-button"
                disabled={busy}
                onClick={() => {
                  setPending(null)
                  setNotice(null)
                }}
              >
                Not now
              </button>
            </div>
          </div>
        )}
      </div>
      <p
        id="jellyfin-quick-connect-status"
        className={notice?.kind === 'error' ? 'form-error' : 'field-hint'}
        role={notice?.kind === 'error' ? 'alert' : 'status'}
      >
        {notice?.text ??
          'Jellyfin app passwords are not needed. A Lantern household password still works for apps that only offer a username and password.'}
      </p>
    </section>
  )
}
