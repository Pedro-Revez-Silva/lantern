import type { Store, StoreOptions } from './store.ts'

// Operator bound on how many eligible video files one library scan may
// discover. Discovery stops and refuses the library as soon as the bound is
// exceeded, before any probe or catalogue write. See docs/library-scan-budget.md.

export const libraryScanBudgetLimits = {
  /** Unset or blank keeps the historical per-library bound. */
  defaultFiles: 500,
  minFiles: 1,
  maxFiles: 50000,
} as const

export const invalidLibraryScanBudgetMessage = `LANTERN_SCAN_MAX_FILES has an unsupported value. Use a whole number of files from ${libraryScanBudgetLimits.minFiles} to ${libraryScanBudgetLimits.maxFiles}, or leave it unset for the default of ${libraryScanBudgetLimits.defaultFiles}, then restart Lantern. No library was scanned; existing catalogue entries and viewing history were kept.`

export type LibraryScanBudget =
  { maxFiles: number; error: null } | { maxFiles: null; error: string }

/**
 * Resolves a trusted operator setting: the raw `LANTERN_SCAN_MAX_FILES`
 * string or a number from direct Store construction. Anything other than a
 * whole number within the limits is an error, never a silent default.
 */
export function resolveLibraryScanBudget(raw: unknown): LibraryScanBudget {
  const invalid = { maxFiles: null, error: invalidLibraryScanBudgetMessage } as const
  if (raw === undefined || raw === null)
    return { maxFiles: libraryScanBudgetLimits.defaultFiles, error: null }
  let value: number
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (text === '') return { maxFiles: libraryScanBudgetLimits.defaultFiles, error: null }
    if (!/^[1-9]\d{0,4}$/.test(text)) return invalid
    value = Number(text)
  } else if (typeof raw === 'number') value = raw
  else return invalid
  if (
    !Number.isSafeInteger(value) ||
    value < libraryScanBudgetLimits.minFiles ||
    value > libraryScanBudgetLimits.maxFiles
  )
    return invalid
  return { maxFiles: value, error: null }
}

export const libraryScanBudget = (store: Store) =>
  resolveLibraryScanBudget((store.options as StoreOptions).libraryScanMaxFiles)
