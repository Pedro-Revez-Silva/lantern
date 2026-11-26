import { Store, id, fail, type Row } from './store.ts'

export const SESSION_DURATION = 30 * 86400000

export function attachedAccount(store: Store, device: string, accountId: string): Row {
  return (
    store.one(
      `SELECT a.* FROM accounts a JOIN account_sessions s ON s.account_id=a.id JOIN devices d ON d.token=s.device_token
    WHERE s.device_token=? AND a.id=? AND a.disabled=0 AND s.expires_at>? AND d.expires_at>? AND (?=1 OR a.id<>'demo-household')`,
      device,
      accountId,
      Date.now(),
      Date.now(),
      store.options.demo ? 1 : 0,
    ) ?? fail(403, 'Sign in to that household first.')
  )
}

export function attachGrant(store: Store, device: string, accountId: string) {
  const now = Date.now()
  const expiry = store.one(
    'SELECT expires_at FROM devices WHERE token=? AND expires_at>?',
    device,
    now,
  )?.expires_at
  if (!expiry || !store.one('SELECT id FROM accounts WHERE id=? AND disabled=0', accountId))
    fail(401, 'Sign in to continue.')
  store.run(
    'INSERT OR IGNORE INTO device_accounts (device_token,account_id) VALUES (?,?)',
    device,
    accountId,
  )
  store.run(
    `INSERT INTO account_sessions (id,device_token,account_id,created_at,last_seen_at,expires_at) VALUES (?,?,?,?,?,?)
    ON CONFLICT(device_token,account_id) DO UPDATE SET last_seen_at=excluded.last_seen_at,expires_at=excluded.expires_at`,
    id(),
    device,
    accountId,
    now,
    now,
    Math.min(expiry, now + SESSION_DURATION),
  )
}

export function detachGrant(store: Store, device: string, accountId: string) {
  store.run(
    'UPDATE devices SET active_profile_id=NULL WHERE token=? AND active_profile_id IN (SELECT id FROM profiles WHERE account_id=?)',
    device,
    accountId,
  )
  store.run('DELETE FROM device_accounts WHERE device_token=? AND account_id=?', device, accountId)
}

export function revokeHousehold(store: Store, accountId: string, exceptDevice?: string) {
  for (const row of store.all(
    'SELECT device_token FROM device_accounts WHERE account_id=? AND (? IS NULL OR device_token<>?)',
    accountId,
    exceptDevice ?? null,
    exceptDevice ?? null,
  ))
    detachGrant(store, row.device_token, accountId)
}

export function rotateDevice(store: Store, previous: string | null, next: string) {
  const now = Date.now()
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', next, now + SESSION_DURATION)
  if (previous) {
    // The independently expiring household grants and their public IDs survive a
    // cookie rotation. The previous cookie no longer authenticates any household.
    store.run('UPDATE device_accounts SET device_token=? WHERE device_token=?', next, previous)
    store.run('DELETE FROM devices WHERE token=?', previous)
  }
}

export function identityEvent(
  store: Store,
  accountId: string,
  actorId: string | null,
  kind: string,
  subjectId: string | null = null,
  detail: Record<string, unknown> = {},
) {
  store.run(
    'INSERT INTO identity_events VALUES (?,?,?,?,?,?,?)',
    id(),
    accountId,
    actorId,
    kind,
    subjectId,
    JSON.stringify(detail),
    Date.now(),
  )
}

export function touchGrant(store: Store, device: string, accountId: string) {
  const now = Date.now()
  const grant = store.one(
    'SELECT last_seen_at FROM account_sessions WHERE device_token=? AND account_id=?',
    device,
    accountId,
  )
  if (!grant || (grant.last_seen_at != null && grant.last_seen_at >= now - 60000)) return

  // This is activity metadata, not authorization or a session extension. Even
  // an UPDATE that matches no rows takes SQLite's writer lock; never wait for
  // another writer on the read path. The next request can record activity.
  const timeout = store.one<{ timeout: number }>('PRAGMA busy_timeout')!.timeout
  try {
    store.db.exec('PRAGMA busy_timeout=0')
    store.run(
      'UPDATE account_sessions SET last_seen_at=? WHERE device_token=? AND account_id=? AND (last_seen_at IS NULL OR last_seen_at<?)',
      now,
      device,
      accountId,
      now - 60000,
    )
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !('code' in error) ||
      error.code !== 'ERR_SQLITE_ERROR' ||
      !('errcode' in error) ||
      typeof error.errcode !== 'number' ||
      ![5, 6].includes(error.errcode & 0xff)
    )
      throw error
  } finally {
    store.db.exec('PRAGMA busy_timeout=' + timeout)
  }
}
