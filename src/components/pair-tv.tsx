import { useState, type FormEvent } from 'react'
import { useApp } from '../lib/client'

export function PairTv() {
  const app = useApp(),
    [code, setCode] = useState(''),
    [password, setPassword] = useState(''),
    [preview, setPreview] = useState<{ label: string; expiresAt: number } | null>(null),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState('')
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setMessage('')
    try {
      if (!preview) setPreview(await app.request(`tv-pairing/${code}`))
      else {
        const result = await app.request<{ label: string }>('tv-pairing/approve', {
          method: 'POST',
          body: JSON.stringify({ code, password }),
        })
        setMessage(
          `${result.label} is connected. Choose a profile on that device. Manage this sign-in under household devices.`,
        )
        setPreview(null)
        setCode('')
      }
    } catch (e) {
      setMessage((e as Error).message)
    } finally {
      setBusy(false)
      setPassword('')
    }
  }
  if (!app.profile?.isManager) return null
  return (
    <section className="settings-section">
      <h2>Connect a device</h2>
      <form className="settings-card" onSubmit={submit}>
        <p>
          Open Lantern on your TV, phone or tablet and enter the eight-character code it shows. Only
          confirm a code shown on your own device.
        </p>
        <label className="field-label">
          Device connection code
          <input
            value={code}
            autoComplete="off"
            spellCheck={false}
            maxLength={9}
            required
            pattern="[A-Z2-9]{8}"
            onChange={(e) => {
              setCode(
                e.target.value
                  .toUpperCase()
                  .replace(/[^A-Z2-9]/g, '')
                  .slice(0, 8),
              )
              setPreview(null)
              setPassword('')
            }}
          />
        </label>
        {preview && (
          <>
            <p>
              Connect <strong>{preview.label}</strong> to {app.profile.accountName}? This gives it
              access to this household’s profiles. Profile PINs and content limits still apply.
            </p>
            <label className="field-label">
              Household password
              <input
                type="password"
                autoComplete="current-password"
                value={password}
                required
                maxLength={256}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
          </>
        )}
        {message && <p role="status">{message}</p>}
        <button className="button secondary compact" disabled={busy || code.length !== 8}>
          {busy
            ? 'Connecting…'
            : preview
              ? 'Confirm device connection'
              : 'Review device connection'}
        </button>
      </form>
    </section>
  )
}
