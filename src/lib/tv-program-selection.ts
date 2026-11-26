/** Safe, fixed programme-selection errors shared by the server and web player. */
export const programmeMessages = {
  format:
    'This channel’s programme selection needs a 188-byte MPEG transport stream. Ask the server operator to review the source.',
  alignment: 'The selected programme’s transport stream lost packet alignment. Retry the channel.',
  missing:
    'The selected programme was not found in this channel’s source. An administrator must review the programme selection.',
  ambiguous:
    'The selected programme is listed ambiguously or invalidly in this channel’s source. An administrator must review the programme selection.',
  changed:
    'The selected programme’s stream tables changed. Retry the channel; if this repeats, an administrator must review the programme selection.',
} as const
export const unselectedProgrammeMessage =
  'This source contains multiple TV programmes. Configure a single-programme transport stream.'
const known = new Set<string>([...Object.values(programmeMessages), unselectedProgrammeMessage])
/** Read only fixed messages from an HLS loader's failed response; never show raw diagnostics. */
export function programmeFailureMessage(details: unknown): string | null {
  try {
    if (!details || typeof details !== 'object') return null
    const d = details as {
      status?: number
      response?: unknown
      responseText?: unknown
      responseType?: string
    }
    if (!Number.isInteger(d.status) || d.status! < 400 || d.status! > 599) return null
    let raw =
      d.responseType === 'text' || !d.responseType ? (d.responseText ?? d.response) : d.response
    if (raw instanceof ArrayBuffer) {
      if (raw.byteLength > 4096) return null
      raw = new TextDecoder().decode(raw)
    }
    if (typeof raw !== 'string' || raw.length > 4096) return null
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const error = (parsed as { error?: unknown }).error
    return typeof error === 'string' && known.has(error) ? error : null
  } catch {
    return null
  }
}
