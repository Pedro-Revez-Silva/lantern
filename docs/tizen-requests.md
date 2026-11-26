# Samsung TV personal requests

The Samsung (Tizen) client can request a title, choose which seasons a series
request covers, change that scope later and withdraw the request, all with the
remote. It uses the same production request API as the web app
(`GET /api/requests/:title/context`, `POST /api/requests/:title`,
`GET /api/requests/:title` and `DELETE /api/requests/:title`). The server stays
authoritative for permissions, the household allowance, approval and which
seasons exist. The TV adds no request policy of its own.

## Requesting a title

A title the profile has not requested shows **Request to watch**. If the profile
cannot request, the title page says so instead. The confirmation page first
loads the profile's request context. It then shows:

- who the request is for, the year and whether it is a film or a series
- the profile's current request, if there is one (for example a withdrawn or
  declined request), with its scope, status and availability
- the household allowance over the last 24 hours, and whether saving uses a
  request or the title is already counted
- when the next allowance becomes available, if none is left
- whether the household needs administrator approval, and how many other
  profiles want the title
- that saving only records the request. It does not start a download when
  acquisition is not connected, and nothing becomes playable until files are
  imported.

A **film** keeps the ordinary confirmation: **Confirm request** sends
`{ "seasons": null }`.

A **series** has a **Which seasons?** group:

- **All seasons, including future additions** sends `seasons: null`. This is
  the default for a new request.
- **Choose seasons** shows one toggle per season the title lists from its
  native metadata or imported episodes. Each toggle shows how many episodes are
  available. **Specials** (season 0) appear only when the title lists them.
  When switching from all seasons, every listed season starts included. A
  previous scope is kept exactly.

The toggles act at once and keep remote focus. A **Request scope** line always
shows the exact scope before anything is sent. A chosen set that covers every
listed season stays an explicit list, because it does not include future
seasons. If nothing is chosen, the TV says so and disables sending. It never
falls back to all seasons. The TV sends the chosen seasons, sorted, to the
existing endpoint.

The send button follows the web dialog's labels:

- **Confirm request** when the profile has no request for the title
- **Request again** for a withdrawn or declined request. The same scope may be
  requested again.
- **Update request** for an active request. It is disabled while the choice
  matches the current scope. The page explains that such an edit would change
  nothing.

While saving, the season toggles and the send button are disabled and further presses are
ignored, so a double press sends one request. If the server refuses (for
example because permissions, the allowance or the known seasons changed after
the page loaded), the TV shows the server's message and keeps the choice.

## Tracking and changing a request

The title page shows **Track request** for a requested title. For a series, it
also offers **Change requested seasons**. **My requests** lists each request
with its season scope and status. **Withdrawn requests** shows the request
history.

The request page shows:

- the status and description shared with the web app
- the **requested seasons** for a series
- the review state and any administrator note
- availability. A partial request shows how many of its requested episodes are
  playable.
- any acquisition message, other profiles' interest and the request events.

It offers **Change requested seasons** for an active series request. It offers
**Request again** for a withdrawn or declined request. Both open the editor
above, with the existing scope loaded. In a household that needs approval,
changing an approved request sends it back for approval, and the editor says so
before saving. A scope change updates the same request. It does not create a
second request or count again while the title is already counted in the last 24
hours. Availability is recalculated by the server; the TV never promises it.

## Withdrawing

**Withdraw request** opens a confirmation, and **Keep request** has the first
focus. The page explains that the action:

- withdraws only this profile's interest, with its scope
- deletes nothing: library files, viewing history and other profiles' requests
  are kept
- does not refund a request used in the last 24 hours, and the request can be
  made again later.

**Keep request** and Back both return to the request unchanged. **Withdraw
request** calls the existing personal withdrawal endpoint once. A repeat press
while it runs is ignored. The request then shows as withdrawn in the request
history. The TV has no downloader, media-deletion or manager approval actions.

## Stale replies

Each request page records the page generation and the active profile when it
loads or sends. The TV ignores successful and rejected context, list and tracking replies
that arrive after Back, after another page opened or after a profile switch.
A rejected old request cannot write an authorization error into the new
profile’s library; errors for the current page remain visible. Save and
withdrawal replies have the same navigation/profile guards.
Every request carries the profile that started it in `X-Lantern-Profile`.
The server rechecks the active profile, permissions and content access after
reading a save body, and the active profile after an asynchronous tracking
refresh. A change before the save commits is refused (`409` for a profile
switch, or the normal access error). A save already committed for the original
profile stays saved if its reply is delayed; the TV discards that late reply
after navigation or a profile switch.

## Verification

`tests/tizen-requests.test.ts` runs the packaged TV client in happy-dom
through the production `handleRequest` and SQLite. It uses synthetic native
titles, seasons, episodes and files, and several household profiles. The tests
move focus with the production remote handler and press OK on the focused
control. They cover:

- exact subsets with Specials, a series without Specials, the empty-choice
  refusal, a double-press send, and a film's ordinary request
- editing an existing subset without widening it, unchanged-edit no-ops,
  approval again, a server allowance refusal and a full allowance
- re-requesting a declined request with the same scope
- safe withdrawal that keeps files, progress and a sibling's interest, followed
  by a re-request of all seasons
- Back, a permission change and profile switches while context loads, a save is
  being sent or a save reply is delayed.

No metadata, IPTV, downloader, provider or AI service is contacted. A physical
Samsung TV has not been tested.
