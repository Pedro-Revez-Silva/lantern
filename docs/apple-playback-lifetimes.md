# Apple client: playback lifetimes and ordered progress

> **Status: uncompiled source.** This design is written in Swift, but no Swift toolchain, simulator or device has built or run it, and none of the regressions has run. Compilation and before/after XCTest runs on a Mac remain the acceptance gate (see [Apple clients](apple.md)).

This note covers three rules in `clients/apple` that protect sessions, leases and progress when an attempt ends.

## Real caller deadlines

`boundedOutcome(limit, cancelOnTimeout:work)` in `Core/Sources/LanternCore/BoundedTime.swift` runs the work in a detached task, plus a detached timer. The first of the two to finish settles a single result (`OneShot`); the other side's late result is ignored. That has four consequences:

- **The caller is never blocked past the deadline.** It returns by `limit` at the latest, even when the work is waiting on another task or a held continuation, such as a recording or catch-up close whose `settled()` waits for a separately created `DELETE`.
- **Cancelled screens don't cancel teardown writes.** The caller's cancellation neither cancels the work nor shortens the wait, so saves, stops and closes from a cancelled screen still go out.
- **A timeout is reported as unknown, not as success.** It returns `.timedOut`, and `withBoundedTime` returns `nil`. The work is asked to cancel only when `cancelOnTimeout` is true, and cancellation is cooperative, so it may keep running.
- **Exactly one result is delivered.** The continuation is never resumed twice and never left waiting after the result is settled.

## Stopping an issued session before decoding it

`VodPreparation.prepare` reads the start reply's 32-hex `id` before it decodes anything else.

- **Every bad outcome stops that session exactly once.** From that moment, abandonment, echo/capability/ownership refusals and parser errors all stop the original session for the captured profile (`OriginalStop`). Parser errors include a null duration, malformed audio and a missing URL.
- **No usable id means nothing to stop.** A reply without a usable id is refused as unreadable, and nothing is guessed.
- **Unreadable replies go no further.** They never reach a capability check, an ownership confirmation or the player.
- **The 422 rule is unchanged.** An unprocessable capability answer still sends no stop.

## Ordered, bounded progress

**Why.** The server's progress write replaces whatever position was stored before. Main-actor isolation doesn't order the HTTP calls, because each `await` lets other work run. So without coordination, a pause save that is still in flight could arrive after the completion and regress it.

**The coordinator.** Each movie, episode or recording attempt owns one `ProgressCoordinator` (`Core/Sources/LanternCore/ProgressCoordinator.swift`):

- **One write at a time.** A single pump sends the writes in submission order.
- **Frozen submissions.** The path and body are fixed when submitted, and so is the attempt's captured profile. The body carries the range or joined-episode grant.
- **A single pending slot.** A periodic, pause or early-end position replaces an older unsent one. A stalled network therefore never builds a queue.
- **A terminal fence.** The completion, or the teardown's final position, installs the fence before anything waits on it. After the fence no partial is accepted, and nothing older follows a completion. A failed terminal body may be retried, but never downgraded to a non-completed one.
- **Newer state wins.** An older write's failure never replaces newer state.
- **Nothing starts after `close()`.**
  - A body that was never sent is reported unsaved (`.unsent`).
  - A body still on the wire is reported unconfirmed (`.sending`).
  - Either one becomes the explicit **Retry saving position** for the same profile.

**The teardown sequence.** `AttemptTeardown.run` is used by every `PlayerController` ending: Back, profile switch, disconnect, hide, a lost lease or viewer, an error, and natural completion.

1. Stop renewal: `VodLease.close` or `stopRenewal` on the viewer, catch-up attempt or live visit.
2. Release the AVPlayer item and the relay. This happens synchronously in the player.
3. Fence the final body, then drain the writes, bounded to 10 s.
4. Close the coordinator.
5. Always run the original session, lease or viewer close, bounded to 6 s, even when the save failed, timed out or never started.

Nothing in this path navigates or reopens media. Live and catch-up write no progress. A natural completion owns this sequence for its attempt, so a later Back adds no older body.

**Not solved.** Writes that are already on the wire can still be processed out of order by the server, and other clients' writes can interleave. Fixing either needs a server contract, and none is changed here.

## Regressions (written, not run)

`Core/Tests/LanternCoreTests/PlaybackLifetimeHardeningTests.swift` covers:

- a deadline holding an independent close behind an `AsyncGate` that ignores cancellation;
- late successes and late failures;
- a cancelled caller;
- races right at the deadline;
- a bounded recording-viewer `settled()`;
- unreadable-but-issued starts, both current and abandoned;
- unusable ids;
- the legacy, 422, unreadable-answer and echo-mismatch controls;
- a held partial write, followed by a later partial and a completion;
- coalescing under a stalled network;
- failure ordering;
- a completion retry that may not downgrade;
- a final body that misses its deadline and must never start after close;
- save-then-always-close order;
- a bounded held close;
- completion followed by teardown;
- frozen range grants.
