export const VOD_AUDIO_SEAM_VERSION = 'audio-seam-v1'
export const VOD_AUDIO_RATE = 48000

export function vodAudioChunkSamples(seconds: number) {
  return Math.round(seconds * VOD_AUDIO_RATE)
}

export function exactVodAudioChunk(seconds: number) {
  const samples = vodAudioChunkSamples(seconds)
  return [
    `aresample=${VOD_AUDIO_RATE}:async=1:first_pts=0`,
    `atrim=end_sample=${samples}`,
    `apad=whole_len=${samples}`,
  ]
}
