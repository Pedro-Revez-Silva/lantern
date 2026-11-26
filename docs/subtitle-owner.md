# Reviewed subtitle owner requests (exact-file generate, repair, report)

A native server administrator can ask the existing Subtitler owner to
**generate** a missing subtitle, **repair** one the owner published, or
**report a problem** with it, for one exact file and language at a time. Lantern
is the reviewing producer; Subtitler stays the owner. This uses Subtitler's
separately enabled `subtitler requests` interface (`scoped-requests-v1`,
documented in Subtitler's `docs/scoped-requests.md`). It never uses the legacy
`generate` (a one-file inventory scan) or `report` commands.

Off by default twice: the operator must configure the owner, and an
administrator must turn requests on for the owner revision the owner currently
advertises. A changed owner revision pauses use until it is reviewed again.

Code: `src/server/subtitle-owner.ts` (configuration, schema, policy, review,
confirmation, background run, cancel, reconcile, restore SQL),
`src/server/subtitle-owner-process.ts` (process adapter and lifetime lock),
`src/server/subtitle-owner-http.ts` (routes), `src/lib/subtitle-owner.ts`
(browser-safe DTOs and wording), `src/components/subtitle-owner.tsx` (title
page panel). It reuses the read-only evidence helpers exported from
`src/server/subtitle-evidence.ts` (authorization, caption read, path mapping),
whose behavior is unchanged.

## Configuration

| Variable                          | Meaning                                                                                     |
| --------------------------------- | ------------------------------------------------------------------------------------------- |
| `LANTERN_SUBTITLE_OWNER_COMMAND`  | Absolute path of the `subtitler` executable. Unset: feature off.                            |
| `LANTERN_SUBTITLE_OWNER_CONFIG`   | Absolute path of the owner's configuration (with `management.requests.enabled: true`).      |
| `LANTERN_SUBTITLE_OWNER_STATE`    | Absolute Lantern-owned directory for per-request lifetime locks; never inside a media root. |
| `LANTERN_SUBTITLE_OWNER_PATH_MAP` | Optional exact owner/local prefixes, same syntax and validation as the evidence path map.   |
| `LANTERN_SUBTITLE_OWNER_ENV`      | Optional comma-separated **names** of operator variables the owner configuration expands.   |

The owner process receives only `PATH`, `LANG`, `LC_ALL` and the named
variables; never Lantern's own credentials. The `flock` utility is required.
Clients never send a path, executable, flag, credential, owner identifier or
trusted purpose; they send native title/episode/file/caption ids.

The standard Lantern image supplies `flock`, but does not bundle Subtitler or
its Python environment. The configured executable, configuration, inventory
and dependencies must exist in the runtime that invokes the owner. Its mapped
media/caption paths and exact destination directory must have the permissions
needed for the selected action; a read-only mount cannot publish a sidecar.
The default Compose file provides only `/data`, with a read-only container
root, and enables none of these owner settings or media mounts.

An explicit [optional container recipe](subtitle-owner-container.md) adds the
local owner runtime and the required bind mounts while preserving the standard
image and Compose defaults. Its verification scope is recorded separately.

This is a local inherited-descriptor interface: fd 3 and its original file
description must reach the owner and all descendants. Calling a remote service
through an SSH or container-exec wrapper is not a supported replacement. Local
CLI validation does not establish acceptance of a configured container owner;
that deployment still needs its own exact-path, identity, publication and
lifetime checks.

## Flow and routes

All routes require a native administrator (never the demo household), the
`X-Lantern-Profile` check, strict bodies and rate limits (120 reads, 20 writes
per minute per device). Every answer is `private, no-store` and contains no
path, hash, owner revision, command or diagnostic.

| Method | Path                                                | Body                                                                                            |
| ------ | --------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| GET    | `manage/subtitle-owner`                             | — (status, policy, owner languages/methods/paid cap)                                            |
| POST   | `manage/subtitle-owner/policy`                      | `{ state: 'on' \| 'off', expectedRevision }`                                                    |
| GET    | `manage/subtitle-owner/files?title=&episode=&file=` | — (languages, current captions, `blocked` reason)                                               |
| POST   | `manage/subtitle-owner/reviews`                     | `{ requestId, titleId, episodeId, fileId, action, language, captionId, reason, methods, paid }` |
| GET    | `manage/subtitle-owner/requests?file=&cursor=`      | — (paged, 10 per page, this household)                                                          |
| GET    | `manage/subtitle-owner/requests/:id`                | — (this exact request)                                                                          |
| POST   | `manage/subtitle-owner/requests/:id/confirm`        | `{ digest, acknowledge: true, paidAcknowledge }`                                                |
| POST   | `manage/subtitle-owner/requests/:id/cancel`         | `{ digest }`                                                                                    |
| POST   | `manage/subtitle-owner/requests/:id/reconcile`      | `{ digest }`                                                                                    |

1. **Review.** Lantern authorizes the exact title/episode/file like playback
   (age access, presence, authorised roots), refuses reviewed range and
   multipart layouts (their immutable clipped caption maps need a separate
   attachment review that is not implemented), maps the media and caption to
   owner paths through exactly one validated prefix, stats the media and reads
   the caption (bounded, identity-checked). It records the request in state
   `previewing` atomically with a durable `conversion` source claim on the file
   id and physical device/inode, takes the request's lifetime lock, and asks
   the owner to `preview` with that lock as fd 3. After the owner answers it
   rechecks the profile (`checkedProfile`), the binding and the caption bytes,
   then validates the owner's review: the target maps back to exactly the
   reviewed caption (or, for generation, to an absent file that is no Lantern
   caption), every dependent caption is listed (`unchanged`), methods and paid
   terms echo exactly. The client sees the affected captions by Lantern id.
   The same `requestId` with the same body replays; a different body refuses.
   At most 3 pending reviews per profile and 50 per server; reviews expire
   after 10 minutes or the owner's own expiry, whichever is first. A refusal is
   definite and keeps the client's draft.
2. **Confirm.** Only the reviewing profile can confirm. Fresh actor, expiry,
   digest, owner revision and binding are checked again (including after the
   caption read and inside the claim acquisition's write lock). State
   `running`, the confirmation time and the claim reference are committed
   **before** anything is sent. A repeated confirmation answers the recorded
   state; a request is sent to the owner at most once.
3. **Run.** The owner process inherits the lifetime lock as fd 3. For each
   owner permit (`read`, `publish`, `paid`) Lantern synchronously rechecks that
   the server is running, the claim is live, the request is still `running`
   and not cancelled, the reviewing profile still exists and is a native
   administrator, and the file/caption binding is unchanged; otherwise it
   closes the owner's stdin and the owner stops before that step. Cancellation
   and server stop do the same. The owner's final line is validated strictly;
   a lost or malformed answer is `unknown` (never success, never absence).
4. **Release.** After the owner process closes, Lantern closes its lock
   descriptor and takes the lock again non-blocking. Only that proves no owner
   helper still holds it; then the claim is released. Otherwise the claim
   stays (`held`) and the request offers **Check owner outcome**.
5. **Reconcile.** After a restart, a lost answer or a surviving helper: the
   lifetime lock must be free, then the owner's `status` for this exact
   request is adopted (`completed`, `failed`, `refused`, `cancelled`,
   `interrupted` or `unknown`), and exactly the recorded claim is deleted.
   There is no generic expired-claim deletion and no retry.

Paid work requires a paid method, an explicit ceiling within the owner's
advertised per-request maximum, and a separate paid acknowledgement at
confirmation; the owner additionally applies its daily budget and its own
per-request ceiling. Reports never read audio or spend.

## What changes and what never does

- The owner may publish its canonical sidecar
  (`<stem>.subtitler.<lang>[.<base>].srt`) for the reviewed language only, may
  archive the previous bytes of the reviewed caption (repair and report), and
  records its own request rows. Other languages, including translations derived
  from the reviewed caption, are listed and unchanged.
- Lantern writes only its own `subtitle_owner_*` rows and the claim. It never
  writes owner tables, caption rows, playback, history, progress or catalogue
  bindings. A published caption becomes playable only after the ordinary
  library scan picks it up (the scanner already recognises the owner's exact
  names), with the existing caption ids, exact-language matching, evidence
  badges and native players unchanged.
- Evidence meanings stay `sampled`, `timing_only`, `translated_unverified` and
  `unverified`; regional variants carry the note that regional spelling and
  vocabulary were not checked. Nothing is labelled fully verified.

## Web

The title page shows **Subtitle owner** to native administrators when the
owner is configured: status, the reviewed on/off control, the exact version,
language and current caption, methods and the paid ceiling, then a review with
every affected caption, **Keep things as they are** first and focused, and the
acknowledgements. A confirmation is recorded in a profile-scoped registry
before it is sent; polling, unmount, navigation and profile switches cannot
lose it. A list reload never settles it; only the confirmation reply or this
exact request's status does. A refused retry of an unknown confirmation stays
unknown. Late answers reach only the profile that sent them.

## Storage and restore

Tables `subtitle_owner_policy`, `subtitle_owner_policy_events`,
`subtitle_owner_requests` and `subtitle_owner_events` (immutable) are created
lazily. Restore (`operations.ts` island, `SUBTITLE_OWNER_RESTORE_SQL`) turns
requests off, deletes previewing/reviewed rows and marks running requests
`unknown` (`restored_outcome_unknown`); receipts and audit stay; nothing is
replayed. Claims are cleared by the existing restore contract.

## Tests and limits

- `tests/subtitle-owner.test.ts` — the mounted handler, SQLite and a loopback
  fake owner (`tests/helpers/fake-subtitle-owner.mjs`): off by default,
  policy and owner-revision review, old-interface refusal, exact mapped
  bindings, single run and replay, stale caption/profile/expiry refusals,
  permit withdrawal on a binding change, cancellation, a helper surviving a
  crashed owner, server stop and restart reconciliation, paid
  ceiling/acknowledgement, layout refusal, strict result parsing, restore.
- `tests/subtitle-owner-scan.test.ts` — publication reaches playback only
  through the ordinary scan; file id, bytes and progress unchanged.
- `tests/subtitle-owner-web.test.tsx` (Bun) — review layout and focus, a lost
  confirmation across unmount and profile switch, exact settle, paging.
- `tests/subtitle-owner-e2e.test.ts` — opt-in, with a built `subtitler` binary
  and the owner's Python dependencies: real capabilities, preview refusal,
  reviewed report (only the reviewed caption withdrawn, dependent translation,
  queue, settings and paid ledger unchanged) and the following scan. It skips
  without its environment; a skip proves nothing.
- The real Subtitler CLI and engine are tested in the Subtitler repository
  (`manager/test_scoped.py`, `cmd/subtitler/requests_test.go`). A real owner,
  provider, model, paid API and physical devices are separate acceptance.
- Samsung and Android players consume the resulting sidecar through the
  unchanged title/caption contracts; no player code changed.

## Independent-review repairs (2026-11-10)

- **Policy revocation.** Each request records the policy revision (and owner
  revision) it was reviewed under. Confirmation rechecks it after its waits and
  inside the claim's write transaction; every owner permit (read, publish,
  paid) rechecks it; turning requests off, or on again at a new revision,
  withdraws running requests immediately (their owners see EOF before the next
  step). Recorded receipts stay readable while requests are off; nothing is
  replayed.
- **Exact owner answers.** A run or status answer settles a request only when
  it names exactly that request's owner id and private owner digest (never the
  public review digest). A crossed, stale, partial or malformed answer is
  `unknown` (`owner_identity_mismatch`); claims still follow actual closure.
- **Owner placement.** Subtitler now installs and withdraws captions by held
  identity (see its `docs/scoped-requests.md`); new outcomes
  `publication_reverted` and `atomic_publication_unsupported` mean nothing was
  published.
- **Reload-safe confirmations.** The web panel writes a minimal versioned
  record (profile, request id, review digest, paid acknowledgement) to this
  tab's `sessionStorage` before sending a confirmation. A freshly loaded page
  restores it as `unknown`; only this exact request's status or an identical
  explicit retry settles it, never a list. Unresolved entries are never
  evicted: at 32 per profile new confirmations are refused. If the browser
  cannot save the record, the panel says a reload would forget it.
- Tests: `tests/subtitle-owner-authority.test.ts` (policy matrix, competing
  writer at confirmation, run/status identity), `tests/subtitle-owner-reload-web.test.tsx`
  (cold reload, storage failure, no eviction) and a positive generation +
  repair journey through the real CLI/owner and the native scanner in
  `tests/subtitle-owner-e2e.test.ts`.

## Second-review repairs (2026-11-10)

- **Historical status needs exact identity.** Reconciliation adopts an owner
  status only when it names exactly the stored private owner request id and
  owner digest. A fresh status invocation that refuses — anonymously before
  reading its request (for example a disabled owner) or naming the request —
  proves at most that the new invocation did not start; the earlier request
  stays `unknown` (`owner_status_unavailable`). The claim is still released
  only after the lifetime lock proves quiescence. A run's own anonymous
  pre-parse refusal still means that run never started.
- **Owner withdrawal and in-place edits** are repaired in Subtitler (see its
  `docs/scoped-requests.md`).
- **Public review digest in the web panel** (root): exact status, explicit
  retry, cancel and reconcile answers must carry the reviewed public digest.
