# Playback progress ordering

Web VOD, web recording playback and the Samsung app use an ordered progress
queue per application and profile. Each playback attempt captures its own
profile, API path and complete JSON body, including any range or joined-episode
grant. A queued write never borrows a newer player's position or credentials.

Only unsent partial positions from the same attempt are merged. A completion
or final position fences that attempt, so later partials cannot follow it.
Known ownership loss drops unsent writes and creates no final save. An
ordinary navigation captures the final position before clearing the player.

Teardown clears media and stops renewals immediately, then waits at most ten
seconds for that attempt's saves before sending its original close. The drain
deadline starts when teardown begins, including when another attempt already
holds the profile's queue. Unsent writes are abandoned at the deadline and
cannot start after the close. Each send also has a ten-second watchdog, so a
transport that ignores abort cannot hold the queue indefinitely.

Web VOD reports a completion as saved only after its own acknowledgement.
A failed or unknown completion offers **Retry saving position**. That explicit
retry uses the exact captured request, keeps the final fence, and cannot run
after the attempt has been abandoned. Nothing repeats automatically. An
unconfirmed completion stops automatic next-episode navigation; a successful
retry leaves starting the next episode to the viewer. Late replies cannot end
a replacement player's screen.

The queue orders this application instance's requests until a timeout. A
request already issued when a watchdog or drain expires can still reach the
server later. Different clients, tabs and devices are also not ordered with
one another. These limits need a server write protocol to change; the client
does not claim to retract a sent request.

## Verification scope

Root's frozen-source probes reproduce stale progress in the earlier web,
recording and Samsung clients using production handlers and disk SQLite.
The VOD repairs have paired runtime controls for a delayed final after close,
a failed completion, a late completion after a version switch, and unchanged
Watch again behavior. Exact completion retries cover both a definite refusal
and a real watchdog timeout. Normal repository regressions exercise these
same boundaries. Media events use happy-dom; this is not browser playback.

The shared recording and Samsung integration passes its focused probes,
handoff and recovery checks, six guard controls and affected suites. All 62
web files pass when the order-dependent files run in isolation. Two older TV
tests expected a save on known ownership loss; their updated assertions pass
both complete suites (8 checks). A newer unsigned Samsung package bundles the
progress queue and retains the management controls. It has not been installed
or run, and no browser, AVPlay, firmware or physical-device acceptance is
established by these checks.

Implementation: `src/lib/playback-progress.ts`. Evidence is under
`web-tv-progress-ordering/` in the 2026-11-09 report directory.
