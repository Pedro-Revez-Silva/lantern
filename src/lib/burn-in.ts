/**
 * Viewer wording for embedded bitmap (PGS, DVD, DVB) captions that the server renders into
 * Auto video (`PlaybackSession.subtitles[].burnIn`). Shared by the web player and
 * the Samsung client. Browser-safe: no Node imports.
 *
 * A burn-in track is never a text track: it has no WebVTT URL and keeps
 * `supported: false`, so text renderers ignore it. It is only chosen explicitly.
 */
import type { BurnInSubtitleMode, PlaybackBurnIn } from './types.ts'
export type { BurnInSubtitleMode }

type Track = {
  supported: boolean
  url?: string | null
  burnIn?: PlaybackBurnIn | null
  codec?: string
  label?: string
}

/** The track can be chosen as server-rendered burn-in for this source. */
export const burnInSelectable = (track: Track) => !track.supported && !!track.burnIn?.available

/**
 * The viewer name of a DVD subpicture or DVB bitmap track's format, unless its
 * label already says it (the server's default label carries the codec name).
 * PGS labels keep their existing wording.
 */
export function bitmapFormatTag(track: Track) {
  if (track.codec === 'dvd_subtitle' && !/dvd/i.test(track.label ?? '')) return ' · DVD'
  if (track.codec === 'dvb_subtitle' && !/dvb/i.test(track.label ?? '')) return ' · DVB'
  return ''
}

/** Suffix after the track label in caption choices. */
export function burnInSuffix(track: Track) {
  if (track.supported) return ''
  const format = bitmapFormatTag(track)
  if (track.burnIn?.available) return `${format} · Burn into video (Auto)`
  return track.burnIn?.reason
    ? `${format} · ${track.burnIn.reason}`
    : `${format} · Requires burn-in`
}

export const BURN_IN_NOTICE =
  'These captions are drawn into the video by the server, so playback uses Auto. Turning them off or choosing a text caption reopens the stream at the same place.'
export const BURN_IN_MODE_NOTICE = 'Turn off burned-in captions to use Original or Remux.'

/** Explicit display choices for the chosen bitmap track, in menu order. All is the default. */
export const BURN_IN_DISPLAY_CHOICES: { id: BurnInSubtitleMode; label: string }[] = [
  { id: 'all', label: 'All captions' },
  { id: 'forced-only', label: 'Forced captions only' },
]
export const BURN_IN_DISPLAY_LABEL = 'Burned-in captions'
export const BURN_IN_FORCED_NOTICE =
  'Only captions this track marks as forced are drawn, often signs or other-language lines. Stretches with none are expected; Lantern cannot confirm the marks are complete or translated correctly.'
export const BURN_IN_FORCED_UNCONFIRMED =
  'This server did not confirm Forced captions only, so nothing was opened.'
export const BURN_IN_DISPLAY_MISMATCH =
  'The server opened a different caption display than the one chosen, so nothing was opened.'

/**
 * Request fields for the chosen bitmap. All omits the mode, so a request keeps
 * its older shape (strict older servers still accept it); only Forced names it.
 */
export function burnInRequest(track: number | null, mode: BurnInSubtitleMode) {
  if (track == null) return {}
  return mode === 'forced-only'
    ? { burnInSubtitleTrack: track, burnInSubtitleMode: mode }
    : { burnInSubtitleTrack: track }
}

/**
 * Viewer reason when a session does not acknowledge the chosen caption display,
 * or null when it does. Checked after the track echo and before any media opens.
 * An older server omits the mode and can only serve All; it never satisfies Forced.
 */
export function burnInModeProblem(
  track: number | null,
  mode: BurnInSubtitleMode,
  session: { burnInSubtitleMode?: BurnInSubtitleMode | null },
): string | null {
  const echoed: unknown = session.burnInSubtitleMode
  if (track == null) return echoed == null ? null : BURN_IN_DISPLAY_MISMATCH
  if (mode === 'forced-only') return echoed === 'forced-only' ? null : BURN_IN_FORCED_UNCONFIRMED
  return echoed === undefined || echoed === 'all' ? null : BURN_IN_DISPLAY_MISMATCH
}
