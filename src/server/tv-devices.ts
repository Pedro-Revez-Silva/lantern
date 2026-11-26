import { randomInt } from 'node:crypto'
import { Store, id, digest, fail, checkPassword } from './store.ts'
import { active, attachAccount, requireManager } from './domain.ts'
import { attachedAccount, identityEvent, SESSION_DURATION } from './sessions.ts'
import type { Profile } from '../lib/types.ts'

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
export function nativeSession(store: Store, request: Request) {
  const raw = /^LanternDevice ([a-f0-9]{64})$/.exec(request.headers.get('Authorization') ?? '')?.[1]
  if (!raw) return null
  const token = digest(raw)
  return store.one(
    'SELECT n.device_token FROM native_devices n JOIN devices d ON d.token=n.device_token WHERE d.token=? AND d.expires_at>?',
    token,
    Date.now(),
  )
    ? token
    : null
}
export function createPairing(store: Store, label: string) {
  store.run('DELETE FROM tv_pairing WHERE expires_at<?', Date.now())
  if (store.one('SELECT COUNT(*) n FROM tv_pairing')!.n >= 100)
    fail(429, 'Too many pending TV connections. Try again later.')
  const token = id() + id(),
    code = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join('')
  const expiresAt = Date.now() + 5 * 60000
  store.run('INSERT INTO tv_pairing VALUES (?,?,?,?,NULL)', digest(token), code, label, expiresAt)
  // Only the TV receives this newly issued credential. Only its digest is stored.
  return { token, code, expiresAt }
}
export function pairingStatus(store: Store, request: Request) {
  const token = /^LanternPair ([a-f0-9]{64})$/.exec(request.headers.get('Authorization') ?? '')?.[1]
  const pair = token
    ? store.one(
        'SELECT * FROM tv_pairing WHERE token_hash=? AND expires_at>?',
        digest(token),
        Date.now(),
      )
    : undefined
  if (!pair) fail(401, 'This TV connection code expired. Request a new code.')
  if (!pair!.approved_account_id) return { state: 'pending' }
  const account = attachedAccount(store, digest(token!), pair!.approved_account_id)
  store.run('DELETE FROM tv_pairing WHERE token_hash=?', digest(token!))
  const expiresAt = store.one(
    'SELECT MIN(d.expires_at,s.expires_at) expires_at FROM devices d JOIN account_sessions s ON s.device_token=d.token WHERE d.token=? AND s.account_id=?',
    digest(token!),
    account.id,
  )!.expires_at
  return { state: 'approved', household: account.name, expiresAt }
}
export function pairingDetails(store: Store, profile: Profile, code: string) {
  requireManager(store, profile)
  const pair = store.one(
    'SELECT label,expires_at FROM tv_pairing WHERE code=? AND expires_at>? AND approved_account_id IS NULL',
    code,
    Date.now(),
  )
  if (!pair) fail(404, 'No pending TV connection matches this code.')
  return { label: pair!.label, expiresAt: pair!.expires_at }
}
export async function approvePairing(
  store: Store,
  device: string,
  profile: Profile,
  code: string,
  password: string,
) {
  const account = requireManager(store, profile)
  attachedAccount(store, device, account.id)
  if (!(await checkPassword(password, account.password)))
    fail(403, 'The household password is incorrect.')
  return store.transaction(() => {
    const current = active(store, device)
    if (current.id !== profile.id) fail(409, 'The active profile changed.')
    const live = requireManager(store, current)
    attachedAccount(store, device, account.id)
    if (live.id !== account.id || live.password !== account.password)
      fail(403, 'Household access changed. Sign in again.')
    const pair = store.one(
      'SELECT * FROM tv_pairing WHERE code=? AND expires_at>? AND approved_account_id IS NULL',
      code,
      Date.now(),
    )
    if (!pair) fail(404, 'No pending TV connection matches this code.')
    store.run(
      'INSERT INTO devices (token,expires_at) VALUES (?,?)',
      pair!.token_hash,
      Date.now() + SESSION_DURATION,
    )
    store.run('INSERT INTO native_devices VALUES (?,?)', pair!.token_hash, Date.now())
    attachAccount(store, pair!.token_hash, account.id)
    store.run(
      'UPDATE account_sessions SET label=? WHERE device_token=? AND account_id=?',
      pair!.label,
      pair!.token_hash,
      account.id,
    )
    store.run(
      'UPDATE tv_pairing SET approved_account_id=? WHERE token_hash=?',
      account.id,
      pair!.token_hash,
    )
    identityEvent(store, account.id, current.id, 'tv-paired', null, { label: pair!.label })
    return { ok: true, label: pair!.label }
  })
}
