/**
 * Capability-aware movie/episode delivery (docs/playback-capabilities.md).
 *
 * Browser-safe and shared by the server, the web player and the Samsung client.
 * The server offers the exact facts of the Auto ladder it is authorized to
 * produce for one session; the client reports what its own decoder said about
 * each rung; both compute the same deterministic decision. Evidence can only
 * remove rungs: it never adds a quality, raises a cap, changes the mode,
 * backend, file, range, captions, audio or resume position, and an `unknown`
 * observation never counts as unsupported.
 */

export const CAPABILITY_CONTRACT = 'lantern-vod-capabilities-1' as const
/** Upper bound on offered rungs (the server ladder has at most eight classes). */
export const CAPABILITY_MAX_LEVELS = 8

/**
 * Exact delivery facts of one Auto rung, taken from the same values the server
 * writes into its master playlist and encoder arguments (playback.ts).
 */
export type AutoLevelFacts = {
  id: string
  /** Nominal resolution class (the quality cap's unit). */
  height: number
  /** Encoded picture size, as declared by `RESOLUTION`. */
  width: number
  videoHeight: number
  frameRate: number
  /** Target average video bitrate (`-b:v`). */
  bitrate: number
  /** Declared `EXT-X-STREAM-INF` `BANDWIDTH`. */
  bandwidth: number
  /** Exact RFC 6381 video value from the master playlist `CODECS`. */
  videoCodec: string
}
export type AutoAudioFacts = {
  codec: 'mp4a.40.2'
  sampleRate: 48000
  channels: 2
  bitrate: 128000
}
export type CapabilitySource =
  /** MediaCapabilities.decodingInfo({ type: 'media-source' }) per rung. */
  | 'media-capabilities'
  /** MediaSource.isTypeSupported only: codec support, nothing about size or rate. */
  | 'media-source'
  /** A decoding refusal Samsung AVPlay reported earlier in this TV visit. */
  | 'avplay-observed'
  /** Nothing was observed; `reason` says why. */
  | 'not-checked'
export type CapabilityUnchecked = 'native-hls' | 'no-api' | 'avplay-no-query'
export type LevelObservation = {
  id: string
  decode: 'supported' | 'unsupported' | 'unknown'
  /** MediaCapabilities `smooth`; null when the source does not report it. */
  smooth: boolean | null
}
export type CapabilityEvidence = {
  contract: typeof CAPABILITY_CONTRACT
  source: CapabilitySource
  reason?: CapabilityUnchecked
  levels: LevelObservation[]
}
export type CapabilityRemoval = {
  id: string
  height: number
  reason: 'unsupported' | 'not-smooth'
}
export type CapabilityDecision = {
  source: CapabilitySource
  reason: CapabilityUnchecked | null
  /** `unknown`: nothing observed; `unchanged`: observed, nothing removed. */
  state: 'unknown' | 'unchanged' | 'bounded'
  /** Rung ids still served, in ladder order. */
  allowed: string[]
  removed: CapabilityRemoval[]
  /** Highest remaining class when bounded, otherwise null. */
  bound: number | null
  /** Rungs for which no decoder answer was obtained; absent on older servers. */
  unchecked?: string[]
}
export type AdaptiveCapabilities = {
  contract: typeof CAPABILITY_CONTRACT
  output: 'adaptive'
  state: 'offered' | 'negotiated'
  container: 'mpegts'
  /** Volatile, opaque source/output scope for this profile's AVPlay observations. */
  binding?: string
  audio: AutoAudioFacts | null
  /** The authorized ladder (profile/viewer cap applied), unchanged by negotiation. */
  levels: AutoLevelFacts[]
  decision: CapabilityDecision | null
}
export type CopyCapabilities = {
  contract: typeof CAPABILITY_CONTRACT
  output: 'direct' | 'remux'
  state: 'not-checked'
  /** Fixed reason: exact codec strings of copied video are not established. */
  reason: 'codec-string-unknown'
}
export type PlaybackCapabilities = AdaptiveCapabilities | CopyCapabilities

export const AUTO_AUDIO: AutoAudioFacts = {
  codec: 'mp4a.40.2',
  sampleRate: 48000,
  channels: 2,
  bitrate: 128000,
}

type LevelLike = { id: string; height: number; width: number; videoHeight: number; bitrate: number }

/** Exact rung facts for a level; `videoCodec` comes from the server's master playlist logic. */
export function autoLevelFacts(
  level: LevelLike,
  frameRate: number,
  videoCodec: string,
  audio: boolean,
): AutoLevelFacts {
  const total = level.bitrate + (audio ? AUTO_AUDIO.bitrate : 0)
  return {
    id: level.id,
    height: level.height,
    width: level.width,
    videoHeight: level.videoHeight,
    frameRate,
    bitrate: level.bitrate,
    bandwidth: Math.ceil(total * 1.15),
    videoCodec,
  }
}

/** Rung facts within a separately checked source/output binding. */
export function levelFactsKey(level: AutoLevelFacts, audio: AutoAudioFacts | null) {
  return [
    level.videoCodec,
    `${level.width}x${level.videoHeight}`,
    level.frameRate,
    level.bitrate,
    audio?.codec ?? 'none',
  ].join('|')
}

/** Validates evidence against the offered ladder; returns a reason or null. */
export function evidenceProblem(levels: readonly AutoLevelFacts[], evidence: CapabilityEvidence) {
  if (evidence.contract !== CAPABILITY_CONTRACT) return 'contract'
  const offered = new Set(levels.map((l) => l.id)),
    seen = new Set<string>()
  if (evidence.levels.length !== offered.size) return 'levels'
  for (const item of evidence.levels) {
    if (!offered.has(item.id) || seen.has(item.id)) return 'levels'
    seen.add(item.id)
  }
  const unchecked = evidence.source === 'not-checked'
  if (unchecked !== (evidence.reason !== undefined)) return 'reason'
  if (unchecked && evidence.levels.some((l) => l.decode !== 'unknown' || l.smooth !== null))
    return 'unchecked'
  if (evidence.source !== 'media-capabilities' && evidence.levels.some((l) => l.smooth !== null))
    return 'smooth'
  if (
    evidence.source === 'media-capabilities' &&
    evidence.levels.some((l) => l.decode === 'unknown' && l.smooth !== null)
  )
    return 'smooth'
  // AVPlay has no pre-open decoder query: it can only report an observed refusal.
  if (evidence.source === 'avplay-observed') {
    if (evidence.levels.some((l) => l.decode === 'supported')) return 'avplay'
    if (!evidence.levels.some((l) => l.decode === 'unsupported')) return 'avplay'
  }
  // A codec-only check can prove a codec unsupported, never a size or rate supported.
  if (evidence.source === 'media-source' && evidence.levels.some((l) => l.decode === 'supported'))
    return 'media-source'
  return null
}

export type AutoOutcome =
  { refused: false; decision: CapabilityDecision } | { refused: true; removed: CapabilityRemoval[] }

/**
 * Deterministic intersection of the authorized ladder and observed evidence.
 * Removes rungs reported unsupported. When some remaining rungs are reported
 * not smooth and a smooth (or unknown) rung remains, Auto stays at or below the
 * highest such rung. Everything unsupported is a refusal. Call `evidenceProblem`
 * first.
 */
export function decideAuto(
  levels: readonly AutoLevelFacts[],
  evidence: CapabilityEvidence,
): AutoOutcome {
  const byId = new Map(evidence.levels.map((l) => [l.id, l]))
  const removed: CapabilityRemoval[] = []
  const decodable = levels.filter((level) => {
    if (byId.get(level.id)?.decode !== 'unsupported') return true
    removed.push({ id: level.id, height: level.height, reason: 'unsupported' })
    return false
  })
  if (!decodable.length) return { refused: true, removed }
  const smooth = decodable.filter((level) => byId.get(level.id)?.smooth !== false)
  let allowed = decodable
  if (smooth.length && smooth.length < decodable.length) {
    const ceiling = Math.max(...smooth.map((l) => l.height))
    allowed = decodable.filter((level) => {
      if (level.height <= ceiling) return true
      removed.push({ id: level.id, height: level.height, reason: 'not-smooth' })
      return false
    })
  }
  removed.sort((a, b) => a.height - b.height)
  const observed = evidence.levels.some((l) => l.decode !== 'unknown')
  return {
    refused: false,
    decision: {
      source: evidence.source,
      reason: evidence.reason ?? null,
      state: removed.length ? 'bounded' : observed ? 'unchanged' : 'unknown',
      allowed: allowed.map((l) => l.id),
      removed,
      bound: removed.length ? Math.max(...allowed.map((l) => l.height)) : null,
      unchecked: levels.filter((l) => byId.get(l.id)?.decode === 'unknown').map((l) => l.id),
    },
  }
}

export function isAdaptiveOffer(value: unknown): value is AdaptiveCapabilities {
  if (!value || typeof value !== 'object') return false
  const v = value as Partial<AdaptiveCapabilities>
  return (
    v.contract === CAPABILITY_CONTRACT &&
    v.output === 'adaptive' &&
    v.state === 'offered' &&
    v.container === 'mpegts' &&
    (v.binding === undefined ||
      (typeof v.binding === 'string' && /^[a-f0-9]{32}$/.test(v.binding))) &&
    Array.isArray(v.levels) &&
    v.levels.length > 0 &&
    v.levels.length <= CAPABILITY_MAX_LEVELS &&
    v.levels.every(
      (l) =>
        !!l &&
        typeof l.id === 'string' &&
        /^\d{1,4}$/.test(l.id) &&
        [l.height, l.width, l.videoHeight, l.bitrate, l.bandwidth].every(
          (n) => Number.isSafeInteger(n) && n > 0,
        ) &&
        Number.isFinite(l.frameRate) &&
        l.frameRate > 0 &&
        l.frameRate <= 60 &&
        typeof l.videoCodec === 'string' &&
        /^avc1\.[0-9A-Fa-f]{6}$/.test(l.videoCodec),
    ) &&
    (v.audio === null ||
      (!!v.audio &&
        v.audio.codec === AUTO_AUDIO.codec &&
        v.audio.sampleRate === AUTO_AUDIO.sampleRate &&
        v.audio.channels === AUTO_AUDIO.channels &&
        v.audio.bitrate === AUTO_AUDIO.bitrate))
  )
}

type SessionLike = {
  id: string
  fileId: string
  mode: string
  url: string
  startTime: number
  duration: number
  selectedAudio: number | null
  burnInSubtitleTrack?: number | null
  burnInSubtitleMode?: string | null
  segmentId?: string
  versionKey?: string
  levels: LevelLike[]
  capabilities?: PlaybackCapabilities
}
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/**
 * Client check of a negotiated answer before any media opens: same session and
 * playback identity, the offered ladder facts unchanged, the decision equal to
 * the one the client computed, and served rungs exactly the allowed subset.
 * Returns null when it matches.
 */
export function negotiatedProblem(
  offered: SessionLike,
  evidence: CapabilityEvidence,
  answer: SessionLike,
): string | null {
  const offer = offered.capabilities
  if (!isAdaptiveOffer(offer)) return 'offer'
  for (const key of [
    'id',
    'fileId',
    'mode',
    'url',
    'startTime',
    'duration',
    'selectedAudio',
    'burnInSubtitleTrack',
    'burnInSubtitleMode',
    'segmentId',
    'versionKey',
  ] as const)
    if (!sameJson(offered[key] ?? null, answer[key] ?? null)) return key
  const got = answer.capabilities
  if (
    !got ||
    got.contract !== CAPABILITY_CONTRACT ||
    got.output !== 'adaptive' ||
    got.state !== 'negotiated' ||
    !sameJson(got.levels, offer.levels) ||
    !sameJson(got.audio, offer.audio) ||
    got.binding !== offer.binding ||
    got.container !== offer.container
  )
    return 'capabilities'
  const expected = decideAuto(offer.levels, evidence)
  if (expected.refused) return 'decision'
  // Early contract-v1 servers did not report unchecked ids. Their unchanged
  // decisions remain usable, with qualified viewer copy rather than a claim
  // that every rung was checked. All admission/removal facts must still match.
  const { unchecked: _unchecked, ...legacyDecision } = expected.decision
  if (
    !sameJson(
      got.decision,
      got.decision?.unchecked === undefined ? legacyDecision : expected.decision,
    )
  )
    return 'decision'
  const served = new Map(offered.levels.map((l) => [l.id, l]))
  if (
    answer.levels.length !== expected.decision.allowed.length ||
    answer.levels.some(
      (l, i) => l.id !== expected.decision.allowed[i] || !sameJson(l, served.get(l.id)),
    )
  )
    return 'levels'
  return null
}

const describe = (level: AutoLevelFacts) =>
  `${level.height}p (H.264 ${level.videoCodec}, ${level.width}×${level.videoHeight}, ${Math.round(level.frameRate * 1000) / 1000} fps)`
const list = (items: string[]) =>
  items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`

const UNCHECKED: Record<CapabilityUnchecked, string> = {
  'native-hls': 'this browser plays HLS natively, which offers no exact per-quality decoder check',
  'no-api': 'this browser offers no decoder check',
  'avplay-no-query':
    'Samsung AVPlay offers no decoder query before playback, and no decoder-format error was recorded for this file and output',
}

/** Viewer copy for a negotiated Auto session. `device` is "browser" or "TV". */
export function capabilityNotice(capabilities: PlaybackCapabilities | undefined, device: string) {
  if (!capabilities) return 'This Lantern server did not check device decoding for this playback.'
  if (capabilities.output !== 'adaptive')
    return `${capabilities.output === 'remux' ? 'Remux' : 'Original'} is not checked against this ${device}: Lantern cannot state the copied video’s exact codec string, so the ${device} decides when it opens. This is still your choice.`
  const decision = capabilities.decision
  if (!decision) return 'Device decoding was not checked for this playback.'
  if (decision.state === 'unknown' && decision.source === 'media-source')
    return `This ${device} reported Auto’s codec is supported, but it offers no check of picture size or frame rate. Auto keeps its usual qualities.`
  if (decision.state === 'unknown')
    return `Device decoding was not checked: ${decision.reason ? UNCHECKED[decision.reason] : 'nothing was reported'}. Auto keeps its usual qualities.`
  const levels = new Map(capabilities.levels.map((l) => [l.id, l]))
  const how =
    decision.source === 'avplay-observed'
      ? 'AVPlay reported a decoder-format error for this file earlier in this visit at'
      : `this ${device} reported it cannot decode`
  if (decision.state === 'unchanged')
    return decision.unchecked?.length === 0
      ? `This ${device} reported it can decode every Auto quality. That is not a promise of smooth playback.`
      : `This ${device} reported support for some Auto qualities; others were not checked. Auto keeps its usual qualities. That is not a promise of smooth playback.`
  const unsupported = decision.removed
      .filter((r) => r.reason === 'unsupported')
      .map((r) => describe(levels.get(r.id)!)),
    rough = decision.removed.filter((r) => r.reason === 'not-smooth').map((r) => `${r.height}p`)
  const parts = [
    unsupported.length ? `${how} ${list(unsupported)}` : '',
    rough.length ? `this ${device} reported ${list(rough)} would not play smoothly` : '',
  ].filter(Boolean)
  return `Auto stays at or below ${decision.bound}p: ${parts.join('; ')}.`
}

/** Viewer copy when every authorized Auto rung was reported unsupported. */
export function capabilityRefusal(
  capabilities: AdaptiveCapabilities,
  device: string,
  source: CapabilitySource,
) {
  const what =
    source === 'avplay-observed'
      ? 'AVPlay reported decoder-format errors for this file earlier in this visit at'
      : `This ${device} reported it cannot decode`
  return `${what} any Auto quality Lantern can send for this title: ${list(capabilities.levels.map(describe))}. Nothing was opened and your viewing history is unchanged.`
}
