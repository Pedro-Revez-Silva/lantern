// Durable recurring programme recording rules.
//
// A rule records future guide programmes on one channel whose title is exactly
// equal (after normalizeProgrammeTitle) to the rule title. Its airing policy is
// either every matching airing (the default) or only airings the guide
// explicitly labels new (src/lib/guide-evidence.ts). Guide labels are source
// assertions: there is no verified series or episode identity, no renamed-title
// matching and no episode-level deduplication. Every schedule goes through
// dvr.ts scheduleRecording, which owns permissions, windows and capture; this
// module never captures media itself.
import { z } from 'zod'
import type { Profile, TvProgramme } from '../lib/types.ts'
import {
  dvrRuleLimits as limits,
  isDvrRulePriority,
  normalizeProgrammeTitle,
  type DvrRule,
  type DvrRuleCreate,
  type DvrRuleDelete,
  type DvrRuleEdit,
  type DvrRuleEvaluation,
  type DvrRuleMatch,
  type DvrRules,
} from '../lib/dvr-rules.ts'
import {
  airingPolicyLabel,
  defaultAiringPolicy,
  dvrRuleAiringPolicies,
  guideSkipMessages,
  isDvrRuleAiringPolicy,
  type DvrRuleAiringPolicy,
} from '../lib/guide-evidence.ts'
import { newOnlyCheck } from './guide-evidence.ts'
import { Store, id, fail, HttpError, type Row } from './store.ts'
import { profileDto, active } from './domain.ts'
import { scheduleRecording, changeRecording } from './dvr.ts'
import { recordingChannel, recordingConfigurationKey, refreshTv } from './tv.ts'
import { guideState, classifyProgramme, classificationAge } from './tv-guide.ts'

const ready = new WeakSet<Store>()
/** Idempotent; every exported function calls it, the parent may also call it at startup. */
export function ensureDvrRuleSchema(store: Store) {
  if (ready.has(store)) return
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS dvr_rules (
      id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),channel_id TEXT NOT NULL REFERENCES tv_channels(id),
      title TEXT NOT NULL,title_key TEXT NOT NULL,source_key TEXT NOT NULL,
      padding_before INTEGER NOT NULL DEFAULT 0,padding_after INTEGER NOT NULL DEFAULT 0,
      priority INTEGER NOT NULL DEFAULT 50,
      airing_policy TEXT NOT NULL DEFAULT 'all-airings',
      enabled INTEGER NOT NULL DEFAULT 1,status TEXT NOT NULL DEFAULT 'active',message TEXT NOT NULL DEFAULT '',
      revision INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
      evaluated_at INTEGER NOT NULL DEFAULT 0,
      UNIQUE(profile_id,channel_id,title_key)
    );
    CREATE INDEX IF NOT EXISTS dvr_rules_due ON dvr_rules(enabled,evaluated_at);
    CREATE TABLE IF NOT EXISTS dvr_rule_matches (
      id TEXT PRIMARY KEY,rule_id TEXT NOT NULL REFERENCES dvr_rules(id) ON DELETE CASCADE,programme_id TEXT NOT NULL,
      title TEXT NOT NULL,starts_at INTEGER NOT NULL,ends_at INTEGER NOT NULL,age_rating INTEGER,
      state TEXT NOT NULL,message TEXT NOT NULL DEFAULT '',recording_id TEXT REFERENCES dvr_recordings(id),
      claim TEXT,revision INTEGER NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
      UNIQUE(rule_id,programme_id)
    );
    CREATE INDEX IF NOT EXISTS dvr_rule_matches_rule ON dvr_rule_matches(rule_id,starts_at);
    CREATE INDEX IF NOT EXISTS dvr_rule_matches_recording ON dvr_rule_matches(recording_id);
    CREATE TABLE IF NOT EXISTS dvr_rule_events (
      id TEXT PRIMARY KEY,rule_id TEXT NOT NULL REFERENCES dvr_rules(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,message TEXT NOT NULL,at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS dvr_rule_events_rule ON dvr_rule_events(rule_id,at);
  `)
  // Lazy migration for databases created before rule priorities: existing rules
  // keep the default priority 50, the same as old manual recordings.
  if (!store.all('PRAGMA table_info(dvr_rules)').some((c) => c.name === 'priority'))
    store.db.exec(
      `ALTER TABLE dvr_rules ADD COLUMN priority INTEGER NOT NULL DEFAULT ${limits.defaultPriority}`,
    )
  // Rules created before airing policies keep recording every matching airing.
  if (!store.all('PRAGMA table_info(dvr_rules)').some((c) => c.name === 'airing_policy'))
    store.db.exec(
      `ALTER TABLE dvr_rules ADD COLUMN airing_policy TEXT NOT NULL DEFAULT '${defaultAiringPolicy}'`,
    )
  ready.add(store)
}

// ---------------------------------------------------------------- validation

const padding = (before: number, after: number) => {
  if (
    !Number.isInteger(before) ||
    before < 0 ||
    before > limits.paddingBeforeSeconds ||
    !Number.isInteger(after) ||
    after < 0 ||
    after > limits.paddingAfterSeconds
  )
    fail(400, 'Padding must be up to 30 minutes before and 60 minutes after a programme.')
}
const rulePriority = (value: unknown) => {
  if (!isDvrRulePriority(value)) fail(400, 'Choose a rule priority from 0 to 100.')
  return value as number
}
const ruleTitle = (value: string) => {
  if (typeof value !== 'string') fail(400, 'Use a programme title from 1 to 200 characters.')
  const title = value.trim(),
    key = normalizeProgrammeTitle(title)
  if (!key || title.length > limits.titleLength)
    fail(400, 'Use a programme title from 1 to 200 characters.')
  return { title, key }
}

/** Stored policy; an unrecognised value (e.g. from a newer version) blocks the rule. */
const storedPolicy = (rule: Row): DvrRuleAiringPolicy | null =>
  rule.airing_policy == null
    ? defaultAiringPolicy
    : isDvrRuleAiringPolicy(rule.airing_policy)
      ? rule.airing_policy
      : null

export const dvrRuleCreateSchema = z
  .object({
    channelId: z.string().min(1).max(100),
    programmeId: z.string().min(1).max(150).optional(),
    title: z.string().trim().min(1).max(limits.titleLength).optional(),
    paddingBeforeSeconds: z.number().int().min(0).max(limits.paddingBeforeSeconds).optional(),
    paddingAfterSeconds: z.number().int().min(0).max(limits.paddingAfterSeconds).optional(),
    priority: z.number().int().min(limits.priorityMin).max(limits.priorityMax).optional(),
    airingPolicy: z.enum(dvrRuleAiringPolicies).optional(),
  })
  .strict()
  .refine((v) => (v.programmeId === undefined) !== (v.title === undefined), {
    message: 'Choose a guide programme or enter a title.',
  })
const revisionField = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional()
export const dvrRuleEditSchema = z
  .object({
    title: z.string().trim().min(1).max(limits.titleLength).optional(),
    paddingBeforeSeconds: z.number().int().min(0).max(limits.paddingBeforeSeconds).optional(),
    paddingAfterSeconds: z.number().int().min(0).max(limits.paddingAfterSeconds).optional(),
    priority: z.number().int().min(limits.priorityMin).max(limits.priorityMax).optional(),
    /** Omitted by older clients: the saved policy is kept. */
    airingPolicy: z.enum(dvrRuleAiringPolicies).optional(),
    enabled: z.boolean().optional(),
    cancelScheduled: z.boolean().optional(),
    expectedRevision: revisionField,
  })
  .strict()
export const dvrRuleDeleteSchema = z
  .object({ cancelScheduled: z.boolean().optional(), expectedRevision: revisionField })
  .strict()
export const dvrRuleEvaluateSchema = z.object({}).strict()

/**
 * Direct callers (jobs, scripts, tests) get the same strict validation as the
 * HTTP adapter, with field-specific messages for the common mistakes.
 */
function validInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input ?? {})
  if (parsed.success) return parsed.data
  const field = parsed.error.issues[0]?.path[0]
  if (field === 'priority') return fail(400, 'Choose a rule priority from 0 to 100.')
  if (field === 'airingPolicy')
    return fail(400, 'Choose all matching airings or only guide-labelled new broadcasts.')
  if (field === 'paddingBeforeSeconds' || field === 'paddingAfterSeconds')
    return fail(400, 'Padding must be up to 30 minutes before and 60 minutes after a programme.')
  if (field === 'title') return fail(400, 'Use a programme title from 1 to 200 characters.')
  if (field === 'expectedRevision') return fail(400, 'Reload this rule and try again.')
  if (parsed.error.issues[0]?.code === 'custom')
    return fail(400, 'Choose a guide programme or enter a title.')
  return fail(400, 'Check the fields and try again.')
}

// --------------------------------------------------------------- permissions

function ownerRow(store: Store, profileId: string) {
  return store.one(
    'SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record,a.disabled account_disabled FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?',
    profileId,
  )
}
/** Mirrors dvr.ts ownership: enabled profile and household, not demo, recording permitted. */
function ownerProblem(store: Store, profileId: string): string | null {
  const r = ownerRow(store, profileId)
  if (!r || r.disabled || r.account_disabled || r.account_id === 'demo-household')
    return 'The rule owner is unavailable.'
  if (!profileDto(r).canRecord) return 'Recording is disabled for the rule owner or household.'
  return null
}
function ruleOwner(store: Store, profileId: string): Profile {
  const problem = ownerProblem(store, profileId)
  if (problem) fail(403, problem)
  return profileDto(ownerRow(store, profileId)!)
}
function canManage(store: Store, viewer: Profile, rule: Row) {
  if (viewer.accountId === 'demo-household') return false
  if (rule.profile_id === viewer.id) return true
  if (!viewer.isManager) return false
  const account = store.one('SELECT * FROM accounts WHERE id=? AND disabled=0', viewer.accountId)
  if (!account) return false
  return (
    !!account.is_admin ||
    store.one('SELECT account_id FROM profiles WHERE id=?', rule.profile_id)?.account_id ===
      viewer.accountId
  )
}
const restrictedAge = (viewer: Profile, age: number | null) =>
  viewer.ageLimit != null && (age == null || age > viewer.ageLimit)
/** Most restrictive known classification of the rule's channel and every match it has seen. */
function ruleAge(store: Store, rule: Row): number | null {
  const m = store.one(
    'SELECT MAX(age_rating) age,SUM(age_rating IS NULL) unknown FROM dvr_rule_matches WHERE rule_id=?',
    rule.id,
  )!
  if (m.unknown) return null
  const channel = store.one('SELECT * FROM tv_channels WHERE id=?', rule.channel_id)
  const floor = channel ? classificationAge(store, channel) : null
  if (floor == null) return null
  return Math.max(floor, m.age ?? 0)
}
function visibleRule(store: Store, viewer: Profile, ruleId: string) {
  ensureDvrRuleSchema(store)
  if (viewer.accountId === 'demo-household') fail(404, 'Recording rule unavailable.')
  const rule = store.one('SELECT * FROM dvr_rules WHERE id=?', ruleId)
  if (!rule || !canManage(store, viewer, rule)) fail(404, 'Recording rule unavailable.')
  return rule!
}

/**
 * Rules one profile owns, enabled or disabled: exact-title rules plus
 * native-episode rules (docs/dvr-episode-identity.md), which share the same
 * per-profile limit. Read-only; that side table may not exist yet.
 */
export function ownedRecordingRules(store: Store, profileId: string) {
  // Callers ensure dvr_rules exists outside their transaction first.
  const legacy = Number(
    store.one('SELECT COUNT(*) n FROM dvr_rules WHERE profile_id=?', profileId)!.n,
  )
  const episode = store.one(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='dvr_episode_rules'",
  )
    ? Number(store.one('SELECT COUNT(*) n FROM dvr_episode_rules WHERE profile_id=?', profileId)!.n)
    : 0
  return legacy + episode
}

// ------------------------------------------------------------------- records

function ruleEvent(store: Store, ruleId: string, kind: string, message: string) {
  store.run(
    'INSERT INTO dvr_rule_events VALUES (?,?,?,?,?)',
    id(),
    ruleId,
    kind,
    message.slice(0, 500),
    Date.now(),
  )
  store.run(
    'DELETE FROM dvr_rule_events WHERE rule_id=? AND id NOT IN (SELECT id FROM dvr_rule_events WHERE rule_id=? ORDER BY at DESC,rowid DESC LIMIT ?)',
    ruleId,
    ruleId,
    limits.events,
  )
}
const iso = (at: number) => new Date(at).toISOString()
const programmeDto = (row: Row): TvProgramme => ({
  id: row.id,
  title: row.title,
  description: row.description,
  start: row.starts_at,
  end: row.ends_at,
  category: row.category,
  ratings: JSON.parse(row.ratings ?? '[]'),
  ageRating: null,
  restricted: false,
})
function matchDto(store: Store, viewer: Profile, m: Row): DvrRuleMatch {
  const restricted = restrictedAge(viewer, m.age_rating)
  const recording = m.recording_id
    ? store.one('SELECT state FROM dvr_recordings WHERE id=?', m.recording_id)
    : null
  return {
    id: m.id,
    programmeId: restricted ? null : m.programme_id,
    title: restricted ? 'Restricted programme' : m.title,
    startsAt: m.starts_at,
    endsAt: m.ends_at,
    state: m.state,
    // Guide labels of a restricted programme are hidden like its title.
    message: restricted && guideSkipMessages.has(m.message) ? 'Not scheduled.' : m.message,
    recordingId: m.recording_id ?? null,
    recordingState: recording?.state ?? null,
    restricted,
    updatedAt: m.updated_at,
  }
}
function ruleDto(store: Store, viewer: Profile, rule: Row, matchLimit: number): DvrRule {
  const own = rule.profile_id === viewer.id,
    manage = canManage(store, viewer, rule)
  // Owners keep seeing the title they chose; other viewers need a known,
  // permitted classification for everything the rule has matched.
  const restricted = !own && restrictedAge(viewer, ruleAge(store, rule))
  const matches = restricted
    ? []
    : store
        .all(
          `SELECT * FROM dvr_rule_matches WHERE rule_id=? ORDER BY (ends_at<=?),
          CASE WHEN ends_at>? THEN starts_at ELSE -starts_at END,id LIMIT ?`,
          rule.id,
          Date.now(),
          Date.now(),
          matchLimit,
        )
        .map((m) => matchDto(store, viewer, m))
  return {
    id: rule.id,
    title: restricted ? 'Restricted rule' : rule.title,
    channelId: rule.channel_id,
    channelName:
      store.one('SELECT name FROM tv_channels WHERE id=?', rule.channel_id)?.name ??
      'Unavailable channel',
    ownerId: rule.profile_id,
    ownerName:
      store.one('SELECT name FROM profiles WHERE id=?', rule.profile_id)?.name ??
      'Unavailable profile',
    own,
    canManage: manage,
    canEdit: manage && !restricted && viewer.ageLimit == null,
    canPrioritize: manage && !restricted,
    restricted,
    enabled: !!rule.enabled,
    status: rule.enabled ? rule.status : 'disabled',
    message: rule.message,
    paddingBeforeSeconds: rule.padding_before,
    paddingAfterSeconds: rule.padding_after,
    priority: rule.priority ?? limits.defaultPriority,
    airingPolicy: storedPolicy(rule) ?? defaultAiringPolicy,
    revision: rule.revision,
    createdAt: rule.created_at,
    updatedAt: rule.updated_at,
    evaluatedAt: rule.evaluated_at || null,
    scheduledCount: store.one(
      "SELECT COUNT(*) n FROM dvr_rule_matches m JOIN dvr_recordings r ON r.id=m.recording_id WHERE m.rule_id=? AND m.state='scheduled' AND r.state IN ('scheduled','recording')",
      rule.id,
    )!.n,
    matches,
    events: store.all(
      'SELECT kind,message,at FROM dvr_rule_events WHERE rule_id=? ORDER BY at DESC,rowid DESC LIMIT 10',
      rule.id,
    ) as DvrRule['events'],
  }
}

// --------------------------------------------------------------------- reads

export function dvrRules(
  store: Store,
  viewer: Profile,
  filters: Record<string, string> = {},
): DvrRules {
  ensureDvrRuleSchema(store)
  const configured = !!store.options.recordingsRoot
  if (viewer.accountId === 'demo-household')
    return { configured: false, items: [], more: false, limit: limits.rulesPerProfile }
  const account = store.one('SELECT * FROM accounts WHERE id=? AND disabled=0', viewer.accountId)
  const admin = !!(viewer.isManager && account?.is_admin)
  const own = filters.own === 'true'
  const rows = store.all(
    `SELECT r.* FROM dvr_rules r JOIN profiles owner ON owner.id=r.profile_id
    WHERE r.profile_id=? OR (?=0 AND (?=1 OR (?=1 AND owner.account_id=?)))
    ORDER BY (r.profile_id=?) DESC,r.created_at DESC,r.id LIMIT ?`,
    viewer.id,
    own ? 1 : 0,
    admin ? 1 : 0,
    viewer.isManager ? 1 : 0,
    viewer.accountId,
    viewer.id,
    limits.listLimit + 1,
  )
  return {
    configured,
    items: rows
      .slice(0, limits.listLimit)
      .filter((r) => canManage(store, viewer, r))
      .map((r) => ruleDto(store, viewer, r, limits.listMatches)),
    more: rows.length > limits.listLimit,
    limit: limits.rulesPerProfile,
  }
}
export function dvrRuleDetails(store: Store, viewer: Profile, ruleId: string): DvrRule {
  return ruleDto(store, viewer, visibleRule(store, viewer, ruleId), limits.detailMatches)
}

// -------------------------------------------------------------------- writes

export async function createDvrRule(
  store: Store,
  actor: Profile,
  raw: DvrRuleCreate,
  device?: string,
): Promise<DvrRule> {
  ensureDvrRuleSchema(store)
  const input = validInput(dvrRuleCreateSchema, raw)
  if (!store.options.recordingsRoot)
    fail(409, 'An administrator must configure recording storage first.')
  let p = ruleOwner(store, actor.id)
  const before = input.paddingBeforeSeconds ?? 0,
    after = input.paddingAfterSeconds ?? 0,
    priority = rulePriority(input.priority ?? limits.defaultPriority),
    airingPolicy = input.airingPolicy ?? defaultAiringPolicy
  padding(before, after)
  if ((input.programmeId === undefined) === (input.title === undefined))
    fail(400, 'Choose a guide programme or enter a title.')
  if (input.title !== undefined && p.ageLimit != null)
    fail(403, 'Profiles with content limits create rules from a permitted guide programme.')
  await recordingChannel(store, p, input.channelId)
  // Revalidate everything after the asynchronous source refresh.
  p = ruleOwner(store, p.id)
  if (device && active(store, device).id !== p.id) fail(409, 'The active profile changed.')
  const channel = await recordingChannel(store, p, input.channelId)
  if (channel.sample) fail(409, 'Demo trailers cannot be recorded.')
  if (guideState(store, channel).status !== 'matched')
    fail(409, 'This channel needs a current, matched guide before a programme rule can be created.')
  const ruleId = store.transaction(() => {
    const owner = ruleOwner(store, p.id)
    let chosen: { title: string; key: string }
    if (input.programmeId !== undefined) {
      const row = store.one(
        'SELECT p.*,r.ratings FROM tv_programmes p LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id WHERE p.id=? AND p.channel_id=?',
        input.programmeId,
        channel.id,
      )
      if (!row) fail(409, 'Refresh the current guide before creating this rule.')
      if (classifyProgramme(store, owner, channel, programmeDto(row!)).restricted)
        fail(403, 'This programme is unavailable for this profile.')
      chosen = ruleTitle(row!.title)
    } else chosen = ruleTitle(input.title!)
    if (ownedRecordingRules(store, owner.id) >= limits.rulesPerProfile)
      fail(409, 'This profile already has 25 recording rules. Delete one first.')
    if (
      store.one(
        'SELECT id FROM dvr_rules WHERE profile_id=? AND channel_id=? AND title_key=?',
        owner.id,
        channel.id,
        chosen.key,
      )
    )
      fail(409, 'You already have a rule for this title on this channel.')
    const created = id(),
      now = Date.now()
    store.run(
      'INSERT INTO dvr_rules (id,profile_id,channel_id,title,title_key,source_key,padding_before,padding_after,priority,airing_policy,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      created,
      owner.id,
      channel.id,
      chosen.title,
      chosen.key,
      recordingConfigurationKey(store, channel.id),
      before,
      after,
      priority,
      airingPolicy,
      now,
      now,
    )
    ruleEvent(
      store,
      created,
      'created',
      `Rule created for exact title matches on this channel with priority ${priority}. Airings: ${airingPolicyLabel[airingPolicy].toLowerCase()}.`,
    )
    return created
  })
  return finishWrite(store, actor, ruleId)
}
async function finishWrite(store: Store, actor: Profile, ruleId: string) {
  await evaluateDvrRules(store, { ruleId })
  return dvrRuleDetails(store, actor, ruleId)
}

async function stopUnstarted(store: Store, actor: Profile, ruleId: string) {
  let stopped = 0
  for (const r of store.all(
    "SELECT r.id,m.id match_id FROM dvr_rule_matches m JOIN dvr_recordings r ON r.id=m.recording_id WHERE m.rule_id=? AND m.state='scheduled' AND r.state='scheduled' AND r.lease_owner IS NULL AND r.starts_at>? LIMIT 50",
    ruleId,
    Date.now(),
  )) {
    try {
      changeRecording(store, actor, r.id, 'stop')
      // Released, so re-enabling the rule can schedule the broadcast again.
      store.run(
        "UPDATE dvr_rule_matches SET state='skipped',message='Stopped when the rule was disabled or deleted.',updated_at=? WHERE id=?",
        Date.now(),
        r.match_id,
      )
      stopped++
    } catch {
      // Already started, finished or no longer manageable; leave it untouched.
    }
  }
  return stopped
}

export async function editDvrRule(
  store: Store,
  actor: Profile,
  ruleId: string,
  raw: DvrRuleEdit,
  device?: string,
): Promise<DvrRule> {
  const initial = visibleRule(store, actor, ruleId)
  const input = validInput(dvrRuleEditSchema, raw)
  const fields = [
    'title',
    'paddingBeforeSeconds',
    'paddingAfterSeconds',
    'priority',
    'airingPolicy',
    'enabled',
  ] as const
  if (input.cancelScheduled && input.enabled !== false)
    fail(400, 'Stopping scheduled recordings applies when disabling a rule.')
  if (!fields.some((f) => input[f] !== undefined)) fail(400, 'Choose a rule change.')
  if (input.expectedRevision !== undefined && input.expectedRevision !== initial.revision)
    fail(409, 'This rule changed. Reload it and try again.')
  const details = ruleDto(store, actor, initial, 0)
  const contentEdit =
    input.title !== undefined ||
    input.paddingBeforeSeconds !== undefined ||
    input.paddingAfterSeconds !== undefined
  if (contentEdit && !details.canEdit)
    fail(403, 'Only an unrestricted owner or manager can change this rule’s title or padding.')
  // The policy can broaden a rule, so it needs the same full edit permission;
  // priority-only (content-limited) editors cannot change it.
  if (input.airingPolicy !== undefined && !details.canEdit)
    fail(403, 'Only an unrestricted owner or manager can change which airings this rule records.')
  if (input.priority !== undefined && !details.canPrioritize)
    fail(403, 'Only an unrestricted owner or manager can change this rule’s priority.')
  const before = input.paddingBeforeSeconds ?? initial.padding_before,
    after = input.paddingAfterSeconds ?? initial.padding_after,
    priority =
      input.priority !== undefined
        ? rulePriority(input.priority)
        : (initial.priority ?? limits.defaultPriority)
  padding(before, after)
  const title = input.title !== undefined ? ruleTitle(input.title) : null
  let sourceKey: string | null = null
  if (input.enabled === true) {
    // Re-enabling is the explicit review that binds the current channel source.
    if (!store.options.recordingsRoot)
      fail(409, 'An administrator must configure recording storage first.')
    const owner = ruleOwner(store, initial.profile_id)
    await recordingChannel(store, owner, initial.channel_id)
    if (device && active(store, device).id !== actor.id) fail(409, 'The active profile changed.')
    const channel = await recordingChannel(
      store,
      ruleOwner(store, initial.profile_id),
      initial.channel_id,
    )
    if (channel.sample) fail(409, 'Demo trailers cannot be recorded.')
    sourceKey = recordingConfigurationKey(store, channel.id)
  }
  store.transaction(() => {
    const rule = visibleRule(store, actor, ruleId)
    if (rule.revision !== initial.revision) fail(409, 'This rule changed. Reload it and try again.')
    if (input.enabled === true) ruleOwner(store, rule.profile_id)
    if (
      title &&
      title.key !== rule.title_key &&
      store.one(
        'SELECT id FROM dvr_rules WHERE profile_id=? AND channel_id=? AND title_key=? AND id<>?',
        rule.profile_id,
        rule.channel_id,
        title.key,
        rule.id,
      )
    )
      fail(409, 'This profile already has a rule for this title on this channel.')
    const enabled = input.enabled ?? !!rule.enabled
    // Older clients omit the policy; the saved value (even an unsupported one) is kept.
    const priorPolicy = rule.airing_policy ?? defaultAiringPolicy
    const airingPolicy = input.airingPolicy ?? priorPolicy
    store.run(
      `UPDATE dvr_rules SET title=?,title_key=?,padding_before=?,padding_after=?,priority=?,airing_policy=?,enabled=?,
      status=?,message=?,source_key=?,revision=revision+1,updated_at=? WHERE id=?`,
      title?.title ?? rule.title,
      title?.key ?? rule.title_key,
      before,
      after,
      priority,
      airingPolicy,
      enabled ? 1 : 0,
      input.enabled === true ? 'active' : rule.status,
      input.enabled === true
        ? ''
        : input.enabled === false
          ? 'Disabled. Existing recordings, captures and history are kept.'
          : rule.message,
      sourceKey ?? rule.source_key,
      Date.now(),
      rule.id,
    )
    if (input.enabled !== undefined && input.enabled !== !!rule.enabled)
      ruleEvent(
        store,
        rule.id,
        input.enabled ? 'enabled' : 'disabled',
        input.enabled
          ? 'Rule enabled and bound to the current channel source.'
          : 'Rule disabled. Existing recordings and history are kept.',
      )
    if (contentEdit)
      ruleEvent(
        store,
        rule.id,
        'edited',
        'Title or padding changed. Existing schedules keep their original window.',
      )
    if (airingPolicy !== priorPolicy)
      ruleEvent(
        store,
        rule.id,
        'airing-policy',
        `Airings changed to ${(isDvrRuleAiringPolicy(airingPolicy) ? airingPolicyLabel[airingPolicy] : airingPolicy).toLowerCase()} for programmes scheduled from now on. Existing schedules keep the policy they were created with.`,
      )
    if (input.priority !== undefined && priority !== rule.priority)
      ruleEvent(
        store,
        rule.id,
        'priority',
        `Priority changed from ${rule.priority} to ${priority} for recordings scheduled from now on. Existing recordings keep their own priority.`,
      )
  })
  if (input.enabled === false && input.cancelScheduled) {
    const stopped = await stopUnstarted(store, actor, ruleId)
    store.run(
      'UPDATE dvr_rules SET message=? WHERE id=?',
      `Disabled. ${stopped} unstarted recording${stopped === 1 ? ' was' : 's were'} stopped; captures and history are kept.`,
      ruleId,
    )
    ruleEvent(store, ruleId, 'stopped', `Stopped ${stopped} unstarted rule recording(s).`)
  }
  const current = store.one('SELECT enabled FROM dvr_rules WHERE id=?', ruleId)
  return current?.enabled ? finishWrite(store, actor, ruleId) : dvrRuleDetails(store, actor, ruleId)
}

export async function deleteDvrRule(
  store: Store,
  actor: Profile,
  ruleId: string,
  raw: DvrRuleDelete = {},
) {
  const rule = visibleRule(store, actor, ruleId)
  const input = validInput(dvrRuleDeleteSchema, raw)
  if (input.expectedRevision !== undefined && input.expectedRevision !== rule.revision)
    fail(409, 'This rule changed. Reload it and try again.')
  // Stop new schedules first so a running evaluation cannot add one afterwards.
  store.run(
    'UPDATE dvr_rules SET enabled=0,revision=revision+1,updated_at=? WHERE id=?',
    Date.now(),
    rule.id,
  )
  const stopped = input.cancelScheduled ? await stopUnstarted(store, actor, ruleId) : 0
  store.transaction(() => {
    store.run('DELETE FROM dvr_rule_matches WHERE rule_id=?', ruleId)
    store.run('DELETE FROM dvr_rule_events WHERE rule_id=?', ruleId)
    store.run('DELETE FROM dvr_rules WHERE id=?', ruleId)
  })
  return { ok: true as const, stopped }
}

export async function evaluateDvrRuleNow(store: Store, actor: Profile, ruleId: string) {
  const rule = visibleRule(store, actor, ruleId)
  if (!rule.enabled) fail(409, 'Enable this rule before checking the guide.')
  return finishWrite(store, actor, ruleId)
}

// ---------------------------------------------------------------- evaluation

export type DvrRuleEvaluationOptions = {
  /** Evaluate one rule (if enabled) instead of a bounded pass over due rules. */
  ruleId?: string
  /** Force an IPTV/guide refresh first; the background job already refreshes on its schedule. */
  forceRefresh?: boolean
  /** Test seam: runs after a programme is claimed, before scheduleRecording. */
  beforeSchedule?: (programmeId: string) => Promise<void> | void
}

const passes = new WeakMap<Store, Promise<unknown>>()
const liveClaims = new Set<string>()
/** Serialised per store: concurrent callers queue behind the running pass. */
export function evaluateDvrRules(
  store: Store,
  options: DvrRuleEvaluationOptions = {},
): Promise<DvrRuleEvaluation> {
  const prior = passes.get(store) ?? Promise.resolve()
  const next = prior.catch(() => {}).then(() => pass(store, options))
  passes.set(
    store,
    next.catch(() => {}),
  )
  return next
}

async function pass(store: Store, options: DvrRuleEvaluationOptions) {
  const summary: DvrRuleEvaluation = {
    rules: 0,
    scheduled: 0,
    duplicates: 0,
    skipped: 0,
    blocked: 0,
  }
  if (store.closed) return summary
  ensureDvrRuleSchema(store)
  const ids = (
    options.ruleId
      ? store.all('SELECT id FROM dvr_rules WHERE id=? AND enabled=1', options.ruleId)
      : store.all(
          'SELECT id FROM dvr_rules WHERE enabled=1 ORDER BY evaluated_at,id LIMIT ?',
          limits.rulesPerPass,
        )
  ).map((r) => r.id as string)
  if (!ids.length) return summary
  if (!store.options.recordingsRoot) {
    for (const ruleId of ids) note(store, ruleId, 'Recording storage is not configured.')
    return summary
  }
  await refreshTv(store, !!options.forceRefresh)
  for (const ruleId of ids) {
    if (store.closed) break
    try {
      await evaluateRule(store, ruleId, summary, options)
    } catch (error) {
      if (store.closed) break
      note(
        store,
        ruleId,
        error instanceof HttpError ? error.message : 'The rule could not be evaluated.',
      )
    }
  }
  return summary
}
function note(store: Store, ruleId: string, message: string) {
  store.run(
    'UPDATE dvr_rules SET message=?,evaluated_at=? WHERE id=? AND enabled=1',
    message,
    Date.now(),
    ruleId,
  )
}
function block(store: Store, rule: Row, problem: string) {
  if (rule.status !== 'blocked' || rule.message !== problem)
    ruleEvent(store, rule.id, 'blocked', problem)
  store.run(
    "UPDATE dvr_rules SET status='blocked',message=?,evaluated_at=? WHERE id=?",
    problem,
    Date.now(),
    rule.id,
  )
}
/** Rule-level conditions; any failure blocks scheduling until it clears. */
function ruleProblem(store: Store, rule: Row) {
  const problem = ownerProblem(store, rule.profile_id)
  if (problem) return { problem }
  if (!storedPolicy(rule))
    return {
      problem:
        'This rule’s airing policy is not supported here. Edit the rule and choose its airings.',
    }
  const owner = profileDto(ownerRow(store, rule.profile_id)!)
  const channel = store.one('SELECT * FROM tv_channels WHERE id=? AND present=1', rule.channel_id)
  if (!channel || channel.sample || !store.options.iptvPlaylist)
    return { problem: 'The rule’s channel is no longer available.' }
  const floor = classificationAge(store, channel)
  if (restrictedAge(owner, floor))
    return { problem: 'The rule’s channel is unavailable under the owner’s content limits.' }
  if (recordingConfigurationKey(store, channel.id) !== rule.source_key)
    return {
      problem:
        'The channel source changed or is unavailable. Review the rule and enable it again to use the current source.',
    }
  return { owner, channel }
}
function setMatch(
  store: Store,
  rule: Row,
  programme: Row,
  age: number | null,
  state: DvrRuleMatch['state'],
  message: string,
  recordingId: string | null,
  claim: string | null = null,
) {
  const now = Date.now()
  store.run(
    `INSERT INTO dvr_rule_matches (id,rule_id,programme_id,title,starts_at,ends_at,age_rating,state,message,recording_id,claim,revision,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(rule_id,programme_id) DO UPDATE SET title=excluded.title,starts_at=excluded.starts_at,
    ends_at=excluded.ends_at,age_rating=excluded.age_rating,state=excluded.state,message=excluded.message,
    recording_id=COALESCE(excluded.recording_id,dvr_rule_matches.recording_id),claim=excluded.claim,revision=excluded.revision,updated_at=excluded.updated_at`,
    id(),
    rule.id,
    programme.id,
    programme.title,
    Date.parse(programme.starts_at),
    Date.parse(programme.ends_at),
    age,
    state,
    message,
    recordingId,
    claim,
    rule.revision,
    now,
    now,
  )
}
/** Pending claims left by an interrupted process are linked or released. */
function reconcile(store: Store, rule: Row) {
  for (const m of store.all(
    "SELECT * FROM dvr_rule_matches WHERE rule_id=? AND state='pending'",
    rule.id,
  )) {
    if (m.claim && liveClaims.has(m.claim)) continue
    const found = store.one(
      "SELECT id FROM dvr_recordings WHERE profile_id=? AND channel_id=? AND programme_id=? AND created_at>=? AND state IN ('scheduled','recording','complete','partial') ORDER BY created_at DESC LIMIT 1",
      rule.profile_id,
      rule.channel_id,
      m.programme_id,
      m.updated_at - 1000,
    )
    store.run(
      'UPDATE dvr_rule_matches SET state=?,message=?,recording_id=COALESCE(?,recording_id),claim=NULL,updated_at=? WHERE id=?',
      found ? 'scheduled' : 'skipped',
      found
        ? 'Linked the recording scheduled before an interruption.'
        : 'An interrupted evaluation will be retried.',
      found?.id ?? null,
      Date.now(),
      m.id,
    )
  }
}
/** Existing owner recordings whose unpadded window overlaps this broadcast. */
function covering(store: Store, rule: Row, programmeId: string, start: number, end: number) {
  const now = Date.now()
  const rows = store.all(
    `SELECT r.*,m.id match_id FROM dvr_recordings r
    LEFT JOIN dvr_rule_matches m ON m.recording_id=r.id AND m.rule_id=? AND m.state='scheduled'
    WHERE r.profile_id=? AND r.channel_id=? AND r.starts_at<? AND r.ends_at>?
    AND (r.state IN ('scheduled','recording','complete','partial') OR m.id IS NOT NULL)
    ORDER BY r.starts_at LIMIT 20`,
    rule.id,
    rule.profile_id,
    rule.channel_id,
    end + limits.paddingBeforeSeconds * 1000,
    start - limits.paddingAfterSeconds * 1000,
  )
  const overlapping = rows.filter(
    (r) =>
      r.programme_id === programmeId ||
      (r.starts_at + r.padding_before * 1000 < end && start < r.ends_at - r.padding_after * 1000),
  )
  const supersede = overlapping.filter(
    (r) =>
      r.match_id &&
      r.state === 'scheduled' &&
      !r.lease_owner &&
      r.starts_at > now &&
      r.programme_id &&
      r.programme_id !== programmeId &&
      !store.one('SELECT id FROM tv_programmes WHERE id=?', r.programme_id),
  )
  // The same guide entry, a viewer-stopped rule recording, or another recording
  // whose window fully contains the broadcast counts as covered. A partial
  // overlap (for example a short manual channel recording) does not.
  const duplicate = overlapping.find(
    (r) =>
      !supersede.includes(r) &&
      (r.programme_id === programmeId ||
        r.state === 'cancelled' ||
        (r.starts_at <= start && r.ends_at >= end)),
  )
  return { duplicate, supersede }
}
async function evaluateRule(
  store: Store,
  ruleId: string,
  summary: DvrRuleEvaluation,
  options: DvrRuleEvaluationOptions,
) {
  let rule = store.one('SELECT * FROM dvr_rules WHERE id=?', ruleId)
  if (!rule?.enabled) return
  summary.rules++
  const revision = rule.revision
  const checked = ruleProblem(store, rule)
  if ('problem' in checked) {
    block(store, rule, checked.problem!)
    summary.blocked++
    return
  }
  let { owner, channel } = checked
  if (guideState(store, channel).status !== 'matched') {
    store.run(
      "UPDATE dvr_rules SET status='active',message=?,evaluated_at=? WHERE id=?",
      'The channel guide is unavailable, so no programmes were checked. Existing schedules are kept.',
      Date.now(),
      rule.id,
    )
    return
  }
  if (rule.status === 'blocked') {
    ruleEvent(store, rule.id, 'resumed', 'Rule conditions cleared.')
    store.run("UPDATE dvr_rules SET status='active',message='' WHERE id=?", rule.id)
  }
  reconcile(store, rule)
  const now = Date.now()
  const candidates = store
    .all(
      `SELECT p.*,r.ratings FROM tv_programmes p LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id
      WHERE p.channel_id=? AND p.starts_at>? AND p.starts_at<? ORDER BY p.starts_at,p.id LIMIT 5000`,
      channel.id,
      iso(now),
      iso(now + limits.horizonDays * 86400000 - 60000),
    )
    .filter((p) => normalizeProgrammeTitle(p.title) === rule!.title_key)
    .slice(0, limits.candidatesPerPass)
  const counts = { scheduled: 0, duplicates: 0, skipped: 0 }
  for (const programme of candidates) {
    if (store.closed) return
    rule = store.one('SELECT * FROM dvr_rules WHERE id=?', ruleId)
    if (!rule?.enabled || rule.revision !== revision) return
    const recheck = ruleProblem(store, rule)
    if ('problem' in recheck) {
      block(store, rule, recheck.problem!)
      summary.blocked++
      return
    }
    ;({ owner, channel } = recheck)
    const existing = store.one(
      'SELECT * FROM dvr_rule_matches WHERE rule_id=? AND programme_id=?',
      rule.id,
      programme.id,
    )
    if (existing?.state === 'scheduled' && refusedAtCapture(store, existing.recording_id)) {
      // Capture start refused this new-only schedule on its guide labels.
      // Release the airing so a later guide correction can schedule it again.
      store.run(
        "UPDATE dvr_rule_matches SET state='skipped',message=?,updated_at=? WHERE id=? AND state='scheduled'",
        'Capture start was refused on the guide’s labels; the guide is checked again.',
        Date.now(),
        existing.id,
      )
      existing.state = 'skipped'
    }
    if (existing && existing.state !== 'skipped') continue
    const age = classifyProgramme(
      store,
      { ...owner, ageLimit: null },
      channel,
      programmeDto(programme),
    ).ageRating
    if (!programme.ends_at) {
      setMatch(
        store,
        rule,
        { ...programme, ends_at: programme.starts_at },
        age,
        'skipped',
        'The guide has no end time for this programme.',
        null,
      )
      counts.skipped++
      continue
    }
    const start = Date.parse(programme.starts_at),
      end = Date.parse(programme.ends_at)
    if (restrictedAge(owner, age)) {
      setMatch(
        store,
        rule,
        programme,
        age,
        'skipped',
        'Unavailable under the owner’s content limits, or its classification is unknown.',
        null,
      )
      counts.skipped++
      continue
    }
    const newOnly = storedPolicy(rule) === 'guide-new-only'
    if (newOnly) {
      // Current guide evidence, read now rather than from the candidate list.
      const evidence = newOnlyCheck(store, channel, programme.id)
      if (!evidence.eligible) {
        // Skipped rows are rechecked on every pass, so a correction can still
        // make this airing schedulable.
        setMatch(store, rule, programme, age, 'skipped', evidence.reason, null)
        counts.skipped++
        continue
      }
    }
    const cover = covering(store, rule, programme.id, start, end)
    if (cover.duplicate) {
      setMatch(
        store,
        rule,
        programme,
        age,
        'duplicate',
        cover.duplicate.state === 'cancelled'
          ? 'A viewer stopped this rule’s recording of this broadcast; it is not rescheduled.'
          : 'An existing recording already covers this broadcast.',
        cover.duplicate.id,
      )
      counts.duplicates++
      continue
    }
    const claim = id()
    const claimed = store.transaction(() => {
      const current = store.one('SELECT * FROM dvr_rules WHERE id=?', ruleId)
      if (!current?.enabled || current.revision !== revision) return false
      const prior = store.one(
        'SELECT state FROM dvr_rule_matches WHERE rule_id=? AND programme_id=?',
        ruleId,
        programme.id,
      )
      if (prior && prior.state !== 'skipped') return false
      setMatch(store, current, programme, age, 'pending', 'Scheduling…', null, claim)
      return true
    })
    if (!claimed) continue
    liveClaims.add(claim)
    try {
      await options.beforeSchedule?.(programme.id)
      let recordingId: string
      try {
        recordingId = (
          await scheduleRecording(store, owner, channel.id, {
            programmeId: programme.id,
            paddingBeforeSeconds: rule.padding_before,
            paddingAfterSeconds: rule.padding_after,
            // Only new schedules take the rule priority; earlier ones keep theirs.
            priority: rule.priority ?? limits.defaultPriority,
            // Rechecked after scheduleRecording's refresh and snapshotted for capture.
            ...(newOnly ? { airingPolicy: { policy: 'guide-new-only' as const, ruleId } } : {}),
          })
        ).id
      } catch (error) {
        if (store.closed) return
        const message =
          error instanceof HttpError ? error.message : 'The programme could not be scheduled.'
        const prior =
          error instanceof HttpError && error.status === 409 && /already scheduled/.test(message)
            ? store.one(
                "SELECT id FROM dvr_recordings WHERE profile_id=? AND programme_id=? AND state IN ('scheduled','recording','complete') LIMIT 1",
                rule.profile_id,
                programme.id,
              )
            : undefined
        settle(
          store,
          ruleId,
          programme.id,
          claim,
          prior ? 'duplicate' : 'skipped',
          prior ? 'An existing recording already covers this broadcast.' : message,
          prior?.id ?? null,
        )
        if (prior) counts.duplicates++
        else counts.skipped++
        const currentRule = store.one('SELECT * FROM dvr_rules WHERE id=?', ruleId)
        if (currentRule?.enabled && currentRule.revision === revision) {
          const currentProblem = ruleProblem(store, currentRule)
          if ('problem' in currentProblem) {
            block(store, currentRule, currentProblem.problem!)
            summary.blocked++
            break
          }
        }
        continue
      }
      if (store.closed) return
      // Revalidate after scheduleRecording's asynchronous refresh: the rule,
      // owner permissions, source binding or guide may have changed meanwhile.
      const after = store.one('SELECT * FROM dvr_rules WHERE id=?', ruleId)
      const recording = store.one('SELECT * FROM dvr_recordings WHERE id=?', recordingId)!
      const afterCheck = after ? ruleProblem(store, after) : { problem: 'The rule was deleted.' }
      const current = store.one(
        'SELECT p.*,r.ratings FROM tv_programmes p LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id WHERE p.id=? AND p.channel_id=?',
        programme.id,
        channel.id,
      )
      let problem: string | null = null
      if (!after?.enabled || after.revision !== revision)
        problem = 'The rule changed or was disabled while scheduling.'
      else if ('problem' in afterCheck) problem = afterCheck.problem!
      else if (recording.source_key !== after.source_key)
        problem = 'The channel source changed while scheduling.'
      else if (
        !current ||
        normalizeProgrammeTitle(current.title) !== after.title_key ||
        restrictedAge(
          afterCheck.owner!,
          classifyProgramme(
            store,
            { ...afterCheck.owner!, ageLimit: null },
            afterCheck.channel!,
            programmeDto(current),
          ).ageRating,
        )
      )
        problem = 'The guide entry or its classification changed while scheduling.'
      else if (
        newOnly &&
        (!newOnlyCheck(store, afterCheck.channel!, programme.id).eligible ||
          store.one(
            'SELECT policy FROM dvr_recording_guide_policy WHERE recording_id=?',
            recordingId,
          )?.policy !== 'guide-new-only')
      )
        problem = 'The guide’s new-broadcast label for this airing changed while scheduling.'
      if (problem) {
        try {
          changeRecording(
            store,
            profileDto(ownerRow(store, recording.profile_id)!),
            recordingId,
            'stop',
          )
        } catch {
          // Already terminal; nothing to undo.
        }
        settle(
          store,
          ruleId,
          programme.id,
          claim,
          'skipped',
          `Stopped the new recording: ${problem}`,
          recordingId,
        )
        if (after && 'problem' in afterCheck) block(store, after, afterCheck.problem!)
        counts.skipped++
        if (after && 'problem' in afterCheck) {
          summary.blocked++
          break
        }
        if (!after?.enabled || after.revision !== revision) break
        continue
      }
      settle(store, ruleId, programme.id, claim, 'scheduled', 'Scheduled.', recordingId)
      ruleEvent(store, ruleId, 'scheduled', `Scheduled a matching programme at ${iso(start)}.`)
      counts.scheduled++
      for (const old of cover.supersede) {
        try {
          changeRecording(store, profileDto(ownerRow(store, old.profile_id)!), old.id, 'stop')
          store.run(
            "UPDATE dvr_rule_matches SET state='superseded',message='The guide moved this broadcast; the corrected entry was scheduled instead.',updated_at=? WHERE id=?",
            Date.now(),
            old.match_id,
          )
          ruleEvent(
            store,
            ruleId,
            'superseded',
            'Replaced an unstarted schedule after a guide correction.',
          )
        } catch {
          // It started meanwhile; keep both rather than interrupt capture.
        }
      }
    } finally {
      liveClaims.delete(claim)
    }
  }
  if (store.closed) return
  summary.scheduled += counts.scheduled
  summary.duplicates += counts.duplicates
  summary.skipped += counts.skipped
  const final = store.one('SELECT * FROM dvr_rules WHERE id=?', ruleId)
  if (!final?.enabled || final.revision !== revision || final.status === 'blocked') return
  store.run(
    "UPDATE dvr_rules SET status='active',message=?,evaluated_at=? WHERE id=?",
    candidates.length
      ? `Checked ${candidates.length} upcoming exact title match${candidates.length === 1 ? '' : 'es'}: ${counts.scheduled} newly scheduled, ${counts.duplicates} already covered, ${counts.skipped} not scheduled.`
      : 'No upcoming programme on this channel has this exact title in the next seven days.',
    Date.now(),
    ruleId,
  )
  store.run(
    `DELETE FROM dvr_rule_matches WHERE rule_id=? AND ends_at<? AND state<>'pending'
    AND id NOT IN (SELECT id FROM dvr_rule_matches WHERE rule_id=? ORDER BY starts_at DESC LIMIT 100)`,
    ruleId,
    Date.now() - 30 * 86400000,
    ruleId,
  )
}
/** A new-only schedule whose capture start was refused on guide labels. */
function refusedAtCapture(store: Store, recordingId: string | null) {
  return (
    !!recordingId &&
    !!store.one(
      "SELECT g.recording_id FROM dvr_recording_guide_policy g JOIN dvr_recordings r ON r.id=g.recording_id WHERE g.recording_id=? AND g.refused_at IS NOT NULL AND r.state='blocked'",
      recordingId,
    )
  )
}
function settle(
  store: Store,
  ruleId: string,
  programmeId: string,
  claim: string,
  state: DvrRuleMatch['state'],
  message: string,
  recordingId: string | null,
) {
  store.run(
    'UPDATE dvr_rule_matches SET state=?,message=?,recording_id=COALESCE(?,recording_id),claim=NULL,updated_at=? WHERE rule_id=? AND programme_id=? AND claim=?',
    state,
    message.slice(0, 500),
    recordingId,
    Date.now(),
    ruleId,
    programmeId,
    claim,
  )
}

// -------------------------------------------------------------------- worker

export class DvrRuleWorker {
  private store: Store
  private timer: ReturnType<typeof setInterval> | null = null
  private running: Promise<unknown> | null = null
  private again = false
  private stopped = false
  readonly intervalMs: number
  constructor(store: Store, intervalMs = 5 * 60000) {
    this.store = store
    this.intervalMs = intervalMs
    store.disposers.add(() => this.stop())
  }
  start() {
    if (this.timer || this.stopped) return
    this.timer = setInterval(() => this.wake(), this.intervalMs)
    this.timer.unref()
    this.wake()
  }
  /** Request a pass soon (e.g. after a guide refresh); coalesces while one runs. */
  wake() {
    if (this.stopped || this.store.closed) return
    if (this.running) {
      this.again = true
      return
    }
    this.running = evaluateDvrRules(this.store)
      .catch(() => {})
      .finally(() => {
        this.running = null
        if (this.again && !this.stopped) {
          this.again = false
          this.wake()
        }
      })
  }
  stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
  }
  async settled() {
    while (this.running) await this.running
  }
}
const workers = new WeakMap<Store, DvrRuleWorker>(),
  liveWorkers = new Set<DvrRuleWorker>()
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    for (const w of liveWorkers) w.stop()
    liveWorkers.clear()
  })
/** Call from startBackgroundJobs. Idempotent per store. */
export function startDvrRules(store: Store, intervalMs?: number) {
  ensureDvrRuleSchema(store)
  let w = workers.get(store)
  if (!w) {
    w = new DvrRuleWorker(store, intervalMs)
    workers.set(store, w)
    liveWorkers.add(w)
    store.disposers.add(() => liveWorkers.delete(w!))
    w.start()
  }
  return w
}
/** Call after a successful scheduled/forced TV refresh. No-op before startDvrRules. */
export function wakeDvrRules(store: Store) {
  workers.get(store)?.wake()
}
/** Await the running worker pass and any queued evaluation (tests, shutdown). */
export async function settleDvrRules(store: Store) {
  await workers.get(store)?.settled()
  await passes.get(store)
}

// --------------------------------------------------------------------- route

/**
 * Optional HTTP adapter. `path` is the API path without `/api/` (for example
 * `dvr-rules/abc/evaluate`). Returns null for paths outside `dvr-rules`.
 * `parse` should be http.ts's strict JSON body reader.
 */
export async function routeDvrRules(context: {
  store: Store
  current: Profile
  fresh: () => Profile
  device: string
  method: string
  path: string
  query: URLSearchParams
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
}): Promise<{ status: number; body: unknown } | null> {
  const { store, current, fresh, device, method, path, parse } = context
  if (path !== 'dvr-rules' && !path.startsWith('dvr-rules/')) return null
  const [, ruleId, action, extra] = path.split('/')
  if (extra !== undefined) return fail(404, 'Unknown recording rule endpoint.')
  if (!ruleId) {
    if (method === 'GET')
      return { status: 200, body: dvrRules(store, current, Object.fromEntries(context.query)) }
    if (method === 'POST') {
      const input = await parse(dvrRuleCreateSchema)
      return { status: 201, body: await createDvrRule(store, fresh(), input, device) }
    }
  } else if (!action) {
    if (method === 'GET') return { status: 200, body: dvrRuleDetails(store, current, ruleId) }
    if (method === 'POST') {
      const input = await parse(dvrRuleEditSchema)
      return { status: 200, body: await editDvrRule(store, fresh(), ruleId, input, device) }
    }
  } else if (action === 'evaluate' && method === 'POST') {
    await parse(dvrRuleEvaluateSchema)
    return { status: 200, body: await evaluateDvrRuleNow(store, fresh(), ruleId) }
  } else if (action === 'delete' && method === 'POST') {
    const input = await parse(dvrRuleDeleteSchema)
    return { status: 200, body: await deleteDvrRule(store, fresh(), ruleId, input) }
  }
  return fail(404, 'Unknown recording rule endpoint.')
}
