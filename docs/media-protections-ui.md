# Permanent protection controls (web and Samsung)

Native server administrators can set and remove the permanent keeps described in
[media-protections.md](media-protections.md) from the web app and the Samsung TV
app. The controls use the existing keep API only. A keep is metadata: nothing in
these controls deletes, moves, scans, plays or downloads media, changes viewing
history or starts a cleanup. No cleanup, retention or orphan handling exists.

## Where the controls are

| Scope     | Web                                                                                                                                                  | Samsung                                                                                |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Title     | Title page → Permanent protection                                                                                                                    | Title details → Permanent protection → Title                                           |
| Episode   | Same section: choose a known native episode of the shown season                                                                                      | Same page: episodes in pages of eight (More / Earlier episodes) → choose one → Episode |
| File      | Under the chosen episode (or the film): each available file; Version labels → Permanent protection for every catalogued file, including offline ones | Under the chosen episode or film: each available file                                  |
| Recording | Recording page → Permanent protection                                                                                                                | Recording details → Permanent protection                                               |

Controls appear only for a native administrator profile (a manager profile of an
administrator account, never the demo household) and never for preview sample
titles. Other profiles see no control and send no keep request. The server
still checks authority, age limits and visibility on every request; a hidden
target is shown as unreadable, never as unprotected.

A file keep targets the physical catalogue file. A reviewed episode range is
shown as the **whole combined file**, and keeping it uses that file's id, never a
range or version key, so it covers every reviewed range in the file. Native
title and episode ids are the identity; guide numbering is never used.

## What is shown

Only a validated server answer for the requested scope is displayed. While
loading the control says it is checking; an unreadable or failed read says the
protection is unknown and offers to read it again. Neither is ever presented as
“not kept”.

Contradictory direct/inherited/effective flags are unreadable. When a write's
outcome is unknown, the pre-write cached status is discarded and is not listed
as current. Another control for the same scope must read it afresh; the original
control retains its exact retry until the administrator resolves it.

- **Kept directly**: the keep set on this scope, by you or by an administrator
  (no other profile is named), and that other keeps may also apply.
- **Protected by another keep**: no direct keep, but an inherited one applies.
  The other scope is not named or listed. A separate direct keep can still be
  added.
- **Not permanently kept**: explicitly not permission to delete anything.

Title, episode, combined-file and recording notes explain inheritance: a title
covers its media, an episode covers files that contain it, a file keep covers
the whole physical file and its recorded aliases, and a trimmed recording copy
inherits its source while keeping a copy never keeps its source.

## Keeping and removing

**Keep permanently** is positive and idempotent, never a toggle. Each new press
creates a new 32-hex request id and sends the shown revision and an optional
note (web). After success the button is replaced by **Review removing this
keep** and focus moves there.

Removing a keep removes only the direct flag. **Review removing this keep**
asks the server for a ten-minute review and shows its facts and explanation.
**Keep current protection** comes first and takes focus; removal needs an
explicit acknowledgement. On the web, X, Escape and the backdrop cancel an
unconfirmed review; on Samsung, Back does. A refused confirmation (expired,
changed revision or target, or a review dropped by a restore) closes the
review, shows the server's message, reloads the current protection and keeps
the note draft.

A repeated keep or confirmation reports the stored current state. When a later
keep or removal has replaced it, the control says so and shows the current
protection; an old removal is never reapplied.

## Busy, unknown outcomes and navigation

- A press while a request is in flight is ignored. The activated control keeps
  focus; the scope's other controls are disabled. On the web the episode
  chooser and the Version labels toggles are locked while a control has a
  request, a review or an unknown outcome; on Samsung the whole page is locked
  until the answer redraws it.
- Changing the title page's season preserves the chosen episode and its pending
  protection controls. A temporary title/version/file-list reread failure keeps
  cached controls mounted and displays the read failure. Definite access or
  not-found refusals still hide the unavailable content.
- A lost reply, a 5xx or an unreadable success is an **unknown outcome**. The
  exact keep body (same request id) or the exact review and digest is kept.
  Only **Send the same keep again** / **Confirm this removal again** or
  **Reload protection** are offered. The web review cannot be dismissed by X,
  Escape or the backdrop; on Samsung, Back shows a reminder instead of leaving,
  and an explicit **Leave (outcome stays unconfirmed)** button navigates away.
- A definite refusal of a retry does not make the earlier attempt known: the
  unknown state remains and a reload is suggested. A failed reload also keeps
  it. A successful reload resolves it and shows the current server state.
- Every request carries the profile captured when the control was shown.
  Answers that arrive after the page, profile or control changed are ignored.
  Leaving the page while a write is in flight may leave that write applied;
  the control never claims it was cancelled and never replays it.

## Evidence and limits

`tests/media-keep-web.test.tsx` (Bun, happy-dom) renders the real title and
recording pages and `tests/media-keep-tizen.test.ts` drives the packaged
`TvApp`; both use the production handler and SQLite. Only the transport is
instrumented (held, lost, 5xx, refused and unreadable replies). They cover every
scope, administrator/viewer/age-limited/demo/sample visibility, inherited and
independent keeps, a real converted combined file, trimmed-copy ancestry, exact
retry, refused retry and failed reload, review cancel/expiry/stale revision and
restore-dropped reviews, superseded replay, busy presses, focus and late answers
after Back or unmount, and assert that only keep metadata changes. Media files
in the fixtures are placeholders; nothing is decoded. This is not browser,
physical TV or production-image acceptance.

Independent review found and root fixed lost recovery across season/refetch,
stale status after an unknown write, contradictory answer flags and sample-title
toggles. Fifteen web and seven Samsung checks pass; the added regressions use
the production 15-second query-cache setting and actual lost handler replies.
