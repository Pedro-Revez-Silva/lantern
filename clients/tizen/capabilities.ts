import type { Track } from './avplay.ts'
import {
  CAPABILITY_CONTRACT,
  levelFactsKey,
  type AdaptiveCapabilities,
  type AutoLevelFacts,
  type CapabilityEvidence,
} from '../../src/lib/playback-capabilities.ts'

/**
 * Samsung AVPlay decoder observations (docs/playback-capabilities.md).
 *
 * AVPlay documents no decoder query before `open`/`prepare`, so the TV starts
 * every Auto session with nothing checked. The only evidence it records is a
 * structured decoder-format error in `onerrormsg`, matching the current
 * stream's dimensions and offered frame rate. A generic file-type error is
 * not decoder evidence. Observations stay in memory for this app run and
 * profile, scoped by the server's opaque file/output binding and rung facts;
 * nothing is persisted, and no model, user agent or panel
 * capability is used as decoder evidence.
 */
export const AVPLAY_UNSUPPORTED = 'PLAYER_ERROR_NOT_SUPPORTED_FORMAT'

/** Exact encoded size AVPlay reports for its current VIDEO stream, or null. */
export function nativeVideoSize(tracks: readonly Track[]) {
  let found: { width: number; height: number } | null = null
  for (const track of tracks.slice(0, 128)) {
    if (track.type !== 'VIDEO') continue
    let extra: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(track.extra_info)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      extra = parsed as Record<string, unknown>
    } catch {
      continue
    }
    const width = Number(extra.Width ?? extra.width),
      height = Number(extra.Height ?? extra.height)
    if (!(Number.isSafeInteger(width) && width > 0 && width <= 15360)) continue
    if (!(Number.isSafeInteger(height) && height > 0 && height <= 8640)) continue
    // Two different VIDEO entries are ambiguous: attribute nothing.
    if (found && (found.width !== width || found.height !== height)) return null
    found = { width, height }
  }
  return found
}

/** The offered rung AVPlay reported playing, matched by exact encoded size only. */
export function observedLevel(
  offer: AdaptiveCapabilities,
  served: readonly { id: string }[],
  tracks: readonly Track[],
): AutoLevelFacts | null {
  const size = nativeVideoSize(tracks)
  if (!size) return null
  const ids = new Set(served.map((l) => l.id))
  const matches = offer.levels.filter(
    (l) => ids.has(l.id) && l.width === size.width && l.videoHeight === size.height,
  )
  return matches.length === 1 ? matches[0] : null
}

/** Only the documented, detailed H.264 decoder error can be attributed. */
export function decoderErrorLevel(
  offer: AdaptiveCapabilities,
  served: readonly { id: string }[],
  tracks: readonly Track[],
  code: string | undefined,
  message: string | undefined,
) {
  if (code !== AVPLAY_UNSUPPORTED || !offer.binding || !message || message.length > 4096)
    return null
  const level = observedLevel(offer, served, tracks)
  if (!level) return null
  try {
    const info: unknown = JSON.parse(message)
    if (!info || typeof info !== 'object' || Array.isArray(info)) return null
    const detail = info as Record<string, unknown>
    // Samsung documents resolution as concatenated width and height. Require
    // agreement with both the current VIDEO stream and this exact offer.
    return detail.error_code === AVPLAY_UNSUPPORTED &&
      detail.codec === 'h264' &&
      detail.detail_info === 'decoder error' &&
      detail.resolution === `${level.width}${level.videoHeight}` &&
      typeof detail.fps === 'string' &&
      /^\d+(?:\.\d{1,6})?$/.test(detail.fps) &&
      Math.abs(Number(detail.fps) - level.frameRate) < 0.000001
      ? level
      : null
  } catch {
    return null
  }
}

export function refusalKey(offer: AdaptiveCapabilities, level: AutoLevelFacts) {
  return `${offer.binding}|${levelFactsKey(level, offer.audio)}`
}

/** Evidence for a new Auto offer from this run's recorded refusals. */
export function avplayEvidence(
  offer: AdaptiveCapabilities,
  refused: ReadonlySet<string>,
): CapabilityEvidence {
  const levels = offer.levels.map((l) => ({
    id: l.id,
    decode:
      offer.binding && refused.has(refusalKey(offer, l))
        ? ('unsupported' as const)
        : ('unknown' as const),
    smooth: null,
  }))
  return levels.some((l) => l.decode === 'unsupported')
    ? { contract: CAPABILITY_CONTRACT, source: 'avplay-observed', levels }
    : { contract: CAPABILITY_CONTRACT, source: 'not-checked', reason: 'avplay-no-query', levels }
}
