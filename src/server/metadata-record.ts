import type { TitleMetadata } from '../lib/types.ts'

/**
 * Older/restored rows may have only an identity and partial details. Preserve
 * that identity and the known facts, without inventing missing provider data
 * or returning unchecked JSON as the public TitleMetadata contract.
 */
export function metadataRecord(
  row: { provider_id: unknown; details: unknown } | undefined,
): TitleMetadata | null {
  if (!row || !Number.isSafeInteger(row.provider_id) || Number(row.provider_id) < 1) return null
  let value: unknown
  try {
    value = typeof row.details === 'string' ? JSON.parse(row.details) : null
  } catch {
    value = null
  }
  const data =
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {},
    text = (value: unknown, max: number) => (typeof value === 'string' ? value.slice(0, max) : '')
  const cast = Array.isArray(data.cast)
    ? data.cast
        .flatMap((person) => {
          if (!person || typeof person !== 'object' || Array.isArray(person)) return []
          const name = text(person.name, 200)
          return name ? [{ name, character: text(person.character, 200) }] : []
        })
        .slice(0, 20)
    : []
  return {
    providerId: Number(row.provider_id),
    originalName: text(data.originalName, 300),
    originalLanguage: text(data.originalLanguage, 20),
    certification: text(data.certification, 20) || null,
    certificationCountry: text(data.certificationCountry, 20),
    tagline: text(data.tagline, 500),
    status: text(data.status, 100),
    cast,
    directors: Array.isArray(data.directors)
      ? data.directors
          .filter((name): name is string => typeof name === 'string' && !!name)
          .slice(0, 10)
          .map((name) => name.slice(0, 200))
      : [],
    trailer:
      typeof data.trailer === 'string' &&
      /^https:\/\/www\.youtube\.com\/watch\?v=[\w-]{11}$/.test(data.trailer)
        ? data.trailer
        : null,
    refreshedAt:
      typeof data.refreshedAt === 'string' && Number.isFinite(Date.parse(data.refreshedAt))
        ? data.refreshedAt
        : '',
  }
}
