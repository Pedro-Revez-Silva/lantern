# Samsung recording media management

> **Status: post-freeze source, validated in a simulated TV only.** The
> Samsung tests (`tests/recording-retention-samsung.test.ts`, the lifecycle TV
> test and root's pending-store and receipt-identity tests) pass against the
> production handler and SQLite. They run in happy-dom with a simulated remote
> and a fake key manager. Guard-removal controls are caught, and an unsigned
> package builds. No AVPlay, browser, signed-install or physical-TV acceptance
> is claimed, and none of this is part of the frozen 1102/1129 aggregates or
> image.

The Samsung app can manage recording media for **unrestricted native server
administrators**: active manager profiles of an administrator account with no
age limit, outside the demo household. You reach it from Recordings ›
Recording conflicts and priorities (the Recording schedule page) › **Recording
media management**. Exact-recording hide and recovery stay on each
recording's details page, under **Recording media availability**.

Other profiles — demo, viewers, age-limited administrators and managers of
other households — never see these controls and never send management
requests. The server checks authority again on every request.

Code lives in:

- `clients/tizen/recording-retention.ts`: management page, retention policy,
  proposals and unconfirmed changes.
- `clients/tizen/recording-lifecycle.ts`: per-recording hide and recovery, and
  the hide/recovery on/off policy.
- `clients/tizen/recording-pending.ts`: persistent records of unconfirmed
  writes.

`clients/tizen/main.ts` adds only imports, the entry button, an unrestricted
gate and the host integration. Server contracts are unchanged:
[recording-lifecycle.md](recording-lifecycle.md) and
[recording-retention.md](recording-retention.md).

## What it offers

- **Hide/recovery policy.** A reviewed turn-on or turn-off of the existing
  policy, with draining shown while older players are still stopping and
  paused shown when the enabling administrator lost authority. Turning it off
  or pausing it does not end strict admission, which stays until the server
  restarts.
- **Recording retention policy.**
  - Starts with no basis, no mode and no owners chosen.
  - Basis: completion or age. Age only proposes and never offers automatic
    hiding.
  - Retention period: 7–3650 whole days.
  - Mode: propose, or hide automatically (completion basis only).
  - Owners: 1–32 exact owner profiles, chosen from server pages of 50 shown
    eight per remote screen.
  - The review shows the server's own lines, the concrete basis, days and
    mode, every owner, the settings revision it replaces and when it expires.
  - It needs the main acknowledgement, plus a separate "includes unwatched"
    acknowledgement for the age basis and a separate "hidden automatically"
    acknowledgement for automatic hiding.
  - Turning retention off is its own review.
  - A paused policy needs a new reviewed policy. Reading or refreshing it
    never resumes it.
- **Proposals.**
  - Paged lists, then paged items. Nothing is preselected; you choose up to 8
    exact recordings explicitly.
  - A reviewed hide uses the existing retention review and confirm.
  - Dismissal is reviewed on the TV before sending.
  - Every item has an "Open details" entry, which leads to that recording's
    existing reviewed recovery.
  - Ineligible items show the server's reasons. A superseded proposal can only
    be dismissed.

Every review shows its safe choice first, and that choice has focus: "Keep
current setting", "Keep current policy", "Keep media available", "Keep media
hidden" or "Keep proposal". Write controls are disabled while a request is in
flight, and a review that has already expired is refused on the TV without
sending.

Older servers answer `404 Unknown endpoint.`. The TV then shows a fixed
"does not offer" message and sends no other request instead.

## Unconfirmed changes

Each effectful request is recorded **before** it is sent: a policy confirm, a
hide or recovery confirm, a retention hide confirm or a dismissal. The record
lives in the TV key manager, under a separate alias from the credentials.

- **What is stored:** origin, account, profile, kind, the exact path and body,
  the review or proposal id, the recording ids and a timestamp. No
  credentials, titles or media facts are stored.
- **How writes stay safe:** two slots with a sequence number make each write
  crash-safe.
- **When nothing is sent:**
  - the key manager is missing;
  - the record cannot be read;
  - saving fails;
  - the TV's record store already holds 12 unconfirmed records **in total**,
    across every account and profile on this TV.

  Records are never evicted to make room. The management page's "limit is
  reached" hint counts only the current profile's records, but the refusal
  always uses the store-wide total.

A lost reply, an unreadable answer or a crossed answer stays **unknown**. A
crossed answer is one that does not match the exact review, proposal, action
or recording set. An unknown change stays listed after Back, Leave,
navigation, a profile switch and an app reload. It is shown only to the
profile that sent it. The TV never resends anything on its own.

**What can settle an unknown change:**

- an **identical explicit retry** ("Send this exact request again") that gets
  a validated answer;
- for retention policy and hide reviews, that exact review's own status
  (`GET policy-previews/<id>`, `GET reviews/<id>`), when it reports confirmed
  or expired;
- for dismissals, a read of every page of that proposal (at most four) in
  which every exact target is present and no longer pending.

**Stop tracking** (one of your own records, after an acknowledgement) only
makes this TV forget its reminder. It does not cancel, undo or settle the
server outcome, which stays unknown.

**Recovering unreadable records:** if the stored records cannot be read,
"discard unreadable records" (after an acknowledgement) first saves again
every record that is still readable, for every account and profile. Only the
unreadable portions are dropped, and whatever they described stays unknown. A
healthy store is never discarded.

**What never settles it:**

- a refused retry;
- a not-yet-applied status;
- a reload of the list, an unrelated operation, a missing item or an
  unreadable page.

A definite answer settles only its own captured record, even after you have
navigated away. It never repaints a newer page or another profile's page.

## Exact receipts and the exact-retry rule

Policy, hide and recovery receipts name their `reviewId` and `digest`, and
retention receipts name their `reviewId`. The TV accepts a receipt only when
those match the recorded request; a crossed, anonymous or older-format reply
stays unknown.

The hide/recovery router has no review-status read. Lifecycle policy, hide and
recovery unknowns are therefore settled only by the identical explicit retry,
and the TV says so. That is intentional for this increment. A review-status
endpoint was proposed but is not needed and is not implemented.
