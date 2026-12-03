const autoQualityThresholds = {
  probeTimeoutMs: 2500,
  probeMinimumBytes: 128 * 1024,
  initialBandwidthBudget: 0.65,
  playbackGraceMs: 16000,
  stepDownCooldownMs: 45000,
  lowBufferSeconds: 3,
  slowTransferCount: 3,
  sustainedTroubleMs: 24000,
}

const bandwidthProbePath = '/art/spring.jpg'

export async function measureVodBandwidth(signal: AbortSignal): Promise<number | null> {
  if (signal.aborted) return null
  const probe = new AbortController()
  const abort = () => probe.abort()
  signal.addEventListener('abort', abort, { once: true })
  const timeout = setTimeout(abort, autoQualityThresholds.probeTimeoutMs)
  try {
    const url = new URL(bandwidthProbePath, window.location.origin)
    url.searchParams.set('playback-probe', String(performance.now()))
    const response = await fetch(url, {
      cache: 'no-store',
      credentials: 'omit',
      signal: probe.signal,
    })
    if (!response.ok || response.headers.get('Content-Type') !== 'image/jpeg') return null
    const headersAt = performance.now()
    const body = await response.arrayBuffer()
    const bodyMs = performance.now() - headersAt
    if (body.byteLength < autoQualityThresholds.probeMinimumBytes) return null
    const timing = performance.getEntriesByName(url.href, 'resource').at(-1) as
      PerformanceResourceTiming | undefined
    if (timing?.responseStart && timing.encodedBodySize) {
      return transferBitrate(timing.encodedBodySize, timing.responseEnd - timing.responseStart)
    }
    return transferBitrate(body.byteLength, bodyMs)
  } catch {
    return null
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', abort)
  }
}

export function transferBitrate(bytes: number, bodyMs: number) {
  return (bytes * 8000) / Math.max(1, bodyMs)
}

export function chooseInitialAutoQuality<T extends { bitrate: number }>(
  ladder: readonly T[],
  bandwidth: number | null,
): T | undefined {
  const budget = (bandwidth ?? 0) * autoQualityThresholds.initialBandwidthBudget
  return ladder.reduce<T | undefined>(
    (selected, level) => (level.bitrate > 0 && level.bitrate <= budget ? level : selected),
    ladder[0],
  )
}

export type VodTransfer = {
  sequence: number
  requestedAt: number
  headersAt: number
  completedAt: number
  durationSeconds: number
  bufferSeconds: number
  playbackRate: number
}

export class VodAutoQualityHealth {
  private eligibleAt = 0
  private cooldownUntil = 0
  private slowSince = 0
  private slowCount = 0
  private lastSequence: number | null = null

  interrupt(now: number) {
    this.eligibleAt = now + autoQualityThresholds.playbackGraceMs
    this.slowCount = 0
    this.lastSequence = null
  }

  stepDown(now: number) {
    this.interrupt(now)
    this.cooldownUntil = now + autoQualityThresholds.stepDownCooldownMs
  }

  shouldStepDown(transfer: VodTransfer, activeAuto: boolean) {
    const {
      sequence,
      requestedAt,
      headersAt,
      completedAt,
      durationSeconds,
      bufferSeconds,
      playbackRate,
    } = transfer
    if (
      !activeAuto ||
      requestedAt < Math.max(this.eligibleAt, this.cooldownUntil) ||
      headersAt < requestedAt ||
      headersAt <= 0 ||
      durationSeconds <= 0 ||
      playbackRate <= 0 ||
      sequence === this.lastSequence
    )
      return false

    this.lastSequence = sequence
    if (completedAt - headersAt < (durationSeconds * 1000) / playbackRate) {
      this.slowCount = 0
      return false
    }
    if (this.slowCount === 0) this.slowSince = headersAt
    this.slowCount++
    return (
      this.slowCount >= autoQualityThresholds.slowTransferCount &&
      completedAt - this.slowSince >= autoQualityThresholds.sustainedTroubleMs &&
      bufferSeconds <= autoQualityThresholds.lowBufferSeconds
    )
  }
}
