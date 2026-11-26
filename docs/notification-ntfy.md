# External alerts through ntfy

An operator can explicitly choose ntfy as the one server-wide alert destination.
Each native profile still opts in separately in **Settings → External alerts**.
The existing durable queue, visibility checks, retries, opt-out, held-delivery
review and restore safeguards apply. Nothing is enabled by default, and earlier
inbox messages are not sent when a profile opts in.

## Configuration

Set these runtime values and restart Lantern:

| Variable                               | Meaning                                                                                                                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LANTERN_NOTIFICATION_TRANSPORT`       | Exactly `ntfy`; omitted or `webhook` retains the original signed webhook. An unknown selector refuses delivery.                                                                       |
| `LANTERN_NOTIFICATION_NTFY_ENABLED`    | Exactly `true` to enable this transport.                                                                                                                                              |
| `LANTERN_NOTIFICATION_NTFY_URL`        | HTTPS topic URL, such as `https://ntfy.example/household-alerts`. One path segment only, with no credentials, query or fragment. Use the explicit base/topic alternative for a proxy. |
| `LANTERN_NOTIFICATION_NTFY_BASE_URL`   | Alternative explicit HTTPS service base, including a proxy prefix if needed. Use together with TOPIC and leave NTFY_URL unset.                                                        |
| `LANTERN_NOTIFICATION_NTFY_TOPIC`      | Topic name for the explicit base-address form.                                                                                                                                        |
| `LANTERN_NOTIFICATION_NTFY_TOKEN`      | Bearer access token, 16–1024 ASCII token characters. Kept only in runtime memory.                                                                                                     |
| `LANTERN_NOTIFICATION_NTFY_LABEL`      | Optional safe destination name shown in Settings. Defaults to `Household alerts`.                                                                                                     |
| `LANTERN_NOTIFICATION_NTFY_PUBLIC_URL` | Optional HTTPS Lantern address. Alerts can link to its Activity page without item or profile identifiers.                                                                             |

For a reverse proxy, configure `BASE_URL=https://alerts.example/ntfy/` and
`TOPIC=household-alerts`, leaving `NTFY_URL` unset. Lantern never infers a proxy
from a multi-segment topic URL: ntfy interprets `/topic/sequence` as a different
publishing route. A conflicting or incomplete configuration is refused before
any send.

The topic name is 1–64 letters, digits, underscores or dashes. Plain HTTP is
available only to code-level loopback test fixtures and cannot be enabled from
the environment. The ntfy selection does not read or enable the webhook settings.
The original webhook endpoint, HMAC and cache fingerprint remain compatible.

Topic permissions and subscriber access are managed by the ntfy operator. A
publishing token does not establish that a topic has private subscriptions.
Lantern exposes no destination URL, topic, token or response diagnostics through
its Settings API, database audit or history. The database keeps only a keyed
destination fingerprint. Changing transport, topic or token holds pending work
until each profile chooses to send or discard it.

## Publishing and outcomes

Lantern posts a fixed plain-text nudge to the topic with an Authorization bearer
header. Its text is `A Lantern notification is available.` or, for the explicit
test action, `This is a Lantern test alert.` The optional click target opens
Activity. No names, titles, episode facts, report content, paths, provider data,
credentials or viewing positions are sent.

The stable delivery ID is sent in `X-Lantern-Delivery` and as
`X-Sequence-ID: lantern-<id>`. Modern ntfy clients can update the same message on a
retry. Delivery remains **at-least-once**: older servers/clients may duplicate
alerts, and a lost acknowledgement never proves that nothing was published.
The [official publishing API](https://docs.ntfy.sh/publish/) documents topic
POSTs, bearer authentication, click targets and message sequences.

A successful HTTP response must also contain a bounded JSON acknowledgement
identifying the expected topic, generic text and optional link. A login page,
malformed JSON, mismatched message or response over 16 KiB is an unknown outcome
and retries the same delivery ID. A valid publication acknowledgement naming a
different topic is a permanent configuration failure and is never retried; its
remote topic is not stored or shown. Response reading shares the existing attempt
timeout and store-shutdown cancellation. Response contents are discarded.

Redirects are refused without forwarding the token. HTTP 408/425/429 and 5xx
retry with the existing bounded backoff; other 4xx failures stop that delivery.
The queue does not mark the native notification read or change request/viewing
state. A read or newly hidden notification is suppressed before sending.
Restores still disable every profile and cancel queued work before a new opt-in.

## Verification and limits

Eleven focused checks exercise production HTTP routes and real SQLite with a
loopback model of the publishing API: explicit consent and no historical burst,
generic payload and runtime-only token, unknown acknowledgements, bounded body
and timeout, stable retry IDs, redirect refusal, error sanitization, transport
and token changes, age/read/profile filtering, restart persistence and restore
disablement. The post-review cases cover ambiguous topic/sequence path refusal, explicit proxy publishing and preventing repeated publications after a wrong-topic acknowledgement. The protected catalogue, files, requests, progress and viewing
history stay unchanged.

The existing webhook/API and External alerts UI checks also apply; their dated
results are in [verification](verification.md).

Actual ntfy **2.37.2 and 2.28.0** daemons also pass six protocol scenarios each:
authenticated native/test delivery, a lost acknowledgement after publication
with the same retry and sequence IDs, explicit reverse-proxy routing, ambiguous
URL refusal before any send, one-attempt permanent refusal for a valid
wrong-topic acknowledgement, and bad-token rejection. Authenticated cache
subscriptions contain only the fixed nudge text and Activity link; anonymous
subscriptions are refused. Both servers retain separate retry publications,
which supports the at-least-once contract rather than server deduplication.
Profile opt-out and restore cancellation send nothing, and catalogue/request/
viewing state stays unchanged.

These checks use the current source handler under Node 24.22.2, real loopback
HTTPS with a fixture CA, and actual unprivileged read-only daemon containers
without host ports or external network access. Both exact daemon/client
containers and all private scratch, certificates and fixture state are removed.
This proves those protocol versions in isolation; a rebuilt production bundle,
remote operator deployment, mobile delivery and mobile sequence presentation
remain separate acceptance. Notification transports are one part of the
remaining [implementation goals](implementation-goals.md).
