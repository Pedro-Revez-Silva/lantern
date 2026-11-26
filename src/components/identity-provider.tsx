import { useState, type FormEvent, type ReactNode } from 'react'
import { Copy, Fingerprint, LogIn, ShieldCheck } from 'lucide-react'
import { api, useApp, useData } from '../lib/client'
import {
  identityProviderMessage,
  type IdentityProviderAccount,
  type IdentityProviderHousehold,
  type IdentityProviderInvitation,
  type IdentityProviderStart,
} from '../lib/identity-provider'
import type { Bootstrap } from '../lib/types'
import { Modal } from './ui'

const when = (value: number | null) => (value == null ? 'never' : new Date(value).toLocaleString())

function searchParam(name: string) {
  if (typeof window === 'undefined') return null
  return new URLSearchParams(window.location.search).get(name)
}

function provider(data: Bootstrap | undefined) {
  return data?.identityProvider ?? null
}

async function begin(body: Record<string, string>, profileId?: string) {
  const started = await api<IdentityProviderStart>(
    'auth/oidc/start',
    { method: 'POST', body: JSON.stringify(body) },
    profileId,
  )
  const target = new URL(started.authorizationUrl)
  if (target.protocol !== 'https:' && target.protocol !== 'http:')
    throw new Error(
      'Single sign-on returned an unusable address. Ask the server operator to check it.',
    )
  window.location.assign(target.href)
}

function onConfiguredOrigin(origin: string) {
  if (window.location.origin === origin) return true
  window.location.assign(`${origin}${window.location.pathname}${window.location.search}`)
  return false
}

export function IdentityProviderSignIn({ disabled = false }: { disabled?: boolean }) {
  const app = useApp(),
    sso = provider(app.data)
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  if (!sso) return null
  const invitation = searchParam('sso-invitation'),
    outcome = identityProviderMessage(searchParam('sso'), sso.name)
  const go = async () => {
    if (!onConfiguredOrigin(sso.origin)) return
    setBusy(true)
    setError('')
    try {
      await begin(
        invitation && /^[a-f0-9]{64}$/.test(invitation)
          ? { purpose: 'invitation', invitation }
          : { purpose: 'sign-in' },
      )
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return (
    <div className="identity-provider-sign-in">
      <div className="divider">
        <span>OR</span>
      </div>
      {invitation && (
        <p className="subtle-note">
          <ShieldCheck size={15} />
          You were invited to connect a Lantern household to {sso.name}. Sign in with the {sso.name}{' '}
          account that belongs to you.
        </p>
      )}
      {outcome && (
        <p className="form-error" role="alert">
          {outcome}
        </p>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <button className="button secondary full" disabled={busy || disabled} onClick={go}>
        <LogIn size={17} />
        {busy
          ? 'One moment…'
          : invitation
            ? `Accept invitation with ${sso.name}`
            : `Continue with ${sso.name}`}
      </button>
    </div>
  )
}

function PasswordConfirm({
  title,
  description,
  submitLabel,
  onClose,
  onSubmit,
  children,
}: {
  title: string
  description: string
  submitLabel: string
  onClose: () => void
  onSubmit: (password: string) => Promise<void>
  children?: ReactNode
}) {
  const [password, setPassword] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      await onSubmit(password)
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return (
    <Modal title={title} onClose={() => !busy && onClose()}>
      <form className="access-form" onSubmit={submit}>
        <p className="modal-description">{description}</p>
        {children}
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

function FirstPassword({ onDone }: { onDone: (next: Bootstrap) => void }) {
  const app = useApp()
  const [password, setPassword] = useState(''),
    [confirm, setConfirm] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (password !== confirm) return setError('The passwords do not match.')
    setBusy(true)
    setError('')
    try {
      onDone(
        await app.request<Bootstrap>('auth/oidc/password', {
          method: 'POST',
          body: JSON.stringify({ password }),
        }),
      )
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form className="access-form" onSubmit={submit}>
      <label>
        New household password
        <input
          type="password"
          autoComplete="new-password"
          required
          minLength={8}
          maxLength={256}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      <label>
        Confirm household password
        <input
          type="password"
          autoComplete="new-password"
          required
          minLength={8}
          maxLength={256}
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
        />
      </label>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <button className="button primary compact" disabled={busy}>
        {busy ? 'Saving…' : 'Set household password'}
      </button>
    </form>
  )
}

export function IdentityProviderHousehold() {
  const app = useApp(),
    sso = provider(app.data)
  if (!sso || !app.profile?.isManager) return null
  return <HouseholdSingleSignOn name={sso.name} origin={sso.origin} />
}

function HouseholdSingleSignOn({ name, origin }: { name: string; origin: string }) {
  const app = useApp(),
    status = useData<IdentityProviderHousehold>(
      'identity-provider-household',
      'auth/oidc/household',
    )
  const [dialog, setDialog] = useState<'link' | 'unlink' | null>(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false)
  const outcome = identityProviderMessage(searchParam('sso'), name)
  const account = status.data?.account
  if (!account) return null
  const confirmIdentity = async () => {
    if (!onConfiguredOrigin(origin)) return
    setBusy(true)
    setError('')
    try {
      await begin({ purpose: 'password' }, app.profile?.id)
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  const accepted = (next: Bootstrap, message: string) => {
    setDialog(null)
    app.accept(next, !!next.activeProfile)
    app.notify(message)
  }
  return (
    <section className="settings-section" aria-labelledby="identity-provider-heading">
      <div className="section-heading">
        <h2 id="identity-provider-heading">
          <Fingerprint size={21} /> Single sign-on
        </h2>
      </div>
      <div className="settings-card">
        <div className="setting-row">
          <div>
            <h3>{account.linked ? `Linked to ${name}` : `Not linked to ${name}`}</h3>
            <p>
              {account.linked
                ? `Linked ${when(account.linkedAt)} · Last ${name} sign-in ${when(account.lastSignInAt)}`
                : `Link once with your household password. Afterwards ${name} signs this household in. Lantern never sees your ${name} password.`}
            </p>
            {account.linked && !account.hasLocalPassword && (
              <p>
                This household has no Lantern password yet. Managing devices, profiles and TV
                connections needs one; confirm with {name} to set it.
              </p>
            )}
          </div>
          {account.linked ? (
            account.hasLocalPassword ? (
              <button className="text-button" onClick={() => setDialog('unlink')}>
                Unlink {name}
              </button>
            ) : account.movedFromJellyfin ? null : (
              <button
                className="button secondary compact"
                disabled={busy || account.proofExpiresAt != null}
                onClick={confirmIdentity}
              >
                {busy ? 'One moment…' : `Confirm with ${name}`}
              </button>
            )
          ) : (
            account.hasLocalPassword && (
              <button className="button secondary compact" onClick={() => setDialog('link')}>
                Link {name}
              </button>
            )
          )}
        </div>
        {account.proofExpiresAt != null && !account.hasLocalPassword && (
          <div className="setting-row">
            <FirstPassword
              onDone={(next) =>
                accepted(next, 'Household password set. Use it to manage this household.')
              }
            />
          </div>
        )}
      </div>
      {outcome && <p className="field-hint">{outcome}</p>}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <p className="field-hint">
        Turning off your {name} account stops new sign-ins. Devices already signed in stay signed in
        until you sign them out here or their sign-in expires.
      </p>
      {dialog === 'link' && (
        <PasswordConfirm
          title={`Link ${name}`}
          description={`You will continue to ${name}. Sign in there with the account that belongs to this household.`}
          submitLabel={`Continue to ${name}`}
          onClose={() => setDialog(null)}
          onSubmit={async (password) => {
            if (!onConfiguredOrigin(origin)) return
            await begin({ purpose: 'link', accountId: account.id, password }, app.profile?.id)
          }}
        />
      )}
      {dialog === 'unlink' && (
        <PasswordConfirm
          title={`Unlink ${name}`}
          description={`${name} will no longer sign this household in. Other devices are signed out; this one stays signed in.`}
          submitLabel="Unlink"
          onClose={() => setDialog(null)}
          onSubmit={async (password) =>
            accepted(
              await app.request<Bootstrap>('auth/oidc/unlink', {
                method: 'POST',
                body: JSON.stringify({ accountId: account.id, password }),
              }),
              `${name} unlinked. Other devices were signed out.`,
            )
          }
        />
      )}
    </section>
  )
}

type AdminDialog =
  | { kind: 'invite' | 'cancel' | 'unlink'; account: IdentityProviderAccount }
  | { kind: 'issued'; account: IdentityProviderAccount; invitation: IdentityProviderInvitation }

export function IdentityProviderAccounts() {
  const app = useApp(),
    sso = provider(app.data)
  if (!sso) return null
  return <AccountsSingleSignOn name={sso.name} />
}

function AccountsSingleSignOn({ name }: { name: string }) {
  const app = useApp(),
    accounts = useData<{ accounts: IdentityProviderAccount[] }>(
      'identity-provider-accounts',
      'auth/oidc/manage',
    )
  const [dialog, setDialog] = useState<AdminDialog | null>(null)
  if (!accounts.data) return null
  const change = async (path: string, account: IdentityProviderAccount, password: string) => {
    await app.request(path, {
      method: 'POST',
      body: JSON.stringify({ accountId: account.id, password }),
    })
    await accounts.refetch()
  }
  return (
    <section className="settings-section" aria-labelledby="identity-provider-accounts-heading">
      <div className="section-heading">
        <h2 id="identity-provider-accounts-heading">
          <Fingerprint size={21} /> Single sign-on
        </h2>
      </div>
      <div className="settings-card">
        {accounts.data.accounts.map((a) => (
          <div className="setting-row" key={a.id}>
            <div>
              <h3>{a.name}</h3>
              <p>
                {a.linked
                  ? `Linked to ${name} · ${a.linkMethod === 'created' ? 'created by sign-in' : a.linkMethod === 'invitation' ? 'by invitation' : 'by its owner'}`
                  : a.invitationExpiresAt
                    ? `Invitation waiting until ${when(a.invitationExpiresAt)}`
                    : `Not linked to ${name}`}
                {a.hasLocalPassword ? '' : ' · No Lantern password'}
                {a.pendingMigration ? ' · Moved from Jellyfin' : ''}
              </p>
            </div>
            <div className="access-actions">
              {!a.linked && !a.disabled && (
                <button
                  className="text-button"
                  onClick={() => setDialog({ kind: 'invite', account: a })}
                >
                  {a.invitationExpiresAt ? 'New invitation' : 'Invite to link'}
                </button>
              )}
              {a.invitationExpiresAt && !a.linked && (
                <button
                  className="text-button"
                  onClick={() => setDialog({ kind: 'cancel', account: a })}
                >
                  Cancel invitation
                </button>
              )}
              {a.linked && (
                <button
                  className="text-button"
                  onClick={() => setDialog({ kind: 'unlink', account: a })}
                >
                  Unlink
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
      <p className="field-hint">
        An invitation links the first {name} account that accepts it to that household. Send it only
        to the person who owns the household. Names and email addresses never link accounts by
        themselves, and {name} groups never grant administrator access.
      </p>
      {dialog?.kind === 'invite' && (
        <PasswordConfirm
          title={`Invite ${dialog.account.name}`}
          description={`Creates a one-time link, valid for 24 hours, that connects ${dialog.account.name} to the ${name} account that accepts it.`}
          submitLabel="Create invitation"
          onClose={() => setDialog(null)}
          onSubmit={async (password) => {
            const invitation = await app.request<IdentityProviderInvitation>(
              'auth/oidc/manage/invitation',
              {
                method: 'POST',
                body: JSON.stringify({ accountId: dialog.account.id, password }),
              },
            )
            await accounts.refetch()
            setDialog({ kind: 'issued', account: dialog.account, invitation })
          }}
        />
      )}
      {dialog?.kind === 'issued' && (
        <Modal title={`Invitation for ${dialog.account.name}`} onClose={() => setDialog(null)}>
          <div className="access-form">
            <p className="modal-description">
              Send this link privately. It works once, until {when(dialog.invitation.expiresAt)}.
            </p>
            <input readOnly value={dialog.invitation.url} onFocus={(e) => e.target.select()} />
            <button
              className="button secondary full"
              onClick={() =>
                navigator.clipboard
                  ?.writeText(dialog.invitation.url)
                  .then(() => app.notify('Invitation link copied.'))
                  .catch(() => app.notify('Select the link and copy it.'))
              }
            >
              <Copy size={16} /> Copy link
            </button>
          </div>
        </Modal>
      )}
      {(dialog?.kind === 'cancel' || dialog?.kind === 'unlink') && (
        <PasswordConfirm
          title={
            dialog.kind === 'cancel'
              ? `Cancel invitation for ${dialog.account.name}`
              : `Unlink ${dialog.account.name}`
          }
          description={
            dialog.kind === 'cancel'
              ? 'The invitation link stops working.'
              : `${name} will no longer sign ${dialog.account.name} in, and its devices are signed out.`
          }
          submitLabel={dialog.kind === 'cancel' ? 'Cancel invitation' : 'Unlink'}
          onClose={() => setDialog(null)}
          onSubmit={async (password) => {
            await change(
              dialog.kind === 'cancel'
                ? 'auth/oidc/manage/invitation/cancel'
                : 'auth/oidc/manage/unlink',
              dialog.account,
              password,
            )
            setDialog(null)
            app.notify('Single sign-on updated.')
          }}
        />
      )}
    </section>
  )
}
