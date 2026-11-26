# Samsung TV recording rules

The Samsung (Tizen) client can create and manage recurring recording rules with
the remote. It uses the same production `dvr-rules` API as the web app, and the
server enforces every permission. The TV only hides controls the server would
refuse. For rule semantics, see [`dvr-rules.md`](dvr-rules.md). For priorities
and the tuner forecast, see [`dvr-planning.md`](dvr-planning.md).

## Creating a rule from the guide

On a channel's page, every recordable guide programme has **Record _title_**.
The first programme with each exact title also gets **Record every _title_**.
There is one per title, which keeps remote navigation short. The action appears
only when all of these hold:

- the profile can record
- recording storage is configured
- the channel is not a demo channel
- the programme is not restricted for the profile and has not ended.

The confirmation page explains the matching limits before anything is saved:

- Only future programmes **on this channel** whose guide title is **exactly**
  the same are recorded. Letter case and spacing are ignored.
- Guide episode labels are unverified, so Lantern has no series or episode
  identifiers. With **All matching airings** (the default) repeats with the
  same title are recorded. Renamed episodes, specials with a different title
  and other channels are not.
- **Airings · …** opens **Which airings should this rule record?**, which
  explains both choices. **All matching airings** is first and focused. **Only
  guide-labelled new broadcasts** records only airings the guide explicitly
  labels new, and skips unknown, conflicting and repeat airings. Back keeps the
  padding and priority draft. See
  [`dvr-guide-evidence.md`](dvr-guide-evidence.md).
- Programmes that have started, have no end time or are outside the profile's
  content limits are skipped. Each recording uses a tuner and counts towards the
  ten-recording limit. Existing recordings are kept.

The viewer chooses padding (0–30 minutes before, 0–60 after) and a **rule
priority** from 0 to 100 (default 50), then presses **Create rule**. The TV
sends the guide `programmeId`, never free text, so content-limited profiles use
the same path. A second press while saving is ignored. The server refuses a
second rule for the same owner, channel and normalised title, and the TV shows
that message.

## Rule list and details

**Recordings → Recording rules** lists the rules the profile may manage. The
server decides which: the profile's own rules, its household's rules for a
manager, and every rule for an administrator manager. Managers can switch
between **Only my rules** and **Show household rules**. Each entry shows the
title, channel, status, priority and, for other profiles' rules, the owner.

The details page shows channel, status, priority, owner, padding, upcoming
count, the last check, the evaluator's message, matched programmes and recent
activity. **Review recording** opens a scheduled match's recording. From there
its individual priority can be changed. Controls follow the server's flags:

| Control                    | Shown when                                                        |
| -------------------------- | ----------------------------------------------------------------- |
| Check guide now            | `canManage` and enabled                                           |
| Disable rule / Enable rule | `canManage`                                                       |
| Edit rule                  | `canEdit` (title, padding, airings) or `canPrioritize` (priority) |
| Delete rule                | `canManage`                                                       |

A **restricted** rule shows `Restricted rule`, no matches and a short
explanation. It has no edit control. The server sends no title or matches for
it, and it refuses priority, title and padding changes. A limited manager can
still disable or delete it. A content-limited owner may change the priority but
not the title or padding.

## Destructive changes and remote focus

**Disable rule** and **Delete rule** open a choice page. The first, focused
button is the safe one: **Keep recordings and disable/delete**. Stopping
recordings needs a second, explicit step: **Also stop unstarted recordings…**
opens **Stop unstarted recordings?**, where the focused button is **Go back**.
Only **Disable/Delete and stop unstarted recordings** sends `cancelScheduled:
true`. Remote Back on that page returns to the choice page, and Back on the
choice page returns to the rule. Captures already running, captured media,
match history (when disabling) and viewing history are always kept.

**Enable rule** asks for confirmation. The server then rechecks the owner,
binds the current channel source and schedules matches again. Recordings a
viewer stopped individually are not recreated.

## Priority applies to future schedules only

The rule priority becomes the priority of every recording the rule schedules
**after** it is set. Editing it never rewrites recordings the rule already
scheduled, including ones a viewer tuned manually. The edit and save pages say
so, and the event log records the change. To change an existing schedule, open
it with **Review recording** and use **Change recording priority**.

## Stale pages, Back and profile changes

- Every rule page that waits on the network records the page generation and the
  active profile, and checks both synchronously when the response arrives. A
  late response therefore cannot replace a page the viewer reached with Back, or
  another profile's screen. A save that is already in flight still completes on
  the server, but the TV stays on the page the viewer chose.
- Writes pin the profile header captured when the page opened. The server also
  rechecks the device's active profile after reading the body.
- Edits, enable, disable and delete send `expectedRevision`. A change made
  elsewhere (web, another TV, an earlier in-flight save) makes the stale page
  fail with 409 “This rule changed. Reload it and try again.” It does not
  silently overwrite the newer change.
- The playback race guard (`stopForNavigation()` returning a synchronous
  closure) is unchanged. Rule pages are reached from Recordings and channel
  pages, so they never hold an active player.

## Verification

`tests/tizen-rules.test.ts` drives the packaged `TvApp` in happy-dom. It runs
against the real `handleRequest`, a persistent SQLite store and the local
IPTV/XMLTV fixture, simulating only the TV boundary (DOM, fetch transport and
remote keys). It covers:

- guide creation with padding and priority, input bounds and the double-press
  guard
- the exact-title action deduplicated per title, with a differently titled
  special left separate
- duplicate refusal
- a priority edit that leaves existing and manually tuned schedules alone,
  while a newly listed airing takes the new priority
- a server restart with no duplicate scheduling
- remote Back during a held save and during a held details load
- stale-revision refusal
- disable keeping every schedule, then enable
- delete with Back out of the second confirmation, then explicit cancellation
  that leaves a running capture alone
- child and limited-manager boundaries, restricted masking and strict
  direct-call and HTTP validation
- the lazy migration of older rule tables to priority 50 across restarts.

`tests/dvr-rules-web.test.tsx` (Bun) covers the web dialogs: the priority is
sent on create and edit, the future-only explanation is shown, only permitted
fields are sent with `expectedRevision`, and a stale disable is refused.

Not covered: physical Samsung hardware, real remote focus rendering, real IPTV
providers and production browser acceptance.
