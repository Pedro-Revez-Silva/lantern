# Web playback quality

The web player's Auto mode offers two separate controls:

- **Quality cap** (existing, saved per profile as `qualityCap`): the highest
  quality Auto may adapt to. Changing it never selects a fixed level.
- **Quality** (this playback only, never saved): `Auto`, or one fixed
  resolution from this session's admitted ladder.

## What can be chosen

Fixed choices come from the levels the Hls.js player actually loaded for this
attempt, mapped to the session's levels by the variant URI the server wrote
(`/api/playback/<session>/level/<id>.m3u8`). Array position is never used: the
engine may filter or reorder variants. A variant of another session, one whose
encoded size disagrees with the session's, or one reached twice is not offered.
The device check (docs/playback-capabilities.md) has already removed levels the
browser reported it cannot decode, so they are never shown.

Levels above the quality cap are not listed; the status line says how many are
hidden by the cap. Lowering the cap below a fixed choice returns quality to
Auto with a visible notice. If a fixed level becomes unavailable (a reopen whose
session lacks it, or Hls.js dropping the variant), quality returns to Auto with
a visible notice; no neighbouring level is guessed.

## Behaviour

- A fixed choice is applied in place with Hls.js `nextLevel` (switch at the next
  fragment) and stays manual. Auto's stall and dropped-frame reductions and cap
  flushes do not apply to it; a stall is shown as `· buffering`.
- Choosing Auto sets `nextLevel = -1`: Hls.js adapts again under the cap.
- The header and status show what is on screen, separately from what was
  requested (`Switching to 1080p · still playing 720p`).
- A quality change sends no request: no reopen, stop, progress write or
  preference write; position, play/pause, captions, audio, range/parts clock
  and grants, ownership lease and session id are unchanged.
- A reopen of the same file (audio, burned-in captions, Retry) keeps the choice
  and applies it before loading. A version, range, parts, mode or profile change
  starts at Auto. Events of a replaced or lost engine never reach the page.

## Not offered

- **Native HLS** (no Media Source, e.g. Safari): the browser picks variants
  itself, so only the Auto cap is shown, with that reason.
- **Original and Remux** play the source resolution; the Quality control reads
  `Source · <resolution>` and is disabled.

Automated coverage (`tests/playback-fixed-quality-web.test.tsx`) uses a fake
Hls.js controller and happy-dom media. It proves the client contract, not real
decoding or that any network sustains a chosen quality.
