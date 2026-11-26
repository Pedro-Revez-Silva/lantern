# Samsung recommendations and feedback

The Samsung TV app shows Lantern's existing per-profile suggestions and lets a
profile give the same recommendation feedback as the web client. It uses only
the existing API (`GET /api/feed`, `GET` and `POST
/api/recommendations/:titleId/feedback`). There are no new routes, schema,
permissions or recommendation rules, and no AI. The server still computes every
suggestion and reason, and still enforces profile ownership, title access and
age limits.

## Recommendations page

Choose **Recommendations** in the TV menu. The page loads the feed's
`recommended` list for the current profile and shows it as the usual title
cards, in the server's order, with the server's reason on its own line under
each card (for example _On your request list_, _Because you liked this title_,
_More drama for you_ or _Something to discover_). The server returns at most
10 suggestions. The page says Lantern shows up to 10 in its own order. It does
not page or say the list is complete.

- Loading says so. If the load fails, the page shows the server's message,
  **Retry** and **Back**, and no suggestions. A reply that is not a feed is
  treated as a failure too.
- When the list is empty, the page says there are no recommendations for that
  profile right now.
- **Reload recommendations** loads the list again.
- A card opens the normal title details. Back from details follows the
  existing Library behaviour.
- Browsing never writes anything. It does not play, request, save or record
  history.
- Age filtering happens on the server. A limited profile sees only titles
  classified within its limit; unclassified titles are left out.

The Library catalogue and its search are unchanged. Hidden or disliked titles
stay listed and searchable there.

## Recommendation feedback

Every film and series that the current profile can open has **Recommendation
feedback** on its details page, including titles with no files. The feedback
page first loads the profile's current signal. Until that load succeeds, it
offers no choices. A failed load shows the server's message with **Retry** and
**Back**. A reply with no recognisable `signal` gets the same treatment. Neither
case is ever shown as "no feedback".

When the signal has loaded, the page shows the current state and three choices,
with the web client's labels: **Like**, **Less like this** and **Hide from
recommendations**. The saved choice reads `· Selected` and has
`aria-pressed="true"`. Choosing the saved option again clears it, as on the
web. **Reset feedback** appears only while a signal is saved, and it also
clears the signal. The page explains that:

- feedback applies to this profile only;
- Like favours similar titles;
- Less like this stops suggesting the title and suggests similar titles less;
- Hide stops suggesting the title only;
- hiding does not remove the title from the Library or search, and does not
  stop playback;
- feedback never changes the list, favourites, watched state, resume points or
  requests;
- no title's place in the suggestions is guaranteed, including after a reset.

Focus starts on the saved choice, or on Like. After a save, focus stays on the
control you pressed. When Reset goes away after a clear, focus moves to the
remaining choice.

### Saving, busy and refusals

- Each press sends one explicit `{signal}`: `like`, `dislike`, `hide` or
  `null`. During the save, the pressed control reads `· Saving…`, and every
  choice, Reset, Retry and Reload are disabled. A repeated press sends
  nothing more.
- Nothing is shown as selected until the server answers. The page then shows
  the signal the server returned.
- A definite refusal (a 4xx reply, for example when the title is no longer
  available to the profile) keeps the last confirmed selection. The page shows
  the server's message and says the feedback was not changed. You can choose
  again or reload.

### Unknown outcome

A network failure, a 5xx reply or an unreadable success can follow a real save.
In those cases the page does not claim the feedback is unchanged, and it does
not guess the new state:

- The state line names the exact choice that may or may not have been saved,
  and shows the last confirmed signal.
- The affected choices read `aria-pressed="mixed"`. All choices and Reset are
  disabled, so nothing can be toggled from a guessed state.
- **Retry _choice_** (focused) sends the exact same signal again. Saving is
  idempotent on the server.
- **Reload feedback** reads the saved signal.
- Only a successful exact retry or a successful reload resolves the unknown
  outcome. A definite refusal of the retry, or a failed reload, leaves it
  unknown and says so.

### Pages and profiles

Every feed and feedback request carries the profile that started it. Results
apply only while the same page and profile are still on screen; this covers
loads, successes and failures. Pressing Back while a save is in progress can
still leave that save applied for the original profile, because the server has
the last word. A late reply never reopens a page, moves focus, or shows a
message on another page or for another profile. After a profile switch, the
server refuses a delayed request that still carries the old profile.

## Tests and limits

`tests/tizen-recommendations.test.ts` drives the packaged `TvApp` through the
production `handleRequest` against a synthetic SQLite store. Only the DOM, the
fetch transport and remote keys are simulated. The tests cover:

- feed order and reasons, and age and profile isolation;
- film and fileless-series feedback, select-again clearing, Reset and focus;
- dislike and hide removing a title from suggestions while it stays in the
  Library and search;
- the initial load failing, or returning an unreadable reply, without writing;
- the busy guard;
- refusals keeping the confirmed state;
- a response lost after a real save, with exact retry, a refused retry, failed
  and successful reloads, and an unreadable success;
- late loads, successes and failures discarded after Back or a profile switch;
- list, favourite, progress, history, request, file, collection and
  other-profile feedback rows staying unchanged.

Independent final-bundle browser checks passed feedback toggles/reset, server
reasons, fileless-series feedback, empty/reload, Library search availability and
profile/age isolation. All eight existing regressions passed independently,
and focused source review found no new reproducible issue. Media, viewing state
and peer feedback were preserved; the exact environment and tabs were removed.
Input was mixed browser/remote; error and timing paths were exercised only in
the handler-backed tests. Nothing was tried on physical Samsung hardware or
decoded/played in this acceptance pass.
