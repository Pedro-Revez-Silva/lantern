export type LiveQuality = { height: number; bitrate: number }
const languageNames =
  typeof Intl.DisplayNames === 'function'
    ? new Intl.DisplayNames(['en'], { type: 'language' })
    : null
export function liveTrackName(track: { name: string; lang?: string }, index: number) {
  if (track.name && !/^audio_\d+$/.test(track.name)) return track.name
  if (track.lang && track.lang !== 'und') {
    try {
      return languageNames?.of(track.lang) || track.lang
    } catch {
      return track.lang
    }
  }
  return `Track ${index + 1}`
}
/** Reconnects may reorder/add variants. A saved height cap must never become a larger rung. */
export function liveQualityCap(levels: readonly LiveQuality[], limit: LiveQuality | null) {
  if (!limit) return -1
  let best = -2
  for (let i = 0; i < levels.length; i++) {
    const l = levels[i]
    const allowed =
      limit.height > 0
        ? l.height > 0 && l.height <= limit.height
        : l.bitrate > 0 && l.bitrate <= limit.bitrate
    if (
      allowed &&
      (best < 0 ||
        l.height > levels[best].height ||
        (l.height === levels[best].height && l.bitrate > levels[best].bitrate))
    )
      best = i
  }
  return best
}
