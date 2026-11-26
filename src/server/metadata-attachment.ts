/**
 * Reviewed attachment of TMDB series identity and episode metadata to ONE
 * previously local series (no provider identity, local filename numbering).
 *
 * The ordinary import (`importMetadata`) keeps refusing such a series. Here a
 * native administrator picks an explicit TMDB series id, sees bounded provider
 * facts, and decides EVERY provider episode explicitly: link it to one exact
 * existing native episode id, or leave it unlinked. Nothing is preselected or
 * guessed from numbers. Native episode ids, seasons, numbers, files, progress,
 * history, requests, collections, favourites, labels, subtitles and the
 * native name, year and age classification never change.
 *
 *  - `metadata_attachment_previews`: expiring digest-bound reviews; nothing
 *    else is written until the same administrator confirms one exactly.
 *  - `metadata_attachments`: the reviewed mode of an attached title.
 *  - `metadata_attachment_episodes`: the immutable provider-episode → native
 *    episode decisions (null = deliberately unlinked), one-to-one.
 *  - `metadata_attachment_changes`: append-only audit with before/after facts.
 *  The last three refuse UPDATE and DELETE (triggers).
 *
 * After attachment, provider season loading is frozen for the series
 * (`loadSeason` refuses, automatic acquisition skips it), refresh updates
 * title-level facts only, and offline history import requires its own explicit
 * source-item episode review; these historical coordinates are not authority. See docs/metadata-attachment.md.
 *
 * Later provider episodes are added by reviewed, append-only extension
 * generations (metadata-attachment-extensions.ts); `attachedProviderEpisode`
 * and the summary read the effective union (metadata-attachment-effective.ts).
 */
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  METADATA_ATTACHMENT_LIMITS as LIMITS,
  type AttachmentContext,
  type AttachmentEffective,
  type AttachmentPreview,
  type AttachmentReceipt,
  type AttachmentRecord,
  type NativeEpisodeFact,
  type ProviderSeasonFact,
  type ProviderSeriesFacts,
} from '../lib/metadata-attachment.ts'
import { Store, digest, fail, id, type Row } from './store.ts'
import { requireManager, titleRow } from './domain.ts'
import { checkpoint } from './execution.ts'
import { image, provider, providerDetails, seasons, text, year } from './metadata.ts'
import { matchingSignature } from './series-matching.ts'
import {
  effectiveCounts,
  effectiveDecisions,
  effectiveRevision,
  ensureEpisodeIdSchema,
  extensionDecision,
  generations,
  latestGeneration,
} from './metadata-attachment-effective.ts'

const PREVIEW_MS = LIMITS.previewMinutes * 60000
const REPLAY_MS = LIMITS.replayHours * 3600000
export const ATTACHED_SEASON_MESSAGE =
  'This series was linked through a reviewed episode attachment. Provider seasons are not loaded, because their numbering would be read as native episodes. Native episodes and files are unchanged; new provider episodes need a separate review.'

const ensured = new WeakSet<Store>()
/** Idempotent; side tables only. Never changes existing rows. */
export function ensureAttachmentSchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS metadata_attachments (
      title_id TEXT PRIMARY KEY REFERENCES titles(id),
      provider_id INTEGER NOT NULL UNIQUE,
      change_id TEXT NOT NULL UNIQUE,
      actor_id TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS metadata_attachment_episodes (
      title_id TEXT NOT NULL REFERENCES titles(id),
      provider_season INTEGER NOT NULL, provider_episode INTEGER NOT NULL,
      provider_name TEXT NOT NULL,
      episode_id TEXT REFERENCES episodes(id),
      native_season INTEGER, native_number INTEGER,
      name_before TEXT, name_after TEXT,
      change_id TEXT NOT NULL,
      PRIMARY KEY(title_id,provider_season,provider_episode)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS metadata_attachment_episodes_target
      ON metadata_attachment_episodes(title_id,episode_id) WHERE episode_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS metadata_attachment_changes (
      id TEXT PRIMARY KEY, title_id TEXT NOT NULL, provider_id INTEGER NOT NULL,
      provider_name TEXT NOT NULL,
      actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL, preview_id TEXT NOT NULL UNIQUE,
      native_revision TEXT NOT NULL, provider_digest TEXT NOT NULL,
      before TEXT NOT NULL, after TEXT NOT NULL,
      linked INTEGER NOT NULL, unlinked INTEGER NOT NULL,
      evidence TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS metadata_attachment_changes_title ON metadata_attachment_changes(title_id,at);
    CREATE TABLE IF NOT EXISTS metadata_attachment_previews (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      title_id TEXT NOT NULL, provider_id INTEGER NOT NULL, provider_digest TEXT NOT NULL,
      native_revision TEXT NOT NULL, title_state TEXT NOT NULL, source_signature TEXT NOT NULL,
      configuration TEXT NOT NULL, payload TEXT NOT NULL, evidence TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER, change_id TEXT
    );
    CREATE INDEX IF NOT EXISTS metadata_attachment_previews_profile ON metadata_attachment_previews(profile_id,created_at);
  `)
  for (const table of [
    'metadata_attachments',
    'metadata_attachment_episodes',
    'metadata_attachment_changes',
  ])
    store.db.exec(`
      CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
        BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;
      CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
        BEGIN SELECT RAISE(ABORT,'Reviewed metadata attachments are immutable.'); END;
    `)
  // Additive: stable provider episode ids for new attachments (separate table).
  ensureEpisodeIdSchema(store)
  // Created inside a transaction that may still roll back: check again next time.
  if (!store.db.isTransaction) ensured.add(store)
}
const present = (store: Store) =>
  ensured.has(store) ||
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='metadata_attachments'")

// ---------------------------------------------------------------- integration

/** Whether this title is in reviewed-attachment mode. Read-only: creates nothing. */
export function attachedSeries(store: Store, titleId: string) {
  return (
    present(store) && !!store.one('SELECT 1 FROM metadata_attachments WHERE title_id=?', titleId)
  )
}

/**
 * Historical attachment decision for a provider coordinate, across the
 * original attachment and every reviewed extension generation. This does not
 * establish current provider order and must not authorize offline history.
 * How that coordinate was reviewed against a native episode: `null` when the series is not attached (ordinary rules
 * apply), otherwise the reviewed decision. `unlinked` and `unknown` never fall
 * back to the native episode with the same season/number.
 */
export function attachedProviderEpisode(
  store: Store,
  titleId: string,
  season: number,
  episode: number,
): null | { state: 'linked'; episodeId: string } | { state: 'unlinked' | 'unknown' } {
  if (!attachedSeries(store, titleId)) return null
  const row = store.one(
    'SELECT episode_id FROM metadata_attachment_episodes WHERE title_id=? AND provider_season=? AND provider_episode=?',
    titleId,
    season,
    episode,
  )
  const decided = row ?? extensionDecision(store, titleId, season, episode)
  if (!decided) return { state: 'unknown' }
  return decided.episode_id
    ? { state: 'linked', episodeId: decided.episode_id }
    : { state: 'unlinked' }
}

// ------------------------------------------------------------------ authority

export function requireAdmin(store: Store, profile: Profile) {
  requireManager(store, profile, true)
}
export function seriesTitle(store: Store, profile: Profile, titleId: string) {
  const title = titleRow(store, profile, titleId)
  if (title.kind !== 'series') fail(400, 'Reviewed episode attachment belongs to a series.')
  return title
}
export const configured = (store: Store) => !!store.options.metadataToken
/** The provider configuration a review was prepared under; never includes the credential. */
export const configuration = (store: Store) =>
  digest(
    JSON.stringify([
      configured(store),
      store.options.metadataLanguage || 'en',
      store.options.metadataCountry || 'PT',
      store.options.metadataBaseUrl || '',
    ]),
  )

// ---------------------------------------------------------------- native state

export function nativeEpisodes(store: Store, titleId: string): NativeEpisodeFact[] {
  return store
    .all(
      `SELECT e.id,e.season,e.number,e.name,
         EXISTS(SELECT 1 FROM files f WHERE f.episode_id=e.id AND f.present=1) has_file
       FROM episodes e WHERE e.title_id=? ORDER BY e.season,e.number,e.id LIMIT ?`,
      titleId,
      LIMITS.nativeEpisodes + 1,
    )
    .map((e) => ({
      id: e.id,
      season: e.season,
      number: e.number,
      name: e.name,
      hasFile: !!e.has_file,
    }))
}
export const nativeRevision = (titleId: string, episodes: NativeEpisodeFact[]) =>
  digest(
    JSON.stringify([
      'native-episodes-v1',
      titleId,
      episodes.map((e) => [e.id, e.season, e.number, e.name]),
    ]),
  ).slice(0, 32)
/** Every stored title fact the attachment reads or writes, plus classification locks. */
export function titleState(store: Store, title: Row) {
  return digest(
    JSON.stringify([
      title.name,
      title.kind,
      title.year,
      title.overview,
      title.genres,
      title.age_rating,
      title.duration,
      title.poster,
      title.backdrop,
      title.external_ids,
      !!store.one('SELECT 1 FROM title_overrides WHERE title_id=?', title.id),
    ]),
  )
}

/** Why this title cannot be attached now, or null. */
function ineligible(store: Store, title: Row, episodes: NativeEpisodeFact[]): string | null {
  if (title.kind !== 'series') return 'Reviewed episode attachment belongs to a series.'
  if (attachedSeries(store, title.id))
    return 'This series already has a reviewed provider attachment. Replacing it is not supported.'
  if (store.one('SELECT 1 FROM title_metadata WHERE title_id=?', title.id))
    return 'This series already has a provider identity. Refresh it instead; replacing an established identity is not supported here.'
  if (store.one('SELECT 1 FROM title_seasons WHERE title_id=? LIMIT 1', title.id))
    return 'This series has stored provider season summaries, so it is not a local series.'
  if (!episodes.length)
    return 'This series has no local episodes. Link its metadata with the ordinary match instead.'
  if (episodes.length > LIMITS.nativeEpisodes)
    return `This series has more than ${LIMITS.nativeEpisodes} native episodes, more than one review supports.`
  if (!configured(store)) return 'Movie and series metadata is not configured on this server.'
  return null
}
function requireEligible(store: Store, title: Row, episodes: NativeEpisodeFact[], status = 409) {
  const reason = ineligible(store, title, episodes)
  if (reason) fail(reason.includes('not configured') ? 503 : status, reason)
}
/** One provider series identity belongs to at most one native title. */
export function ownership(store: Store, titleId: string, providerId: number, external: unknown) {
  const owned =
    store.one(
      "SELECT title_id FROM title_metadata WHERE kind='series' AND provider_id=? AND title_id<>?",
      providerId,
      titleId,
    ) ||
    (present(store) &&
      store.one(
        'SELECT title_id FROM metadata_attachments WHERE provider_id=? AND title_id<>?',
        providerId,
        titleId,
      )) ||
    store.one(
      `SELECT id FROM titles WHERE kind='series' AND id<>? AND json_valid(external_ids)
       AND CAST(json_extract(external_ids,'$.tmdb') AS TEXT)=?`,
      titleId,
      String(providerId),
    )
  if (owned) fail(409, 'This provider identity is already linked to another native title.')
  let ids: Row = {}
  try {
    ids = JSON.parse(String(external ?? '{}')) ?? {}
  } catch {}
  if (ids.tmdb != null && Number(ids.tmdb) !== providerId)
    fail(409, 'This series already records a different TMDB identity.')
}

// --------------------------------------------------------------- provider facts

export type Payload = {
  providerName: string
  details: Row
  overview: string
  genres: string[]
  poster: string
  backdrop: string
  imdb: string
  episodes: Record<string, string>
  /**
   * Stable provider episode id per coordinate, only when the provider listed a
   * valid unique id for EVERY episode (otherwise null; absent in older reviews).
   */
  ids?: Record<string, number> | null
}
export const coordinate = (season: number, episode: number) => `${season}:${episode}`
const stableId = (value: unknown) =>
  Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 2147483647
    ? (value as number)
    : null

/** Bounded provider facts: series details plus every listed season. Writes nothing. */
export async function gather(
  store: Store,
  providerId: number,
): Promise<{ facts: ProviderSeriesFacts; payload: Payload }> {
  const data = await provider(store, `tv/${providerId}`, {
    append_to_response: 'credits,content_ratings,videos,external_ids',
  })
  checkpoint(store)
  if (data.id !== providerId || data.adult === true)
    fail(404, 'This series is not available from the metadata provider.')
  const name = text(data.name, 300)
  if (!name) fail(502, 'The provider returned incomplete series metadata.')
  const country = store.options.metadataCountry || 'PT'
  const { rating, details, genres, imdb } = providerDetails(data, 'series', country)
  const listed = seasons(data)
  if (listed.length > LIMITS.seasons)
    fail(
      422,
      `This series has more than ${LIMITS.seasons} provider seasons, more than one review supports.`,
    )
  const numbers = [...new Set<number>(listed.map((s: Row) => s.season_number))].sort(
    (a, b) => a - b,
  )
  if (numbers.length !== listed.length)
    fail(502, 'The provider returned unexpected season metadata.')
  const result: ProviderSeasonFact[] = []
  const names: Record<string, string> = {}
  const ids: Record<string, number> = {}
  let complete = true
  let total = 0
  for (const number of numbers) {
    const summary = listed.find((s: Row) => s.season_number === number)
    if (!summary.episode_count) continue
    const season = await provider(store, `tv/${providerId}/season/${number}`)
    checkpoint(store)
    if (season.season_number !== number || !Array.isArray(season.episodes))
      fail(502, 'The provider returned unexpected season metadata.')
    if (season.episodes.length > LIMITS.episodesPerSeason)
      fail(422, `A provider season has more than ${LIMITS.episodesPerSeason} episodes.`)
    const episodes = []
    for (const ep of season.episodes) {
      if (!Number.isSafeInteger(ep?.episode_number) || ep.episode_number < 1) continue
      const key = coordinate(number, ep.episode_number)
      if (key in names) fail(502, 'The provider listed one episode twice.')
      const episodeName = text(ep.name, 300) || `Episode ${ep.episode_number}`
      names[key] = episodeName
      const stable = stableId(ep.id)
      if (stable === null) complete = false
      else ids[key] = stable
      const air = text(ep.air_date, 10)
      episodes.push({
        number: ep.episode_number,
        name: episodeName,
        airDate: /^\d{4}-\d{2}-\d{2}$/.test(air) ? air : null,
      })
    }
    episodes.sort((a, b) => a.number - b.number)
    total += episodes.length
    if (total > LIMITS.providerEpisodes)
      fail(422, `This series has more than ${LIMITS.providerEpisodes} provider episodes.`)
    if (episodes.length)
      result.push({ number, name: text(summary.name, 200) || `Season ${number}`, episodes })
  }
  if (!total) fail(422, 'The provider lists no episodes for this series.')
  if (new Set(Object.values(ids)).size !== Object.keys(ids).length) complete = false
  const { refreshedAt: _refreshed, ...stable } = details
  const payload: Payload = {
    providerName: name,
    details: stable,
    overview: text(data.overview),
    genres,
    poster: image(data.poster_path),
    backdrop: image(data.backdrop_path, 'w1280'),
    imdb,
    episodes: names,
    ids: complete ? ids : null,
  }
  const facts: ProviderSeriesFacts = {
    providerId,
    providerDigest: '',
    name,
    originalName: details.originalName,
    year: year(data.first_air_date),
    originalLanguage: details.originalLanguage,
    certification: { label: rating.label, country },
    overview: payload.overview.slice(0, 600),
    genres,
    seasons: result,
    episodeCount: total,
  }
  facts.providerDigest = digest(
    JSON.stringify(['tmdb-series-v1', providerId, facts.year, payload, result]),
  )
  return { facts, payload }
}

// ---------------------------------------------------------------------- reads

/** Why new provider episodes cannot be reviewed for this attached title now, or null. No provider contact. */
export function extensionIneligible(
  store: Store,
  title: Row,
  episodes: NativeEpisodeFact[],
): string | null {
  if (title.kind !== 'series') return 'Reviewed episode attachment belongs to a series.'
  const attachment = present(store)
    ? store.one('SELECT provider_id FROM metadata_attachments WHERE title_id=?', title.id)
    : null
  if (!attachment) return 'This series has no reviewed provider attachment to extend.'
  const metadata = store.one(
    'SELECT provider_id,kind FROM title_metadata WHERE title_id=?',
    title.id,
  )
  let ids: Row = {}
  try {
    ids = JSON.parse(String(title.external_ids ?? '{}')) ?? {}
  } catch {}
  if (
    !metadata ||
    metadata.kind !== 'series' ||
    metadata.provider_id !== attachment.provider_id ||
    (ids.tmdb != null && Number(ids.tmdb) !== attachment.provider_id)
  )
    return 'The stored provider identity no longer matches the reviewed attachment, so it cannot be extended.'
  if (store.one('SELECT 1 FROM title_seasons WHERE title_id=? LIMIT 1', title.id))
    return 'This series has stored provider season summaries, so its episodes cannot be extended by review.'
  if (!episodes.length) return 'This series has no local episodes to link.'
  if (episodes.length > LIMITS.nativeEpisodes)
    return `This series has more than ${LIMITS.nativeEpisodes} native episodes, more than one review supports.`
  if (!configured(store)) return 'Movie and series metadata is not configured on this server.'
  const used = new Set(
    effectiveDecisions(store, title.id)
      .map((d) => d.episodeId)
      .filter(Boolean),
  )
  if (episodes.every((e) => used.has(e.id)))
    return 'Every Lantern episode of this series is already linked to a provider episode.'
  return null
}

function effective(store: Store, title: Row, episodes: NativeEpisodeFact[]): AttachmentEffective {
  const decisions = effectiveDecisions(store, title.id)
  const used = decisions.filter((d) => d.episodeId).map((d) => d.episodeId!)
  const reason = extensionIneligible(store, title, episodes)
  const latest = latestGeneration(store, title.id)
  return {
    revision: effectiveRevision(store, title.id),
    generation: latest,
    generationCount: latest,
    linked: used.length,
    unlinked: decisions.length - used.length,
    usedEpisodeIds: used,
    extensionLinks: decisions
      .filter((d) => d.generation > 0)
      .map((d) => ({
        providerSeason: d.season,
        providerEpisode: d.episode,
        providerName: d.savedName,
        episodeId: d.episodeId,
        generation: d.generation,
      })),
    generations: generations(store, title.id, LIMITS.generationHistory),
    baselineRequired: decisions.some((d) => d.generation === 0 && d.providerEpisodeId === null),
    extendable: !reason,
    reason,
  }
}

function record(store: Store, title: Row, episodes: NativeEpisodeFact[]): AttachmentRecord | null {
  if (!present(store)) return null
  const titleId = title.id
  const row = store.one(
    `SELECT c.*,p.name actor_name FROM metadata_attachments a JOIN metadata_attachment_changes c ON c.id=a.change_id
     LEFT JOIN profiles p ON p.id=c.actor_id WHERE a.title_id=?`,
    titleId,
  )
  if (!row) return null
  return {
    changeId: row.id,
    providerId: row.provider_id,
    providerName: row.provider_name,
    at: row.at,
    actorName: row.actor_name ?? null,
    evidence: row.evidence,
    linked: row.linked,
    unlinked: row.unlinked,
    links: store
      .all(
        'SELECT * FROM metadata_attachment_episodes WHERE title_id=? AND change_id=? ORDER BY provider_season,provider_episode',
        titleId,
        row.id,
      )
      .map((l) => ({
        providerSeason: l.provider_season,
        providerEpisode: l.provider_episode,
        providerName: l.provider_name,
        episodeId: l.episode_id ?? null,
      })),
    effective: effective(store, title, episodes),
  }
}

/** The attachment state of one title for its administrator. Writes nothing. */
export function attachmentContext(store: Store, profile: Profile, titleId: string) {
  requireAdmin(store, profile)
  const title = seriesTitle(store, profile, titleId)
  const episodes = nativeEpisodes(store, title.id)
  const reason = ineligible(store, title, episodes)
  const context: AttachmentContext = {
    titleId: title.id,
    titleName: title.name,
    configured: configured(store),
    eligible: !reason,
    reason,
    nativeRevision: nativeRevision(title.id, episodes),
    episodes: episodes.slice(0, LIMITS.nativeEpisodes),
    attachment: record(store, title, episodes),
  }
  return context
}

/**
 * Fetches bounded provider facts for one explicit TMDB series id. Authority,
 * age access, eligibility and identity ownership are checked before and again
 * after the provider waits. Writes nothing.
 */
export async function attachmentFacts(
  store: Store,
  fresh: () => Profile,
  titleId: string,
  providerId: number,
) {
  const check = () => {
    const profile = fresh()
    requireAdmin(store, profile)
    const title = seriesTitle(store, profile, titleId)
    requireEligible(store, title, nativeEpisodes(store, title.id))
    ownership(store, title.id, providerId, title.external_ids)
  }
  check()
  const { facts } = await gather(store, providerId)
  check()
  return facts
}

// -------------------------------------------------------------------- preview

const key = z.string().min(1).max(100)
const season = z.number().int().min(0).max(999)
const episode = z.number().int().min(1).max(100000)
export const attachmentPreviewSchema = z
  .object({
    providerId: z.number().int().positive().max(2147483647),
    providerDigest: z.string().regex(/^[a-f0-9]{64}$/),
    nativeRevision: z.string().regex(/^[a-f0-9]{32}$/),
    links: z
      .array(z.object({ season, episode, episodeId: key }).strict())
      .max(LIMITS.providerEpisodes),
    unlinked: z.array(z.object({ season, episode }).strict()).max(LIMITS.providerEpisodes),
    evidence: z.string().trim().min(LIMITS.evidenceMin).max(LIMITS.evidenceMax),
  })
  .strict()
export const attachmentConfirmSchema = z
  .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), acknowledge: z.literal(true) })
  .strict()
const previewIdPattern = /^[a-f0-9]{32}$/
export function valid<T>(schema: z.ZodType<T>, input: unknown, message: string): T {
  const result = schema.safeParse(input)
  return result.success ? result.data : fail(400, message)
}
/** Show exact image identities while keeping private/unsupported addresses private. */
function artwork(value: unknown) {
  if (typeof value !== 'string' || !value) return null
  let previewUrl: string | null = null
  if (/^\/(?:posters|art)\/[a-zA-Z0-9_-]+\.(?:svg|png|jpe?g|webp)$/.test(value)) previewUrl = value
  else {
    try {
      const url = new URL(value)
      if (
        url.origin === 'https://image.tmdb.org' &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        /^\/t\/p\/(?:original|w\d{2,4})\/[a-zA-Z0-9_.-]+$/.test(url.pathname)
      )
        previewUrl = url.href
    } catch {
      /* An opaque identity still makes a private image change explicit. */
    }
  }
  return { identity: digest(value).slice(0, 32), previewUrl }
}
const facts = (title: Row, details: Row | null) => {
  let ids: Row = {}
  try {
    ids = JSON.parse(title.external_ids) ?? {}
  } catch {}
  let genres: string[] = []
  try {
    genres = JSON.parse(title.genres)
  } catch {}
  return {
    providerId: details ? Number(details.providerId) : null,
    name: title.name,
    year: title.year,
    overview: title.overview,
    genres: Array.isArray(genres) ? genres.filter((g) => typeof g === 'string') : [],
    ageRating: title.age_rating,
    artwork: !!(title.poster || title.backdrop),
    poster: artwork(title.poster),
    backdrop: artwork(title.backdrop),
    imdb: typeof ids.imdb === 'string' ? ids.imdb : null,
    originalLanguage: details ? String(details.originalLanguage ?? '') : '',
  }
}
/** The stored title fields after confirmation: native name, year, age and duration are kept. */
const written = (title: Row, payload: Payload) => {
  let ids: Row = {}
  try {
    ids = JSON.parse(title.external_ids) ?? {}
  } catch {}
  return {
    overview: payload.overview || title.overview,
    genres: payload.genres.length ? JSON.stringify(payload.genres) : title.genres,
    poster: payload.poster || title.poster,
    backdrop: payload.backdrop || title.backdrop,
    externalIds: JSON.stringify({
      ...ids,
      tmdb: payload.details.providerId,
      ...(payload.imdb ? { imdb: payload.imdb } : {}),
    }),
  }
}

/**
 * Reviews one attachment. Writes only an expiring review row; the title, its
 * episodes and every other record stay unchanged until the same administrator
 * confirms this exact review.
 */
export async function previewAttachment(
  store: Store,
  fresh: () => Profile,
  titleId: string,
  input: unknown,
  now = Date.now,
): Promise<AttachmentPreview> {
  ensureAttachmentSchema(store)
  const proposal = valid(
    attachmentPreviewSchema,
    input,
    'Check the provider episode decisions and try again.',
  )
  // Rechecked after the body and provider waits: rights, profile, age access,
  // eligibility, the native episode list and identity ownership.
  const check = () => {
    const profile = fresh()
    requireAdmin(store, profile)
    const title = seriesTitle(store, profile, titleId)
    const episodes = nativeEpisodes(store, title.id)
    requireEligible(store, title, episodes)
    if (nativeRevision(title.id, episodes) !== proposal.nativeRevision)
      fail(409, 'The native episode list changed. Reload it and review again.')
    ownership(store, title.id, proposal.providerId, title.external_ids)
    return { profile, title, episodes }
  }
  check()
  const gathered = await gather(store, proposal.providerId)
  const { profile, title, episodes } = check()
  if (gathered.facts.providerDigest !== proposal.providerDigest)
    fail(409, 'The provider facts changed. Load them again and review again.')
  const payload = gathered.payload
  const decided = new Set<string>()
  const targets = new Set<string>()
  const byId = new Map(episodes.map((e) => [e.id, e]))
  for (const decision of [...proposal.links, ...proposal.unlinked]) {
    const k = coordinate(decision.season, decision.episode)
    if (!(k in payload.episodes))
      fail(400, 'Every decision must name a provider episode of this series.')
    if (decided.has(k)) fail(400, 'Decide each provider episode once.')
    decided.add(k)
  }
  for (const link of proposal.links) {
    if (!byId.has(link.episodeId)) fail(400, 'Choose existing native episodes of this series.')
    if (targets.has(link.episodeId))
      fail(
        409,
        'One native episode can be linked to only one provider episode. Combined or split episodes need segment review.',
      )
    targets.add(link.episodeId)
  }
  if (decided.size !== Object.keys(payload.episodes).length)
    fail(400, 'Decide every provider episode: link it to a native episode or leave it unlinked.')
  if (!proposal.links.length) fail(400, 'Link at least one provider episode to a native episode.')
  const at = now(),
    previewId = id(),
    expiresAt = at + PREVIEW_MS,
    evidence = proposal.evidence.trim()
  const sort = <T extends { season: number; episode: number }>(list: T[]) =>
    [...list].sort((a, b) => a.season - b.season || a.episode - b.episode)
  const links = sort(proposal.links),
    unlinked = sort(proposal.unlinked)
  const state = titleState(store, title),
    sources = matchingSignature(store, title.id),
    config = configuration(store)
  const previewDigest = digest(
    JSON.stringify([
      'metadata-attachment-v1',
      previewId,
      profile.id,
      profile.accountId,
      title.id,
      proposal.providerId,
      gathered.facts.providerDigest,
      proposal.nativeRevision,
      state,
      sources,
      config,
      links.map((l) => [l.season, l.episode, l.episodeId]),
      unlinked.map((l) => [l.season, l.episode]),
      evidence,
      expiresAt,
    ]),
  )
  const after = written(title, payload)
  const count = (sql: string, ...args: string[]) => Number(store.one(sql, ...args)!.n)
  const preview: AttachmentPreview = {
    id: previewId,
    digest: previewDigest,
    createdAt: at,
    expiresAt,
    titleId: title.id,
    provider: {
      id: proposal.providerId,
      name: gathered.facts.name,
      originalName: gathered.facts.originalName,
      year: gathered.facts.year,
      certification: gathered.facts.certification,
    },
    before: facts(title, null),
    after: facts(
      {
        ...title,
        overview: after.overview,
        genres: after.genres,
        poster: after.poster,
        backdrop: after.backdrop,
        external_ids: after.externalIds,
      },
      payload.details,
    ),
    links: links.map((l) => {
      const native = byId.get(l.episodeId)!
      const providerName = payload.episodes[coordinate(l.season, l.episode)]
      return {
        providerSeason: l.season,
        providerEpisode: l.episode,
        providerName,
        episode: {
          id: native.id,
          season: native.season,
          number: native.number,
          nameBefore: native.name,
          nameAfter: providerName,
        },
      }
    }),
    unlinked: unlinked.map((l) => ({
      providerSeason: l.season,
      providerEpisode: l.episode,
      providerName: payload.episodes[coordinate(l.season, l.episode)],
    })),
    nativeOnly: episodes
      .filter((e) => !targets.has(e.id))
      .map(({ id, season, number, name }) => ({ id, season, number, name })),
    effects: {
      seasonLoadingPaused: true,
      libraryRuleNeeded: !store.one(
        "SELECT 1 FROM series_sources WHERE title_id=? AND kind='library' AND mode<>'review'",
        title.id,
      ),
      pendingDownloads: count(
        "SELECT COUNT(*) n FROM download_jobs WHERE title_id=? AND state IN ('submitting','unknown','downloading','validating')",
        title.id,
      ),
      activeRequests: count(
        'SELECT COUNT(*) n FROM interests WHERE title_id=? AND withdrawn=0',
        title.id,
      ),
      filesKept: count('SELECT COUNT(*) n FROM files WHERE title_id=? AND present=1', title.id),
    },
    evidence,
  }
  const stored = {
    payload,
    links: preview.links,
    unlinked: preview.unlinked,
    before: preview.before,
    after: preview.after,
    providerName: gathered.facts.name,
  }
  store.transaction(() => {
    // Reviews stay small: one pending review per profile and title, confirmed
    // reviews kept for repeated-request answers, at most 20 pending overall.
    store.run(
      'DELETE FROM metadata_attachment_previews WHERE expires_at<? AND (confirmed_at IS NULL OR confirmed_at<?)',
      at,
      at - REPLAY_MS,
    )
    store.run(
      'DELETE FROM metadata_attachment_previews WHERE profile_id=? AND title_id=? AND confirmed_at IS NULL',
      profile.id,
      title.id,
    )
    store.run(
      'DELETE FROM metadata_attachment_previews WHERE confirmed_at IS NULL AND id NOT IN (SELECT id FROM metadata_attachment_previews WHERE confirmed_at IS NULL ORDER BY created_at DESC LIMIT 19)',
    )
    store.run(
      `INSERT INTO metadata_attachment_previews (id,digest,profile_id,account_id,title_id,provider_id,provider_digest,native_revision,
         title_state,source_signature,configuration,payload,evidence,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      previewId,
      previewDigest,
      profile.id,
      profile.accountId,
      title.id,
      proposal.providerId,
      gathered.facts.providerDigest,
      proposal.nativeRevision,
      state,
      sources,
      config,
      JSON.stringify(stored),
      evidence,
      at,
      expiresAt,
    )
  })
  return preview
}

// -------------------------------------------------------------------- confirm

function receipt(store: Store, change: Row, replayed: boolean): AttachmentReceipt {
  const attachment = store.one(
    'SELECT change_id,provider_id FROM metadata_attachments WHERE title_id=?',
    change.title_id,
  )
  const metadata = store.one(
    'SELECT provider_id FROM title_metadata WHERE title_id=?',
    change.title_id,
  )
  // Additive: later reviewed extensions are reported separately; the
  // original receipt's own counts are never rewritten.
  const counts = attachment ? effectiveCounts(store, change.title_id) : null
  return {
    changeId: change.id,
    replayed,
    at: change.at,
    titleId: change.title_id,
    providerId: change.provider_id,
    providerName: change.provider_name,
    linked: change.linked,
    unlinked: change.unlinked,
    current: {
      providerId: metadata?.provider_id ?? null,
      attached: !!attachment,
      superseded:
        attachment?.change_id !== change.id || metadata?.provider_id !== change.provider_id,
      ...(counts && attachment?.change_id === change.id
        ? { extensions: counts.generation, linked: counts.linked, unlinked: counts.unlinked }
        : {}),
    },
  }
}

/**
 * Confirms one reviewed attachment inside a single transaction, after
 * rechecking the administrator's current rights and age access, the provider
 * configuration, eligibility, every stored title fact, the native episode
 * list, the series source revisions and identity ownership. Any difference
 * refuses with no writes. Confirming the same review again returns the
 * original receipt with `replayed: true` and the state as stored NOW.
 */
export function confirmAttachment(
  store: Store,
  fresh: () => Profile,
  titleId: string,
  previewId: string,
  input: unknown,
  now = Date.now(),
): AttachmentReceipt {
  ensureAttachmentSchema(store)
  if (typeof previewId !== 'string' || !previewIdPattern.test(previewId))
    fail(404, 'This review is unavailable. Review the attachment again.')
  const confirmation = valid(
    attachmentConfirmSchema,
    input,
    'Confirm that you checked every provider episode decision.',
  )
  return store.transaction(() => {
    const profile = fresh()
    requireAdmin(store, profile)
    const row =
      store.one(
        'SELECT * FROM metadata_attachment_previews WHERE id=? AND profile_id=? AND account_id=? AND title_id=?',
        previewId,
        profile.id,
        profile.accountId,
        titleId,
      ) ?? fail(404, 'This review is unavailable. Review the attachment again.')
    if (row.digest !== confirmation.digest)
      fail(409, 'This review does not match. Review the attachment again.')
    const title = seriesTitle(store, profile, row.title_id)
    if (row.confirmed_at !== null) {
      const change = store.one(
        'SELECT * FROM metadata_attachment_changes WHERE id=?',
        row.change_id,
      )
      return change
        ? receipt(store, change, true)
        : fail(404, 'This review is unavailable. Review the attachment again.')
    }
    if (row.expires_at <= now) fail(409, 'This review expired. Review the attachment again.')
    if (row.configuration !== configuration(store))
      fail(409, 'The metadata configuration changed since this review. Review it again.')
    const episodes = nativeEpisodes(store, title.id)
    requireEligible(store, title, episodes)
    if (titleState(store, title) !== row.title_state)
      fail(409, 'This series changed since this review. Review it again.')
    if (nativeRevision(title.id, episodes) !== row.native_revision)
      fail(409, 'The native episode list changed since this review. Review it again.')
    if (matchingSignature(store, title.id) !== row.source_signature)
      fail(409, 'This series’ source numbering changed since this review. Review it again.')
    ownership(store, title.id, row.provider_id, title.external_ids)
    const stored = JSON.parse(row.payload) as {
      payload: Payload
      links: AttachmentPreview['links']
      unlinked: AttachmentPreview['unlinked']
      before: AttachmentPreview['before']
      after: AttachmentPreview['after']
      providerName: string
    }
    const after = written(title, stored.payload)
    const changeId = id()
    const updated = store.run(
      'UPDATE titles SET overview=?,genres=?,poster=?,backdrop=?,external_ids=? WHERE id=?',
      after.overview,
      after.genres,
      after.poster,
      after.backdrop,
      after.externalIds,
      title.id,
    )
    if (Number(updated.changes) !== 1) fail(409, 'This series changed since this review.')
    store.run(
      'INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,?,?,?)',
      title.id,
      row.provider_id,
      'series',
      JSON.stringify({ ...stored.payload.details, refreshedAt: new Date(now).toISOString() }),
    )
    store.run(
      'INSERT INTO metadata_attachments (title_id,provider_id,change_id,actor_id,at) VALUES (?,?,?,?,?)',
      title.id,
      row.provider_id,
      changeId,
      profile.id,
      now,
    )
    for (const link of stored.links) {
      // Only the name; the id, season and number are part of the checked revision.
      const renamed = store.run(
        'UPDATE episodes SET name=? WHERE id=? AND title_id=? AND season=? AND number=?',
        link.episode.nameAfter,
        link.episode.id,
        title.id,
        link.episode.season,
        link.episode.number,
      )
      if (Number(renamed.changes) !== 1)
        fail(409, 'The native episode list changed since this review. Review it again.')
      store.run(
        `INSERT INTO metadata_attachment_episodes (title_id,provider_season,provider_episode,provider_name,episode_id,
           native_season,native_number,name_before,name_after,change_id) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        title.id,
        link.providerSeason,
        link.providerEpisode,
        link.providerName,
        link.episode.id,
        link.episode.season,
        link.episode.number,
        link.episode.nameBefore,
        link.episode.nameAfter,
        changeId,
      )
    }
    for (const left of stored.unlinked)
      store.run(
        `INSERT INTO metadata_attachment_episodes (title_id,provider_season,provider_episode,provider_name,episode_id,change_id)
         VALUES (?,?,?,?,NULL,?)`,
        title.id,
        left.providerSeason,
        left.providerEpisode,
        left.providerName,
        changeId,
      )
    // The reviewed facts carried a stable id for every provider episode: keep
    // them as evidence for later extensions. Older reviews have none.
    const ids = stored.payload.ids
    if (ids)
      for (const decided of [...stored.links, ...stored.unlinked]) {
        const value = ids[coordinate(decided.providerSeason, decided.providerEpisode)]
        if (value)
          store.run(
            'INSERT INTO metadata_attachment_episode_ids (title_id,provider_season,provider_episode,provider_episode_id,change_id) VALUES (?,?,?,?,?)',
            title.id,
            decided.providerSeason,
            decided.providerEpisode,
            value,
            changeId,
          )
      }
    store.run(
      `INSERT INTO metadata_attachment_changes (id,title_id,provider_id,provider_name,actor_id,actor_account_id,preview_id,
         native_revision,provider_digest,before,after,linked,unlinked,evidence,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      changeId,
      title.id,
      row.provider_id,
      stored.providerName,
      profile.id,
      profile.accountId,
      row.id,
      row.native_revision,
      row.provider_digest,
      JSON.stringify(stored.before),
      JSON.stringify(stored.after),
      stored.links.length,
      stored.unlinked.length,
      row.evidence,
      now,
    )
    store.run(
      'UPDATE metadata_attachment_previews SET confirmed_at=?,change_id=? WHERE id=?',
      now,
      changeId,
      row.id,
    )
    return receipt(
      store,
      store.one('SELECT * FROM metadata_attachment_changes WHERE id=?', changeId)!,
      false,
    )
  })
}

// --------------------------------------------------------------------- routes

/** Streams a JSON body with a hard byte limit; the common helper caps at 16 KiB. */
export async function boundedJson(request: Request, limit: number): Promise<unknown> {
  if (Number(request.headers.get('content-length')) > limit) fail(413, 'Request too large.')
  if (!request.body) return {}
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel().catch(() => {})
      fail(413, 'Request too large.')
    }
    chunks.push(value)
  }
  try {
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)) || '{}',
    )
  } catch {
    return fail(400, 'Check the fields and try again.')
  }
}

/** `metadata-attachment/titles/:titleId[/provider/:providerId|/previews[/:id/confirm]]`. */
export async function routeMetadataAttachment(context: {
  store: Store
  fresh: () => Profile
  method: string
  path: string
  request: Request
}): Promise<{ status: number; body: unknown } | null> {
  const { store, fresh, method, path, request } = context
  const match =
    /^metadata-attachment\/titles\/([^/]{1,100})(?:\/(provider)\/(\d{1,10})|\/(previews)(?:\/([^/]{1,100})\/(confirm))?)?$/.exec(
      path,
    )
  if (!match) return null
  const [, titleId, providerPart, providerId, previews, previewId, confirm] = match
  if (!providerPart && !previews) {
    if (method !== 'GET') fail(404, 'Unknown attachment endpoint.')
    return { status: 200, body: attachmentContext(store, fresh(), titleId) }
  }
  if (providerPart) {
    if (method !== 'GET') fail(404, 'Unknown attachment endpoint.')
    const value = Number(providerId)
    if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647)
      fail(400, 'Enter a TMDB series identifier.')
    return { status: 200, body: await attachmentFacts(store, fresh, titleId, value) }
  }
  if (method !== 'POST') fail(404, 'Unknown attachment endpoint.')
  if (!confirm) {
    const input = await boundedJson(request, LIMITS.bodyBytes)
    return { status: 201, body: await previewAttachment(store, fresh, titleId, input) }
  }
  if (!previewIdPattern.test(previewId))
    fail(404, 'This review is unavailable. Review the attachment again.')
  const input = await boundedJson(request, 4096)
  return { status: 200, body: confirmAttachment(store, fresh, titleId, previewId, input) }
}
