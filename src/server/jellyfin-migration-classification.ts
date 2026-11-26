import { certification } from './metadata.ts'
import type { UnclassifiedReason } from '../lib/jellyfin-migration.ts'

export type SourceClassification =
  { age: number; reason: null } | { age: null; reason: UnclassifiedReason }

const USA = 'US'
const UNPREFIXED_US_LABELS = new Set([
  'G',
  'PG',
  'PG-13',
  'R',
  'NC-17',
  'TV-Y',
  'TV-Y7',
  'TV-G',
  'TV-PG',
  'TV-14',
  'TV-MA',
])

function localLabel(rating: string, country: string): string | null {
  const own = country.toUpperCase()
  const prefixed = /^([A-Za-z]{2,3})-(.+)$/.exec(rating)
  if (prefixed?.[1].toUpperCase() === own) return prefixed[2]
  return own === USA && UNPREFIXED_US_LABELS.has(rating.toUpperCase()) ? rating : null
}

export function sourceClassification(rating: string, country: string): SourceClassification {
  const label = localLabel(rating.trim(), country)
  if (label === null) return { age: null, reason: 'other-country' }
  const { age } = certification(
    {
      release_dates: {
        results: [{ iso_3166_1: country.toUpperCase(), release_dates: [{ certification: label }] }],
      },
    },
    'movie',
    country.toUpperCase(),
  )
  return age === null ? { age: null, reason: 'not-an-age' } : { age, reason: null }
}
