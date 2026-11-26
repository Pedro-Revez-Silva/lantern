/**
 * Shared types for opt-in external notification delivery. See
 * docs/notification-delivery.md. Client DTOs never carry the destination URL,
 * shared secret, fingerprint, profile/account identifiers or response bodies.
 */

export const NOTIFICATION_WEBHOOK_VERSION = 1
export const NOTIFICATION_WEBHOOK_TEXT = 'A Lantern notification is available.'
export const NOTIFICATION_WEBHOOK_TEST_TEXT = 'This is a Lantern test alert.'
export const NOTIFICATION_WEBHOOK_HEADERS = {
  delivery: 'X-Lantern-Delivery',
  timestamp: 'X-Lantern-Timestamp',
  signature: 'X-Lantern-Signature',
} as const
/** `v1=` + hex HMAC-SHA256(secret, `${timestamp}.${deliveryId}.${rawBody}`). */
export const NOTIFICATION_WEBHOOK_SIGNATURE_PREFIX = 'v1='

export type NotificationWebhookKind = 'notification' | 'test'

/** The complete body sent to the operator's destination. */
export type NotificationWebhookPayload = {
  version: typeof NOTIFICATION_WEBHOOK_VERSION
  id: string
  kind: NotificationWebhookKind
  occurredAt: string
  text: string
  link?: string
}

export type NotificationDeliveryState =
  'queued' | 'sending' | 'retry' | 'delivered' | 'dead' | 'cancelled' | 'held'

export type NotificationDeliveryEntry = {
  /** The stable delivery ID sent as X-Lantern-Delivery. */
  id: string
  kind: NotificationWebhookKind
  state: NotificationDeliveryState
  attempts: number
  createdAt: number
  updatedAt: number
  /** Next attempt time for queued/retry deliveries. */
  nextAt: number | null
  /** A fixed, generic phrase; never a response body, URL or secret. */
  outcome: string
}

export type NotificationDeliveryStatus = {
  /** off: not enabled by the operator; unavailable: enabled but misconfigured. */
  server: 'off' | 'unavailable' | 'ready'
  /** Operator-chosen destination name, when delivery is ready. */
  label: string | null
  /** Whether alerts include a link back to Lantern's activity page. */
  includesAppLink: boolean
  /** Generic configuration problem, shown to server administrators only. */
  problem: string | null
  /** False for demo profiles. */
  eligible: boolean
  optedIn: boolean
  optedInAt: number | null
  /** Why alerts were turned off automatically, if they were. */
  message: string
  counts: { pending: number; held: number; delivered: number; failed: number; cancelled: number }
  history: NotificationDeliveryEntry[]
}
