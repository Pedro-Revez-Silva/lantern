import {
  CAPABILITY_CONTRACT,
  type AdaptiveCapabilities,
  type CapabilityEvidence,
  type LevelObservation,
} from './playback-capabilities'

/**
 * Browser decoder observations for one offered Auto ladder.
 *
 * HLS.js feeds Media Source Extensions with fragmented MP4 transmuxed from the
 * server's MPEG-TS, using the master playlist's exact `CODECS` values. So a
 * `media-source` MediaCapabilities query with those values, the encoded size,
 * the target bitrate and the frame rate describes exactly what will be decoded
 * (https://www.w3.org/TR/media-capabilities/#dom-mediadecodingtype-media-source).
 * Native HLS (no MSE) has no equivalent exact query, so it is reported as not
 * checked rather than guessed. A rejected or timed-out query is `unknown`,
 * never unsupported. Results are observations, not a smoothness guarantee.
 */
export type DecoderEnvironment = {
  mediaCapabilities?: {
    decodingInfo(configuration: unknown): Promise<{ supported: boolean; smooth: boolean }>
  }
  isTypeSupported?: (type: string) => boolean
}

const QUERY_TIMEOUT = 4000

export function browserDecoderEnvironment(): DecoderEnvironment {
  const nav = globalThis.navigator as (Navigator & { mediaCapabilities?: unknown }) | undefined
  const mediaCapabilities = nav?.mediaCapabilities as DecoderEnvironment['mediaCapabilities']
  const source = (globalThis as { MediaSource?: { isTypeSupported?: (t: string) => boolean } })
    .MediaSource
  return {
    mediaCapabilities:
      mediaCapabilities && typeof mediaCapabilities.decodingInfo === 'function'
        ? mediaCapabilities
        : undefined,
    isTypeSupported:
      source && typeof source.isTypeSupported === 'function'
        ? (type) => source.isTypeSupported!(type)
        : undefined,
  }
}

function withTimeout<T>(promise: Promise<T>, signal?: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), QUERY_TIMEOUT)
    const abort = () => {
      clearTimeout(timer)
      reject(new Error('aborted'))
    }
    signal?.addEventListener('abort', abort, { once: true })
    promise.then(
      (value) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        reject(error)
      },
    )
  })
}

export async function observeAutoLadder(
  offer: AdaptiveCapabilities,
  pipeline: 'media-source' | 'native-hls',
  environment: DecoderEnvironment = browserDecoderEnvironment(),
  signal?: AbortSignal,
): Promise<CapabilityEvidence> {
  const unknown = (): LevelObservation[] =>
    offer.levels.map((l) => ({ id: l.id, decode: 'unknown', smooth: null }))
  if (pipeline === 'native-hls')
    return {
      contract: CAPABILITY_CONTRACT,
      source: 'not-checked',
      reason: 'native-hls',
      levels: unknown(),
    }
  const audio = offer.audio
  if (environment.mediaCapabilities) {
    const api = environment.mediaCapabilities
    const levels = await Promise.all(
      offer.levels.map(async (level): Promise<LevelObservation> => {
        try {
          const result = await withTimeout(
            api.decodingInfo({
              type: 'media-source',
              video: {
                contentType: `video/mp4; codecs="${level.videoCodec}"`,
                width: level.width,
                height: level.videoHeight,
                bitrate: level.bitrate,
                framerate: level.frameRate,
              },
              ...(audio
                ? {
                    audio: {
                      contentType: `audio/mp4; codecs="${audio.codec}"`,
                      channels: String(audio.channels),
                      bitrate: audio.bitrate,
                      samplerate: audio.sampleRate,
                    },
                  }
                : {}),
            }),
            signal,
          )
          if (typeof result?.supported !== 'boolean')
            return { id: level.id, decode: 'unknown', smooth: null }
          return result.supported
            ? {
                id: level.id,
                decode: 'supported',
                smooth: typeof result.smooth === 'boolean' ? result.smooth : null,
              }
            : { id: level.id, decode: 'unsupported', smooth: null }
        } catch {
          return { id: level.id, decode: 'unknown', smooth: null }
        }
      }),
    )
    if (levels.some((l) => l.decode !== 'unknown'))
      return { contract: CAPABILITY_CONTRACT, source: 'media-capabilities', levels }
  }
  if (environment.isTypeSupported) {
    // Codec only: `false` proves the codec unsupported; `true` says nothing about size or rate.
    const check = (type: string) => {
      try {
        return environment.isTypeSupported!(type)
      } catch {
        return null
      }
    }
    const audioOk = audio ? check(`audio/mp4; codecs="${audio.codec}"`) : true
    return {
      contract: CAPABILITY_CONTRACT,
      source: 'media-source',
      levels: offer.levels.map((l) => {
        const video = check(`video/mp4; codecs="${l.videoCodec}"`)
        return {
          id: l.id,
          decode: video === false || audioOk === false ? 'unsupported' : 'unknown',
          smooth: null,
        }
      }),
    }
  }
  return {
    contract: CAPABILITY_CONTRACT,
    source: 'not-checked',
    reason: 'no-api',
    levels: unknown(),
  }
}
