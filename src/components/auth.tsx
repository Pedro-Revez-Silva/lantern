import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import { ArrowRight, ChevronLeft, KeyRound, LockKeyhole, Plus, UserPlus, Users } from 'lucide-react'
import { api, useApp } from '../lib/client'
import type { Bootstrap, Profile } from '../lib/types'
import { Avatar, Brand, ErrorState, Loading, Modal } from './ui'
import { IdentityProviderSignIn } from './identity-provider'
import { AccountSetupSignIn } from './account-setup'
import { accountSetupFragment } from '../lib/account-setup'

export function Gate({ children }: { children: ReactNode }) {
  const app = useApp()
  if (app.loading) return <Loading />
  if (app.error) return <ErrorState error={app.error} />
  if (!app.data?.accounts.length) return <AuthScreen />
  if (app.needsPicker) return <ProfilePicker />
  return children
}
export function AuthScreen() {
  const app = useApp(),
    navigate = useNavigate()
  const [register, setRegister] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const [fields, setFields] = useState({ username: '', password: '', name: '' })
  const [setupToken, setSetupToken] = useState<string | null>(null),
    [setupDone, setSetupDone] = useState(false),
    [setupUnreadable, setSetupUnreadable] = useState(false)
  useEffect(() => {
    const fragment = accountSetupFragment(window.location.hash)
    if (!fragment) return
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${window.location.search}`,
    )
    if (fragment.token) setSetupToken(fragment.token)
    else setSetupUnreadable(true)
  }, [])
  const setup = register ? null : setupToken
  const submit = async (event?: FormEvent, demo = false) => {
    event?.preventDefault()
    setBusy(true)
    setError('')
    try {
      const next = await api<Bootstrap>(
        demo ? 'auth/demo' : register ? 'auth/register' : 'auth/login',
        { method: 'POST', body: JSON.stringify(fields) },
      )
      app.accept(next)
      await navigate({ to: next.activeProfile ? '/' : '/profiles' })
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <main className="auth-page">
      <div className="auth-art" />
      <header className="auth-header">
        <Brand />
        {app.data?.accounts.length ? (
          <Link to="/profiles" className="text-button">
            <ChevronLeft size={16} />
            Back to profiles
          </Link>
        ) : (
          <span className="preview-label">EARLY PREVIEW</span>
        )}
      </header>
      <div className="auth-layout">
        <div className="auth-intro">
          <span className="eyebrow">A GOOD EVENING STARTS HERE</span>
          <h1>
            Your people.
            <br />
            Your stories.
            <br />
            <span>One place.</span>
          </h1>
          <p>
            Find something you love. Ask for something new.
            <br />
            Make yourself at home.
          </p>
          <div className="auth-caption">
            <span className="status-dot" />
            Your own little corner of cinema.
          </div>
        </div>
        <section className="auth-form-panel">
          <span className="form-icon">
            <Users size={25} />
          </span>
          <h2>
            {setup
              ? 'Choose your password.'
              : register
                ? 'Make room for everyone.'
                : app.data?.accounts.length
                  ? 'Add another household.'
                  : 'Welcome home.'}
          </h2>
          <p>
            {setup
              ? 'Your household has moved to Lantern. Choose the password you will sign in with.'
              : register
                ? 'One account for your household. A profile for every person.'
                : 'Sign in to your household, then choose who’s watching.'}
          </p>
          {setupDone && (
            <p className="subtle-note" role="status">
              <KeyRound size={15} />
              Your password is saved. Sign in with it below.
            </p>
          )}
          {setupUnreadable && !setup && (
            <p className="form-error" role="alert">
              This setup link is incomplete. Open the whole link you were sent, or ask your Lantern
              administrator for a new one.
            </p>
          )}
          {setup && (
            <AccountSetupSignIn
              token={setup}
              onDone={(name) => {
                setSetupToken(null)
                setSetupDone(true)
                setFields({ ...fields, username: name, password: '' })
              }}
              onLeave={() => setSetupToken(null)}
            />
          )}
          <form hidden={!!setup} onSubmit={(e) => submit(e)}>
            {register && (
              <label>
                Your name
                <input
                  required
                  maxLength={60}
                  autoComplete="name"
                  value={fields.name}
                  onChange={(e) => setFields({ ...fields, name: e.target.value })}
                  placeholder="e.g. Pedro"
                />
              </label>
            )}
            <label>
              Username
              <input
                required
                autoComplete="username"
                maxLength={100}
                value={fields.username}
                onChange={(e) => setFields({ ...fields, username: e.target.value })}
                placeholder="Your username"
              />
            </label>
            <label>
              Password
              <input
                required
                type="password"
                autoComplete={register ? 'new-password' : 'current-password'}
                minLength={register ? 8 : 1}
                maxLength={256}
                value={fields.password}
                onChange={(e) => setFields({ ...fields, password: e.target.value })}
                placeholder={register ? 'At least 8 characters' : 'Your password'}
              />
            </label>
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <button className="button primary full" disabled={busy}>
              {busy ? 'One moment…' : register ? 'Create household' : 'Sign in'}
              <ArrowRight size={18} />
            </button>
          </form>
          {!register && !setup && <IdentityProviderSignIn disabled={busy} />}
          {!setup && app.data?.allowSignup && (
            <p className="auth-toggle">
              {register ? 'Already have an account?' : 'Starting a new household?'}{' '}
              <button
                className="inline-button"
                onClick={() => {
                  setRegister(!register)
                  setError('')
                }}
              >
                {register ? 'Sign in' : 'Create account'}
              </button>
            </p>
          )}
          {!setup && app.data?.jellyfinMigration && !register && (
            <p className="subtle-note">
              <KeyRound size={15} />
              Your existing Jellyfin username and password work here. Your account moves to Lantern
              on first sign-in.
            </p>
          )}
          {!setup && app.data?.demo && (
            <>
              <div className="divider">
                <span>JUST LOOKING AROUND?</span>
              </div>
              <button
                className="button secondary full"
                disabled={busy}
                onClick={() => submit(undefined, true)}
              >
                Explore the demo
                <ArrowRight size={17} />
              </button>
              <p className="demo-note">
                Three profiles. Open-film trailers. A space to try things.
              </p>
            </>
          )}
        </section>
      </div>
      <footer className="auth-footer">Lantern · Made for a good night in.</footer>
    </main>
  )
}
export function ProfilePicker() {
  const app = useApp(),
    navigate = useNavigate()
  const [add, setAdd] = useState(false),
    [create, setCreate] = useState(false),
    [locked, setLocked] = useState<Profile | null>(null),
    [protect, setProtect] = useState<Profile | null>(null),
    [pin, setPin] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false)
  if (app.loading) return <Loading />
  if (!app.data?.accounts.length) return <AuthScreen />
  const choose = async (profile: Profile, code?: string) => {
    if (profile.locked && !code) {
      setLocked(profile)
      setError('')
      return
    }
    setBusy(true)
    setError('')
    try {
      await app.select(profile.id, code)
      await navigate({ to: '/' })
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <main className="profiles-page">
      <header className="auth-header">
        <Brand />
        <span className="preview-label">MAKE YOURSELF AT HOME</span>
      </header>
      <div className="profiles-content">
        <span className="eyebrow">A SPACE FOR EVERYONE</span>
        <h1>Who’s watching?</h1>
        <p>Pick your profile. We’ll take it from here.</p>
        <div className="profile-grid">
          {app.data.profiles.map((profile) => (
            <button
              key={profile.id}
              className="profile-tile"
              onClick={() => choose(profile)}
              disabled={busy}
            >
              <span className="profile-picture">
                <Avatar profile={profile} size="large" />
                {profile.locked && <LockKeyhole className="profile-lock" size={18} />}
              </span>
              <strong>{profile.name}</strong>
              <span>
                {profile.ageLimit != null
                  ? `Ages ${profile.ageLimit} and under`
                  : profile.accountName}
              </span>
            </button>
          ))}
          <button className="profile-tile add-profile-tile" onClick={() => setAdd(true)}>
            <span className="add-profile-picture">
              <Plus size={35} strokeWidth={1.3} />
            </span>
            <strong>Add profile</strong>
            <span>There’s room for everyone</span>
          </button>
        </div>
        {error && !locked && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <p className="profiles-footnote">Your progress, your requests, your kind of stories.</p>
      </div>
      {add && (
        <Modal title="Make a little more room." onClose={() => setAdd(false)}>
          <p className="modal-description">
            Add someone to a household, or sign in to another account on this device.
          </p>
          <div className="choice-list">
            <button
              onClick={() => {
                setAdd(false)
                setCreate(true)
              }}
            >
              <span className="choice-icon">
                <UserPlus size={23} />
              </span>
              <span>
                <strong>Create a household profile</strong>
                <small>A new person, with their own favourites and history.</small>
              </span>
              <ArrowRight size={19} />
            </button>
            <Link to="/signin" onClick={() => setAdd(false)}>
              <span className="choice-icon">
                <KeyRound size={23} />
              </span>
              <span>
                <strong>Sign in to another account</strong>
                <small>Share this screen with another household.</small>
              </span>
              <ArrowRight size={19} />
            </Link>
          </div>
        </Modal>
      )}
      {create && <CreateProfile onClose={() => setCreate(false)} />}
      {locked && (
        <Modal
          title={`Welcome back, ${locked.name}.`}
          onClose={() => {
            setLocked(null)
            setPin('')
            setError('')
          }}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault()
              choose(locked, pin)
            }}
          >
            <p className="modal-description">Enter this profile’s PIN to continue.</p>
            <label>
              Profile PIN
              <input
                autoFocus
                type="password"
                inputMode="numeric"
                pattern="[0-9]{4,8}"
                minLength={4}
                maxLength={8}
                value={pin}
                onChange={(e) => setPin(e.target.value)}
                required
              />
            </label>
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <button
              type="button"
              className="text-button"
              onClick={() => {
                setProtect(locked)
                setLocked(null)
                setPin('')
              }}
            >
              Reset PIN with household password
            </button>
            <button className="button primary full" disabled={busy}>
              Continue
              <ArrowRight size={17} />
            </button>
          </form>
        </Modal>
      )}
      {protect && <ProtectProfile profile={protect} onClose={() => setProtect(null)} />}
    </main>
  )
}
export function CreateProfile({ onClose }: { onClose: () => void }) {
  const app = useApp()
  const [form, setForm] = useState({
    accountId: app.data!.accounts[0].id,
    name: '',
    avatar: 'sage',
    ageLimit: '',
    canRequest: app.data!.accounts[0].canRequest,
    canRecord: app.data!.accounts[0].canRecord,
    pin: '',
    password: '',
  })
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      const next = await api<Bootstrap>('profiles/create', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          ageLimit: form.ageLimit === '' ? null : Number(form.ageLimit),
          pin: form.pin || undefined,
        }),
      })
      app.accept(next)
      onClose()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title="A profile of their own." onClose={onClose}>
      <p className="modal-description">
        Separate stories and favourites. Shared household permissions.
      </p>
      <form onSubmit={submit}>
        <label>
          Household
          <select
            value={form.accountId}
            onChange={(e) =>
              setForm({
                ...form,
                accountId: e.target.value,
                canRequest: app.data!.accounts.find((a) => a.id === e.target.value)!.canRequest,
                canRecord: app.data!.accounts.find((a) => a.id === e.target.value)!.canRecord,
              })
            }
          >
            {app.data!.accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Profile name
          <input
            required
            maxLength={40}
            placeholder="e.g. Sofia"
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
        </label>
        <fieldset className="avatar-choices">
          <legend>Choose a colour</legend>
          {['amber', 'sage', 'blue', 'rose', 'violet'].map((avatar) => (
            <button
              type="button"
              key={avatar}
              className={form.avatar === avatar ? 'chosen' : ''}
              aria-label={avatar}
              aria-pressed={form.avatar === avatar}
              onClick={() => setForm({ ...form, avatar })}
            >
              <Avatar profile={{ avatar, name: form.name }} size="medium" />
            </button>
          ))}
        </fieldset>
        <div className="form-grid">
          <label>
            Content age limit
            <select
              value={form.ageLimit}
              onChange={(e) => setForm({ ...form, ageLimit: e.target.value })}
            >
              <option value="">Household limit</option>
              {[6, 8, 10, 12, 14, 16, 18].map((a) => (
                <option key={a} value={a}>
                  {a} and under
                </option>
              ))}
            </select>
          </label>
          <label>
            Optional PIN
            <input
              inputMode="numeric"
              type="password"
              placeholder="4–8 digits"
              pattern="[0-9]{4,8}"
              maxLength={8}
              value={form.pin}
              onChange={(e) => setForm({ ...form, pin: e.target.value })}
            />
          </label>
        </div>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={form.canRequest}
            disabled={!app.data!.accounts.find((a) => a.id === form.accountId)?.canRequest}
            onChange={(e) => setForm({ ...form, canRequest: e.target.checked })}
          />
          Allow requests within household permissions
        </label>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={form.canRecord}
            disabled={!app.data!.accounts.find((a) => a.id === form.accountId)?.canRecord}
            onChange={(e) => setForm({ ...form, canRecord: e.target.checked })}
          />
          Allow TV recordings within household permissions
        </label>
        <label>
          Household password
          <input
            type="password"
            required
            autoComplete="current-password"
            value={form.password}
            onChange={(e) => setForm({ ...form, password: e.target.value })}
          />
        </label>
        {app.data?.demo && form.accountId === 'demo-household' && (
          <p className="field-hint">
            Demo household password: <code>lantern-demo</code>
          </p>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button className="button primary full" disabled={busy}>
          {busy ? 'Creating…' : 'Create profile'}
          <Plus size={17} />
        </button>
      </form>
    </Modal>
  )
}
export function ProtectProfile({ onClose, profile }: { onClose: () => void; profile?: Profile }) {
  const app = useApp(),
    [pin, setPin] = useState(''),
    [password, setPassword] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const target = profile ?? app.profile!
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      const next = await api<Bootstrap>('profiles/protect', {
        method: 'POST',
        body: JSON.stringify({ profileId: target.id, password, pin: pin || null }),
      })
      app.accept(next, true)
      onClose()
      app.notify(pin ? 'Profile PIN saved.' : 'Profile PIN removed.')
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title={`Protect ${target.name}’s profile.`} onClose={onClose}>
      <p className="modal-description">
        Use a PIN to keep adult profiles protected on shared screens. Leave it empty to remove the
        current PIN.
      </p>
      <form onSubmit={submit}>
        <label>
          New profile PIN
          <input
            type="password"
            inputMode="numeric"
            pattern="[0-9]{4,8}"
            maxLength={8}
            autoComplete="new-password"
            placeholder="4–8 digits, or empty to remove"
            value={pin}
            onChange={(e) => setPin(e.target.value)}
          />
        </label>
        <label>
          Household password
          <input
            type="password"
            required
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {app.data?.demo && target.accountId === 'demo-household' && (
          <p className="field-hint">
            Demo household password: <code>lantern-demo</code>
          </p>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button className="button primary full" disabled={busy}>
          Save profile protection
        </button>
      </form>
    </Modal>
  )
}
