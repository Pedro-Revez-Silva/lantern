# Web playback quality

The web player's Auto mode offers two separate controls:

- **Quality cap** (existing, saved per profile as `qualityCap`): the highest
  quality Auto may choose.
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

## How Auto chooses a quality

Before loading video, Auto downloads one bundled image from the same server
when there is more than one eligible quality. It times the response body and
chooses the highest admitted quality whose advertised peak bandwidth fits
within 65% of that rate, including the viewer's cap and the device check. The
image is already on disk, so the estimate excludes waiting for the encoder.
If the sample fails or takes over 2.5 seconds, Auto starts at the lowest
eligible quality.

Auto holds that choice through ordinary fluctuations, pauses and seeks. It
steps down one quality after at least three consecutive fragment bodies each
take at least as long to transfer as they take to play, spanning at least
24 seconds, and at most 3 seconds remain buffered at the decision. The wait
for segment response headers is excluded because Go finishes any encode
before sending the segment. Auto gives playback 16 seconds after starting,
pausing, resuming, seeking or changing levels before counting new fragment
requests. It waits at least 45 seconds after a step-down before collecting
evidence for the next one.

Auto holds the new quality as the connection recovers. Raising the cap also
keeps the current selection. Lowering the cap can lower the held quality. If
the selected variant disappears, Auto picks the highest eligible variant at
or below the previous choice, or the lowest available variant if none fits.

## Viewer choices

- A fixed choice applies in place at a fragment boundary and stays selected
  during buffering. Choosing Auto restores its held quality, or measures once
  if Auto has yet to select a quality for this playback.
- The header and status show what is on screen, separately from what was
  requested (`Switching to 1080p · still playing 720p`).
- Renditions switch within the same server session, preserving the position,
  play/pause state, captions and audio selection.
- Reopening for audio or burned-in captions keeps the choice. Watch again and
  Retry make a fresh measurement when quality is set to Auto. A version, range,
  parts, mode or profile change starts at Auto.

## Not offered

- **Native HLS** (no Media Source, e.g. Safari): the browser picks variants
  itself, so only the Auto cap is shown, with that reason.
- **Original and Remux** play the source resolution; the Quality control reads
  `Source · <resolution>` and is disabled.

The decision logic is covered in `tests/vod-auto-quality.test.ts`. Web tests
in `tests/playback-fixed-quality-web.test.tsx` exercise the selection and cap
controls with a fake Hls.js controller.
