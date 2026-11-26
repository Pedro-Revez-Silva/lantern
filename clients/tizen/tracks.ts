import type { PlaybackPreferences } from '../../src/lib/types.ts'
import type { Track } from './avplay.ts'

export type NativeTrack = {
  type: 'AUDIO' | 'TEXT'
  index: number
  language: string
  role: PlaybackPreferences['audioRole'] | null
  label: string
}

// Normalise aliases, never infer a region from a generic language tag.
export function trackLanguage(value: unknown): string {
  if (typeof value !== 'string') return 'und'
  const tag = value.trim().replaceAll('_', '-').toLowerCase()
  const aliases: Record<string, string> = {
    eng: 'en',
    por: 'pt',
    spa: 'es',
    fra: 'fr',
    fre: 'fr',
    deu: 'de',
    ger: 'de',
    ita: 'it',
    jpn: 'ja',
    kor: 'ko',
    zho: 'zh',
    chi: 'zh',
    rus: 'ru',
  }
  if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(tag) || ['off', 'und'].includes(tag)) return 'und'
  const [base, ...parts] = tag.split('-')
  try {
    return Intl.getCanonicalLocales([aliases[base] ?? base, ...parts].join('-'))[0]
  } catch {
    return 'und'
  }
}

export function nativeTracks(tracks: readonly Track[]): NativeTrack[] {
  const seen = new Set<string>()
  return tracks.slice(0, 128).flatMap((track) => {
    if (
      !['AUDIO', 'TEXT'].includes(track.type) ||
      !Number.isSafeInteger(track.index) ||
      track.index < 0
    )
      return []
    const key = `${track.type}:${track.index}`
    if (seen.has(key)) return []
    seen.add(key)
    let extra: Record<string, unknown> = {}
    try {
      const parsed: unknown = JSON.parse(track.extra_info)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        extra = parsed as Record<string, unknown>
    } catch {
      /* Firmware may omit or return malformed metadata. */
    }
    const language = trackLanguage(
        track.type === 'TEXT' ? (extra.track_lang ?? extra.language) : extra.language,
      ),
      rawRole = extra.role ?? extra.audio_role,
      role =
        rawRole === 'main' || rawRole === 'commentary' || rawRole === 'description'
          ? rawRole
          : null,
      name =
        typeof extra.name === 'string'
          ? extra.name
          : typeof extra.title === 'string'
            ? extra.title
            : ''
    return [
      {
        type: track.type as NativeTrack['type'],
        index: track.index,
        language,
        role,
        label: `${language === 'und' ? 'Unknown language' : language}${name ? ` · ${name.slice(0, 100)}` : ''}${role ? ` · ${role}` : ''} · track ${track.index + 1}`,
      },
    ]
  })
}

export function preferredTrack(
  tracks: readonly NativeTrack[],
  type: NativeTrack['type'],
  preferences: PlaybackPreferences,
) {
  const wanted = type === 'AUDIO' ? preferences.audioLanguage : preferences.subtitleLanguage
  if (['original', 'off'].includes(wanted)) return undefined
  const language = trackLanguage(wanted)
  if (language === 'und') return undefined
  const candidates = tracks.filter((track) => track.type === type && track.language === language)
  if (type === 'TEXT') return candidates[0]
  const role = preferences.audioRole ?? 'main'
  return (
    candidates.find((track) => track.role === role) ??
    (role === 'main' ? candidates.find((track) => track.role === null) : undefined)
  )
}

// AVPlay reports the decoded VIDEO stream in getCurrentStreamInfo(); Samsung
// firmware documents Width/Height in extra_info (often as strings). Unknown or
// malformed values return null: the server-side manifest cap stays authoritative.
export function nativeVideoHeight(tracks: readonly Track[]): number | null {
  let height: number | null = null
  for (const track of tracks.slice(0, 128)) {
    if (track.type !== 'VIDEO') continue
    let extra: Record<string, unknown> = {}
    try {
      const parsed: unknown = JSON.parse(track.extra_info)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        extra = parsed as Record<string, unknown>
    } catch {
      continue
    }
    const value = Number(extra.Height ?? extra.height)
    if (Number.isSafeInteger(value) && value > 0 && value <= 8640)
      height = Math.max(height ?? 0, value)
  }
  return height
}
