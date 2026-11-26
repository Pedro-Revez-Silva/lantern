# External notification delivery (webhook)

The signed webhook remains the default transport. Operators can instead choose
[ntfy publishing](notification-ntfy.md) with its own explicit switch and runtime
bearer token. Both use this same profile consent, durable outbox and restore
safeguards. The webhook payload/signature below is unchanged.

Lantern can send a generic, signed alert to one operator-configured webhook when a
native inbox notification appears for a profile that opted in. It is a nudge only:
the native inbox stays the source of truth and is never marked read, and requests and
viewing history are never changed.

Everything defaults **off**. Delivery runs only when the server operator configures
a valid destination **and** explicitly enables it **and** an individual native
profile opts in from Settings.

## What is sent

The destination is shared by the whole server, so the payload carries no profile,
household, account, title, issue text, path, provider data or credentials:

```json
{
  "version": 1,
  "id": "3f0c…",
  "kind": "notification",
  "occurredAt": "2026-11-07T20:15:00.000Z",
  "text": "A Lantern notification is available.",
  "link": "https://lantern.example/activity"
}
```

- `id`: stable delivery ID (32 hex characters). It is identical on every retry of
  the same delivery, including retries after a timeout or a server restart.
- `kind`: `notification` or `test` (a profile's “Send test” action; its `text` is
  `This is a Lantern test alert.`).
- `occurredAt`: when Lantern queued the delivery.
- `link`: present only when the operator configured a public app address. It is
  always `<public address>/activity`, with no profile or title identifiers.

### Headers and signature

| Header                | Value                                                |
| --------------------- | ---------------------------------------------------- |
| `Content-Type`        | `application/json`                                   |
| `User-Agent`          | `Lantern-Webhook/1`                                  |
| `X-Lantern-Delivery`  | the delivery `id`                                    |
| `X-Lantern-Timestamp` | Unix seconds at the time of this attempt             |
| `X-Lantern-Signature` | `v1=` + hex HMAC-SHA256(secret, `timestamp.id.body`) |

`body` is the exact request body bytes. The timestamp and signature change on every
attempt; the body and `id` do not. Lantern sends no cookies, `Authorization` or
other ambient credentials, and never follows redirects. Recipients should:

1. Recompute the HMAC over `` `${timestamp}.${id}.${rawBody}` `` with the shared
   secret and compare in constant time.
2. Reject timestamps outside a small window (for example ±5 minutes).
3. **Deduplicate by `X-Lantern-Delivery`.** Delivery is _at-least-once_: a timeout,
   lost response or restart can resend the same delivery. Lantern does not offer
   exactly-once delivery.

`verifyNotificationWebhook()` in `src/server/notification-delivery.ts` implements
the check for tests and reference recipients.

## Operator configuration

All values are runtime-only. The URL and secret are never persisted, returned to
clients, logged, written to audit/history or included in error messages. The
database stores only a keyed fingerprint (HMAC of the URL under the secret) so
pending deliveries can be held when the destination or key changes.

| Environment variable                      | Meaning                                                                                 |
| ----------------------------------------- | --------------------------------------------------------------------------------------- |
| `LANTERN_NOTIFICATION_WEBHOOK_ENABLED`    | Must be exactly `true` to turn delivery on.                                             |
| `LANTERN_NOTIFICATION_WEBHOOK_URL`        | HTTPS endpoint. No embedded username/password, no fragment.                             |
| `LANTERN_NOTIFICATION_WEBHOOK_SECRET`     | Shared HMAC secret, 32–1024 characters.                                                 |
| `LANTERN_NOTIFICATION_WEBHOOK_LABEL`      | Optional name shown to profiles (letters, numbers, spaces, `.,'()&_-`, ≤60). Not a URL. |
| `LANTERN_NOTIFICATION_WEBHOOK_PUBLIC_URL` | Optional public Lantern address for `link`. HTTPS, no credentials, query or fragment.   |

Plain `http://` is refused. Loopback HTTP is accepted only with the code-level
`allowLoopbackHttp` option, which is for local test fixtures and is never read from
the environment. An invalid configuration keeps delivery off; administrators see a
generic description of the problem in Settings (never the URL or secret).

Restart Lantern after changing the configuration.

## Behaviour

- **No historical burst.** Opting in first materializes the profile's native inbox,
  then records a baseline: a notification cursor and the current request-event
  watermark. Older notifications, and approval/decline events that existed before
  opt-in but appear later (the inbox materializes at most 200 per pass), are never
  sent. Availability that becomes ready after opt-in is sent once per native
  request scope/payload cycle, exactly as the native inbox de-duplicates it.
  Turning delivery off on the server and on again later re-baselines opted-in
  profiles at start-up, so time spent switched off does not produce a burst.
- **No browser polling needed.** The worker materializes opted-in profiles' native
  inbox events itself on every pass (default every 30 s).
- **Durable outbox.** Each notification gets one delivery row with a stable ID
  (`UNIQUE(profile, source)`, so enqueue is idempotent). Sends are leased; an
  expired lease (crash or restart mid-send) is resent with the same ID.
- **Retry.** Timeouts, connection failures, HTTP 408/425/429 and 5xx retry with
  exponential backoff (30 s doubling, capped at 1 h, honouring `Retry-After` up to
  the cap) for up to 8 attempts, then move to a dead-letter state. Redirects and
  other 4xx responses are dead-lettered immediately.
- **Re-checked before every send.** Immediately before each attempt Lantern re-checks
  the profile's opt-in, that the profile and household are enabled, that the
  notification's title is still within the profile's content limit, that it has not
  already been read in Lantern, and that the destination fingerprint is unchanged.
  Ineligible deliveries are cancelled (kept in history, not deleted).
- **Destination or key change.** Pending deliveries queued for a different
  fingerprint are _held_. The profile can send them to the current destination or
  discard them. New notifications go to the current destination.
- **Opt-out / disable.** Turning alerts off cancels every unsent delivery for the
  profile. A disabled profile or household is opted out automatically and must opt
  in again. An attempt already in flight finishes; if it fails it is cancelled
  rather than retried.
- **Bounds.** Per pass: 50 profiles, 100 scanned notifications per profile, 10
  sends. Backlog: at most 25 unsent deliveries per profile and 500 overall; beyond
  that, enqueueing pauses (the cursor waits) rather than dropping or growing without
  bound. Test alerts: one unsent at a time and 5 per profile per hour. Rows are
  retained; there is no automatic deletion or retention policy.
- **Restore.** Restored databases cancel every unsent delivery and opt every
  profile out (“Restored from backup; turn alerts on again”). A restored instance
  never resumes old outgoing jobs.

## API (current profile only)

All routes use the active, fresh profile; mutations require an empty strict JSON
body `{}` plus the usual `X-Lantern-Request` / same-origin checks.

| Method | Path                                      | Effect                                               |
| ------ | ----------------------------------------- | ---------------------------------------------------- |
| GET    | `/api/notification-delivery`              | Status and the profile's last 20 deliveries          |
| POST   | `/api/notification-delivery/opt-in`       | Baseline and opt in (409 when the server is off)     |
| POST   | `/api/notification-delivery/opt-out`      | Opt out and cancel unsent deliveries                 |
| POST   | `/api/notification-delivery/test`         | Queue one test alert (opted-in profiles only)        |
| POST   | `/api/notification-delivery/held/send`    | Re-queue held deliveries for the current destination |
| POST   | `/api/notification-delivery/held/discard` | Cancel held deliveries                               |

Each returns `NotificationDeliveryStatus` (`src/lib/notification-delivery.ts`). The
DTO never contains the URL, secret, fingerprint, profile/account IDs or response
bodies; outcomes are fixed generic phrases with at most an HTTP status code. Demo
profiles are not eligible.

## Integration (wired)

Owned by this feature: `src/server/notification-delivery.ts`,
`src/lib/notification-delivery.ts`, `src/components/notification-delivery.tsx`,
`tests/notification-delivery*.test.ts*` and this document.
`src/server/activity.ts` exports `materializeInbox(store, profile)`; `inbox()` calls
it unchanged.

The application wiring is in place:

| Where                                        | What                                                                                                                                                                                                                          |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/server/store.ts`                        | `StoreOptions.notificationWebhook?: NotificationWebhookOptions` (type-only import, no runtime cycle).                                                                                                                         |
| `src/server/http.ts` `getStore()`            | `notificationWebhook: notificationWebhookOptionsFromEnv(process.env)`; the env reader never sets `allowLoopbackHttp`.                                                                                                         |
| `src/server/http.ts` `handleApiRequest()`    | `routeNotificationDelivery({ store, current, fresh: checkedProfile, method, path, parse })` after `checkedProfile`; mutations limited to 20/min per device.                                                                   |
| `src/server/jobs.ts`                         | `startBackgroundJobs()` calls `startNotificationDelivery(store)` (idempotent, cheap on repeat calls, `unref`'d interval, store disposer; starts nothing and cancels unsent deliveries unless the operator options are valid). |
| `src/components/pages.tsx`                   | Native (non-demo) Settings mounts `<NotificationDeliverySection />`, using existing Settings classes only.                                                                                                                    |
| `src/server/operations.ts` `restoreBackup()` | Runs the restore-disable statements inline inside the restore transaction.                                                                                                                                                    |

### Why restore is inlined

The runtime Docker image ships `operations.ts` as a standalone CLI without the rest
of the server sources, so it cannot import this module. `restoreBackup()` therefore
repeats, as plain SQL guarded by table existence, exactly what
`disableRestoredNotificationDelivery(db)` does:

1. cancel every `queued`, `retry`, `sending` or `held` delivery
   (`Restored from backup; not resent.`), clearing leases;
2. opt every enabled profile out and bump its revision
   (`Restored from backup; turn alerts on again to resume.`);
3. delete the `notification_delivery_runtime` settings key, so the next start
   re-baselines.

Delivered, dead-lettered and cancelled rows are kept unchanged.
`disableRestoredNotificationDelivery` stays exported as the reference
implementation (covered in `tests/notification-delivery.test.ts`); **change both
together**. `tests/operations.test.ts` covers the real backup/restore path.

`wakeNotificationDelivery(store)` is exported for lower latency after native events
(request review, import, issue replies); it is not wired, so new events are picked
up by the 30 s pass. It is a no-op when delivery is off.

`tests/notification-delivery-http.test.ts` and
`tests/notification-delivery-web.test.tsx` drive the production `handleRequest`
route with no shim.

## Limits

- One server-wide destination. The payload is intentionally generic, so a recipient
  cannot tell which profile an alert is for.
- At-least-once only; recipients must deduplicate by delivery ID.
- Sends are sequential within a pass; a slow destination delays later alerts.
- There is no operator UI for the destination; it is environment-only by design.

The shared inbox materializer applies the profile content filter before its 200-event limit. Restricted or unclassified backlogs cannot starve later visible events; skipped source events remain available if the profile’s limits later allow them. Native and delivery tests cover this boundary.
