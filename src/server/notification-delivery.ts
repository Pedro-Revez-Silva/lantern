/**
 * Opt-in external notification delivery. An operator configures one webhook
 * or ntfy destination at runtime; each native profile may opt in.
 * A durable, leased outbox sends a generic alert (no profile, title or
 * account data) for each native inbox notification created after opt-in.
 * Delivery is at-least-once: recipients deduplicate by the stable delivery ID.
 * See docs/notification-delivery.md for the payload and integration contract.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  NOTIFICATION_WEBHOOK_HEADERS,
  NOTIFICATION_WEBHOOK_SIGNATURE_PREFIX,
  NOTIFICATION_WEBHOOK_TEST_TEXT,
  NOTIFICATION_WEBHOOK_TEXT,
  NOTIFICATION_WEBHOOK_VERSION,
  type NotificationDeliveryEntry,
  type NotificationDeliveryStatus,
  type NotificationWebhookPayload,
} from '../lib/notification-delivery.ts'
import { Store, fail, id, type Row } from './store.ts'
import { lockDatabaseDirectory } from './database-owner.ts'
import { profileDto, visible } from './domain.ts'
import { withLibraryScope } from './library-access.ts'
import { materializeInbox } from './activity.ts'
import {
  NtfyTopicMismatch,
  ntfyAcknowledged,
  ntfyRequest,
  ntfyTopic,
  validNtfyToken,
} from './notification-ntfy.ts'

// ------------------------------------------------------------------ options

export type NotificationWebhookOptions = {
  /** Explicit runtime transport; omitted preserves the original signed webhook. */
  transport?: string
  /** Operator switch. Delivery stays off unless this is exactly true. */
  enabled?: boolean
  /** HTTPS destination. Never persisted, returned, logged or put in errors. */
  url?: string
  /** Shared HMAC-SHA256 secret (32–1024 characters). Never persisted. */
  secret?: string
  /** ntfy bearer access token. Runtime only; never persisted or returned. */
  token?: string
  /** Explicit ntfy proxy base plus topic, as an alternative to a root topic URL. */
  ntfyBaseUrl?: string
  ntfyTopic?: string
  /** Optional destination name shown to profiles. */
  label?: string
  /** Optional public Lantern address; alerts link to `<address>/activity`. */
  publicBaseUrl?: string
  /** Local test fixtures only: allow http:// to loopback hosts. Never read from env. */
  allowLoopbackHttp?: boolean
  /** Tuning, mainly for tests. */
  timeoutMs?: number
  intervalMs?: number
  retryBaseMs?: number
  retryMaxMs?: number
  maxAttempts?: number
  leaseMs?: number
}

/** Reads the operator environment. Never enables loopback HTTP. */
export function notificationWebhookOptionsFromEnv(
  env: Record<string, string | undefined>,
): NotificationWebhookOptions | undefined {
  const transport = env.LANTERN_NOTIFICATION_TRANSPORT
  if (transport === 'ntfy')
    return {
      transport,
      enabled: env.LANTERN_NOTIFICATION_NTFY_ENABLED === 'true',
      url: env.LANTERN_NOTIFICATION_NTFY_URL || undefined,
      ntfyBaseUrl: env.LANTERN_NOTIFICATION_NTFY_BASE_URL || undefined,
      ntfyTopic: env.LANTERN_NOTIFICATION_NTFY_TOPIC || undefined,
      token: env.LANTERN_NOTIFICATION_NTFY_TOKEN || undefined,
      label: env.LANTERN_NOTIFICATION_NTFY_LABEL || undefined,
      publicBaseUrl: env.LANTERN_NOTIFICATION_NTFY_PUBLIC_URL || undefined,
    }
  if (transport && transport !== 'webhook') return { transport, enabled: true }
  const enabled = env.LANTERN_NOTIFICATION_WEBHOOK_ENABLED
  const url = env.LANTERN_NOTIFICATION_WEBHOOK_URL
  if (enabled === undefined && !url) return undefined
  return {
    enabled: enabled === 'true',
    url: url || undefined,
    secret: env.LANTERN_NOTIFICATION_WEBHOOK_SECRET || undefined,
    label: env.LANTERN_NOTIFICATION_WEBHOOK_LABEL || undefined,
    publicBaseUrl: env.LANTERN_NOTIFICATION_WEBHOOK_PUBLIC_URL || undefined,
  }
}

type Ready = {
  state: 'ready'
  transport: 'webhook' | 'ntfy'
  topic: string | null
  url: string
  secret: string
  label: string
  link: string | null
  fingerprint: string
  timeoutMs: number
  intervalMs: number
  retryBaseMs: number
  retryMaxMs: number
  maxAttempts: number
  leaseMs: number
}
type Resolved = { state: 'off' } | { state: 'unavailable'; problem: string } | Ready

const loopback = (host: string) =>
  host === 'localhost' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host)
const labelPattern = /^[\p{L}\p{N} .,'()&_-]{1,60}$/u
const bounded = (value: number | undefined, fallback: number, min: number, max: number) =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value!))) : fallback

function secureUrl(value: string, allowLoopbackHttp: boolean) {
  let url: URL
  try {
    if (value.length > 2048) throw new Error()
    url = new URL(value)
  } catch {
    return 'invalid' as const
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && allowLoopbackHttp))
    return 'scheme' as const
  if (url.protocol === 'http:' && !loopback(url.hostname)) return 'scheme' as const
  if (url.username || url.password) return 'credentials' as const
  if (url.hash || value.includes('#')) return 'fragment' as const
  if (!url.hostname) return 'invalid' as const
  return url
}

const optionsOf = (store: Store) =>
  (store.options as { notificationWebhook?: NotificationWebhookOptions }).notificationWebhook

/** Validates the runtime operator configuration. Problems never echo the URL or secret. */
export function resolveNotificationWebhook(store: Store): Resolved {
  const options = optionsOf(store)
  if (!options || options.enabled !== true) return { state: 'off' }
  const unavailable = (problem: string) => ({ state: 'unavailable' as const, problem })
  const transport = options.transport ?? 'webhook'
  if (transport !== 'webhook' && transport !== 'ntfy')
    return unavailable('The notification transport must be webhook or ntfy.')
  let destinationUrl = options.url
  let topic: string | null = null
  if (transport === 'ntfy' && (options.ntfyBaseUrl != null || options.ntfyTopic != null)) {
    if (
      options.url ||
      !options.ntfyBaseUrl ||
      !options.ntfyTopic ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(options.ntfyTopic)
    )
      return unavailable('Configure either one ntfy topic URL, or an explicit base URL and topic.')
    const base = secureUrl(options.ntfyBaseUrl.trim(), options.allowLoopbackHttp === true)
    if (
      typeof base === 'string' ||
      base.search ||
      !/^\/(?:[A-Za-z0-9._~-]+\/?)*$/.test(base.pathname)
    )
      return unavailable(
        'The ntfy base address must be an HTTPS URL without credentials, query or fragment.',
      )
    topic = options.ntfyTopic
    destinationUrl = new URL(topic, base.href.endsWith('/') ? base.href : base.href + '/').href
  }
  if (!destinationUrl || (transport === 'webhook' && !options.secret))
    return unavailable(
      transport === 'ntfy'
        ? 'Set an ntfy topic URL and access token to turn on delivery.'
        : 'Set a webhook URL and a shared secret to turn on delivery.',
    )
  if (transport === 'ntfy' && (!options.token || !validNtfyToken(options.token)))
    return unavailable('Set a valid ntfy access token (16–1024 ASCII token characters).')
  const destination = transport === 'ntfy' ? 'ntfy topic URL' : 'webhook URL'
  const url = secureUrl(destinationUrl.trim(), options.allowLoopbackHttp === true)
  if (url === 'invalid') return unavailable(`The ${destination} is not a valid absolute URL.`)
  if (url === 'scheme') return unavailable(`The ${destination} must use HTTPS.`)
  if (url === 'credentials')
    return unavailable(`The ${destination} must not include a username or password.`)
  if (url === 'fragment') return unavailable(`The ${destination} must not include a fragment.`)
  if (transport === 'ntfy' && topic == null && !(topic = ntfyTopic(url)))
    return unavailable(
      'Use a single-segment ntfy topic URL, or configure a base URL and topic separately.',
    )
  const secret = (transport === 'ntfy' ? options.token : options.secret)!
  if (transport === 'webhook' && (secret.length < 32 || secret.length > 1024 || !secret.trim()))
    return unavailable('The shared secret must be between 32 and 1024 characters.')
  const label = options.label?.trim() || 'Household alerts'
  if (!labelPattern.test(label))
    return unavailable(
      'The destination label may only use letters, numbers, spaces and simple punctuation (up to 60 characters).',
    )
  let link: string | null = null
  if (options.publicBaseUrl) {
    const base = secureUrl(options.publicBaseUrl.trim(), options.allowLoopbackHttp === true)
    if (typeof base === 'string' || base.search)
      return unavailable(
        'The public Lantern address must be an HTTPS URL without credentials, query or fragment.',
      )
    link = new URL('activity', base.href.endsWith('/') ? base.href : `${base.href}/`).href
  }
  const timeoutMs = bounded(options.timeoutMs, 10000, 50, 60000)
  return {
    state: 'ready',
    transport,
    topic,
    url: url.href,
    secret,
    label,
    link,
    // Keyed so the stored value reveals nothing about the URL without the secret.
    fingerprint: createHmac('sha256', secret)
      .update(`lantern-notification-${transport}-fingerprint-v1\n${url.href}`)
      .digest('hex'),
    timeoutMs,
    intervalMs: bounded(options.intervalMs, 30000, 10, 3600000),
    retryBaseMs: bounded(options.retryBaseMs, 30000, 1, 3600000),
    retryMaxMs: bounded(options.retryMaxMs, 3600000, 1, 86400000),
    maxAttempts: bounded(options.maxAttempts, 8, 1, 20),
    leaseMs: Math.max(bounded(options.leaseMs, 60000, 20, 3600000), timeoutMs + 10),
  }
}

// ------------------------------------------------------------------ signing

export function signNotificationWebhook(
  secret: string,
  timestamp: number,
  deliveryId: string,
  body: string,
) {
  return (
    NOTIFICATION_WEBHOOK_SIGNATURE_PREFIX +
    createHmac('sha256', secret).update(`${timestamp}.${deliveryId}.${body}`).digest('hex')
  )
}
/** Reference recipient check: signature, delivery ID binding and timestamp window. */
export function verifyNotificationWebhook(input: {
  secret: string
  body: string
  deliveryId: string | null | undefined
  timestamp: string | null | undefined
  signature: string | null | undefined
  toleranceSeconds?: number
  now?: number
}) {
  const ts = Number(input.timestamp)
  if (!input.deliveryId || !/^[a-f0-9]{32}$/.test(input.deliveryId)) return false
  if (!Number.isInteger(ts)) return false
  const now = Math.floor((input.now ?? Date.now()) / 1000)
  if (Math.abs(now - ts) > (input.toleranceSeconds ?? 300)) return false
  try {
    if ((JSON.parse(input.body) as { id?: unknown }).id !== input.deliveryId) return false
  } catch {
    return false
  }
  const expected = Buffer.from(
    signNotificationWebhook(input.secret, ts, input.deliveryId, input.body),
  )
  const actual = Buffer.from(input.signature ?? '')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

// ------------------------------------------------------------------- schema

const RUNTIME_KEY = 'notification_delivery_runtime'
export const NOTIFICATION_DELIVERY_LIMITS = {
  profilesPerPass: 50,
  scanPerProfile: 100,
  sendsPerPass: 10,
  profileBacklog: 25,
  globalBacklog: 500,
  testsPerHour: 5,
  history: 20,
} as const
const UNSENT = "('queued','retry','sending','held')"
const schemas = new WeakSet<Store>()

export function ensureNotificationDeliverySchema(store: Store) {
  if (schemas.has(store)) return
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS notification_delivery_profiles (
      profile_id TEXT PRIMARY KEY REFERENCES profiles(id),
      enabled INTEGER NOT NULL DEFAULT 0,
      notification_cursor INTEGER NOT NULL DEFAULT 0,
      event_watermark INTEGER NOT NULL DEFAULT 0,
      opted_in_at INTEGER,
      scanned_at INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 0,
      message TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notification_deliveries (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL REFERENCES profiles(id),
      notification_id TEXT REFERENCES notifications(id),
      kind TEXT NOT NULL CHECK(kind IN ('notification','test')),
      source_key TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued','sending','retry','delivered','dead','cancelled','held')),
      fingerprint TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL DEFAULT 0,
      lease_owner TEXT,
      lease_until INTEGER NOT NULL DEFAULT 0,
      occurred_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      outcome TEXT NOT NULL DEFAULT '',
      UNIQUE(profile_id,source_key)
    );
    CREATE INDEX IF NOT EXISTS notification_deliveries_due ON notification_deliveries(state,next_at,lease_until);
    CREATE INDEX IF NOT EXISTS notification_deliveries_profile ON notification_deliveries(profile_id,created_at);
  `)
  schemas.add(store)
}

/**
 * Call inside restoreBackup's transaction. A restored instance never resumes old
 * outgoing deliveries, and every profile must opt in again.
 */
export function disableRestoredNotificationDelivery(db: DatabaseSync, now = Date.now()) {
  if (db.prepare("SELECT name FROM sqlite_master WHERE name='notification_deliveries'").get())
    db.prepare(
      `UPDATE notification_deliveries SET state='cancelled',lease_owner=NULL,lease_until=0,outcome='Restored from backup; not resent.',updated_at=? WHERE state IN ${UNSENT}`,
    ).run(now)
  if (
    db.prepare("SELECT name FROM sqlite_master WHERE name='notification_delivery_profiles'").get()
  )
    db.prepare(
      "UPDATE notification_delivery_profiles SET enabled=0,revision=revision+1,message='Restored from backup; turn alerts on again to resume.',updated_at=? WHERE enabled=1",
    ).run(now)
  if (db.prepare("SELECT name FROM sqlite_master WHERE name='settings'").get())
    db.prepare('DELETE FROM settings WHERE key=?').run(RUNTIME_KEY)
}

// ----------------------------------------------------------------- profiles

/** A live native profile DTO, or null when the profile/household is disabled or demo. */
function liveProfile(store: Store, profileId: string): Profile | null {
  const row = store.one(
    `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record
     FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=? AND p.disabled=0 AND a.disabled=0 AND a.id<>'demo-household'`,
    profileId,
  )
  return row ? withLibraryScope(store, profileDto(row)) : null
}
function preference(store: Store, profileId: string) {
  return store.one('SELECT * FROM notification_delivery_profiles WHERE profile_id=?', profileId)
}
function cancelUnsent(store: Store, where: string, values: (string | number)[], outcome: string) {
  // In-flight sends finish; if they fail, the pre-send recheck cancels them.
  store.run(
    `UPDATE notification_deliveries SET state='cancelled',lease_owner=NULL,lease_until=0,outcome=?,updated_at=? WHERE state IN ('queued','retry','held') AND ${where}`,
    outcome,
    Date.now(),
    ...values,
  )
}
function optOut(store: Store, profileId: string, message: string, outcome: string) {
  store.run(
    'UPDATE notification_delivery_profiles SET enabled=0,revision=revision+1,message=?,updated_at=? WHERE profile_id=?',
    message,
    Date.now(),
    profileId,
  )
  cancelUnsent(store, 'profile_id=?', [profileId], outcome)
}
/**
 * Records what already exists so opting in never sends history: the profile's
 * notification cursor after materializing, and the request-event watermark (older
 * approvals/declines may only materialize later because of the inbox's cap).
 */
function baselineValues(store: Store, profile: Profile) {
  try {
    materializeInbox(store, profile)
  } catch {
    // Still baseline; anything materialized later is covered by the watermark or is new.
  }
  // node:sqlite is synchronous, so nothing in this process interleaves here.
  return {
    cursor:
      (store.one('SELECT MAX(rowid) n FROM notifications WHERE profile_id=?', profile.id)?.n as
        number | null) ?? 0,
    watermark: (store.one('SELECT MAX(rowid) n FROM request_events')?.n as number | null) ?? 0,
  }
}
function baseline(store: Store, profile: Profile) {
  const { cursor, watermark } = baselineValues(store, profile)
  store.run(
    'UPDATE notification_delivery_profiles SET notification_cursor=?,event_watermark=?,revision=revision+1,updated_at=? WHERE profile_id=?',
    cursor,
    watermark,
    Date.now(),
    profile.id,
  )
}

export function optInNotificationDelivery(store: Store, current: Profile) {
  ensureNotificationDeliverySchema(store)
  if (resolveNotificationWebhook(store).state !== 'ready')
    fail(409, 'Notification delivery is not available on this server.')
  const profile = liveProfile(store, current.id) ?? fail(403, 'This profile cannot send alerts.')
  if (preference(store, profile.id)?.enabled) return
  const { cursor, watermark } = baselineValues(store, profile)
  const now = Date.now()
  // Enabled and baselined in one statement: never enabled without a baseline.
  store.run(
    `INSERT INTO notification_delivery_profiles (profile_id,enabled,notification_cursor,event_watermark,opted_in_at,message,updated_at) VALUES (?,1,?,?,?,'',?)
     ON CONFLICT(profile_id) DO UPDATE SET enabled=1,notification_cursor=excluded.notification_cursor,event_watermark=excluded.event_watermark,
     opted_in_at=excluded.opted_in_at,message='',revision=revision+1,updated_at=excluded.updated_at`,
    profile.id,
    cursor,
    watermark,
    now,
    now,
  )
}
export function optOutNotificationDelivery(store: Store, current: Profile) {
  ensureNotificationDeliverySchema(store)
  if (!preference(store, current.id)) return
  store.transaction(() => optOut(store, current.id, '', 'Alerts were turned off for this profile.'))
}
export function queueTestNotificationDelivery(store: Store, current: Profile) {
  ensureNotificationDeliverySchema(store)
  const config = resolveNotificationWebhook(store)
  if (config.state !== 'ready')
    return fail(409, 'Notification delivery is not available on this server.')
  if (!liveProfile(store, current.id) || !preference(store, current.id)?.enabled)
    return fail(409, 'Turn on alerts for this profile first.')
  store.transaction(() => {
    if (
      store.one(
        `SELECT 1 FROM notification_deliveries WHERE profile_id=? AND kind='test' AND state IN ${UNSENT}`,
        current.id,
      )
    )
      fail(409, 'A test alert is already waiting to be sent.')
    if (
      store.one(
        "SELECT COUNT(*) n FROM notification_deliveries WHERE profile_id=? AND kind='test' AND created_at>?",
        current.id,
        Date.now() - 3600000,
      )!.n >= NOTIFICATION_DELIVERY_LIMITS.testsPerHour
    )
      fail(429, 'This profile has sent several test alerts recently. Try again later.')
    const now = Date.now()
    store.run(
      "INSERT INTO notification_deliveries (id,profile_id,notification_id,kind,source_key,state,fingerprint,next_at,occurred_at,created_at,updated_at,outcome) VALUES (?,?,NULL,'test',?,'queued',?,?,?,?,?,'Waiting to send.')",
      id(),
      current.id,
      `test:${id()}`,
      config.fingerprint,
      now,
      now,
      now,
      now,
    )
  })
}
export function reviewHeldNotificationDeliveries(
  store: Store,
  current: Profile,
  action: 'send' | 'discard',
) {
  ensureNotificationDeliverySchema(store)
  const config = resolveNotificationWebhook(store)
  if (action === 'discard') {
    cancelUnsent(
      store,
      "profile_id=? AND state='held'",
      [current.id],
      'Discarded after the destination changed.',
    )
    return
  }
  if (config.state !== 'ready')
    return fail(409, 'Notification delivery is not available on this server.')
  if (!liveProfile(store, current.id) || !preference(store, current.id)?.enabled)
    return fail(409, 'Turn on alerts for this profile first.')
  store.run(
    "UPDATE notification_deliveries SET state='queued',fingerprint=?,attempts=0,next_at=?,outcome='Approved for the current destination.',updated_at=? WHERE profile_id=? AND state='held'",
    config.fingerprint,
    Date.now(),
    Date.now(),
    current.id,
  )
}

// ------------------------------------------------------------------- status

const isAdministrator = (store: Store, profile: Profile) =>
  profile.isManager &&
  !!store.one('SELECT is_admin FROM accounts WHERE id=?', profile.accountId)?.is_admin

export function notificationDeliveryStatus(
  store: Store,
  profile: Profile,
): NotificationDeliveryStatus {
  ensureNotificationDeliverySchema(store)
  const config = resolveNotificationWebhook(store)
  const pref = preference(store, profile.id)
  const counts = { pending: 0, held: 0, delivered: 0, failed: 0, cancelled: 0 }
  for (const row of store.all(
    'SELECT state,COUNT(*) n FROM notification_deliveries WHERE profile_id=? GROUP BY state',
    profile.id,
  )) {
    if (['queued', 'retry', 'sending'].includes(row.state)) counts.pending += row.n
    else if (row.state === 'held') counts.held += row.n
    else if (row.state === 'delivered') counts.delivered += row.n
    else if (row.state === 'dead') counts.failed += row.n
    else counts.cancelled += row.n
  }
  return {
    server: config.state,
    label: config.state === 'ready' ? config.label : null,
    includesAppLink: config.state === 'ready' && !!config.link,
    problem:
      config.state === 'unavailable' && isAdministrator(store, profile) ? config.problem : null,
    eligible: !!liveProfile(store, profile.id),
    optedIn: !!pref?.enabled,
    optedInAt: pref?.enabled ? pref.opted_in_at : null,
    message: pref?.message ?? '',
    counts,
    history: store
      .all(
        'SELECT * FROM notification_deliveries WHERE profile_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?',
        profile.id,
        NOTIFICATION_DELIVERY_LIMITS.history,
      )
      .map((r): NotificationDeliveryEntry => ({
        id: r.id,
        kind: r.kind,
        state: r.state,
        attempts: r.attempts,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        nextAt: ['queued', 'retry'].includes(r.state) ? r.next_at : null,
        outcome: r.outcome,
      })),
  }
}

// ------------------------------------------------------------------ enqueue

function enqueueProfile(store: Store, config: Ready, profile: Profile) {
  const pref = preference(store, profile.id)
  if (!pref?.enabled) return 0
  const unsent = (where: string, ...values: string[]) =>
    store.one(
      `SELECT COUNT(*) n FROM notification_deliveries WHERE state IN ('queued','retry','sending') ${where}`,
      ...values,
    )!.n as number
  let room = Math.min(
    NOTIFICATION_DELIVERY_LIMITS.profileBacklog - unsent('AND profile_id=?', profile.id),
    NOTIFICATION_DELIVERY_LIMITS.globalBacklog - unsent(''),
  )
  // Backpressure: the cursor waits instead of dropping or growing without bound.
  // Held rows are excluded; they are bounded by the backlog they came from.
  if (room <= 0) return 0
  let cursor = pref.notification_cursor as number,
    added = 0
  store.transaction(() => {
    for (const n of store.all(
      'SELECT n.rowid seq,n.id,n.title_id,n.kind,n.event_key,n.read_at,t.age_rating FROM notifications n JOIN titles t ON t.id=n.title_id WHERE n.profile_id=? AND n.rowid>? ORDER BY n.rowid LIMIT ?',
      profile.id,
      cursor,
      NOTIFICATION_DELIVERY_LIMITS.scanPerProfile,
    )) {
      if (room <= 0) break
      cursor = n.seq
      // Approvals/declines that existed before opt-in but materialized later stay quiet.
      if (
        n.kind === 'request' &&
        store.one(
          'SELECT 1 FROM request_events WHERE id=? AND rowid<=?',
          n.event_key,
          pref.event_watermark,
        )
      )
        continue
      if (n.read_at || !visible(profile, n)) continue
      const now = Date.now()
      const inserted = store.run(
        "INSERT OR IGNORE INTO notification_deliveries (id,profile_id,notification_id,kind,source_key,state,fingerprint,next_at,occurred_at,created_at,updated_at,outcome) VALUES (?,?,?,'notification',?,'queued',?,?,?,?,?,'Waiting to send.')",
        id(),
        profile.id,
        n.id,
        n.id,
        config.fingerprint,
        now,
        now,
        now,
        now,
      )
      if (inserted.changes) {
        added++
        room--
      }
    }
    store.run(
      'UPDATE notification_delivery_profiles SET notification_cursor=?,scanned_at=? WHERE profile_id=? AND revision=? AND enabled=1',
      cursor,
      Date.now(),
      profile.id,
      pref.revision,
    )
  })
  return added
}

function enqueuePass(store: Store, config: Ready) {
  let added = 0
  for (const { profile_id } of store.all(
    'SELECT profile_id FROM notification_delivery_profiles WHERE enabled=1 ORDER BY scanned_at,profile_id LIMIT ?',
    NOTIFICATION_DELIVERY_LIMITS.profilesPerPass,
  )) {
    const profile = liveProfile(store, profile_id)
    if (!profile) {
      store.transaction(() =>
        optOut(
          store,
          profile_id,
          'This profile or household was disabled. Turn alerts on again to resume.',
          'This profile is no longer available.',
        ),
      )
      continue
    }
    try {
      materializeInbox(store, profile)
    } catch {
      // Native materialization problems surface in the inbox; keep delivery moving.
    }
    added += enqueueProfile(store, config, profile)
  }
  return added
}

// --------------------------------------------------------------------- send

type Verdict = { state: 'cancelled' | 'held'; outcome: string } | null

/** Re-checked immediately before every attempt. */
function verdict(store: Store, row: Row, config: Ready): Verdict {
  if (!preference(store, row.profile_id)?.enabled)
    return { state: 'cancelled', outcome: 'Alerts were turned off for this profile.' }
  const profile = liveProfile(store, row.profile_id)
  if (!profile) return { state: 'cancelled', outcome: 'This profile is no longer available.' }
  if (row.kind === 'notification') {
    const n = store.one(
      'SELECT n.title_id,n.read_at,t.age_rating FROM notifications n JOIN titles t ON t.id=n.title_id WHERE n.id=? AND n.profile_id=?',
      row.notification_id,
      row.profile_id,
    )
    if (!n || !visible(profile, n))
      return {
        state: 'cancelled',
        outcome: 'This notification is no longer available to the profile.',
      }
    if (n.read_at) return { state: 'cancelled', outcome: 'Already read in Lantern.' }
  }
  if (row.fingerprint !== config.fingerprint)
    return {
      state: 'held',
      outcome: 'The server’s delivery destination changed. Review before sending.',
    }
  return null
}

function payload(row: Row, config: Ready) {
  const body: NotificationWebhookPayload = {
    version: NOTIFICATION_WEBHOOK_VERSION,
    id: row.id,
    kind: row.kind,
    occurredAt: new Date(row.occurred_at).toISOString(),
    text: row.kind === 'test' ? NOTIFICATION_WEBHOOK_TEST_TEXT : NOTIFICATION_WEBHOOK_TEXT,
    ...(config.link ? { link: config.link } : {}),
  }
  return JSON.stringify(body)
}

type Result =
  | { kind: 'delivered'; status: number }
  | { kind: 'dead'; outcome: string }
  | { kind: 'retry'; outcome: string; after?: number }

function retryAfter(value: string | null) {
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  const at = Date.parse(value)
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined
}

async function attempt(store: Store, config: Ready, row: Row): Promise<Result | null> {
  const body = payload(row, config)
  const text = row.kind === 'test' ? NOTIFICATION_WEBHOOK_TEST_TEXT : NOTIFICATION_WEBHOOK_TEXT
  const timestamp = Math.floor(Date.now() / 1000)
  const timeout = AbortSignal.timeout(config.timeoutMs)
  try {
    const wire =
      config.transport === 'ntfy'
        ? ntfyRequest(config.secret, row.id, text, config.link)
        : {
            body,
            headers: {
              'Content-Type': 'application/json',
              'User-Agent': 'Lantern-Webhook/1',
              [NOTIFICATION_WEBHOOK_HEADERS.delivery]: row.id,
              [NOTIFICATION_WEBHOOK_HEADERS.timestamp]: String(timestamp),
              [NOTIFICATION_WEBHOOK_HEADERS.signature]: signNotificationWebhook(
                config.secret,
                timestamp,
                row.id,
                body,
              ),
            },
          }
    const response = await fetch(config.url, {
      method: 'POST',
      ...wire,
      redirect: 'manual',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([timeout, store.lifecycle.signal]),
    })
    const status = response.status
    if (status >= 200 && status < 300 && config.transport === 'ntfy')
      return (await ntfyAcknowledged(response, {
        topic: config.topic!,
        text,
        link: config.link,
      }))
        ? { kind: 'delivered', status }
        : {
            kind: 'retry',
            outcome: 'The recipient did not confirm publication; it may have received the alert.',
          }
    await response.body?.cancel().catch(() => {})
    if (status >= 200 && status < 300) return { kind: 'delivered', status }
    if ((status >= 300 && status < 400) || response.type === 'opaqueredirect')
      return { kind: 'dead', outcome: 'Redirect refused. The recipient must answer directly.' }
    if (status === 408 || status === 425 || status === 429 || status >= 500)
      return {
        kind: 'retry',
        outcome: `The recipient answered HTTP ${status}.`,
        after: retryAfter(response.headers.get('retry-after')),
      }
    return { kind: 'dead', outcome: `The recipient rejected the alert (HTTP ${status}).` }
  } catch (error) {
    if (error instanceof NtfyTopicMismatch)
      return {
        kind: 'dead',
        outcome:
          'The recipient acknowledged another ntfy topic. Correct the server base address and topic before sending again.',
      }
    // Shutdown: leave the lease to expire so a restart resends with the same ID.
    if (store.closed || store.lifecycle.signal.aborted) return null
    if (timeout.aborted)
      return {
        kind: 'retry',
        outcome:
          'Timed out; the recipient may have received it. Retrying with the same delivery ID.',
      }
    return { kind: 'retry', outcome: 'Could not reach the recipient.' }
  }
}

async function deliver(store: Store, config: Ready, owner: string, deliveryId: string) {
  const claimed = store.transaction((): Row | null => {
    const now = Date.now()
    const row = store.one('SELECT * FROM notification_deliveries WHERE id=?', deliveryId)
    if (
      !row ||
      !(
        (['queued', 'retry'].includes(row.state) && row.next_at <= now) ||
        (row.state === 'sending' && row.lease_until <= now)
      )
    )
      return null
    const stop = verdict(store, row, config)
    if (stop) {
      store.run(
        'UPDATE notification_deliveries SET state=?,outcome=?,lease_owner=NULL,lease_until=0,updated_at=? WHERE id=?',
        stop.state,
        stop.outcome,
        now,
        row.id,
      )
      return null
    }
    const attempts = Math.max(1, row.attempts + (row.state === 'sending' ? 0 : 1))
    store.run(
      "UPDATE notification_deliveries SET state='sending',lease_owner=?,lease_until=?,attempts=?,outcome='Sending.',updated_at=? WHERE id=?",
      owner,
      now + config.leaseMs,
      attempts,
      now,
      row.id,
    )
    return { ...row, attempts }
  })
  if (!claimed) return false
  const result = await attempt(store, config, claimed)
  if (!result || store.closed) return true
  const now = Date.now()
  const finish = (state: string, outcome: string, nextAt = 0) =>
    store.run(
      "UPDATE notification_deliveries SET state=?,outcome=?,next_at=?,lease_owner=NULL,lease_until=0,updated_at=? WHERE id=? AND state='sending' AND lease_owner=?",
      state,
      outcome.slice(0, 300),
      nextAt,
      now,
      claimed.id,
      owner,
    )
  if (result.kind === 'delivered') finish('delivered', `Delivered (HTTP ${result.status}).`)
  else if (result.kind === 'dead') finish('dead', result.outcome)
  else if (claimed.attempts >= config.maxAttempts)
    finish('dead', `${result.outcome} Gave up after ${claimed.attempts} attempts.`)
  else {
    const backoff = Math.min(
      config.retryMaxMs,
      Math.max(config.retryBaseMs * 2 ** (claimed.attempts - 1), result.after ?? 0),
    )
    finish('retry', `${result.outcome} Will retry.`, now + backoff)
  }
  return true
}

async function sendPass(store: Store, config: Ready, owner: string) {
  const now = Date.now()
  let sent = 0
  for (const { id: deliveryId } of store.all(
    "SELECT id FROM notification_deliveries WHERE (state IN ('queued','retry') AND next_at<=?) OR (state='sending' AND lease_until<=?) ORDER BY next_at,created_at,rowid LIMIT ?",
    now,
    now,
    NOTIFICATION_DELIVERY_LIMITS.sendsPerPass,
  )) {
    if (store.closed) break
    if (await deliver(store, config, owner, deliveryId)) sent++
  }
  return sent
}

/** One enqueue + send pass. Exported for tests; the worker calls it on its interval. */
export async function runNotificationDeliveryPass(store: Store, owner = 'pass-' + id()) {
  ensureNotificationDeliverySchema(store)
  const config = resolveNotificationWebhook(store)
  if (config.state !== 'ready' || store.closed) return { enqueued: 0, attempted: 0 }
  const enqueued = enqueuePass(store, config)
  const attempted = await sendPass(store, config, owner)
  return { enqueued, attempted }
}

// ------------------------------------------------------------------- worker

export class NotificationDeliveryWorker {
  readonly owner = id()
  private store: Store
  private timer: ReturnType<typeof setInterval> | null = null
  private running: Promise<unknown> | null = null
  private again = false
  private stopped = false
  readonly intervalMs: number
  private readonly release: () => void
  constructor(store: Store, intervalMs: number, release: () => void) {
    this.store = store
    this.intervalMs = intervalMs
    this.release = release
    store.disposers.add(() => this.stop())
  }
  start() {
    if (this.timer || this.stopped) return
    this.timer = setInterval(() => this.wake(), this.intervalMs)
    this.timer.unref()
    this.wake()
  }
  wake() {
    if (this.stopped || this.store.closed) return
    if (this.running) {
      this.again = true
      return
    }
    this.running = runNotificationDeliveryPass(this.store, this.owner)
      .catch(() => {
        // Never log: errors could carry destination details.
      })
      .finally(() => {
        this.running = null
        if (this.stopped) this.release()
        if (this.again && !this.stopped) {
          this.again = false
          this.wake()
        }
      })
  }
  stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    if (!this.running) this.release()
  }
  async settled() {
    while (this.running) await this.running
  }
}

const workers = new WeakMap<Store, NotificationDeliveryWorker | null>(),
  liveWorkers = new Set<NotificationDeliveryWorker>()
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    for (const w of liveWorkers) w.stop()
    liveWorkers.clear()
  })

/**
 * Call from startBackgroundJobs. Idempotent and cheap per store. Creates the
 * schema; when the operator configuration is off or invalid it cancels unsent
 * deliveries and starts nothing.
 */
export function startNotificationDelivery(store: Store) {
  if (workers.has(store)) return workers.get(store) ?? null
  ensureNotificationDeliverySchema(store)
  if (process.env.LANTERN_NOTIFICATION_DELIVERY_OWNER === 'lanternd') {
    workers.set(store, null)
    return null
  }
  const config = resolveNotificationWebhook(store)
  const remember = (value: string) =>
    store.run(
      'INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      RUNTIME_KEY,
      value,
    )
  if (config.state !== 'ready') {
    store.transaction(() => {
      store.run(
        `UPDATE notification_deliveries SET state='cancelled',lease_owner=NULL,lease_until=0,outcome='Delivery was turned off on the server.',updated_at=? WHERE state IN ${UNSENT}`,
        Date.now(),
      )
      remember('off')
    })
    workers.set(store, null)
    return null
  }
  const database = store.db.location()
  let release = () => {}
  if (database) {
    try {
      release = lockDatabaseDirectory(database, '.notification-delivery-lock')
    } catch (cause) {
      throw new Error('Could not lock notification delivery ownership.', { cause })
    }
  }
  try {
    return startActiveDelivery(store, config, remember, release)
  } catch (error) {
    release()
    throw error
  }
}

function startActiveDelivery(
  store: Store,
  config: Ready,
  remember: (value: string) => unknown,
  release: () => void,
) {
  const previous = store.one('SELECT value FROM settings WHERE key=?', RUNTIME_KEY)?.value
  store.transaction(() =>
    store.run(
      `UPDATE notification_deliveries SET state='held',lease_owner=NULL,lease_until=0,outcome='The server’s delivery destination changed. Review before sending.',updated_at=? WHERE state IN ('queued','retry','sending') AND fingerprint<>?`,
      Date.now(),
      config.fingerprint,
    ),
  )
  if (previous !== 'on')
    // Coming back from off (or a restore): what happened meanwhile is history.
    for (const { profile_id } of store.all(
      'SELECT profile_id FROM notification_delivery_profiles WHERE enabled=1',
    )) {
      const profile = liveProfile(store, profile_id)
      if (profile) baseline(store, profile)
      else
        store.transaction(() =>
          optOut(
            store,
            profile_id,
            'This profile or household was disabled. Turn alerts on again to resume.',
            'This profile is no longer available.',
          ),
        )
    }
  remember('on')
  const worker = new NotificationDeliveryWorker(store, config.intervalMs, release)
  workers.set(store, worker)
  liveWorkers.add(worker)
  store.disposers.add(() => liveWorkers.delete(worker))
  worker.start()
  return worker
}
/** Request a pass soon. No-op when delivery is off or not started. */
export function wakeNotificationDelivery(store: Store) {
  workers.get(store)?.wake()
}
/** Await the running pass (tests, shutdown). */
export async function settleNotificationDelivery(store: Store) {
  await workers.get(store)?.settled()
}

// -------------------------------------------------------------------- route

const empty = z.object({}).strict()

/**
 * HTTP adapter. `path` is the API path without `/api/`. Returns null outside
 * `notification-delivery`. Mutations use the fresh active profile.
 */
export async function routeNotificationDelivery(context: {
  store: Store
  current: Profile
  fresh: () => Profile
  method: string
  path: string
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
}): Promise<{ status: number; body: NotificationDeliveryStatus } | null> {
  const { store, current, fresh, method, path, parse } = context
  if (path !== 'notification-delivery' && !path.startsWith('notification-delivery/')) return null
  ensureNotificationDeliverySchema(store)
  const action = path.slice('notification-delivery'.length).replace(/^\//, '')
  if (!action && method === 'GET')
    return { status: 200, body: notificationDeliveryStatus(store, current) }
  if (method === 'POST') {
    const run = async (change: (profile: Profile) => void, wake = false) => {
      await parse(empty)
      const profile = fresh()
      change(profile)
      if (wake) wakeNotificationDelivery(store)
      return { status: 200, body: notificationDeliveryStatus(store, fresh()) }
    }
    if (action === 'opt-in') return run((p) => optInNotificationDelivery(store, p))
    if (action === 'opt-out') return run((p) => optOutNotificationDelivery(store, p))
    if (action === 'test') return run((p) => queueTestNotificationDelivery(store, p), true)
    if (action === 'held/send')
      return run((p) => reviewHeldNotificationDeliveries(store, p, 'send'), true)
    if (action === 'held/discard')
      return run((p) => reviewHeldNotificationDeliveries(store, p, 'discard'))
  }
  return fail(404, 'Unknown notification delivery endpoint.')
}
