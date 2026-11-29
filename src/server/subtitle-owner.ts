/**
 * Reviewed subtitle owner requests: exact-file generation, repair and problem
 * reports through the existing Subtitler owner's opt-in `subtitler requests`
 * interface (scoped-requests-v1). See docs/subtitle-owner.md.
 *
 * Off by default (operator configuration), then off again until a native
 * administrator turns the reviewed policy on for the owner revision it saw.
 * Clients send native ids only; Lantern maps the exact file and caption to
 * owner paths through explicit validated prefixes, binds every identity, takes
 * a durable source claim and keeps it, with the per-request lifetime lock, until
 * the owner and every helper it started have provably closed. Lantern never
 * writes owner tables, never retries, and never changes playback, history,
 * progress, catalogue bindings or caption rows; owner output reaches playback
 * only through the ordinary library scan.
 */
import { createHash, randomBytes } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { isAbsolute, join, posix } from 'node:path'
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  SUBTITLE_OWNER_ACTIONS,
  SUBTITLE_OWNER_EVIDENCE,
  SUBTITLE_OWNER_METHODS,
  SUBTITLE_OWNER_REASONS,
  type SubtitleOwnerAffected,
  type SubtitleOwnerEvidence,
  type SubtitleOwnerFileChoices,
  type SubtitleOwnerMethod,
  type SubtitleOwnerRequest,
  type SubtitleOwnerRequestPage,
  type SubtitleOwnerState,
  type SubtitleOwnerStatus,
} from '../lib/subtitle-owner.ts'
import { Store, fail, type Row } from './store.ts'
import { profileDto, requireManager } from './domain.ts'
import { acquireMediaClaim, type MediaClaim } from './media-claims.ts'
import { mediaRoots, inside } from './media-paths.ts'
import { sourceScope } from './source-claims.ts'
import {
  authorize,
  current,
  readCaption,
  same,
  toLocal,
  toOwner,
  validateOwnerMappings,
  type Identity,
  type SubtitleEvidenceMapping,
  type SubtitleItem,
  type SubtitleOwnerPathMap,
} from './subtitle-evidence.ts'
import {
  LifetimeBusy,
  LifetimeLock,
  callOwner,
  lifetimeQuiescent,
  validOwnerOptions,
  type LifetimeIdentity,
  type OwnerOutcome,
  type OwnerProcessOptions,
  type OwnerReply,
} from './subtitle-owner-process.ts'

// ------------------------------------------------------------ configuration

export type SubtitleOwnerOptions = {
  /** Absolute path of the `subtitler` executable. */
  command: string
  /** Absolute path of the owner's configuration file. */
  config: string
  /** Absolute Lantern-owned directory for per-request lifetime locks. */
  state: string
  mappings?: SubtitleEvidenceMapping[]
  /** Operator environment variable names the owner configuration may expand. */
  environment?: string[]
  configurationError?: string
}

/**
 *   LANTERN_SUBTITLE_OWNER_COMMAND=/usr/local/bin/subtitler
 *   LANTERN_SUBTITLE_OWNER_CONFIG=/srv/subtitler/config.yaml
 *   LANTERN_SUBTITLE_OWNER_STATE=/srv/lantern/subtitle-owner
 *   LANTERN_SUBTITLE_OWNER_PATH_MAP=/movies=/srv/media/movies;/tv=/srv/media/tv (or JSON)
 *   LANTERN_SUBTITLE_OWNER_ENV=OPENAI_API_KEY,RADARR_API_KEY (names only)
 * Unset command: feature off. Anything malformed: configured but unavailable.
 */
export function subtitleOwnerOptionsFromEnv(
  env: Record<string, string | undefined>,
): SubtitleOwnerOptions | undefined {
  const command = env.LANTERN_SUBTITLE_OWNER_COMMAND?.trim()
  if (!command) return undefined
  const options: SubtitleOwnerOptions = {
    command,
    config: env.LANTERN_SUBTITLE_OWNER_CONFIG?.trim() ?? '',
    state: env.LANTERN_SUBTITLE_OWNER_STATE?.trim() ?? '',
  }
  const names = env.LANTERN_SUBTITLE_OWNER_ENV?.trim()
  if (names) {
    options.environment = names.split(',').map((n) => n.trim())
    if (options.environment.some((n) => !/^[A-Z][A-Z0-9_]{0,63}$/.test(n)))
      return { ...options, configurationError: 'LANTERN_SUBTITLE_OWNER_ENV is malformed.' }
  }
  const raw = env.LANTERN_SUBTITLE_OWNER_PATH_MAP?.trim()
  if (!raw) return options
  try {
    options.mappings = raw.startsWith('[')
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
    return options
  } catch {
    return { ...options, configurationError: 'LANTERN_SUBTITLE_OWNER_PATH_MAP is malformed.' }
  }
}

type Setup = {
  process: OwnerProcessOptions
  state: string
  map: SubtitleOwnerPathMap
}

function setup(store: Store): Setup | null | 'invalid' {
  const options = (store.options as { subtitleOwner?: SubtitleOwnerOptions }).subtitleOwner
  if (!options) return null
  if (options.configurationError) return 'invalid'
  const process = {
    command: options.command,
    config: options.config,
    environment: options.environment ?? [],
  }
  const state = options.state
  if (
    !isAbsolute(state) ||
    state.includes('\0') ||
    posix.normalize(state) !== state ||
    state === '/' ||
    mediaRoots(store).some((root) => inside(root, state) || inside(state, root)) ||
    !validOwnerOptions(process)
  )
    return 'invalid'
  const map = validateOwnerMappings(options.mappings)
  if (map === 'invalid') return 'invalid'
  return { process, state, map }
}

// ------------------------------------------------------------------- schema

const SUBTITLE_OWNER_SCHEMA = `
    CREATE TABLE IF NOT EXISTS subtitle_owner_policy (
      id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL CHECK(state IN ('off','on')),
      revision INTEGER NOT NULL, owner_revision TEXT, reason TEXT,
      profile_id TEXT, account_id TEXT, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS subtitle_owner_policy_events (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, action TEXT NOT NULL, state TEXT NOT NULL,
      owner_revision TEXT, profile_id TEXT, account_id TEXT, reason TEXT, at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS subtitle_owner_requests (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      title_id TEXT NOT NULL, episode_id TEXT, file_id TEXT NOT NULL, caption_id TEXT,
      action TEXT NOT NULL, language TEXT NOT NULL, reason TEXT NOT NULL, methods TEXT NOT NULL,
      paid_allowed INTEGER NOT NULL, ceiling_microusd TEXT NOT NULL,
      input_digest TEXT NOT NULL, owner_request TEXT NOT NULL, owner_digest TEXT,
      binding TEXT NOT NULL, review TEXT, digest TEXT,
      state TEXT NOT NULL CHECK(state IN ('previewing','reviewed','running','completed','failed','refused','cancelled','interrupted','unknown','expired')),
      outcome TEXT, receipt TEXT, held INTEGER NOT NULL DEFAULT 0,
      claim_id TEXT, claim_owner TEXT,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS subtitle_owner_requests_file ON subtitle_owner_requests(file_id, created_at);
    CREATE INDEX IF NOT EXISTS subtitle_owner_requests_state ON subtitle_owner_requests(state);
    CREATE TABLE IF NOT EXISTS subtitle_owner_events (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL,
      state TEXT NOT NULL, profile_id TEXT, detail TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS subtitle_owner_events_immutable BEFORE UPDATE ON subtitle_owner_events
      BEGIN SELECT RAISE(ABORT, 'subtitle owner events are immutable'); END;
  `

const ready = new WeakSet<Store>()
export function ensureSubtitleOwnerSchema(store: Store) {
  if (ready.has(store)) return
  if (store.db.isTransaction)
    fail(503, 'Subtitle owner requests must be initialized before this transaction.')
  store.db.exec(SUBTITLE_OWNER_SCHEMA)
  ready.add(store)
}

/**
 * Restore contract (operations.ts island, inline there for the CLI): the
 * policy turns off for review again, unconfirmed reviews are forgotten,
 * requests that were running become `unknown` (the restored instance knows no
 * outcome and its claims were cleared). Confirmed receipts and audit stay.
 * Nothing is replayed.
 */
export const SUBTITLE_OWNER_RESTORE_SQL = [
  "DELETE FROM subtitle_owner_requests WHERE state IN ('previewing','reviewed')",
  "UPDATE subtitle_owner_requests SET state='unknown',outcome='restored_outcome_unknown',held=0,claim_id=NULL,claim_owner=NULL,updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state='running'",
  "INSERT INTO subtitle_owner_policy_events(id,revision,action,state,owner_revision,profile_id,account_id,reason,at) SELECT lower(hex(randomblob(16))),revision+1,'restored','off',owner_revision,NULL,NULL,'restored',CAST(strftime('%s','now') AS INTEGER)*1000 FROM subtitle_owner_policy WHERE state<>'off'",
  "UPDATE subtitle_owner_policy SET state='off',revision=revision+1,reason='restored',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state<>'off'",
]

// ----------------------------------------------------------------- helpers

const HEX32 = /^[a-f0-9]{32}$/,
  HEX64 = /^[a-f0-9]{64}$/,
  CODE = /^[a-z0-9_]{1,64}$/,
  LANGUAGE = /^[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?$/,
  MICROUSD = /^(0|[1-9][0-9]{0,12})$/
const REVIEW_TTL_MS = 10 * 60 * 1000
const SHORT_CALL_MS = 30000
const sha = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex')
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Row)[k])}`)
      .join(',')}}`
  return JSON.stringify(value)
}
const newId = () => randomBytes(16).toString('hex')
const fingerprint = (i: Identity) => `${i.dev}:${i.ino}:${i.size}:${i.mtimeNs}`
const identityJson = (i: Identity) => ({
  dev: String(i.dev),
  ino: String(i.ino),
  size: String(i.size),
  mtimeNs: String(i.mtimeNs),
})
const identityOf = (v: Row): Identity => ({
  dev: BigInt(v.dev),
  ino: BigInt(v.ino),
  size: BigInt(v.size),
  mtimeNs: BigInt(v.mtimeNs),
})
const object = (value: unknown): Row | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : null

/** The native administrator, fresh from the database (never an older in-memory profile). */
function profileById(store: Store, profileId: string): Profile | null {
  const row = store.one(
    `SELECT p.*, a.name account_name, a.age_limit account_age_limit, a.can_request account_can_request,
       a.can_record account_can_record FROM profiles p JOIN accounts a ON a.id=p.account_id
     WHERE p.id=? AND a.disabled=0 AND p.disabled=0`,
    profileId,
  )
  return row ? profileDto(row) : null
}
function requireAdmin(store: Store, actor: Profile) {
  if (actor.accountId === 'demo-household')
    fail(403, 'Demo profiles cannot manage subtitle owner requests.')
  requireManager(store, actor, true)
  return actor
}
function freshAdmin(store: Store, profileId: string) {
  const profile = profileById(store, profileId)
  if (!profile) fail(409, 'The administrator profile changed. Review this request again.')
  return requireAdmin(store, profile!)
}

function event(
  store: Store,
  requestId: string,
  kind: string,
  state: string,
  profileId: string | null,
  detail: Row = {},
) {
  store.run(
    'INSERT INTO subtitle_owner_events VALUES (?,?,?,?,?,?,?)',
    newId(),
    requestId,
    Date.now(),
    kind,
    state,
    profileId,
    JSON.stringify(detail),
  )
}

function layoutBlocked(store: Store, fileId: string) {
  const has = (table: string) =>
    !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table)
  // Reviewed range/multipart mappings own an immutable clipped caption map. A
  // new owner sidecar there needs its own attachment review (not implemented).
  if (
    has('combined_episode_sets') &&
    store.one('SELECT 1 FROM combined_episode_sets WHERE file_id=?', fileId)
  )
    return 'range_layout_unsupported'
  if (
    has('episode_part_members') &&
    store.one('SELECT 1 FROM episode_part_members WHERE file_id=?', fileId)
  )
    return 'parts_layout_unsupported'
  return null
}

// --------------------------------------------------------------- capabilities

type Capabilities = {
  ownerRevision: string
  languages: string[]
  methods: SubtitleOwnerMethod[]
  paid: { available: boolean; requestCeilingMaxMicrousd: string }
  dryRun: boolean
}
const capabilityCache = new WeakMap<Store, { at: number; value: Capabilities | string }>()

export function readCapabilities(reply: OwnerReply | null): Capabilities | string {
  if (!reply) return 'owner_unavailable'
  if (reply.ok !== true)
    return typeof reply.refusal === 'string' && CODE.test(reply.refusal)
      ? reply.refusal
      : 'owner_unavailable'
  const paid = object(reply.paid)
  if (
    reply.interface !== 'scoped-requests-v1' ||
    typeof reply.ownerRevision !== 'string' ||
    !HEX64.test(reply.ownerRevision) ||
    !Array.isArray(reply.languages) ||
    !reply.languages.every((l) => typeof l === 'string' && LANGUAGE.test(l)) ||
    !Array.isArray(reply.methods) ||
    !reply.methods.every((m) => (SUBTITLE_OWNER_METHODS as readonly unknown[]).includes(m)) ||
    typeof reply.dryRun !== 'boolean' ||
    !paid ||
    typeof paid.available !== 'boolean' ||
    typeof paid.requestCeilingMaxMicrousd !== 'string' ||
    !MICROUSD.test(paid.requestCeilingMaxMicrousd)
  )
    return 'unsupported_interface'
  return {
    ownerRevision: reply.ownerRevision,
    languages: reply.languages as string[],
    methods: reply.methods as SubtitleOwnerMethod[],
    paid: { available: paid.available, requestCeilingMaxMicrousd: paid.requestCeilingMaxMicrousd },
    dryRun: reply.dryRun,
  }
}

async function capabilities(store: Store, config: Setup, refresh = false) {
  const cached = capabilityCache.get(store)
  if (!refresh && cached && Date.now() - cached.at < 30000) return cached.value
  const outcome = await callOwner(config.process, {
    op: 'capabilities',
    request: { protocol: 1, op: 'capabilities' },
    timeoutMs: SHORT_CALL_MS,
    signal: store.lifecycle.signal,
  })
  const value = readCapabilities(outcome.reply)
  capabilityCache.set(store, { at: Date.now(), value })
  return value
}

function policy(store: Store) {
  ensureSubtitleOwnerSchema(store)
  return (
    store.one('SELECT * FROM subtitle_owner_policy WHERE id=1') ?? {
      state: 'off',
      revision: 0,
      owner_revision: null,
    }
  )
}

type Usable = { config: Setup; caps: Capabilities }
async function usable(store: Store): Promise<Usable> {
  const config = setup(store)
  if (config === null) fail(404, 'Subtitle owner requests are not configured on this server.')
  if (config === 'invalid')
    fail(503, 'The subtitle owner configuration is invalid. Ask the server operator to check it.')
  const caps = await capabilities(store, config as Setup)
  if (typeof caps === 'string')
    fail(503, 'The subtitle owner is not available with the supported request interface.')
  const current = policy(store)
  if (current.state !== 'on') fail(409, 'Subtitle owner requests are turned off.')
  if (current.owner_revision !== (caps as Capabilities).ownerRevision)
    fail(409, 'The subtitle owner changed. Review and turn requests on again.')
  if ((caps as Capabilities).dryRun) fail(409, 'The subtitle owner is in dry-run mode.')
  return { config: config as Setup, caps: caps as Capabilities }
}

export async function subtitleOwnerStatus(
  store: Store,
  fresh: () => Profile,
): Promise<SubtitleOwnerStatus> {
  requireAdmin(store, fresh())
  const config = setup(store)
  const current = policy(store)
  const base: SubtitleOwnerStatus = {
    configured: config !== null,
    available: false,
    reason:
      config === null ? 'not_configured' : config === 'invalid' ? 'configuration_invalid' : null,
    policy: { state: current.state, revision: Number(current.revision), ownerChanged: false },
    languages: [],
    methods: [],
    paid: { available: false, requestCeilingMaxMicrousd: '0' },
  }
  if (!config || config === 'invalid') return base
  const caps = await capabilities(store, config, true)
  requireAdmin(store, fresh())
  if (typeof caps === 'string') return { ...base, reason: caps }
  return {
    ...base,
    available: !caps.dryRun,
    reason: caps.dryRun ? 'owner_dry_run' : null,
    policy: {
      ...base.policy,
      ownerChanged: current.state === 'on' && current.owner_revision !== caps.ownerRevision,
    },
    languages: caps.languages,
    methods: caps.methods,
    paid: caps.paid,
  }
}

const policyBody = z
  .object({ state: z.enum(['on', 'off']), expectedRevision: z.number().int().min(0) })
  .strict()

export async function setSubtitleOwnerPolicy(store: Store, fresh: () => Profile, input: unknown) {
  const body = policyBody.safeParse(input)
  if (!body.success) fail(400, 'Check the fields and try again.')
  const { state, expectedRevision } = body.data!
  requireAdmin(store, fresh())
  let ownerRevision: string | null = null
  if (state === 'on') {
    const config = setup(store)
    if (!config || config === 'invalid')
      fail(409, 'The subtitle owner is not configured correctly.')
    const caps = await capabilities(store, config as Setup, true)
    if (typeof caps === 'string' || caps.dryRun)
      fail(409, 'The subtitle owner is not available with the supported request interface.')
    ownerRevision = (caps as Capabilities).ownerRevision
  }
  ensureSubtitleOwnerSchema(store)
  const result = store.transaction(() => {
    const actor = requireAdmin(store, fresh())
    const now = policy(store)
    if (Number(now.revision) !== expectedRevision)
      fail(409, 'The subtitle owner policy changed. Reload and review it again.')
    const revision = expectedRevision + 1,
      at = Date.now()
    store.run(
      `INSERT INTO subtitle_owner_policy(id,state,revision,owner_revision,reason,profile_id,account_id,updated_at)
       VALUES (1,?,?,?,'reviewed',?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,revision=excluded.revision,
       owner_revision=excluded.owner_revision,reason=excluded.reason,profile_id=excluded.profile_id,
       account_id=excluded.account_id,updated_at=excluded.updated_at`,
      state,
      revision,
      ownerRevision,
      actor.id,
      actor.accountId,
      at,
    )
    store.run(
      'INSERT INTO subtitle_owner_policy_events VALUES (?,?,?,?,?,?,?,?,?)',
      newId(),
      revision,
      state === 'on' ? 'enabled' : 'disabled',
      state,
      ownerRevision,
      actor.id,
      actor.accountId,
      'reviewed',
      at,
    )
    return { state, revision }
  })
  // Requests confirmed under an earlier decision are withdrawn at once: no
  // further permit is granted, and their owners see EOF before the next step.
  for (const [requestId, run] of running(store))
    if (!policyHolds(store, run.binding) && !run.abort.signal.aborted) {
      run.abort.abort()
      store.transaction(() =>
        event(store, requestId, 'policy_withdrawn', 'running', null, { revision: result.revision }),
      )
    }
  return result
}

// ------------------------------------------------------------------ choices

export async function subtitleOwnerChoices(
  store: Store,
  fresh: () => Profile,
  item: SubtitleItem,
): Promise<SubtitleOwnerFileChoices> {
  const actor = requireAdmin(store, fresh())
  const { config, caps } = await usable(store)
  const auth = authorize(store, requireAdmin(store, fresh()), item)
  void actor
  const blocked =
    layoutBlocked(store, item.fileId) ??
    (toOwner(config.map, auth.media) ? null : 'path_not_mapped')
  const labels = new Map(
    store
      .all('SELECT id,label FROM subtitles WHERE file_id=?', item.fileId)
      .map((r: Row) => [r.id as string, r.label as string]),
  )
  return {
    ...item,
    blocked,
    languages: caps.languages.map((language) => ({
      language,
      captions: auth.captions
        .filter((c) => c.language === language)
        .map((c) => ({ captionId: c.id, label: labels.get(c.id) ?? language })),
    })),
  }
}

// ------------------------------------------------------------------- review

const reviewBody = z
  .object({
    requestId: z.string().regex(HEX32),
    titleId: z.string().min(1).max(100),
    episodeId: z.string().min(1).max(100).nullable(),
    fileId: z.string().min(1).max(100),
    action: z.enum(SUBTITLE_OWNER_ACTIONS),
    language: z.string().regex(LANGUAGE),
    captionId: z.string().min(1).max(100).nullable(),
    reason: z.enum(SUBTITLE_OWNER_REASONS),
    methods: z.array(z.enum(SUBTITLE_OWNER_METHODS)).max(5),
    paid: z.object({ allowed: z.boolean(), ceilingMicrousd: z.string().regex(MICROUSD) }).strict(),
  })
  .strict()
type ReviewInput = z.infer<typeof reviewBody>

type Binding = {
  media: string
  ownerMedia: string
  identity: ReturnType<typeof identityJson>
  libraryId: string | null
  caption: null | {
    id: string
    path: string
    ownerPath: string
    sha256: string
    identity: ReturnType<typeof identityJson>
  }
  ownerRevision: string
  /**
   * The reviewed policy decision (subtitle_owner_policy.revision). Absent in
   * older rows: such a review can never be confirmed or granted a permit.
   */
  policyRevision?: number
  lock: string
  /** Absent in old staging rows: never sufficient evidence to retire a claim. */
  lockIdentity?: LifetimeIdentity
}

/**
 * The administrator's reviewed decision still stands: requests on, at exactly
 * the policy revision and owner revision this request was reviewed under.
 * Turning requests off, or back on (a new revision), withdraws older requests.
 */
function policyHolds(store: Store, binding: Binding) {
  const current = policy(store)
  return (
    typeof binding.policyRevision === 'number' &&
    current.state === 'on' &&
    Number(current.revision) === binding.policyRevision &&
    current.owner_revision === binding.ownerRevision
  )
}

/** Cheap, synchronous consistency of the request with today's catalogue and files. */
function bindingStillHolds(store: Store, actor: Profile, row: Row, binding: Binding) {
  const auth = authorize(store, actor, {
    titleId: row.title_id,
    episodeId: row.episode_id,
    fileId: row.file_id,
  })
  if (auth.media !== binding.media) return false
  const now = current(binding.media)
  if (!now || !same(now, identityOf(binding.identity))) return false
  if (layoutBlocked(store, row.file_id)) return false
  if (binding.caption) {
    const caption = auth.captions.find((c) => c.id === binding.caption!.id)
    if (!caption || caption.path !== binding.caption.path || caption.language !== row.language)
      return false
    const identity = current(binding.caption.path)
    if (!identity || !same(identity, identityOf(binding.caption.identity))) return false
  }
  return true
}

function ownerRequestFor(input: ReviewInput, caps: Capabilities, binding: Binding) {
  return {
    protocol: 1,
    op: 'preview',
    requestId: input.requestId,
    action: input.action,
    ownerRevision: caps.ownerRevision,
    source: { path: binding.ownerMedia, fingerprint: fingerprint(identityOf(binding.identity)) },
    language: input.language,
    caption: binding.caption
      ? {
          path: binding.caption.ownerPath,
          fingerprint: fingerprint(identityOf(binding.caption.identity)),
          sha256: binding.caption.sha256,
        }
      : null,
    reason: input.reason,
    methods: input.methods,
    paid: input.paid,
  }
}

const refusalText: Record<string, string> = {
  source_changed: 'The file changed, or the owner sees a different file. Rescan and review again.',
  source_not_owned: 'The subtitle owner does not manage this file yet.',
  owner_record_stale: 'The subtitle owner has not caught up with this file yet. Try again later.',
  caption_changed: 'The subtitle changed. Review it again.',
  caption_not_owned: 'This subtitle is not one the owner published. It cannot be repaired here.',
  caption_not_owner_output:
    'This subtitle is not one the owner published. It cannot be repaired here.',
  target_exists_unreviewed:
    'A subtitle file already occupies the owner’s destination for this language.',
  caption_record_present: 'The owner already has a subtitle for this language.',
  language_not_configured: 'The owner does not manage this language.',
  method_unavailable: 'A chosen method is not available in the owner.',
  owner_revision_changed: 'The subtitle owner changed. Review and turn requests on again.',
  paid_ceiling_above_operator_limit: 'The paid ceiling is above the operator’s limit.',
  report_already_pending: 'A problem report for this language is already pending in the owner.',
}

const refusalMessage = (code: string) =>
  refusalText[code] ??
  (code === 'owner_reply_lost' || code === 'owner_unavailable'
    ? 'The subtitle owner did not answer. Nothing was requested; review again.'
    : 'The subtitle owner refused this review. Nothing was changed.')

/** Owner preview → projected review, or a refusal code. Every path is checked. */
function readPreview(
  reply: OwnerReply,
  sent: ReturnType<typeof ownerRequestFor>,
  config: Setup,
  binding: Binding,
  captions: { id: string; path: string; language: string }[],
): { review: Row; ownerDigest: string; expiresAt: number } | string {
  if (reply.ok !== true)
    return typeof reply.refusal === 'string' && CODE.test(reply.refusal)
      ? reply.refusal
      : 'owner_refused'
  const review = object(reply.review)
  const source = object(review?.source),
    target = object(review?.target)
  if (
    reply.requestId !== sent.requestId ||
    typeof reply.digest !== 'string' ||
    !HEX64.test(reply.digest) ||
    reply.state !== 'previewed' ||
    typeof reply.expiresAt !== 'string' ||
    !/^[0-9]{1,16}$/.test(reply.expiresAt) ||
    !review ||
    review.ownerRevision !== sent.ownerRevision ||
    source?.path !== sent.source.path ||
    source?.fingerprint !== sent.source.fingerprint ||
    review.language !== sent.language ||
    !target ||
    typeof target.path !== 'string' ||
    canonical(review.methods) !== canonical(sent.methods) ||
    canonical(review.paid) !== canonical(sent.paid) ||
    !Array.isArray(review.effects) ||
    !review.effects.every((e) => typeof e === 'string' && CODE.test(e)) ||
    !Array.isArray(review.dependents)
  )
    return 'unsupported_interface'
  const localTarget = toLocal(config.map, target.path)
  if (!localTarget) return 'path_not_mapped'
  if (binding.caption) {
    if (
      localTarget !== binding.caption.path ||
      target.sha256 !== binding.caption.sha256 ||
      target.fingerprint !== sent.caption!.fingerprint
    )
      return 'caption_changed'
  } else {
    if (target.sha256 !== null) return 'target_exists_unreviewed'
    // The destination must not be an existing Lantern caption or file.
    if (captions.some((c) => c.path === localTarget)) return 'target_exists_unreviewed'
    try {
      lstatSync(localTarget)
      return 'target_exists_unreviewed'
    } catch {
      /* absent, as reviewed */
    }
  }
  const affected: SubtitleOwnerAffected[] = [
    {
      captionId: binding.caption?.id ?? null,
      language: sent.language,
      effect:
        sent.action === 'generate'
          ? 'publish_new'
          : sent.action === 'repair'
            ? 'replace'
            : sent.caption
              ? 'withdraw'
              : 'unchanged',
    },
  ]
  for (const entry of review.dependents) {
    const dependent = object(entry)
    if (
      !dependent ||
      typeof dependent.language !== 'string' ||
      !LANGUAGE.test(dependent.language) ||
      typeof dependent.path !== 'string' ||
      typeof dependent.sha256 !== 'string' ||
      !HEX64.test(dependent.sha256) ||
      typeof dependent.internal !== 'boolean' ||
      dependent.effect !== 'unchanged'
    )
      return 'unsupported_interface'
    const local = dependent.internal ? null : toLocal(config.map, dependent.path)
    affected.push({
      captionId: (local && captions.find((c) => c.path === local)?.id) || null,
      language: dependent.language,
      effect: 'unchanged',
    })
  }
  const owner = Number(reply.expiresAt)
  if (!Number.isSafeInteger(owner)) return 'unsupported_interface'
  return {
    review: { affected, effects: review.effects, target: localTarget },
    ownerDigest: reply.digest,
    expiresAt: Math.min(owner, Date.now() + REVIEW_TTL_MS),
  }
}

function openLifetime(path: string, expected?: LifetimeIdentity): LifetimeLock {
  try {
    return new LifetimeLock(path, expected)
  } catch (error) {
    return fail(
      error instanceof LifetimeBusy ? 409 : 503,
      'The subtitle owner request could not be protected. Try again.',
    )
  }
}

/** Keep the claim until the request's lifetime lock is provably free. */
function settleClaim(store: Store, requestId: string, claim: MediaClaim | null, binding: Binding) {
  let quiescent = false
  try {
    quiescent = !!binding.lockIdentity && lifetimeQuiescent(binding.lock, binding.lockIdentity)
  } catch {
    quiescent = false
  }
  if (quiescent && claim?.release()) {
    if (!store.closed)
      store.run(
        'UPDATE subtitle_owner_requests SET claim_id=NULL,claim_owner=NULL,held=0,updated_at=? WHERE id=?',
        Date.now(),
        requestId,
      )
    return true
  }
  // An owner helper (or the release) is unresolved: the protective row stays.
  claim?.abandon()
  if (!store.closed)
    store.run(
      'UPDATE subtitle_owner_requests SET held=1,updated_at=? WHERE id=?',
      Date.now(),
      requestId,
    )
  return false
}

export async function createSubtitleOwnerReview(
  store: Store,
  fresh: () => Profile,
  input: unknown,
): Promise<{ status: number; body: SubtitleOwnerRequest }> {
  const parsed = reviewBody.safeParse(input)
  if (!parsed.success) fail(400, 'Check the fields and try again.')
  const body = parsed.data!
  const actor = requireAdmin(store, fresh())
  ensureSubtitleOwnerSchema(store)
  const inputDigest = sha(body)
  const existing = store.one('SELECT * FROM subtitle_owner_requests WHERE id=?', body.requestId)
  if (existing) {
    if (existing.profile_id !== actor.id || existing.input_digest !== inputDigest)
      fail(409, 'This review id was already used for a different request.')
    if (existing.state === 'previewing')
      fail(409, 'This review is still being prepared. Try again shortly.')
    // A definite refusal is answered again, never turned into a review.
    if (existing.state === 'refused' && !existing.digest)
      fail(409, refusalMessage(existing.outcome))
    return { status: 200, body: dto(store, existing, actor) }
  }
  const { config, caps } = await usable(store)
  const policyRevision = Number(policy(store).revision)
  if (!caps.languages.includes(body.language)) fail(400, 'The owner does not manage this language.')
  if (body.methods.some((m) => !caps.methods.includes(m)))
    fail(400, 'A chosen method is not available in the owner.')
  if (
    body.paid.allowed &&
    BigInt(body.paid.ceilingMicrousd) > BigInt(caps.paid.requestCeilingMaxMicrousd)
  )
    fail(400, 'The paid ceiling is above the operator’s limit.')
  if ((body.action === 'generate') !== (body.captionId === null) && body.action !== 'report')
    fail(400, 'Choose a subtitle to repair, or none to generate one.')
  expireReviews(store)
  if (
    Number(
      store.one(
        "SELECT COUNT(*) n FROM subtitle_owner_requests WHERE profile_id=? AND state IN ('previewing','reviewed')",
        actor.id,
      )!.n,
    ) >= 3 ||
    Number(
      store.one(
        "SELECT COUNT(*) n FROM subtitle_owner_requests WHERE state IN ('previewing','reviewed')",
      )!.n,
    ) >= 50
  )
    fail(429, 'Too many subtitle reviews are waiting. Confirm or cancel one first.')
  const item = { titleId: body.titleId, episodeId: body.episodeId, fileId: body.fileId }
  const auth = authorize(store, actor, item)
  const blocked = layoutBlocked(store, body.fileId)
  if (blocked)
    fail(
      409,
      'This file uses reviewed episode ranges or parts. Owner subtitles are not supported for it.',
    )
  const file = store.one('SELECT * FROM files WHERE id=?', body.fileId)!
  const media =
    current(auth.media) ?? fail(404, 'The media file is no longer available. Rescan the library.')
  const ownerMedia =
    toOwner(config.map, auth.media) ?? fail(409, 'This file is outside the owner’s mapped folders.')
  let caption: Binding['caption'] = null
  if (body.captionId) {
    const chosen = auth.captions.find((c) => c.id === body.captionId)
    if (!chosen || chosen.language !== body.language)
      fail(404, 'This subtitle is not available for this version.')
    const read = await readCaption(chosen!.path)
    if (!read.ok) fail(409, 'The subtitle could not be read unchanged. Try again.')
    const ownerPath =
      toOwner(config.map, chosen!.path) ??
      fail(409, 'This subtitle is outside the owner’s mapped folders.')
    caption = {
      id: chosen!.id,
      path: chosen!.path,
      ownerPath: ownerPath as string,
      sha256: (read as { sha: string }).sha,
      identity: identityJson((read as { identity: Identity }).identity),
    }
  }
  const binding: Binding = {
    media: auth.media,
    ownerMedia: ownerMedia as string,
    identity: identityJson(media as Identity),
    libraryId: (file.library_id as string | null) ?? null,
    caption,
    ownerRevision: caps.ownerRevision,
    policyRevision,
    lock: join(config.state, 'locks', `${body.requestId}.lock`),
  }
  const ownerRequest = ownerRequestFor(body, caps, binding)
  const lifetime = openLifetime(binding.lock)
  binding.lockIdentity = { device: lifetime.device, inode: lifetime.inode }
  let claim: MediaClaim | null = null
  try {
    // A durable source claim, recorded with the request atomically, before any owner I/O.
    claim = acquireMediaClaim(
      store,
      'conversion',
      sourceScope({
        fileId: body.fileId,
        libraryId: binding.libraryId,
        device: binding.identity.dev,
        inode: binding.identity.ino,
      }),
      30000,
      {
        beforeAcquire: () => {
          const now = requireAdmin(store, fresh())
          if (
            !bindingStillHolds(
              store,
              now,
              {
                title_id: body.titleId,
                episode_id: body.episodeId,
                file_id: body.fileId,
                language: body.language,
              },
              binding,
            )
          )
            fail(409, 'The file or subtitle changed. Review it again.')
          if (store.one('SELECT 1 FROM subtitle_owner_requests WHERE id=?', body.requestId))
            fail(409, 'This review id was already used.')
        },
        acquired: (reference) => {
          const at = Date.now()
          store.run(
            `INSERT INTO subtitle_owner_requests(id,profile_id,account_id,title_id,episode_id,file_id,caption_id,action,language,
               reason,methods,paid_allowed,ceiling_microusd,input_digest,owner_request,binding,state,claim_id,claim_owner,
               created_at,expires_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'previewing',?,?,?,?,?)`,
            body.requestId,
            actor.id,
            actor.accountId,
            body.titleId,
            body.episodeId,
            body.fileId,
            body.captionId,
            body.action,
            body.language,
            body.reason,
            JSON.stringify(body.methods),
            body.paid.allowed ? 1 : 0,
            body.paid.allowed ? body.paid.ceilingMicrousd : '0',
            inputDigest,
            JSON.stringify(ownerRequest),
            JSON.stringify(binding),
            reference.id,
            reference.owner,
            at,
            at + REVIEW_TTL_MS,
            at,
          )
          event(store, body.requestId, 'previewing', 'previewing', actor.id)
        },
      },
    )
  } catch (error) {
    lifetime.close()
    throw error
  }
  let outcome: OwnerOutcome
  try {
    outcome = await callOwner(config.process, {
      op: 'preview',
      request: ownerRequest,
      lifetime: lifetime,
      timeoutMs: SHORT_CALL_MS,
      signal: claim.signal,
    })
  } finally {
    lifetime.close()
  }
  // Fresh checks after every wait: profile, binding and the claim itself.
  let refusal: string | null = null,
    result: ReturnType<typeof readPreview> | null = null
  if (!store.closed) {
    try {
      const now = requireAdmin(store, fresh())
      const row = store.one('SELECT * FROM subtitle_owner_requests WHERE id=?', body.requestId)!
      if (!bindingStillHolds(store, now, row, binding)) refusal = 'review_stale'
      else if (binding.caption) {
        const again = await readCaption(binding.caption.path)
        if (!again.ok || again.sha !== binding.caption.sha256) refusal = 'caption_changed'
      }
      claim.check()
    } catch {
      refusal ??= 'review_stale'
    }
  }
  if (!refusal) {
    if (!outcome.reply) refusal = outcome.sent ? 'owner_reply_lost' : 'owner_unavailable'
    else {
      result = readPreview(outcome.reply, ownerRequest, config, binding, auth.captions)
      if (typeof result === 'string') refusal = result
    }
  }
  if (store.closed) fail(499, 'The server is stopping.')
  store.transaction(() => {
    const at = Date.now()
    // BEGIN IMMEDIATE can wait after the owner answered. Only current facts
    // under that lock can authorize publishing a confirmable review.
    if (!refusal) {
      try {
        const now = requireAdmin(store, fresh())
        const row = store.one('SELECT * FROM subtitle_owner_requests WHERE id=?', body.requestId)
        const current = policy(store)
        if (
          !row ||
          row.state !== 'previewing' ||
          !result ||
          typeof result === 'string' ||
          result.expiresAt <= at ||
          current.state !== 'on' ||
          Number(current.revision) !== policyRevision ||
          current.owner_revision !== binding.ownerRevision ||
          !bindingStillHolds(store, now, row, binding)
        )
          fail(409, 'The subtitle review changed. Review it again.')
        claim.check()
      } catch {
        refusal = 'review_stale'
      }
    }
    if (refusal) {
      store.run(
        "UPDATE subtitle_owner_requests SET state='refused',outcome=?,updated_at=? WHERE id=? AND state='previewing'",
        refusal,
        at,
        body.requestId,
      )
      event(store, body.requestId, 'refused', 'refused', actor.id, { outcome: refusal })
    } else {
      const ok = result as Exclude<typeof result, string | null>
      const digest = sha({
        id: body.requestId,
        input: inputDigest,
        owner: ok.ownerDigest,
        binding,
        review: ok.review,
      })
      store.run(
        "UPDATE subtitle_owner_requests SET state='reviewed',owner_digest=?,review=?,digest=?,expires_at=?,updated_at=? WHERE id=? AND state='previewing'",
        ok.ownerDigest,
        JSON.stringify(ok.review),
        digest,
        ok.expiresAt,
        at,
        body.requestId,
      )
      event(store, body.requestId, 'reviewed', 'reviewed', actor.id)
    }
  })
  settleClaim(store, body.requestId, claim, binding)
  const row = store.one('SELECT * FROM subtitle_owner_requests WHERE id=?', body.requestId)!
  if (refusal) fail(409, refusalMessage(refusal))
  return { status: 201, body: dto(store, row, actor) }
}

function expireReviews(store: Store) {
  const now = Date.now()
  const expired = store.all(
    "SELECT id,profile_id FROM subtitle_owner_requests WHERE state='reviewed' AND expires_at<=?",
    now,
  )
  if (!expired.length) return
  store.transaction(() => {
    for (const row of expired)
      if (
        store.run(
          "UPDATE subtitle_owner_requests SET state='expired',outcome='review_expired',updated_at=? WHERE id=? AND state='reviewed'",
          now,
          row.id,
        ).changes
      )
        event(store, row.id as string, 'expired', 'expired', null)
  })
}

// ------------------------------------------------------------------ confirm

type Run = { abort: AbortController; cancelled: boolean; done: Promise<void>; binding: Binding }
const runs = new WeakMap<Store, Map<string, Run>>()
const running = (store: Store) => {
  let map = runs.get(store)
  if (!map) runs.set(store, (map = new Map()))
  return map
}
/** Test seam only: settles when the background owner run of `id` has closed. */
export const subtitleOwnerRunSettled = (store: Store, id: string) => running(store).get(id)?.done

const confirmBody = z
  .object({
    digest: z.string().regex(HEX64),
    acknowledge: z.literal(true),
    paidAcknowledge: z.boolean(),
  })
  .strict()

function ownedRow(store: Store, actor: Profile, requestId: string) {
  ensureSubtitleOwnerSchema(store)
  const row = store.one('SELECT * FROM subtitle_owner_requests WHERE id=?', requestId)
  // Only the reviewing profile sees and controls its own pending request.
  if (!row || row.account_id !== actor.accountId)
    fail(404, 'This subtitle request is not available.')
  return row!
}

export async function confirmSubtitleOwnerReview(
  store: Store,
  fresh: () => Profile,
  requestId: string,
  input: unknown,
): Promise<{ status: number; body: SubtitleOwnerRequest }> {
  const parsed = confirmBody.safeParse(input)
  if (!parsed.success) fail(400, 'Check the fields and try again.')
  const body = parsed.data!
  let actor = requireAdmin(store, fresh())
  expireReviews(store)
  let row = ownedRow(store, actor, requestId)
  if (row.profile_id !== actor.id) fail(404, 'This subtitle request is not available.')
  if (row.digest !== body.digest) fail(409, 'This review changed. Review it again.')
  // Repeated confirmation (lost reply, second tab): the recorded state, never a second run.
  if (row.state !== 'reviewed') return { status: 200, body: dto(store, row, actor) }
  if (body.paidAcknowledge !== Boolean(row.paid_allowed))
    fail(400, 'Acknowledge the paid ceiling exactly as reviewed.')
  const { config, caps } = await usable(store)
  const binding = JSON.parse(row.binding) as Binding
  if (caps.ownerRevision !== binding.ownerRevision)
    fail(409, 'The subtitle owner changed since this review. Review it again.')
  if (!policyHolds(store, binding))
    fail(409, 'Subtitle owner requests changed since this review. Review it again.')
  actor = requireAdmin(store, fresh())
  row = ownedRow(store, actor, requestId)
  if (row.state !== 'reviewed') return { status: 200, body: dto(store, row, actor) }
  if (!bindingStillHolds(store, actor, row, binding))
    fail(409, 'The file or subtitle changed since this review. Review it again.')
  if (binding.caption) {
    const read = await readCaption(binding.caption.path)
    if (!read.ok || read.sha !== binding.caption.sha256)
      fail(409, 'The subtitle changed since this review. Review it again.')
  }
  if (!binding.lockIdentity)
    fail(409, 'This request has no recorded lifetime identity. Review it again.')
  const lifetime = openLifetime(binding.lock, binding.lockIdentity)
  let claim: MediaClaim
  try {
    claim = acquireMediaClaim(
      store,
      'conversion',
      sourceScope({
        fileId: row.file_id,
        libraryId: binding.libraryId,
        device: binding.identity.dev,
        inode: binding.identity.ino,
      }),
      30000,
      {
        beforeAcquire: () => {
          // Fresh actor, state, expiry and binding under the write lock, after every wait.
          const now = requireAdmin(store, fresh())
          const live =
            store.one('SELECT * FROM subtitle_owner_requests WHERE id=?', requestId) ??
            fail(409, 'This review changed. Review it again.')
          if (
            live.state !== 'reviewed' ||
            live.digest !== body.digest ||
            live.profile_id !== now.id
          )
            fail(409, 'This review changed. Review it again.')
          if (live.expires_at <= Date.now()) fail(409, 'This review expired. Review it again.')
          // A competing writer may have turned requests off (or on again) while
          // this transaction waited: only the reviewed decision may start work.
          if (!policyHolds(store, binding))
            fail(409, 'Subtitle owner requests changed since this review. Review it again.')
          if (!bindingStillHolds(store, now, live, binding))
            fail(409, 'The file or subtitle changed since this review. Review it again.')
        },
        acquired: (reference) => {
          const at = Date.now()
          // Persisted BEFORE anything is sent: a crash now is reconciled, never replayed.
          if (
            !store.run(
              "UPDATE subtitle_owner_requests SET state='running',confirmed_at=?,claim_id=?,claim_owner=?,updated_at=? WHERE id=? AND state='reviewed'",
              at,
              reference.id,
              reference.owner,
              at,
              requestId,
            ).changes
          )
            fail(409, 'This review changed. Review it again.')
          event(store, requestId, 'confirmed', 'running', actor.id)
        },
      },
    )
  } catch (error) {
    lifetime.close()
    // A concurrent confirmation won: answer with its recorded state.
    const now = store.closed
      ? null
      : store.one('SELECT * FROM subtitle_owner_requests WHERE id=?', requestId)
    if (now && now.state !== 'reviewed') return { status: 200, body: dto(store, now, actor) }
    throw error
  }
  startRun(store, config, requestId, row, binding, claim, lifetime)
  return {
    status: 202,
    body: dto(
      store,
      store.one('SELECT * FROM subtitle_owner_requests WHERE id=?', requestId)!,
      actor,
    ),
  }
}

const OWNER_STATES = [
  'completed',
  'failed',
  'refused',
  'cancelled',
  'interrupted',
  'unknown',
] as const

const PRE_START_REFUSALS = new Set([
  'requests_disabled',
  'owner_unconfigured',
  'owner_catalogue_unavailable',
  'unsupported_operation',
  'unsupported_protocol',
  'malformed_request',
  'lifetime_required',
  'owner_dry_run',
  'request_unknown',
  'request_id_conflict',
  'paid_acknowledgement_mismatch',
])

/** Refusals the CLI or owner may print before reading the request at all. */
const PRE_PARSE_REFUSALS = new Set([
  'requests_disabled',
  'owner_unconfigured',
  'unsupported_operation',
  'unsupported_protocol',
  'malformed_request',
  'lifetime_required',
])
const IDENTITY_MISMATCH = {
  state: 'unknown' as SubtitleOwnerState,
  outcome: 'owner_identity_mismatch',
  receipt: null,
}

/**
 * Owner run/status reply → Lantern state, outcome and safe receipt. Only an
 * answer naming exactly this request's owner id AND private owner digest can
 * settle it; a crossed, stale, partial or malformed answer stays unknown.
 * (The public review digest is a different value and never accepted here.)
 */
export function readOwnerResult(
  reply: OwnerReply | null,
  sent: boolean,
  language: string,
  expected: { requestId: string; digest: string },
  /**
   * `run`: this invocation's own answer. `status`: a fresh invocation asked
   * about an EARLIER run. A status invocation that refuses (anonymously before
   * reading anything, or naming the request) proves at most that the new
   * invocation did not start; it can never settle what the earlier run did.
   */
  mode: 'run' | 'status' = 'run',
): { state: SubtitleOwnerState; outcome: string; receipt: Row | null } {
  if (!reply)
    return sent
      ? { state: 'unknown', outcome: 'owner_reply_lost', receipt: null }
      : { state: 'refused', outcome: 'owner_unavailable', receipt: null }
  const exact =
    typeof expected.requestId === 'string' &&
    HEX32.test(expected.requestId) &&
    typeof expected.digest === 'string' &&
    HEX64.test(expected.digest) &&
    reply.requestId === expected.requestId &&
    reply.digest === expected.digest
  if (reply.ok !== true && mode === 'status')
    return { state: 'unknown', outcome: 'owner_status_unavailable', receipt: null }
  if (reply.ok !== true) {
    const code =
      typeof reply.refusal === 'string' && CODE.test(reply.refusal)
        ? reply.refusal
        : 'owner_refused'
    const anonymous =
      (reply.requestId === undefined || reply.requestId === null) &&
      (reply.digest === undefined || reply.digest === null)
    // Only these refusals are printed before the owner records a run. Anything
    // else (for example a sanitized engine failure) may follow effects: unknown.
    // A refusal that names a request must name exactly this one.
    if (!exact && !(anonymous && PRE_PARSE_REFUSALS.has(code))) return IDENTITY_MISMATCH
    return PRE_START_REFUSALS.has(code)
      ? { state: 'refused', outcome: code, receipt: null }
      : { state: 'unknown', outcome: 'owner_reply_lost', receipt: null }
  }
  if (!exact) return IDENTITY_MISMATCH
  const receipt = object(reply.receipt)
  if (!(OWNER_STATES as readonly unknown[]).includes(reply.state) || !receipt)
    return { state: 'unknown', outcome: 'owner_reply_lost', receipt: null }
  const published = object(receipt.published),
    previous = object(receipt.previous)
  if (
    typeof receipt.outcome !== 'string' ||
    !CODE.test(receipt.outcome) ||
    typeof receipt.paidMicrousd !== 'string' ||
    !MICROUSD.test(receipt.paidMicrousd) ||
    (receipt.published !== null &&
      (!published ||
        published.language !== language ||
        typeof published.sha256 !== 'string' ||
        !HEX64.test(published.sha256) ||
        !(SUBTITLE_OWNER_EVIDENCE as readonly unknown[]).includes(published.evidence))) ||
    (published && reply.state !== 'completed') ||
    (previous !== null && typeof previous.retained !== 'boolean')
  )
    return { state: 'unknown', outcome: 'owner_reply_lost', receipt: null }
  return {
    state: reply.state as SubtitleOwnerState,
    outcome: receipt.outcome,
    receipt: {
      published: published
        ? { language, evidence: published.evidence as SubtitleOwnerEvidence }
        : null,
      paidMicrousd: receipt.paidMicrousd,
      previousRetained: previous ? previous.retained : null,
    },
  }
}

function startRun(
  store: Store,
  config: Setup,
  requestId: string,
  row: Row,
  binding: Binding,
  claim: MediaClaim,
  lifetime: LifetimeLock,
) {
  const abort = new AbortController()
  const permit = () => {
    // Synchronous parent decision after the owner's wait: never an old profile.
    if (store.closed || abort.signal.aborted) return false
    try {
      claim.check()
      const live = store.one('SELECT state FROM subtitle_owner_requests WHERE id=?', requestId)
      if (!live || live.state !== 'running') return false
      // Every read, publication and paid step needs the reviewed decision to stand.
      if (!policyHolds(store, binding)) return false
      const actor = freshAdmin(store, row.profile_id)
      return bindingStillHolds(store, actor, row, binding)
    } catch {
      return false
    }
  }
  const record: Run = { abort, cancelled: false, done: Promise.resolve(), binding }
  running(store).set(requestId, record)
  record.done = (async () => {
    let outcome: OwnerOutcome = { reply: null, sent: false, effectPermitted: false, code: null }
    try {
      outcome = await callOwner(config.process, {
        op: 'run',
        request: {
          protocol: 1,
          op: 'run',
          requestId,
          digest: row.owner_digest,
          acknowledge: { scope: true, paid: Boolean(row.paid_allowed) },
        },
        lifetime,
        permit,
        signal: AbortSignal.any([abort.signal, claim.signal, store.lifecycle.signal]),
      })
    } catch {
      /* Treated as a lost reply below. */
    } finally {
      lifetime.close()
    }
    const result = readOwnerResult(outcome.reply, outcome.sent, row.language, {
      requestId,
      digest: row.owner_digest,
    })
    try {
      if (!store.closed)
        store.transaction(() => {
          store.run(
            "UPDATE subtitle_owner_requests SET state=?,outcome=?,receipt=?,updated_at=? WHERE id=? AND state='running'",
            result.state,
            result.outcome,
            result.receipt ? JSON.stringify(result.receipt) : null,
            Date.now(),
            requestId,
          )
          event(store, requestId, 'owner_result', result.state, null, { outcome: result.outcome })
        })
      if (!store.closed) settleClaim(store, requestId, claim, binding)
      else claim.abandon()
    } catch {
      // The database is unavailable: keep the claim; reconciliation settles it.
      claim.abandon()
    } finally {
      running(store).delete(requestId)
    }
  })()
}

// ----------------------------------------------------- cancel and reconcile

const digestBody = z.object({ digest: z.string().regex(HEX64) }).strict()
const reconcileBody = z
  .object({ digest: z.union([z.string().regex(HEX64), z.literal('')]) })
  .strict()

export async function cancelSubtitleOwnerRequest(
  store: Store,
  fresh: () => Profile,
  requestId: string,
  input: unknown,
) {
  const parsed = digestBody.safeParse(input)
  if (!parsed.success) fail(400, 'Check the fields and try again.')
  const actor = requireAdmin(store, fresh())
  const row = ownedRow(store, actor, requestId)
  if (row.profile_id !== actor.id || row.digest !== parsed.data!.digest)
    fail(404, 'This subtitle request is not available.')
  const live = running(store).get(requestId)
  if (row.state === 'reviewed') {
    store.transaction(() => {
      if (
        store.run(
          "UPDATE subtitle_owner_requests SET state='cancelled',outcome='cancelled_before_start',updated_at=? WHERE id=? AND state='reviewed'",
          Date.now(),
          requestId,
        ).changes
      )
        event(store, requestId, 'cancelled', 'cancelled', actor.id)
    })
    // Best effort: the owner can never run its preview either.
    const config = setup(store)
    if (config && config !== 'invalid')
      await callOwner(config.process, {
        op: 'cancel',
        request: { protocol: 1, op: 'cancel', requestId, digest: row.owner_digest },
        timeoutMs: SHORT_CALL_MS,
      }).catch(() => null)
  } else if (row.state === 'running' && live) {
    live.cancelled = true
    // No further permits; the owner stops before its next read, publication or paid step.
    live.abort.abort()
    store.transaction(() => event(store, requestId, 'cancel_requested', 'running', actor.id))
  } else fail(409, 'This subtitle request can no longer be cancelled.')
  return dto(
    store,
    store.one('SELECT * FROM subtitle_owner_requests WHERE id=?', requestId)!,
    actor,
  )
}

/**
 * After a restart or an unproven helper exit: prove quiescence through the
 * request's own lifetime lock, ask the owner for this exact request, adopt its
 * recorded state, and release exactly the recorded claim. Never a retry.
 */
export async function reconcileSubtitleOwnerRequest(
  store: Store,
  fresh: () => Profile,
  requestId: string,
  input: unknown,
) {
  // A request interrupted while previewing never received a digest: it is reconciled by ''.
  const parsed = reconcileBody.safeParse(input)
  if (!parsed.success) fail(400, 'Check the fields and try again.')
  let actor = requireAdmin(store, fresh())
  let row = ownedRow(store, actor, requestId)
  if ((row.digest ?? '') !== parsed.data!.digest)
    fail(404, 'This subtitle request is not available.')
  if (running(store).has(requestId)) fail(409, 'This subtitle request is still running here.')
  if (!['previewing', 'running', 'unknown'].includes(row.state) && !row.held)
    fail(409, 'Nothing needs reconciling for this request.')
  const config = setup(store)
  if (!config || config === 'invalid') fail(503, 'The subtitle owner is not configured correctly.')
  const binding = JSON.parse(row.binding) as Binding
  const lifetimeProof =
    (() => {
      if (!binding.lockIdentity) return null
      try {
        return new LifetimeLock(binding.lock, binding.lockIdentity)
      } catch {
        return null
      }
    })() ??
    fail(
      409,
      'The subtitle owner or one of its helpers is still working on this file. Try again later.',
    )
  try {
    let adopted: ReturnType<typeof readOwnerResult> | null = null
    if (row.state === 'previewing')
      adopted = { state: 'refused', outcome: 'owner_reply_lost', receipt: null }
    else if (row.state === 'running' || row.state === 'unknown') {
      const outcome = await callOwner((config as Setup).process, {
        op: 'status',
        request: { protocol: 1, op: 'status', requestId, digest: row.owner_digest },
        timeoutMs: SHORT_CALL_MS,
        signal: store.lifecycle.signal,
      })
      // Only an exact private-identity answer may settle the historical run.
      adopted = readOwnerResult(
        outcome.reply,
        outcome.sent,
        row.language,
        { requestId, digest: row.owner_digest },
        'status',
      )
      if (adopted.outcome === 'owner_unavailable')
        fail(503, 'The subtitle owner did not answer. Try again later.')
    }
    actor = requireAdmin(store, fresh())
    store.transaction(() => {
      actor = requireAdmin(store, fresh())
      // Retain the exact open-file-description lock through the status request
      // and lock wait. Only metadata checks run inside this transaction.
      try {
        lifetimeProof.descriptor()
      } catch {
        fail(409, 'The request protection changed. Nothing was released.')
      }
      row = ownedRow(store, actor, requestId)
      const at = Date.now()
      if (adopted && ['previewing', 'running', 'unknown'].includes(row.state))
        store.run(
          'UPDATE subtitle_owner_requests SET state=?,outcome=?,receipt=COALESCE(?,receipt),updated_at=? WHERE id=?',
          adopted.state,
          adopted.outcome,
          adopted.receipt ? JSON.stringify(adopted.receipt) : null,
          at,
          requestId,
        )
      // Quiescence is proven: release exactly this request's recorded claim.
      if (
        row.claim_id &&
        row.claim_owner &&
        store.one("SELECT 1 FROM sqlite_master WHERE name='media_claims'")
      )
        store.run('DELETE FROM media_claims WHERE id=? AND owner=?', row.claim_id, row.claim_owner)
      store.run(
        'UPDATE subtitle_owner_requests SET claim_id=NULL,claim_owner=NULL,held=0,updated_at=? WHERE id=?',
        at,
        requestId,
      )
      event(store, requestId, 'reconciled', adopted?.state ?? row.state, actor.id, {
        outcome: adopted?.outcome ?? null,
      })
    })
    return dto(
      store,
      store.one('SELECT * FROM subtitle_owner_requests WHERE id=?', requestId)!,
      actor,
    )
  } finally {
    lifetimeProof.close()
  }
}

// ------------------------------------------------------------------- reads

function dto(store: Store, row: Row, actor: Profile): SubtitleOwnerRequest {
  const review = row.review ? (JSON.parse(row.review) as Row) : null
  const receipt = row.receipt ? (JSON.parse(row.receipt) as Row) : null
  const live = running(store).has(row.id)
  const mine = row.profile_id === actor.id
  const state: SubtitleOwnerState = row.state === 'previewing' ? 'running' : row.state
  return {
    id: row.id,
    digest: row.digest ?? '',
    state,
    action: row.action,
    language: row.language,
    reason: row.reason,
    captionId: row.caption_id ?? null,
    methods: JSON.parse(row.methods),
    paid: { allowed: Boolean(row.paid_allowed), ceilingMicrousd: row.ceiling_microusd },
    affected: (review?.affected as SubtitleOwnerAffected[]) ?? [],
    effects: (review?.effects as string[]) ?? [],
    expiresAt: Number(row.expires_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    outcome: row.outcome ?? null,
    published: (receipt?.published as SubtitleOwnerRequest['published']) ?? null,
    paidMicrousd: (receipt?.paidMicrousd as string) ?? '0',
    previousRetained: (receipt?.previousRetained as boolean | null) ?? null,
    held: Boolean(row.held) || (!live && (row.state === 'running' || row.state === 'previewing')),
    canConfirm: mine && row.state === 'reviewed' && Number(row.expires_at) > Date.now(),
    canCancel: mine && (row.state === 'reviewed' || (row.state === 'running' && live)),
    canReconcile:
      mine &&
      !live &&
      (row.state === 'running' ||
        row.state === 'previewing' ||
        row.state === 'unknown' ||
        Boolean(row.held)),
  }
}

export function subtitleOwnerRequest(store: Store, fresh: () => Profile, requestId: string) {
  const actor = requireAdmin(store, fresh())
  expireReviews(store)
  return dto(store, ownedRow(store, actor, requestId), actor)
}

const PAGE = 10
export function subtitleOwnerRequests(
  store: Store,
  fresh: () => Profile,
  query: { fileId: string; cursor: string | null },
): SubtitleOwnerRequestPage {
  const actor = requireAdmin(store, fresh())
  ensureSubtitleOwnerSchema(store)
  expireReviews(store)
  let before = { at: Number.MAX_SAFE_INTEGER, id: 'g' }
  if (query.cursor) {
    const match = /^([0-9]{1,16})\.([a-f0-9]{32})$/.exec(query.cursor)
    if (!match) fail(400, 'Check the fields and try again.')
    before = { at: Number(match![1]), id: match![2] }
  }
  const rows = store.all(
    `SELECT * FROM subtitle_owner_requests WHERE file_id=? AND account_id=? AND state<>'previewing'
       AND (created_at<? OR (created_at=? AND id<?)) ORDER BY created_at DESC, id DESC LIMIT ?`,
    query.fileId,
    actor.accountId,
    before.at,
    before.at,
    before.id,
    PAGE + 1,
  )
  const page = rows.slice(0, PAGE)
  return {
    requests: page.map((row) => dto(store, row, actor)),
    next: rows.length > PAGE ? `${page[PAGE - 1].created_at}.${page[PAGE - 1].id}` : null,
  }
}
