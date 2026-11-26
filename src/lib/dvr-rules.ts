// Client-safe DTOs and pure helpers for recurring programme recording rules.
// Server modules import these types; this file must not import server code.
import { DEFAULT_RECORDING_PRIORITY } from './dvr-plan.ts'
import type { DvrRuleAiringPolicy } from './guide-evidence.ts'
export type { DvrRuleAiringPolicy } from './guide-evidence.ts'

export const dvrRuleLimits = {
  /** Rules (enabled or disabled) one profile may own. */
  rulesPerProfile: 25,
  /** Guide horizon examined for future programmes, matching scheduleRecording's limit. */
  horizonDays: 7,
  /** Matching programmes considered per rule and evaluation pass. */
  candidatesPerPass: 20,
  /** Enabled rules evaluated per background pass (oldest evaluation first). */
  rulesPerPass: 100,
  /** Rules returned by one list request. */
  listLimit: 100,
  /** Matches returned with a rule in a list / detail response. */
  listMatches: 5,
  detailMatches: 50,
  /** Retained events per rule. */
  events: 50,
  titleLength: 200,
  paddingBeforeSeconds: 1800,
  paddingAfterSeconds: 3600,
  /** Priority given to recordings a rule schedules from now on (same scale as manual recordings). */
  priorityMin: 0,
  priorityMax: 100,
  defaultPriority: DEFAULT_RECORDING_PRIORITY,
} as const

/** Whole number from 0 to 100, the same scale as a manual recording's priority. */
export const isDvrRulePriority = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= dvrRuleLimits.priorityMin &&
  value <= dvrRuleLimits.priorityMax

/**
 * Exact title matching after Unicode compatibility normalisation, case folding
 * and whitespace collapsing. Punctuation, accents, episode suffixes and
 * language variants are significant: guide episode labels are unverified
 * provider assertions, so Lantern never guesses that different titles are one
 * series.
 */
export function normalizeProgrammeTitle(title: string) {
  return title.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
}

export type DvrRuleStatus = 'active' | 'disabled' | 'blocked'
export type DvrRuleMatchState =
  /** Claimed by an evaluation that has not finished (or was interrupted by a restart). */
  | 'pending'
  /** scheduleRecording created `recordingId` for this programme. */
  | 'scheduled'
  /** An existing recording of the owner already covers this broadcast. */
  | 'duplicate'
  /** Replaced by a corrected guide entry; its unstarted recording was stopped. */
  | 'superseded'
  /** Not scheduled this time (restricted, limit, storage, error); re-evaluated later. */
  | 'skipped'

export type DvrRuleMatch = {
  id: string
  /** Null when restricted for the viewer. */
  programmeId: string | null
  /** "Restricted programme" when the viewer's content limits do not permit it. */
  title: string
  startsAt: number
  endsAt: number
  state: DvrRuleMatchState
  message: string
  recordingId: string | null
  recordingState: string | null
  restricted: boolean
  updatedAt: number
}

export type DvrRule = {
  id: string
  /** "Restricted rule" for non-owners whose limits do not permit the rule's known content. */
  title: string
  channelId: string
  channelName: string
  ownerId: string
  ownerName: string
  own: boolean
  canManage: boolean
  /** Viewer may edit title, padding and airing policy (manage + not restricted + no content limit). */
  canEdit: boolean
  /** Viewer may change the rule priority (manage + not restricted). */
  canPrioritize: boolean
  restricted: boolean
  enabled: boolean
  status: DvrRuleStatus
  message: string
  paddingBeforeSeconds: number
  paddingAfterSeconds: number
  /**
   * Priority (0–100) given to recordings this rule schedules from now on.
   * Changing it never rewrites recordings the rule already scheduled.
   */
  priority: number
  /**
   * Which exact-title airings new schedules use: all (default, including
   * repeats) or only those the guide explicitly labels new. Changing it never
   * rewrites existing schedules; each keeps the policy it was created with.
   */
  airingPolicy: DvrRuleAiringPolicy
  /** Increases on every rule edit; send as expectedRevision to reject stale changes. */
  revision: number
  createdAt: number
  updatedAt: number
  evaluatedAt: number | null
  scheduledCount: number
  matches: DvrRuleMatch[]
  events: { kind: string; message: string; at: number }[]
}

export type DvrRules = {
  configured: boolean
  items: DvrRule[]
  more: boolean
  limit: number
}

/** POST /api/dvr-rules — exactly one of programmeId or title. */
export type DvrRuleCreate = {
  channelId: string
  programmeId?: string
  title?: string
  paddingBeforeSeconds?: number
  paddingAfterSeconds?: number
  /** 0–100, default 50. */
  priority?: number
  /** Default 'all-airings'. */
  airingPolicy?: DvrRuleAiringPolicy
}
/** POST /api/dvr-rules/:id — at least one of title, padding, priority, airingPolicy or enabled. */
export type DvrRuleEdit = {
  title?: string
  paddingBeforeSeconds?: number
  paddingAfterSeconds?: number
  /** Applies only to schedules the rule creates after the change. */
  priority?: number
  /** Omit to keep the saved policy (older clients never send it). Needs canEdit. */
  airingPolicy?: DvrRuleAiringPolicy
  enabled?: boolean
  /** With enabled:false, also stop this rule's recordings that have not started. */
  cancelScheduled?: boolean
  /** Reject the change with 409 when the rule has been edited since this revision. */
  expectedRevision?: number
}
/** POST /api/dvr-rules/:id/delete */
export type DvrRuleDelete = { cancelScheduled?: boolean; expectedRevision?: number }

export type DvrRuleEvaluation = {
  rules: number
  scheduled: number
  duplicates: number
  skipped: number
  blocked: number
}
