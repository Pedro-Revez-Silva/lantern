// Browser-safe helpers for the Samsung TV private collections pages. They only
// format server data and plan user-chosen changes; the existing collections
// API stays authoritative for ownership, limits, duplicate names, archive
// state and age filtering. See docs/tizen-collections.md.
import type { CollectionSummary } from '../../src/lib/collections.ts'

/** Mirrors the server: trimmed names 1–100, trimmed descriptions 0–1000. */
export const COLLECTION_NAME_MAX = 100
export const COLLECTION_DESCRIPTION_MAX = 1000
/** Per profile, active and archived together. */
export const COLLECTIONS_PER_PROFILE = 100
export const TITLES_PER_COLLECTION = 500

export const titleCount = (count: number) => `${count} ${count === 1 ? 'title' : 'titles'}`

/** One list row: name and the visible title count; archived rows say so. */
export const collectionLabel = (collection: CollectionSummary) =>
  `${collection.name} · ${titleCount(collection.count)}${collection.archived ? ' · Archived' : ''}`

/** Membership row on a title's collections page, from the server's `included`. */
export const membershipLabel = (collection: CollectionSummary) =>
  `${collection.name} · ${collection.included ? 'Included' : 'Not included'}`

type Baseline = Pick<CollectionSummary, 'name' | 'description'>

/**
 * Plans a create or metadata edit from the typed fields. Nothing is blocked
 * on the client that the server would accept, and the body is exactly what
 * the server would store after trimming. An edit that changes nothing is not
 * sent.
 */
export function collectionPlan(name: string, description: string, baseline?: Baseline | null) {
  const trimmed = { name: name.trim(), description: description.trim() }
  const blocked = !trimmed.name
    ? 'Enter a collection name.'
    : trimmed.name.length > COLLECTION_NAME_MAX
      ? `Use up to ${COLLECTION_NAME_MAX} characters for the name.`
      : trimmed.description.length > COLLECTION_DESCRIPTION_MAX
        ? `Use up to ${COLLECTION_DESCRIPTION_MAX} characters for the description.`
        : baseline && trimmed.name === baseline.name && trimmed.description === baseline.description
          ? 'No changes to save.'
          : null
  return {
    blocked,
    body: trimmed,
    label: baseline ? 'Save changes' : 'Create collection',
  }
}

/** Live character counts for the editor; they count what the server will keep. */
export const lengthHint = (name: string, description: string) =>
  `Name ${name.trim().length} of ${COLLECTION_NAME_MAX} characters · Description ${description.trim().length} of ${COLLECTION_DESCRIPTION_MAX} characters`

/** True when the server copy differs from what this page showed for review. */
export const collectionChanged = (
  reviewed: Pick<CollectionSummary, 'name' | 'description' | 'archived'>,
  latest: Pick<CollectionSummary, 'name' | 'description' | 'archived'>,
) =>
  reviewed.name !== latest.name ||
  reviewed.description !== latest.description ||
  reviewed.archived !== latest.archived

/** A short description of the latest server copy, shown when it changed elsewhere. */
export const latestSummary = (
  latest: Pick<CollectionSummary, 'name' | 'description' | 'archived'>,
) =>
  `Latest: “${latest.name}”${latest.description ? ` · ${latest.description}` : ' · No description'} · ${latest.archived ? 'Archived' : 'Active'}`

/** Failures that concern the typed name (duplicate or invalid) return focus to it. */
export const nameProblem = (message: string) => /name/i.test(message)
