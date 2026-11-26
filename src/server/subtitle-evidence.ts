/**
 * Read-only Subtitler evidence for existing native sidecar captions.
 *
 * Off by default. An operator may point Lantern at an existing Subtitler
 * `ownership.sqlite`; Lantern then opens it read-only (query_only, short busy
 * timeout, one bounded read transaction) and relays the owner's recorded
 * check for a caption only when every one of these matches exactly:
 *
 * - the caption is an existing sidecar row of the explicit, present catalogue
 *   file the profile may play (title, episode, version, age restriction and
 *   authorised media roots are checked with the production helpers);
 * - the media path maps through one explicit owner/local prefix mapping (or the
 *   identity when no mapping is configured; never a filename or title guess);
 * - the owner media row and caption row both carry the current media
 *   device:inode:size:mtime_ns (bigint precision);
 * - the caption row's language is exactly the Lantern caption language;
 * - the recorded output path maps to exactly this caption's resolved path;
 * - the recorded SHA-256 equals the hash of the caption's current raw bytes;
 * - no rejection or pending problem report names those bytes.
 *
 * Every source/profile/selection check runs again after the asynchronous
 * caption reads; any change invalidates the evidence. Any failure yields an
 * `unavailable` entry, never an exception that could disturb playback.
 *
 * This module never instantiates Subtitler's catalogue, runs its manager or any
 * command, reconciles inventory, enqueues work, generates/translates/transcribes,
 * contacts a provider or writes media, captions or owner records. A union pool
 * (mergerfs) reports a different device/inode than the owner's backing-branch
 * fingerprint, so such media fails closed; Lantern does not read backing
 * branches outside its authorised roots.
 */
import { createHash } from 'node:crypto'
import { realpathSync, statSync, type BigIntStats } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute, posix } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Profile } from '../lib/types.ts'
import type {
  SubtitleEvidence,
  SubtitleEvidenceList,
  SubtitleEvidenceReason,
  SubtitleEvidenceStatus,
  SubtitleEvidenceTiming,
} from '../lib/subtitle-evidence.ts'
import { fail, type Row, type Store } from './store.ts'
import { titleRow } from './domain.ts'
import { mediaPath, inside } from './media-paths.ts'

// ------------------------------------------------------------ configuration

/** Owner path prefix (as recorded by Subtitler) and the matching local prefix. */
export type SubtitleEvidenceMapping = { owner: string; local: string }

/**
 * Runtime operator configuration. Parent adds `subtitleEvidence?:
 * SubtitleEvidenceOptions` to `StoreOptions` and fills it from
 * `subtitleEvidenceOptionsFromEnv(process.env)`.
 */
export type SubtitleEvidenceOptions = {
  /** Absolute path of an existing Subtitler `ownership.sqlite`. Opened read-only. */
  catalogue: string
  /**
   * Explicit prefix mappings. Omitted or empty means owner paths equal local
   * resolved paths. Prefixes may not nest; ambiguity disables evidence.
   */
  mappings?: SubtitleEvidenceMapping[]
  /** Set by the env parser for malformed input; any value disables evidence. */
  configurationError?: string
}

/**
 *   LANTERN_SUBTITLER_CATALOGUE=/srv/subtitler/state/ownership.sqlite
 *   LANTERN_SUBTITLER_PATH_MAP=/movies=/srv/media/movies;/tv=/srv/media/tv
 *   (or JSON: [{"owner":"/movies","local":"/srv/media/movies"}])
 * Unset catalogue: feature off. Malformed map: configured but unavailable.
 */
export function subtitleEvidenceOptionsFromEnv(
  env: Record<string, string | undefined>,
): SubtitleEvidenceOptions | undefined {
  const catalogue = env.LANTERN_SUBTITLER_CATALOGUE?.trim()
  if (!catalogue) return undefined
  const raw = env.LANTERN_SUBTITLER_PATH_MAP?.trim()
  if (!raw) return { catalogue }
  try {
    const mappings: SubtitleEvidenceMapping[] = raw.startsWith('[')
      ? (JSON.parse(raw) as unknown[]).map((entry) => {
          const { owner, local } = (entry ?? {}) as Partial<SubtitleEvidenceMapping>
          if (typeof owner !== 'string' || typeof local !== 'string') throw new Error()
          return { owner, local }
        })
      : raw.split(';').map((pair) => {
          const parts = pair.split('=')
          if (parts.length !== 2) throw new Error()
          return { owner: parts[0].trim(), local: parts[1].trim() }
        })
    return { catalogue, mappings }
  } catch {
    return { catalogue, configurationError: 'LANTERN_SUBTITLER_PATH_MAP is malformed.' }
  }
}

const MAX_PATH = 4096
const MAX_MAPPINGS = 32
const MAX_CAPTIONS = 32
/** Same bound as the sidecar caption endpoint. */
export const MAX_EVIDENCE_CAPTION_BYTES = 2_000_000
/** Owner `data` JSON larger than this is treated as malformed. */
export const MAX_EVIDENCE_RECORD_BYTES = 65_536
const BUSY_TIMEOUT_MS = 250

export const cleanPrefix = (value: unknown) => {
  if (typeof value !== 'string' || !value || value.length > MAX_PATH || value.includes('\0'))
    return null
  if (!isAbsolute(value) || !value.startsWith('/')) return null
  const trimmed = value.length > 1 ? value.replace(/\/+$/, '') : value
  return posix.normalize(trimmed) === trimmed ? trimmed || '/' : null
}

type Config = { catalogue: string; mappings: SubtitleEvidenceMapping[] | null }
/** Validated owner/local prefix mappings; null means owner paths equal local paths. */
export type SubtitleOwnerPathMap = { mappings: SubtitleEvidenceMapping[] | null }

/**
 * Validate explicit owner/local prefix mappings exactly as evidence does:
 * absolute normalised prefixes, resolved local prefixes, no nesting, at most
 * 32. Omitted or empty means identity. Any problem is `'invalid'` (fail closed).
 */
export function validateOwnerMappings(
  input: SubtitleEvidenceMapping[] | undefined,
): SubtitleOwnerPathMap | 'invalid' {
  if (input === undefined || input.length === 0) return { mappings: null }
  if (!Array.isArray(input) || input.length > MAX_MAPPINGS) return 'invalid'
  const mappings: SubtitleEvidenceMapping[] = []
  for (const entry of input) {
    const owner = cleanPrefix(entry?.owner),
      configured = cleanPrefix(entry?.local)
    if (!owner || !configured) return 'invalid'
    let local: string
    try {
      // Compare against resolved catalogue paths; an offline prefix disables evidence.
      local = realpathSync(configured)
    } catch {
      return 'invalid'
    }
    mappings.push({ owner, local })
  }
  const nested = (values: string[]) =>
    values.some((a, i) => values.some((b, j) => i !== j && inside(a, b)))
  if (nested(mappings.map((m) => m.owner)) || nested(mappings.map((m) => m.local))) return 'invalid'
  return { mappings }
}

/** Validated configuration, `null` when off, or `'invalid'` (fail closed). */
function configuration(store: Store): Config | null | 'invalid' {
  const options = (store.options as { subtitleEvidence?: SubtitleEvidenceOptions }).subtitleEvidence
  if (!options) return null
  if (options.configurationError) return 'invalid'
  const catalogue = cleanPrefix(options.catalogue)
  if (!catalogue || catalogue === '/') return 'invalid'
  const map = validateOwnerMappings(options.mappings)
  if (map === 'invalid') return 'invalid'
  return { catalogue, mappings: map.mappings }
}

const join = (prefix: string, rest: string) =>
  rest ? (prefix === '/' ? `/${rest}` : `${prefix}/${rest}`) : prefix
const strip = (prefix: string, path: string) =>
  prefix === '/' ? path.slice(1) : path.slice(prefix.length + 1)

/** Local resolved path -> owner path, through exactly one mapping. */
export function toOwner(config: SubtitleOwnerPathMap, local: string) {
  if (!config.mappings) return local
  const matches = config.mappings.filter((m) => inside(m.local, local))
  return matches.length === 1 ? join(matches[0].owner, strip(matches[0].local, local)) : null
}
/** Owner path -> local path, through exactly one mapping. */
export function toLocal(config: SubtitleOwnerPathMap, owner: string) {
  if (owner.length > MAX_PATH || !owner.startsWith('/') || posix.normalize(owner) !== owner)
    return null
  if (!config.mappings) return owner
  const matches = config.mappings.filter((m) => inside(m.owner, owner))
  return matches.length === 1 ? join(matches[0].local, strip(matches[0].owner, owner)) : null
}

// ----------------------------------------------------------- authorization

const WRONG_ITEM = 'This version is not available for this title or episode.'
export type SubtitleItem = { titleId: string; episodeId: string | null; fileId: string }
type Item = SubtitleItem
export type AuthorizedCaptions = Authorized
type Authorized = {
  media: string
  captions: { id: string; language: string; path: string }[]
}

/**
 * The exact explicit file of a visible movie/episode, and its readable
 * sidecars, with the same checks playback uses. Throws HttpError otherwise.
 */
export function authorize(store: Store, profile: Profile, item: Item): Authorized {
  const title = titleRow(store, profile, item.titleId)
  if ((title.kind === 'series') !== (item.episodeId != null)) fail(404, WRONG_ITEM)
  if (
    item.episodeId != null &&
    !store.one('SELECT id FROM episodes WHERE id=? AND title_id=?', item.episodeId, item.titleId)
  )
    fail(404, WRONG_ITEM)
  const file =
    store.one(
      'SELECT * FROM files WHERE id=? AND present=1 AND title_id=? AND episode_id IS ?',
      item.fileId,
      item.titleId,
      item.episodeId,
    ) ?? fail(404, WRONG_ITEM)
  const media = mediaPath(store, file.path)
  const captions = store
    .all(
      'SELECT id,language,path FROM subtitles WHERE file_id=? ORDER BY rowid LIMIT ?',
      file.id,
      MAX_CAPTIONS,
    )
    .flatMap((row: Row) => {
      try {
        return [
          {
            id: row.id as string,
            language: row.language as string,
            path: mediaPath(store, row.path),
          },
        ]
      } catch {
        return [] // Unreadable sidecars are not offered for playback either.
      }
    })
  return { media, captions }
}

// --------------------------------------------------------------- local reads

export type Identity = { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint }
const identity = (s: BigIntStats): Identity => ({
  dev: s.dev,
  ino: s.ino,
  size: s.size,
  mtimeNs: s.mtimeNs,
})
export const same = (a: Identity, b: Identity) =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs
export function current(path: string): Identity | null {
  try {
    const s = statSync(path, { bigint: true })
    return s.isFile() ? identity(s) : null
  } catch {
    return null
  }
}

export type CaptionRead =
  | { ok: true; sha: string; identity: Identity }
  | { ok: false; reason: 'caption_unreadable' | 'changed' }

export async function readCaption(path: string): Promise<CaptionRead> {
  let handle
  try {
    handle = await open(path, 'r')
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || before.size > BigInt(MAX_EVIDENCE_CAPTION_BYTES))
      return { ok: false, reason: 'caption_unreadable' }
    const size = Number(before.size),
      bytes = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await handle.read(bytes, offset, size - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    const extra = await handle.read(Buffer.alloc(1), 0, 1, size)
    const after = identity(await handle.stat({ bigint: true })),
      named = current(path)
    if (
      offset !== size ||
      extra.bytesRead ||
      !same(identity(before), after) ||
      !named ||
      !same(after, named)
    )
      return { ok: false, reason: 'changed' }
    return { ok: true, sha: createHash('sha256').update(bytes).digest('hex'), identity: after }
  } catch {
    return { ok: false, reason: 'caption_unreadable' }
  } finally {
    await handle?.close().catch(() => {})
  }
}

// -------------------------------------------------------------- owner reads

const REQUIRED: Record<string, string[]> = {
  media: ['path', 'fingerprint'],
  captions: ['path', 'fingerprint', 'language', 'sha', 'data'],
}
const OPTIONAL: Record<string, string[]> = {
  rejected: ['path', 'fingerprint', 'language', 'sha'],
  feedback: ['path', 'fingerprint', 'language', 'sha', 'applied'],
}
type OwnerCaption =
  | {
      kind: 'record'
      mediaFingerprint: unknown
      fingerprint: unknown
      sha: unknown
      data: unknown
      size: number
      reported: boolean
    }
  | { kind: 'none' }
  | { kind: 'ambiguous' }
  | { kind: 'no_media' }

class CatalogueUnavailable extends Error {}

/**
 * One bounded read transaction on a read-only, query-only connection. Reads
 * only the named columns of the rows addressed by exact owner path/language.
 */
function readOwner(
  catalogue: string,
  ownerMedia: string,
  languages: string[],
): Map<string, OwnerCaption> {
  let db: DatabaseSync | undefined
  try {
    const info = statSync(catalogue)
    if (!info.isFile()) throw new CatalogueUnavailable()
    db = new DatabaseSync(catalogue, {
      readOnly: true,
      timeout: BUSY_TIMEOUT_MS,
      enableForeignKeyConstraints: false,
    })
    db.exec('PRAGMA query_only=1')
    db.exec('BEGIN')
    try {
      const tables = new Set(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('media','captions','rejected','feedback')",
          )
          .all()
          .map((r) => String(r.name)),
      )
      const columns = (table: string) =>
        new Set(
          db!
            .prepare('SELECT name FROM pragma_table_info(?)')
            .all(table)
            .map((r) => String(r.name)),
        )
      for (const [table, needed] of Object.entries(REQUIRED)) {
        if (!tables.has(table)) throw new CatalogueUnavailable()
        const present = columns(table)
        if (!needed.every((c) => present.has(c))) throw new CatalogueUnavailable()
      }
      const optional = new Set<string>()
      for (const [table, needed] of Object.entries(OPTIONAL)) {
        if (!tables.has(table)) continue
        const present = columns(table)
        if (!needed.every((c) => present.has(c))) throw new CatalogueUnavailable()
        optional.add(table)
      }
      const media = db
        .prepare(
          'SELECT CASE WHEN length(CAST(fingerprint AS BLOB))<=128 THEN fingerprint END fingerprint FROM media WHERE path=? LIMIT 2',
        )
        .all(ownerMedia)
      const result = new Map<string, OwnerCaption>()
      for (const language of languages) {
        if (!media.length) {
          result.set(language, { kind: 'no_media' })
          continue
        }
        if (media.length > 1) {
          result.set(language, { kind: 'ambiguous' })
          continue
        }
        const rows = db
          .prepare(
            `SELECT CASE WHEN length(CAST(fingerprint AS BLOB))<=128 THEN fingerprint END fingerprint,
              CASE WHEN length(CAST(sha AS BLOB))<=128 THEN sha END sha,
              CASE WHEN typeof(data)='text' AND length(CAST(data AS BLOB))<=? THEN data END data,
              length(CAST(data AS BLOB)) size
             FROM captions WHERE path=? AND language=? LIMIT 2`,
          )
          .all(MAX_EVIDENCE_RECORD_BYTES, ownerMedia, language)
        if (!rows.length) {
          result.set(language, { kind: 'none' })
          continue
        }
        if (rows.length > 1) {
          result.set(language, { kind: 'ambiguous' })
          continue
        }
        const row = rows[0]
        let reported = false
        if (typeof row.sha === 'string' && typeof row.fingerprint === 'string') {
          if (optional.has('rejected'))
            reported ||= !!db
              .prepare(
                "SELECT 1 FROM rejected WHERE path=? AND fingerprint=? AND language=? AND sha<>'' AND sha=? LIMIT 1",
              )
              .get(ownerMedia, row.fingerprint, language, row.sha)
          if (optional.has('feedback'))
            reported ||= !!db
              .prepare(
                'SELECT 1 FROM feedback WHERE path=? AND fingerprint=? AND language=? AND sha=? AND applied=0 LIMIT 1',
              )
              .get(ownerMedia, row.fingerprint, language, row.sha)
        }
        result.set(language, {
          kind: 'record',
          mediaFingerprint: media[0].fingerprint,
          fingerprint: row.fingerprint,
          sha: row.sha,
          data: row.data,
          size: Number(row.size) || 0,
          reported,
        })
      }
      return result
    } finally {
      try {
        db.exec('COMMIT')
      } catch {
        /* A read transaction has nothing to keep. */
      }
    }
  } catch {
    throw new CatalogueUnavailable()
  } finally {
    try {
      db?.close()
    } catch {
      /* Closing a read-only connection cannot lose data. */
    }
  }
}

/** Strict `dev:ino:size:mtime_ns` decimal fingerprint; null if malformed. */
export function parseOwnerFingerprint(value: unknown): Identity | null {
  if (typeof value !== 'string') return null
  const match = /^(\d{1,20}):(\d{1,20}):(\d{1,20}):(\d{1,20})$/.exec(value)
  if (!match) return null
  const [dev, ino, size, mtimeNs] = match.slice(1).map((part) => BigInt(part))
  return { dev, ino, size, mtimeNs }
}

// ---------------------------------------------------------------- projection

const SHA = /^[0-9a-f]{64}$/
const TIMINGS: Record<string, SubtitleEvidenceTiming> = {
  sampled_word_timestamps: 'sampled',
  sampled_text_audio_alignment: 'sampled',
  ffsubsync_vad: 'speech_aligned',
  ffsubsync_subtitle_reference: 'reference_aligned',
  inherited_accepted_source_timestamps: 'inherited',
}
const object = (value: unknown): Row | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : null

/**
 * Owner content/timing claims -> safe states. Only known literal values
 * count; every other value is unverified. Inherited timing is never content
 * proof and translated words are never verified.
 */
export function projectOwnerClaims(data: Row): {
  status: SubtitleEvidenceStatus
  timing: SubtitleEvidenceTiming
} {
  const content = object(data.content),
    timingRecord = object(data.timing)
  const method = typeof timingRecord?.method === 'string' ? timingRecord.method : ''
  let timing: SubtitleEvidenceTiming = Object.hasOwn(TIMINGS, method) ? TIMINGS[method] : 'unknown'
  const claim = typeof content?.status === 'string' ? content.status : ''
  if (
    claim === 'translated_text_unverified' ||
    claim === 'translated_from_accepted_subtitle' ||
    content?.translation_words_unverified === true
  )
    return { status: 'translated_unverified', timing: timing === 'sampled' ? 'unknown' : timing }
  // The sampled word comparison itself is the content claim; an inherited or
  // aligned clock alongside it adds nothing and is reported as it is.
  if (claim === 'verified_samples') return { status: 'sampled', timing }
  if (claim === 'not_checked' && timing !== 'unknown') {
    // Sampled timing needs matched words; without a word claim it is not sampled.
    if (timing === 'sampled') timing = 'unknown'
    return timing === 'unknown'
      ? { status: 'unverified', timing }
      : { status: 'timing_only', timing }
  }
  return { status: 'unverified', timing: 'unknown' }
}

const unavailable = (captionId: string, reason: SubtitleEvidenceReason): SubtitleEvidence => ({
  captionId,
  status: 'unavailable',
  timing: 'unknown',
  reason,
})

function evaluate(
  config: Config,
  caption: Authorized['captions'][number],
  media: Identity,
  read: CaptionRead,
  owner: OwnerCaption | undefined,
): SubtitleEvidence {
  const id = caption.id
  if (!owner || owner.kind === 'none' || owner.kind === 'no_media')
    return unavailable(id, 'no_record')
  if (owner.kind === 'ambiguous') return unavailable(id, 'catalogue_unavailable')
  const mediaFingerprint = parseOwnerFingerprint(owner.mediaFingerprint),
    captionFingerprint = parseOwnerFingerprint(owner.fingerprint)
  if (!mediaFingerprint || !captionFingerprint) return unavailable(id, 'catalogue_unavailable')
  if (!same(mediaFingerprint, media) || !same(captionFingerprint, media))
    return unavailable(id, 'changed')
  if (typeof owner.sha !== 'string' || !SHA.test(owner.sha) || typeof owner.data !== 'string')
    return unavailable(id, 'catalogue_unavailable')
  let data: Row | null
  try {
    data = object(JSON.parse(owner.data))
  } catch {
    data = null
  }
  if (!data || data.sha !== owner.sha) return unavailable(id, 'catalogue_unavailable')
  if (data.internal_source === true || typeof data.output !== 'string')
    return unavailable(id, 'no_record')
  if (toLocal(config, data.output) !== caption.path) return unavailable(id, 'no_record')
  if (!read.ok) return unavailable(id, read.reason)
  if (read.sha !== owner.sha) return unavailable(id, 'changed')
  if (owner.reported) return unavailable(id, 'reported')
  return { captionId: id, ...projectOwnerClaims(data), reason: null }
}

// ----------------------------------------------------------------- public API

/** Test seam only: awaited between the caption reads and the final recheck. */
export type SubtitleEvidenceHooks = { afterRead?: () => Promise<void> | void }

/**
 * Evidence for the sidecar captions of one explicit file. `fresh` re-reads the
 * active profile after asynchronous work (http.ts `checkedProfile`).
 */
export async function subtitleEvidence(
  store: Store,
  profile: Profile,
  item: Item,
  fresh: () => Profile = () => profile,
  hooks: SubtitleEvidenceHooks = {},
): Promise<SubtitleEvidenceList> {
  const first = authorize(store, profile, item)
  const base = { titleId: item.titleId, episodeId: item.episodeId, fileId: item.fileId }
  const config = configuration(store)
  if (config === null) return { enabled: false, ...base, captions: [] }
  if (config === 'invalid' || !first.captions.length)
    return {
      enabled: true,
      ...base,
      captions: first.captions.map((c) => unavailable(c.id, 'catalogue_unavailable')),
    }
  const media = current(first.media)
  const reads = await Promise.all(first.captions.map((c) => readCaption(c.path)))
  await hooks.afterRead?.()
  // Everything below is synchronous: no interleaving with other requests.
  const second = authorize(store, fresh(), item)
  const mediaNow = current(second.media)
  const changedSource =
    !media || !mediaNow || second.media !== first.media || !same(media, mediaNow)
  let owner: Map<string, OwnerCaption> | null = null,
    ownerFailed = false
  const ownerMedia = toOwner(config, first.media)
  if (!changedSource && ownerMedia) {
    try {
      owner = readOwner(config.catalogue, ownerMedia, [
        ...new Set(first.captions.map((c) => c.language)),
      ])
    } catch {
      ownerFailed = true
    }
  }
  const captions = second.captions.map((caption) => {
    const index = first.captions.findIndex((c) => c.id === caption.id)
    if (
      index < 0 ||
      first.captions[index].path !== caption.path ||
      first.captions[index].language !== caption.language
    )
      return unavailable(caption.id, 'changed')
    const read = reads[index]
    if (changedSource) return unavailable(caption.id, 'changed')
    if (read.ok) {
      const now = current(caption.path)
      if (!now || !same(now, read.identity)) return unavailable(caption.id, 'changed')
    }
    if (!ownerMedia) return unavailable(caption.id, 'no_record')
    if (ownerFailed) return unavailable(caption.id, 'catalogue_unavailable')
    return evaluate(config, caption, media!, read, owner?.get(caption.language))
  })
  return { enabled: true, ...base, captions }
}

/**
 * Optional HTTP adapter, same contract as `routeMediaVersions`. `path` is the
 * API path without `/api/`; returns null outside `subtitle-evidence/`.
 *
 *   GET subtitle-evidence/:titleId?file=:fileId[&episode=:episodeId]
 *     -> SubtitleEvidenceList
 */
export async function routeSubtitleEvidence(context: {
  store: Store
  current: Profile
  fresh: () => Profile
  method: string
  path: string
  query: URLSearchParams
}): Promise<{ status: number; body: SubtitleEvidenceList } | null> {
  const { store, current, fresh, method, path, query } = context
  if (!path.startsWith('subtitle-evidence/')) return null
  const parts = path.split('/')
  if (parts.length !== 2 || method !== 'GET')
    return fail(404, 'Unknown subtitle evidence endpoint.')
  let titleId: string
  try {
    titleId = decodeURIComponent(parts[1])
  } catch {
    return fail(404, 'Unknown subtitle evidence endpoint.')
  }
  const fileId = query.get('file'),
    episodeId = query.get('episode')
  const valid = (value: string | null) => value != null && value.length >= 1 && value.length <= 100
  if (!valid(titleId)) return fail(404, 'Unknown subtitle evidence endpoint.')
  if (!valid(fileId)) return fail(400, 'Choose a version.')
  if (episodeId != null && !valid(episodeId)) return fail(400, 'Choose an episode.')
  return {
    status: 200,
    body: await subtitleEvidence(store, current, { titleId, episodeId, fileId: fileId! }, fresh),
  }
}
