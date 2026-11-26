import { useState, type FormEvent, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { KeyRound, Monitor, Plus, ShieldCheck, Users } from 'lucide-react'
import { useApp, useData } from '../lib/client'
import type {
  Bootstrap,
  DeviceSignIn,
  HouseholdAccess,
  ManagedAccount,
  ManagedProfile,
} from '../lib/types'
import { Shell } from './shell'
import { Avatar, ErrorState, Loading, Modal } from './ui'
import { CreateProfile } from './auth'
import { IdentityProviderAccounts, IdentityProviderHousehold } from './identity-provider'

const date = (value: number | null) =>
  value == null ? 'Not recorded' : new Date(value).toLocaleString()
const ageLabel = (value: number | null) =>
  value == null ? 'Household permissions' : `Up to age ${value}`
const events: Record<string, string> = {
  'tv-paired': 'TV connected',
  'profile-created': 'Profile created',
  'signed-in': 'Household signed in',
  'signed-out': 'Household signed out',
  'profile-updated': 'Profile access updated',
  'profile-pin-changed': 'Profile PIN changed',
  'password-changed': 'Household password changed',
  'password-reset': 'Administrator reset the password',
  'operator-password-reset': 'Local operator reset the password',
  'device-renamed': 'Device renamed',
  'device-revoked': 'Device signed out',
  'other-devices-revoked': 'Other devices signed out',
  'account-created': 'Household created',
  'account-updated': 'Household permissions updated',
  'identity-provider-signed-in': 'Signed in with single sign-on',
  'identity-provider-linked': 'Single sign-on linked',
  'identity-provider-unlinked': 'Single sign-on unlinked',
  'identity-provider-invitation-created': 'Single sign-on invitation created',
  'identity-provider-invitation-cancelled': 'Single sign-on invitation cancelled',
  'identity-provider-invitation-claimed': 'Single sign-on invitation accepted',
  'identity-provider-account-created': 'Household created by single sign-on',
  'identity-provider-reauthenticated': 'Identity confirmed with single sign-on',
  'identity-provider-password-set': 'Household password set',
  'identity-provider-sign-in-refused': 'Single sign-on refused',
  'jellyfin-quick-connect-approved': 'Jellyfin app approved',
  'account-setup-invitation-created': 'Setup link created',
  'account-setup-invitation-cancelled': 'Setup link cancelled',
  'account-setup-completed': 'Password chosen with a setup link',
}
export function HouseholdPage() {
  const app = useApp()
  return (
    <Shell>
      <HouseholdContent key={app.profile?.id} />
    </Shell>
  )
}
type HouseholdDialog =
  | { kind: 'profile'; profile: ManagedProfile }
  | { kind: 'device'; action: 'rename' | 'revoke' | 'revoke-others'; device?: DeviceSignIn }
  | { kind: 'password' }
  | { kind: 'create' }
function HouseholdContent() {
  const app = useApp(),
    access = useData<HouseholdAccess>('household', 'household', { refetchInterval: 30000 })
  const [dialog, setDialog] = useState<HouseholdDialog | null>(null)
  if (access.isPending) return <Loading />
  if (access.error) return <ErrorState error={access.error} />
  const data = access.data,
    account = data.account
  const done = (next: Bootstrap, message: string) => {
    setDialog(null)
    app.accept(next, !!next.activeProfile)
    app.notify(message)
  }
  return (
    <div className="page-content settings-page">
      <div className="page-heading">
        <span className="eyebrow">ROOM FOR YOUR PEOPLE</span>
        <h1>Your household.</h1>
        <p>Profiles stay personal. Access belongs to {account.name}.</p>
      </div>
      <section className="settings-section">
        <div className="section-heading">
          <h2>
            <Users size={21} /> Profiles
          </h2>
          <button
            className="button secondary compact"
            onClick={() => setDialog({ kind: 'create' })}
          >
            <Plus size={16} /> Add profile
          </button>
        </div>
        <div className="settings-card">
          {data.profiles.map((p) => (
            <div className="setting-row" key={p.id}>
              <div className="access-person">
                <Avatar profile={p} />
                <div>
                  <h3>
                    {p.name}
                    {p.isManager ? ' · Household owner' : ''}
                  </h3>
                  <p>
                    {p.disabled
                      ? 'Disabled · history kept'
                      : `${ageLabel(p.ageLimit)} · ${p.canRequest ? 'Can request' : 'Requests off'} · ${p.canRecord ? 'Can record' : 'Recordings off'}${p.locked ? ' · PIN protected' : ''}`}
                  </p>
                </div>
              </div>
              <button
                className="text-button"
                onClick={() => setDialog({ kind: 'profile', profile: p })}
              >
                Edit {p.name}
              </button>
            </div>
          ))}
        </div>
        <p className="field-hint">
          Profiles share this household’s content and request ceiling. Disabling a profile keeps its
          requests, favourites and viewing history.
        </p>
      </section>
      <section className="settings-section">
        <div className="section-heading">
          <h2>
            <Monitor size={21} /> Signed-in devices
          </h2>
          <button
            className="text-button"
            onClick={() => setDialog({ kind: 'device', action: 'revoke-others' })}
          >
            Sign out other devices
          </button>
        </div>
        <div className="settings-card">
          {data.devices.map((d) => (
            <div className="setting-row access-device" key={d.id}>
              <div>
                <h3>
                  {d.label}
                  {d.current ? ' · This device' : ''}
                </h3>
                <p>Last active: {date(d.lastSeenAt)}</p>
                <p>
                  {d.expiresAt <= Date.now() ? 'Expired' : 'Expires'}: {date(d.expiresAt)}
                </p>
              </div>
              <div className="access-actions">
                <button
                  className="text-button"
                  aria-label={`Rename ${d.label}${d.current ? ', this device' : ''}`}
                  onClick={() => setDialog({ kind: 'device', action: 'rename', device: d })}
                >
                  Rename
                </button>
                <button
                  className="text-button"
                  aria-label={`Sign out ${d.label}${d.current ? ', this device' : ''}`}
                  onClick={() => setDialog({ kind: 'device', action: 'revoke', device: d })}
                >
                  Sign out
                </button>
              </div>
            </div>
          ))}
        </div>
        <p className="field-hint">
          Each household sign-in lasts up to 30 days. Signing out affects this household on the
          selected device. Other households on a shared TV keep their sign-ins. Transfers already in
          progress and buffered media may continue. New server requests require a valid sign-in.
        </p>
      </section>
      <section className="settings-section">
        <div className="section-heading">
          <h2>
            <KeyRound size={21} /> Household sign-in
          </h2>
        </div>
        <div className="settings-card">
          <div className="setting-row">
            <div>
              <h3>{account.username}</h3>
              <p>Changing your password signs this household out of other devices.</p>
            </div>
            <button
              className="button secondary compact"
              onClick={() => setDialog({ kind: 'password' })}
            >
              Change password
            </button>
          </div>
        </div>
      </section>
      <IdentityProviderHousehold />
      <section className="settings-section">
        <h2>Recent access changes</h2>
        <div className="settings-card">
          {data.events.slice(0, 20).map((e) => (
            <div className="setting-row" key={e.id}>
              <div>
                <h3>{events[e.kind] ?? 'Household access changed'}</h3>
                <p>
                  {typeof e.detail.name === 'string'
                    ? e.detail.name
                    : typeof e.detail.label === 'string'
                      ? e.detail.label
                      : ''}
                </p>
              </div>
              <time dateTime={new Date(e.at).toISOString()}>{date(e.at)}</time>
            </div>
          ))}
        </div>
      </section>
      <div className="access-actions">
        <Link to="/library" className="button secondary">
          Library and settings
        </Link>
        {account.isAdmin && (
          <Link to="/accounts" className="button secondary">
            <ShieldCheck size={17} /> Manage households
          </Link>
        )}
      </div>
      {dialog?.kind === 'create' && <CreateProfile onClose={() => setDialog(null)} />}
      {dialog?.kind === 'profile' && (
        <ProfileEditor
          key={dialog.profile.id}
          profile={dialog.profile}
          data={data}
          onClose={() => setDialog(null)}
          onDone={done}
        />
      )}
      {dialog?.kind === 'device' && (
        <DeviceEditor
          key={`${dialog.action}:${dialog.device?.id}`}
          action={dialog.action}
          device={dialog.device}
          onClose={() => setDialog(null)}
          onDone={done}
        />
      )}
      {dialog?.kind === 'password' && (
        <PasswordEditor onClose={() => setDialog(null)} onDone={done} />
      )}
    </div>
  )
}
function OwnerForm({
  title,
  onClose,
  onSubmit,
  children,
  submitLabel = 'Save changes',
  description,
}: {
  title: string
  onClose: () => void
  onSubmit: (password: string) => Promise<void>
  children?: ReactNode
  submitLabel?: string
  description?: string
}) {
  const [password, setPassword] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      await onSubmit(password)
    } catch (error) {
      setError((error as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={title}
      onClose={() => {
        if (!busy) onClose()
      }}
    >
      <form className="access-form" onSubmit={submit}>
        {description && <p className="modal-description">{description}</p>}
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
          {busy ? 'Saving…' : submitLabel}
        </button>
      </form>
    </Modal>
  )
}
function ProfileEditor({
  profile,
  data,
  onClose,
  onDone,
}: {
  profile: ManagedProfile
  data: HouseholdAccess
  onClose: () => void
  onDone: (next: Bootstrap, message: string) => void
}) {
  const app = useApp(),
    account = data.account
  const [form, setForm] = useState({
    name: profile.name,
    avatar: profile.avatar,
    ageLimit:
      profile.configuredAgeLimit == null
        ? ''
        : String(
            account.ageLimit == null
              ? profile.configuredAgeLimit
              : Math.min(profile.configuredAgeLimit, account.ageLimit),
          ),
    canRequest: profile.canRequest,
    canRecord: profile.canRecord,
    disabled: profile.disabled,
    pinMode: 'keep',
    pin: '',
  })
  return (
    <OwnerForm
      title={`Edit ${profile.name}`}
      onClose={onClose}
      description="Changes to protection or permissions return this profile to the picker on its devices. Your history stays with the profile."
      onSubmit={async (password) => {
        const next = await app.request<Bootstrap>('profiles/edit', {
          method: 'POST',
          body: JSON.stringify({
            accountId: account.id,
            profileId: profile.id,
            password,
            name: form.name,
            avatar: form.avatar,
            ageLimit: form.ageLimit === '' ? null : Number(form.ageLimit),
            canRequest: form.canRequest,
            canRecord: form.canRecord,
            disabled: form.disabled,
            ...(form.pinMode === 'keep'
              ? {}
              : { pin: form.pinMode === 'remove' ? null : form.pin }),
          }),
        })
        onDone(next, 'Profile access saved.')
      }}
    >
      <label>
        Profile name
        <input
          value={form.name}
          maxLength={40}
          required
          onChange={(e) => setForm({ ...form, name: e.target.value })}
        />
      </label>
      <div className="inline-fields">
        <label>
          Colour
          <select
            value={form.avatar}
            onChange={(e) => setForm({ ...form, avatar: e.target.value })}
          >
            {['amber', 'sage', 'blue', 'rose', 'violet'].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
        <label>
          Content age limit
          <select
            value={form.ageLimit}
            onChange={(e) => setForm({ ...form, ageLimit: e.target.value })}
          >
            <option value="">Inherit household limit</option>
            {[0, 6, 8, 10, 12, 14, 16, 18, 21]
              .filter((n) => account.ageLimit == null || n <= account.ageLimit)
              .map((n) => (
                <option key={n} value={n}>
                  {n} and under
                </option>
              ))}
          </select>
        </label>
      </div>
      <p className="field-hint">
        Household ceiling: {account.ageLimit == null ? 'no age cap' : `age ${account.ageLimit}`}.
      </p>
      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={form.canRequest}
          disabled={!account.canRequest}
          onChange={(e) => setForm({ ...form, canRequest: e.target.checked })}
        />
        Allow media requests
      </label>
      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={form.canRecord}
          disabled={!account.canRecord}
          onChange={(e) => setForm({ ...form, canRecord: e.target.checked })}
        />
        Allow TV recordings
      </label>
      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={!form.disabled}
          disabled={profile.isManager}
          onChange={(e) => setForm({ ...form, disabled: !e.target.checked })}
        />
        Profile enabled
      </label>
      <label>
        Profile PIN
        <select
          value={form.pinMode}
          onChange={(e) => setForm({ ...form, pinMode: e.target.value, pin: '' })}
        >
          <option value="keep">Keep current protection</option>
          <option value="set">Set a new PIN</option>
          <option value="remove">Remove PIN</option>
        </select>
      </label>
      {form.pinMode === 'set' && (
        <label>
          New profile PIN
          <input
            type="password"
            inputMode="numeric"
            pattern="[0-9]{4,8}"
            minLength={4}
            maxLength={8}
            required
            autoComplete="new-password"
            value={form.pin}
            onChange={(e) => setForm({ ...form, pin: e.target.value })}
          />
        </label>
      )}
    </OwnerForm>
  )
}
function DeviceEditor({
  action,
  device,
  onClose,
  onDone,
}: {
  action: 'rename' | 'revoke' | 'revoke-others'
  device?: DeviceSignIn
  onClose: () => void
  onDone: (next: Bootstrap, message: string) => void
}) {
  const app = useApp(),
    [label, setLabel] = useState(device?.label ?? '')
  return (
    <OwnerForm
      title={
        action === 'rename'
          ? 'Name this device'
          : action === 'revoke-others'
            ? 'Sign out other devices?'
            : `Sign out ${device?.label}?`
      }
      onClose={onClose}
      submitLabel={action === 'rename' ? 'Save device name' : 'Sign out'}
      description={
        action === 'rename'
          ? 'Use a name you will recognise, such as Living room TV.'
          : 'This removes only this household’s sign-in. Profiles and media history are kept.'
      }
      onSubmit={async (password) => {
        const next = await app.request<Bootstrap>('household/devices', {
          method: 'POST',
          body: JSON.stringify({
            action,
            password,
            ...(action === 'revoke-others' ? {} : { sessionId: device!.id }),
            ...(action === 'rename' ? { label } : {}),
          }),
        })
        onDone(next, action === 'rename' ? 'Device name saved.' : 'Household signed out.')
      }}
    >
      {action === 'rename' && (
        <label>
          Device name
          <input required maxLength={60} value={label} onChange={(e) => setLabel(e.target.value)} />
        </label>
      )}
    </OwnerForm>
  )
}
function PasswordEditor({
  onClose,
  onDone,
}: {
  onClose: () => void
  onDone: (next: Bootstrap, message: string) => void
}) {
  const app = useApp(),
    [password, setPassword] = useState(''),
    [confirm, setConfirm] = useState('')
  return (
    <OwnerForm
      title="Change household password"
      onClose={onClose}
      submitLabel="Change password"
      description="Other devices will need to sign in again. This device keeps your household and its other signed-in households."
      onSubmit={async (current) => {
        if (password !== confirm) throw new Error('The new passwords do not match.')
        const next = await app.request<Bootstrap>('household/password', {
          method: 'POST',
          body: JSON.stringify({ password: current, newPassword: password }),
        })
        onDone(next, 'Password changed. Other devices were signed out.')
      }}
    >
      <NewPassword
        password={password}
        confirm={confirm}
        setPassword={setPassword}
        setConfirm={setConfirm}
      />
    </OwnerForm>
  )
}
function NewPassword({
  password,
  confirm,
  setPassword,
  setConfirm,
}: {
  password: string
  confirm: string
  setPassword: (v: string) => void
  setConfirm: (v: string) => void
}) {
  return (
    <>
      <label>
        New household password
        <input
          type="password"
          autoComplete="new-password"
          minLength={8}
          maxLength={256}
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      <label>
        Confirm new household password
        <input
          type="password"
          autoComplete="new-password"
          minLength={8}
          maxLength={256}
          required
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
        />
      </label>
    </>
  )
}
export function AccountsPage() {
  const app = useApp()
  return (
    <Shell>
      <AccountsContent key={app.profile?.id} />
    </Shell>
  )
}
function AccountsContent() {
  const app = useApp(),
    accounts = useData<ManagedAccount[]>('accounts', 'manage/accounts')
  const [dialog, setDialog] = useState<
    | { kind: 'edit'; account: ManagedAccount | null }
    | { kind: 'reset'; account: ManagedAccount }
    | null
  >(null)
  if (accounts.isPending) return <Loading />
  if (accounts.error) return <ErrorState error={accounts.error} />
  const done = async (next?: Bootstrap) => {
    setDialog(null)
    if (next) app.accept(next, !!next.activeProfile)
    else await app.refresh()
    app.notify('Household access saved.')
  }
  return (
    <div className="page-content settings-page">
      <div className="page-heading">
        <span className="eyebrow">FOR THE PEOPLE YOU INVITE</span>
        <h1>Manage households.</h1>
        <p>Create accounts and set the permissions their profiles can inherit.</p>
      </div>
      <div className="section-heading">
        <Link to="/household" className="text-button">
          Your household
        </Link>
        <button
          className="button primary compact"
          onClick={() => setDialog({ kind: 'edit', account: null })}
        >
          <Plus size={17} />
          Create household
        </button>
      </div>
      <div className="settings-card">
        {accounts.data.map((a) => (
          <div className="setting-row" key={a.id}>
            <div>
              <h3>
                {a.name}
                {a.disabled ? ' · Disabled' : a.isAdmin ? ' · Administrator' : ''}
              </h3>
              <p>
                {a.username} · {a.profiles} enabled profiles ·{' '}
                {a.ageLimit == null ? 'No household age cap' : `Up to age ${a.ageLimit}`}
              </p>
              <p>
                {a.canRequest
                  ? `${a.requestLimit} requests per 24 hours${a.requiresApproval ? ' · Approval required' : ''}`
                  : 'Requests disabled'}
              </p>
            </div>
            <div className="access-actions">
              <button
                className="text-button"
                onClick={() => setDialog({ kind: 'edit', account: a })}
              >
                Edit {a.name}
              </button>
              {a.id !== app.profile?.accountId && (
                <button
                  className="text-button"
                  onClick={() => setDialog({ kind: 'reset', account: a })}
                >
                  Reset password
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
      <IdentityProviderAccounts />
      {dialog?.kind === 'edit' && (
        <AccountEditor
          key={dialog.account?.id ?? 'new'}
          account={dialog.account}
          onClose={() => setDialog(null)}
          onDone={done}
        />
      )}{' '}
      {dialog?.kind === 'reset' && (
        <ResetPassword account={dialog.account} onClose={() => setDialog(null)} onDone={done} />
      )}
    </div>
  )
}
function AccountEditor({
  account,
  onClose,
  onDone,
}: {
  account: ManagedAccount | null
  onClose: () => void
  onDone: (next?: Bootstrap) => Promise<void>
}) {
  const app = useApp(),
    [form, setForm] = useState({
      name: account?.name ?? '',
      username: account?.username ?? '',
      ageLimit: account?.ageLimit == null ? '' : String(account.ageLimit),
      canRequest: account?.canRequest ?? true,
      canRecord: account?.canRecord ?? true,
      requestLimit: account?.requestLimit ?? 20,
      requiresApproval: account?.requiresApproval ?? false,
      isAdmin: account?.isAdmin ?? false,
      disabled: account?.disabled ?? false,
    }),
    [password, setPassword] = useState(''),
    [confirm, setConfirm] = useState('')
  return (
    <OwnerForm
      title={account ? `Edit ${account.name}` : 'Create a household'}
      onClose={onClose}
      description="Profiles cannot exceed these permissions. Disabling a household signs it out everywhere and keeps its history."
      onSubmit={async (current) => {
        const fields = {
          name: form.name,
          ageLimit: form.ageLimit === '' ? null : Number(form.ageLimit),
          canRequest: form.canRequest,
          canRecord: form.canRecord,
          requestLimit: form.requestLimit,
          requiresApproval: form.requiresApproval,
          isAdmin: form.isAdmin,
          disabled: form.disabled,
          password: current,
        }
        if (account) {
          const next = await app.request<Bootstrap>(`manage/accounts/${account.id}`, {
            method: 'POST',
            body: JSON.stringify(fields),
          })
          await onDone(next)
        } else {
          if (password !== confirm) throw new Error('The new passwords do not match.')
          await app.request('manage/accounts', {
            method: 'POST',
            body: JSON.stringify({ ...fields, username: form.username, newPassword: password }),
          })
          await onDone()
        }
      }}
    >
      <label>
        Household name
        <input
          required
          maxLength={60}
          value={form.name}
          onChange={(e) => setForm({ ...form, name: e.target.value })}
        />
      </label>
      {!account && (
        <label>
          Username
          <input
            required
            minLength={3}
            maxLength={100}
            autoComplete="off"
            value={form.username}
            onChange={(e) => setForm({ ...form, username: e.target.value })}
          />
        </label>
      )}
      <div className="inline-fields">
        <label>
          Household age ceiling
          <select
            value={form.ageLimit}
            onChange={(e) => setForm({ ...form, ageLimit: e.target.value })}
          >
            <option value="">No age cap</option>
            {[0, 6, 8, 10, 12, 14, 16, 18, 21].map((n) => (
              <option key={n} value={n}>
                {n} and under
              </option>
            ))}
          </select>
        </label>
        <label>
          Daily request limit
          <input
            type="number"
            min={0}
            max={10000}
            required
            value={form.requestLimit}
            onChange={(e) => setForm({ ...form, requestLimit: Number(e.target.value) })}
          />
        </label>
      </div>
      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={form.canRequest}
          onChange={(e) => setForm({ ...form, canRequest: e.target.checked })}
        />
        Allow requests
      </label>
      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={form.canRecord}
          onChange={(e) => setForm({ ...form, canRecord: e.target.checked })}
        />
        Allow TV recordings
      </label>
      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={form.requiresApproval}
          onChange={(e) => setForm({ ...form, requiresApproval: e.target.checked })}
        />
        Require approval for new requests
      </label>
      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={form.isAdmin}
          onChange={(e) => setForm({ ...form, isAdmin: e.target.checked })}
        />
        Server administrator
      </label>
      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={!form.disabled}
          onChange={(e) => setForm({ ...form, disabled: !e.target.checked })}
        />
        Household enabled
      </label>
      {!account && (
        <NewPassword
          password={password}
          confirm={confirm}
          setPassword={setPassword}
          setConfirm={setConfirm}
        />
      )}
    </OwnerForm>
  )
}
function ResetPassword({
  account,
  onClose,
  onDone,
}: {
  account: ManagedAccount
  onClose: () => void
  onDone: (next?: Bootstrap) => Promise<void>
}) {
  const app = useApp(),
    [password, setPassword] = useState(''),
    [confirm, setConfirm] = useState('')
  return (
    <OwnerForm
      title={`Reset ${account.name}’s password`}
      onClose={onClose}
      submitLabel="Reset password"
      description="This household will be signed out on every device. Profiles, permissions and history are kept."
      onSubmit={async (current) => {
        if (password !== confirm) throw new Error('The new passwords do not match.')
        const next = await app.request<Bootstrap>(`manage/accounts/${account.id}/password`, {
          method: 'POST',
          body: JSON.stringify({ password: current, newPassword: password }),
        })
        await onDone(next)
      }}
    >
      <NewPassword
        password={password}
        confirm={confirm}
        setPassword={setPassword}
        setConfirm={setConfirm}
      />
    </OwnerForm>
  )
}
