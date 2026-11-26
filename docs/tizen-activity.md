# Samsung TV Activity

The Samsung (Tizen) client has an **Activity** menu entry with three tabs:
**Inbox**, **Viewing history** and **My reports**. They use the same bounded
Activity API as the web app (see [`activity-paging.md`](activity-paging.md)):

- `GET /api/activity/notifications`
- `GET /api/activity/history`
- `GET /api/activity/issues?all=false`
- `GET /api/activity/issues/:id`
- `POST /api/notifications/read`
- `POST /api/issues/:id`

The server decides ownership, age limits, administrator status, read state and
report status. The TV presents personal workflows; administrative report management
stays on the web. Every action is authorized again by the server.

Code: `clients/tizen/main.ts` (pages) and `clients/tizen/activity.ts`
(browser-safe labels, reply planning and the page accumulator).

## Navigation

**Activity** opens the inbox. Each tab is its own page, so switching tabs,
pressing Back, choosing another menu entry or switching profile discards that
tab's in-flight loads, marks, drafts and errors. Focus starts on the current
tab, which is marked with `aria-current="page"`. Each list is a `role="list"`
of rows, and every row has at least one focusable button, so the remote can
reach every row.

## Paging

Each tab first asks for 20 rows. **Load older …** follows only the server's
`nextCursor`. The TV never builds offsets or guesses a cursor. Rows are kept in
server order. A row the TV has already shown keeps its first position, so a row
that moved between requests is never listed twice. Rows newer than the first
page appear when the tab is opened again or when an explicit inbox read action
refreshes its loaded rows.

While a page loads, **Load older** is disabled, has `aria-busy="true"` and says
**Loading older …**. Further presses send nothing. After the page arrives:

- If older rows remain, focus stays on **Load older**.
- If none remain, focus moves to the first newly shown row, and a status line
  says **Showing all N … There is nothing older.**
- A viewer who moved to another control keeps it.

A failure keeps the loaded rows, shows the server's message and offers
**Retry loading older …** with focus on it.

A `409` means the profile, age limit or filter context changed since the
cursor was issued. If that tab is still shown, it restarts from the newest
page with the notice **This list changed for this profile. Showing the newest …
again.**

## Inbox

The tab label and a status line show the server's unread total for this
profile, for example **Inbox · 44 unread**. That total counts every
notification the profile can currently see, not only the loaded rows.

Each row shows the title, read state, date and message. It also has one action:

- **View report**: the notification names a report. This loads that exact
  report with `GET activity/issues/:id`, even when it is older than every
  loaded report. Back returns to the inbox.
- **View request**: a request or availability update. This opens this
  profile's request page.
- **Title details**: any other kind.

Every destination re-checks access on the server. Opening the inbox, loading
older rows or opening a notification never marks anything read.

Reading is explicit:

- **Mark read · _title_** sends `{ "ids": [id] }` for that row.
- **Mark all read** sends `{ "all": true }`. The page explains that this marks
  every notification the profile can currently see, including older ones that
  are not loaded and any that arrived after the page opened. Nothing can be
  marked unread again.

Only one mark runs at a time. While it runs, every mark button and **Load older**
are disabled and further presses send nothing. A read acknowledgement does not
say which rows changed: the server may skip rows that are no longer visible.
After an acknowledgement, the TV reloads the loaded prefix from the newest
page and uses those rows and the server's unread total together. Newly arrived
rows may appear and now-inaccessible rows disappear. An older-page response
captured before the read action is discarded, even if it arrives afterwards.

The refresh preserves the viewer's current control where possible. If that
control disappeared, focus returns to the same row's action, or to the first
remaining row. A rejected mark keeps the server's message and returns focus
to its button.

If the read was acknowledged but refreshing fails, the TV shows **Read state
unavailable** on the retained rows and **Inbox · Refresh needed**, disables
further marking and paging, and focuses **Refresh inbox**. It never estimates
the unread count or paints an acknowledged row as read without a fresh result.

## Viewing history

This tab lists this profile's own native viewing sessions, newest first.
There is no administrator or other-profile view. Each row shows:

- the title, with season, episode number and episode name for an episode
- the origin: **From playback** or **Changed by hand**
- the outcome:
  - for playback, **Last reported position m:ss** or **Playback completed**
  - for a manual change, **Marked watched** or **Marked unwatched**
- the date and time of the last update.

A position is the last point the player reported. It is not watch time, and
the TV never adds watch time, progress or watched state. Imported history
never appears here. Choosing a row opens that title's details, which re-checks
content access. If access was lost, the server's refusal is shown. Browsing
and opening rows write nothing. History import stays in web Settings, and
history export stays on the web Activity page.

## My reports

This tab sends `all=false` for every profile, administrators included. It
lists only reports this profile made. Each row shows the title, episode,
category, status and last update.

A report page shows:

- the title and episode
- the category, status, reporter and date
- the description
- the existing conversation, oldest first.

For the viewer's own report, a reply form follows:

- **Your reply**: a textarea, at most 4000 characters. Left and Right move the
  caret. Up and Down leave the field only from its first or last caret
  position. Typing only updates the send label. Nothing is sent until **Send**
  is chosen.
- **Status**: toggles that match the reporter's rule on the server. The viewer
  can keep the status, choose **Close report**, or choose **Reopen report** for
  a closed or resolved report. Setting a report in progress or resolved stays
  on the web for administrators.
- The send button says **Send reply**, **Close report**, **Reopen report** or
  **Send reply and close/reopen report**. It stays disabled until there is a
  reply or a status change.

While sending, the textarea, the toggles and the send button are disabled, and
a double press posts once. The body holds `message` and, only when the status
changes, `state`. On success, the page re-renders from the server's reply with
**Reply sent.**, **Report closed.** or **Report reopened.** On failure (for
example, the title is no longer allowed), the server's message is shown, the
draft is kept and focus returns to **Send**.

An administrator who opens another profile's report from an inbox
notification sees it read-only, with a note that household reports are
managed on the web. A non-administrator who opens a report ID they cannot
read gets the server's `404` message and a **Back** button.

[Create a report](tizen-reporting.md) from a film or series detail page, then
continue the conversation here. The all-profiles view, deleting reports and
downloader or provider actions remain outside these TV screens.

## Stale replies

Every load and mutation records the page generation and profile it started on.
Its result is applied only while both are still current. This covers both
resolved and rejected replies. A late page, unread total, mark result, reply,
notice or error therefore never reaches a newer page or another profile.

## Server rechecks

`POST notifications/read` and `POST issues/:id` re-read the active profile
with `checkedProfile()` after reading the request body, and before changing
anything. This is the same pattern that `POST requests/:id` uses. A profile
switch during a slow upload returns `409`. A disabled profile returns `403`.
A lowered age limit applies to the mark-all filter and to report visibility.
A removed manager role is enforced for report status changes.

## Tests

`tests/tizen-activity.test.ts` mounts the TV client over happy-dom and calls
the production `handleRequest` with SQLite. The data is synthetic: native
titles, profiles, notifications, reports and sessions. It covers:

- more than one page with equal timestamps, server cursors only, and no
  duplicate rows
- unread totals, busy states for mark one and mark all, and a single request
  per double press
- mark all reaching pages that are not loaded and a later arrival
- individual and mark-all acknowledgements that skip a newly age-hidden row,
  without falsely displaying it as read
- an older-page response captured before mark-all being discarded, followed by
  current read rows when older pages are requested again
- a failed post-acknowledgement refresh displaying unknown state and recovering
  through **Refresh inbox**
- report and request notifications that mark nothing when opened
- an older report opened by ID, with a reply, a close and a reopen, plus a
  refused reply that keeps its draft
- an administrator's own-only report list and read-only view of another
  profile's report
- a non-administrator's direct report ID returning `404`
- hidden-age notifications and reports for a 12+ profile
- read-only history paging, origin labels and lost title access
- stale, cross-profile and rejected replies, and a `409` restart
- profile, disabled, permission and age changes made while the production
  handler reads a delayed `ReadableStream` body for both server blocks.

These tests use production remote keys and focus movement with a simple
happy-dom geometry. They are not a physical TV or Tizen hardware test.

Independent production-browser checks also passed visible pairing, 47 inbox
rows, 50 history entries, 26 personal reports, older-report replies and
close/reopen, read-only access to another profile’s report for an administrator,
and age-restricted profile filtering. Session totals, private progress and the
source-media hash were preserved; the test tabs and exact environment were
removed. That bundle predates the read-reconciliation fixes and did not exercise
delayed races; the final API-backed regressions cover those separately. See
[verification](verification.md) for snapshot details and remaining acceptance.

## Limitations

- Both individual and mark-all reads apply the current title visibility on
  the server. A notification that became age-hidden remains unread even if a
  client still knows its ID; unknown-age titles likewise remain hidden for a
  limited profile. The mutation response keeps its ordinary acknowledgement.
- Back from a request page opened from the inbox goes to **My requests**, as
  it does elsewhere on the TV.
- Returning to a tab reloads it from the newest page. Older pages loaded before
  are not kept.
