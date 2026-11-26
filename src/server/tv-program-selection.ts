import { createHmac, randomBytes } from 'node:crypto'
import { fail, type Store } from './store.ts'

// Explicit MPEG-TS programme selections (LANTERN_IPTV_PROGRAM_SELECTIONS).
// See docs/tv-program-selection.md.
//
// An operator binds one existing channel, at one opaque revision of its
// ORIGINAL configured source address, to one MPEG programme_number. The
// revision never depends on this setting, so it can be copied from TV settings
// without a circular binding. Unset or empty keeps every key, fingerprint and
// pipeline byte-for-byte unchanged.
//
// Error handling: any structural problem (size, JSON, unknown or missing
// fields, types, ranges, duplicate channels) invalidates the whole setting and
// refuses every live open and capture, as an invalid tuner-group setting does,
// because a damaged entry cannot be attributed to its intended channel. A
// well-formed entry whose revision no longer matches its channel blocks only
// that channel; an entry naming a channel absent from the current playlist only
// produces a status warning. Errors never echo configured values.

export const PROGRAMME_SELECTION_LIMITS = { bytes: 32768, entries: 256 } as const
export type ProgrammeSelection = { channelId: string; sourceRevision: string; programmeId: number }
export type ProgrammeSelectionState =
  | { state: 'not-configured' }
  | { state: 'configured'; entries: Map<string, ProgrammeSelection> }
  | { state: 'invalid'; reason: string }

const keys = ['channelId', 'sourceRevision', 'programmeId'] as const
const channelPattern = /^tv-[0-9a-f]{24}$/
const revisionPattern = /^[0-9a-f]{32}$/
class Invalid extends Error {}
const invalid = (reason: string): never => {
  throw new Invalid(reason)
}
/** Strict parser. Errors name a position and rule only, never a value. */
export function parseProgrammeSelections(raw: string | undefined | null): ProgrammeSelectionState {
  if (raw == null || raw.trim() === '') return { state: 'not-configured' }
  try {
    if (Buffer.byteLength(raw, 'utf8') > PROGRAMME_SELECTION_LIMITS.bytes)
      invalid(`the setting exceeds ${PROGRAMME_SELECTION_LIMITS.bytes} bytes`)
    let value: unknown
    try {
      value = JSON.parse(raw)
    } catch {
      return invalid('the setting is not valid JSON')
    }
    if (!Array.isArray(value) || value.length > PROGRAMME_SELECTION_LIMITS.entries)
      invalid(
        `the setting must be an array of at most ${PROGRAMME_SELECTION_LIMITS.entries} selections`,
      )
    const entries = new Map<string, ProgrammeSelection>()
    ;(value as unknown[]).forEach((entry, index) => {
      const where = `selection ${index + 1}`
      if (
        !entry ||
        typeof entry !== 'object' ||
        Array.isArray(entry) ||
        Object.getPrototypeOf(entry) !== Object.prototype
      )
        invalid(`${where} must be an object`)
      const record = entry as Record<string, unknown>
      const names = Object.keys(record)
      if (names.length !== keys.length || !keys.every((k) => Object.hasOwn(record, k)))
        invalid(`${where} must contain exactly channelId, sourceRevision and programmeId`)
      const { channelId, sourceRevision, programmeId } = record
      if (typeof channelId !== 'string' || !channelPattern.test(channelId))
        invalid(`${where} channelId must be a Lantern channel id`)
      if (typeof sourceRevision !== 'string' || !revisionPattern.test(sourceRevision))
        invalid(`${where} sourceRevision must be the 32-character revision shown in TV settings`)
      if (
        typeof programmeId !== 'number' ||
        !Number.isInteger(programmeId) ||
        programmeId < 1 ||
        programmeId > 65535
      )
        invalid(`${where} programmeId must be an integer MPEG programme number from 1 to 65535`)
      if (entries.has(channelId as string)) invalid(`${where} repeats another selection’s channel`)
      entries.set(channelId as string, {
        channelId: channelId as string,
        sourceRevision: sourceRevision as string,
        programmeId: programmeId as number,
      })
    })
    return entries.size ? { state: 'configured', entries } : { state: 'not-configured' }
  } catch (error) {
    if (error instanceof Invalid) return { state: 'invalid', reason: error.message }
    throw error
  }
}

const cache = new WeakMap<Store, { raw: string | undefined; result: ProgrammeSelectionState }>()
/** Current setting, parsed once per distinct raw value. Never throws. */
export function programmeSelectionState(store: Store): ProgrammeSelectionState {
  const raw = store.options.iptvProgramSelections,
    cached = cache.get(store)
  if (cached && cached.raw === raw) return cached.result
  const result = parseProgrammeSelections(raw)
  cache.set(store, { raw, result })
  return result
}
export const invalidProgrammeSelectionMessage =
  'Live TV programme selections are misconfigured. An administrator must correct LANTERN_IPTV_PROGRAM_SELECTIONS and restart Lantern.'
export const staleProgrammeSelectionMessage =
  'This channel’s programme selection no longer matches its source. An administrator must review it in TV settings.'
export const programmeProviderMessage =
  'A programme selection applies only to raw MPEG transport stream channels. An administrator must review it in TV settings.'
/** Fails with 503 while the setting is invalid; otherwise returns nothing. */
export function programmeSelectionPolicy(store: Store) {
  const current = programmeSelectionState(store)
  if (current.state === 'invalid') fail(503, invalidProgrammeSelectionMessage)
}
/** The well-formed configured entry for a channel, if any. */
export function programmeSelectionEntry(store: Store, channel: string) {
  const current = programmeSelectionState(store)
  return current.state === 'configured' ? (current.entries.get(channel) ?? null) : null
}

const salts = new WeakMap<Store, Buffer>()
/** Per-installation key, so revisions are opaque even for guessable addresses. */
function salt(store: Store) {
  let value = salts.get(store)
  if (value) return value
  const saved = store.one("SELECT value FROM settings WHERE key='tv_programme_source_salt'")
  if (saved && /^[0-9a-f]{64}$/.test(saved.value)) value = Buffer.from(saved.value, 'hex')
  else {
    value = randomBytes(32)
    store.run(
      "INSERT INTO settings (key,value) VALUES ('tv_programme_source_salt',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      value.toString('hex'),
    )
  }
  salts.set(store, value)
  return value
}
/**
 * Opaque revision of a channel's ORIGINAL configured source address. It does
 * not include programme selections, video mode, tuner groups or the playlist
 * location. Null when the source is not loaded.
 */
export function programmeSourceRevision(
  store: Store,
  channel: string,
  address: string | undefined,
) {
  if (!address) return null
  return createHmac('sha256', salt(store))
    .update(`lantern-programme-source-v1\0${channel}\0${address}`)
    .digest('hex')
    .slice(0, 32)
}
/**
 * Configuration-only binding component for classification, guide mapping,
 * guide evidence and DVR configuration keys. Empty when the channel has no
 * selection, so unselected keys are unchanged. It includes the bound revision:
 * re-binding a selection to a changed source requires review again.
 */
export function programmeBinding(store: Store, channel: string) {
  const current = programmeSelectionState(store)
  if (current.state === 'invalid') return ':programme-selection=invalid'
  const entry = current.state === 'configured' ? current.entries.get(channel) : undefined
  return entry ? `:programme=${entry.programmeId}:${entry.sourceRevision}` : ''
}
/**
 * Live/DVR runtime fingerprint: the configuration binding plus a fixed stale
 * marker when the bound revision does not match the current source.
 */
export function programmeFingerprint(store: Store, channel: string, address: string | undefined) {
  const binding = programmeBinding(store, channel),
    entry = programmeSelectionEntry(store, channel)
  return entry && entry.sourceRevision !== programmeSourceRevision(store, channel, address)
    ? `${binding}:stale`
    : binding
}
/**
 * Effective programme number for live/DVR opens. Null without a selection;
 * an invalid setting or stale revision fails, never falling back to playing
 * the source unselected.
 */
export function effectiveProgramme(store: Store, channel: string, address: string | undefined) {
  programmeSelectionPolicy(store)
  const entry = programmeSelectionEntry(store, channel)
  if (!entry) return null
  if (entry.sourceRevision !== programmeSourceRevision(store, channel, address))
    fail(409, staleProgrammeSelectionMessage)
  return entry.programmeId
}
