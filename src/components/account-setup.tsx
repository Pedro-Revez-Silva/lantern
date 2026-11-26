import { useState, type FormEvent } from 'react'
import { ArrowRight, Copy, KeyRound } from 'lucide-react'
import { api, useApp } from '../lib/client'
import {
  ACCOUNT_SETUP_MANAGE_PATH,
  ACCOUNT_SETUP_PATH,
  accountSetupLink,
  type AccountSetupInvitation,
  type AccountSetupResult,
} from '../lib/account-setup'
import { Modal } from './ui'

const until = (at: number) =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

export function AccountSetupSignIn({
  token,
  onDone,
  onLeave,
}: {
  token: string
  onDone: (username: string) => void
  onLeave: () => void
}) {
  const [password, setPassword] = useState(''),
    [repeat, setRepeat] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (password !== repeat) return setError('The two passwords are different.')
    setBusy(true)
    setError('')
    try {
      const result = await api<AccountSetupResult>(ACCOUNT_SETUP_PATH, {
        method: 'POST',
        body: JSON.stringify({ token, password }),
      })
      onDone(result.username)
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return (
    <form onSubmit={submit} aria-label="Choose your Lantern password">
      <label>
        New password
        <input
          required
          autoFocus
          type="password"
          autoComplete="new-password"
          minLength={8}
          maxLength={256}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="At least 8 characters"
        />
      </label>
      <label>
        Repeat the password
        <input
          required
          type="password"
          autoComplete="new-password"
          minLength={8}
          maxLength={256}
          value={repeat}
          onChange={(e) => setRepeat(e.target.value)}
        />
      </label>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <button className="button primary full" disabled={busy}>
        {busy ? 'One moment…' : 'Save password'}
        <ArrowRight size={18} />
      </button>
      <p className="auth-toggle">
        Already have a password?{' '}
        <button type="button" className="inline-button" onClick={onLeave}>
          Sign in
        </button>
      </p>
    </form>
  )
}

type Household = { accountId: string; accountName: string; username: string }
type Dialog = { kind: 'issue' | 'cancel' } | { kind: 'issued'; invitation: AccountSetupInvitation }

export function AccountSetupLinks({
  household,
  expiresAt,
  onChange,
}: {
  household: Household
  expiresAt: number | null
  onChange: () => void
}) {
  const [dialog, setDialog] = useState<Dialog | null>(null)
  const base = `${ACCOUNT_SETUP_MANAGE_PATH}/${household.accountId}/invitation`
  return (
    <>
      {expiresAt ? (
        <span className="field-hint"> · setup link works until {until(expiresAt)}</span>
      ) : null}{' '}
      <button
        type="button"
        className="button secondary compact"
        onClick={() => setDialog({ kind: 'issue' })}
      >
        {expiresAt ? 'New setup link' : 'Create setup link'}
      </button>
      {expiresAt ? (
        <button
          type="button"
          className="button secondary compact"
          onClick={() => setDialog({ kind: 'cancel' })}
        >
          Cancel setup link
        </button>
      ) : null}
      {dialog?.kind === 'issue' || dialog?.kind === 'cancel' ? (
        <ConfirmWithPassword
          title={
            dialog.kind === 'issue'
              ? `Setup link for ${household.accountName}`
              : `Cancel the setup link for ${household.accountName}`
          }
          description={
            dialog.kind === 'issue'
              ? `Creates a one-time link, valid for 24 hours, where ${household.accountName} chooses their own Lantern password. It works without Jellyfin.${expiresAt ? ' The current link stops working.' : ''}`
              : 'The setup link stops working.'
          }
          submitLabel={dialog.kind === 'issue' ? 'Create link' : 'Cancel link'}
          onClose={() => setDialog(null)}
          onSubmit={async (password, request) => {
            if (dialog.kind === 'cancel') {
              await request(`${base}/cancel`, password)
              setDialog(null)
            } else
              setDialog({
                kind: 'issued',
                invitation: await request<AccountSetupInvitation>(base, password),
              })
            onChange()
          }}
        />
      ) : null}
      {dialog?.kind === 'issued' ? (
        <IssuedLink
          household={household}
          invitation={dialog.invitation}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </>
  )
}

function IssuedLink({
  household,
  invitation,
  onClose,
}: {
  household: Household
  invitation: AccountSetupInvitation
  onClose: () => void
}) {
  const app = useApp()
  const link = accountSetupLink(window.location.origin, invitation.token)
  return (
    <Modal title={`Setup link for ${household.accountName}`} onClose={onClose}>
      <div className="access-form">
        <p className="modal-description">
          Send this link privately to {household.accountName}. It works once, until{' '}
          {until(invitation.expiresAt)}, and Lantern does not show it again. They sign in as{' '}
          <strong>{household.username}</strong> afterwards.
        </p>
        <input readOnly aria-label="Setup link" value={link} onFocus={(e) => e.target.select()} />
        <button
          type="button"
          className="button secondary full"
          onClick={() =>
            navigator.clipboard
              ?.writeText(link)
              .then(() => app.notify('Setup link copied.'))
              .catch(() => app.notify('Select the link and copy it.'))
          }
        >
          <Copy size={16} /> Copy link
        </button>
      </div>
    </Modal>
  )
}

type Send = <T>(path: string, password: string) => Promise<T>

function ConfirmWithPassword({
  title,
  description,
  submitLabel,
  onClose,
  onSubmit,
}: {
  title: string
  description: string
  submitLabel: string
  onClose: () => void
  onSubmit: (password: string, request: Send) => Promise<void>
}) {
  const app = useApp()
  const [password, setPassword] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const request: Send = (path, value) =>
    app.request(path, { method: 'POST', body: JSON.stringify({ password: value }) })
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      await onSubmit(password, request)
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return (
    <Modal title={title} onClose={() => !busy && onClose()}>
      <form className="access-form" onSubmit={submit}>
        <p className="modal-description">
          <KeyRound size={15} /> {description}
        </p>
        <label>
          Your household password
          <input
            type="password"
            autoComplete="current-password"
            required
            maxLength={256}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button className="button primary full" disabled={busy}>
          {busy ? 'One moment…' : submitLabel}
        </button>
      </form>
    </Modal>
  )
}
