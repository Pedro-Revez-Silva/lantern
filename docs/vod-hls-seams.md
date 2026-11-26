# Whole-file Auto HLS audio seams

Whole-file Auto (adaptive) playback encodes each HLS segment on demand with its own FFmpeg run:
8-second chunks (the last one shorter), video cut on the whole-file clock
(`src/server/vod-clock.ts`), audio converted to 48 kHz stereo AAC. Each segment's audio must cover
exactly its advertised span so that consecutive segments join without a gap or a double frame.

## The fault

Every AAC encode starts with one priming frame (1024 samples, 21.3 ms) placed just before the
segment start, so each segment overlaps the previous one by that one frame; players remove it. The
audio of each chunk was trimmed to the chunk length in the source's sample domain and then resampled
to 48 kHz. For a 44.1 kHz source the resampled chunk could be a few samples longer than
`length × 48000`, which the encoder padded into one more AAC frame. That segment then overlapped the
next by two frames. In a real client (jellyfin-web 10.10.7 with hls.js, Chromium) this left a
0.15 s hole in the buffered range at the fourth/fifth boundary of a 40 s MPEG-2/MP2 title; playback
stalled at 31.95 s and never reached its natural end.

## The contract now

- After the existing source trim, each whole-file Auto chunk's audio is resampled to 48 kHz with its
  first sample at the chunk start (`aresample=48000:async=1:first_pts=0`), then cut or padded to
  exactly `round(length × 48000)` samples (`atrim=end_sample`, `apad=whole_len`). A full 8 s chunk
  is 375 AAC frames plus the priming frame and ends exactly where the next segment starts.
- Video, captions, HDR tone mapping, hardware (VAAPI) video, reviewed ranges, joined parts and
  transport/tail cuts are unchanged. Range and parts sessions do not use this path.
- Cached chunks are keyed with `audio-seam-v1`, so segments produced before this change are not
  mixed with new ones.

## Tests

`tests/vod-hls-seams.test.ts` (production handler, on-disk fixtures, real FFmpeg) checks, for
44.1 kHz and 48 kHz MP2 sources at 24, 25 and 29.97 fps, with a short tail, the second audio track and
an out-of-order (resume) request order:

- every segment's audio starts no more than one priming frame before its advertised start;
- every non-final segment's audio ends at its advertised end, with no overlap;
- the final segment covers its end;
- the video starts at the advertised start;
- each picture flash and audio beep keeps its source time, and the two stay in sync;
- the selected audio track is the one encoded.

## Validation and limits

- Real client: in jellyfin-web 10.10.7 (Chromium) the 40 s MPEG-2/MP2 44.1 kHz title now buffers
  without a hole, reaches its natural end and reports `Stopped` at 40 s. Before the change it
  stalled at 31.95 s.
- The seam tests pass both on the host (Node 26, FFmpeg 9) and in the deployed runtime image
  (Node 24.22.3, FFmpeg 5.1.9). On the original code they fail on the fourth/fifth boundary
  (FFmpeg 5.1.9) and the third/fourth boundary (FFmpeg 9).
- Not exercised: VAAPI hardware encoding (the audio arguments are shared with the software path),
  HDR sources, 23.976, 50 and 60 fps, and sessions without a whole-file clock, which keep their
  previous audio arguments.
