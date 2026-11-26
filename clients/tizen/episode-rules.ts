// Browser-safe helpers for Samsung native-episode recording rules
// (docs/dvr-episode-identity.md). No DOM, storage or network access;
// Chromium 85 compatible. The server stays authoritative for every check.
import {
  episodeIdentityLimits as LIMITS,
  type EpisodeRule,
  type EpisodeRulePreviewRequest,
} from '../../src/lib/dvr-episode-identity.ts'
import { dvrRuleLimits } from '../../src/lib/dvr-rules.ts'
import { defaultAiringPolicy, type DvrRuleAiringPolicy } from '../../src/lib/guide-evidence.ts'

/**
 * A remote draft. Field values stay unvalidated text while the viewer moves
 * between the channel, episode and airing pages, so Back never loses them.
 * `scope` starts unchosen for a new rule: choosing is an explicit step.
 */
export type EpisodeRuleTvDraft = {
  titleId: string
  titleName: string
  ruleId: string | null
  revision: number | null
  channelIds: string[]
  scope: 'all' | 'episodes' | null
  episodeIds: string[]
  /** Labels of chosen episodes, for the review summary. */
  episodeLabels: Record<string, string>
  policy: DvrRuleAiringPolicy
  before: number | string
  after: number | string
  priority: number | string
}
export const newEpisodeRuleDraft = (titleId: string, titleName: string): EpisodeRuleTvDraft => ({
  titleId,
  titleName,
  ruleId: null,
  revision: null,
  channelIds: [],
  scope: null,
  episodeIds: [],
  episodeLabels: {},
  policy: defaultAiringPolicy,
  before: 0,
  after: 0,
  priority: dvrRuleLimits.defaultPriority,
})
export function episodeRuleDraftFrom(rule: EpisodeRule): EpisodeRuleTvDraft {
  const episodes = rule.scope.kind === 'episodes' ? rule.scope.episodes : []
  const labels: Record<string, string> = {}
  for (const e of episodes) labels[e.episodeId] = `S${e.season} E${e.number} · ${e.name}`
  return {
    titleId: rule.titleId,
    titleName: rule.seriesName,
    ruleId: rule.id,
    revision: rule.revision,
    channelIds: rule.channels.filter((c) => c.current).map((c) => c.id),
    scope: rule.scope.kind,
    episodeIds: episodes.map((e) => e.episodeId),
    episodeLabels: labels,
    policy: rule.airingPolicy,
    before: rule.paddingBeforeSeconds / 60,
    after: rule.paddingAfterSeconds / 60,
    priority: rule.priority,
  }
}
/** Toggles one id, refusing to grow past `limit`. Returns null when refused. */
export function toggleChoice(list: string[], id: string, limit: number): string[] | null {
  if (list.indexOf(id) >= 0) return list.filter((x) => x !== id)
  return list.length >= limit ? null : list.concat([id])
}
const whole = (value: number | string, min: number, max: number, message: string) => {
  const text = String(value).trim(),
    n = Number(text)
  if (text === '' || !Number.isInteger(n) || n < min || n > max) throw new Error(message)
  return n
}
/** The exact body sent for review, or an Error explaining what the viewer must choose. */
export function episodeRulePreviewBody(draft: EpisodeRuleTvDraft): EpisodeRulePreviewRequest {
  if (!draft.channelIds.length || draft.channelIds.length > LIMITS.channelsPerRule)
    throw new Error(`Choose 1 to ${LIMITS.channelsPerRule} channels.`)
  if (!draft.scope) throw new Error('Choose which episodes this rule records.')
  if (
    draft.scope === 'episodes' &&
    (!draft.episodeIds.length || draft.episodeIds.length > LIMITS.episodesPerRule)
  )
    throw new Error(`Choose 1 to ${LIMITS.episodesPerRule} episodes.`)
  const before = whole(
    draft.before,
    0,
    dvrRuleLimits.paddingBeforeSeconds / 60,
    'Choose up to 30 minutes before the programme.',
  )
  const after = whole(
    draft.after,
    0,
    dvrRuleLimits.paddingAfterSeconds / 60,
    'Choose up to 60 minutes after the programme.',
  )
  const priority = whole(
    draft.priority,
    dvrRuleLimits.priorityMin,
    dvrRuleLimits.priorityMax,
    'Choose a whole rule priority from 0 to 100.',
  )
  return {
    titleId: draft.titleId,
    channelIds: draft.channelIds.slice(),
    scope:
      draft.scope === 'all'
        ? { kind: 'all' }
        : { kind: 'episodes', episodeIds: draft.episodeIds.slice() },
    airingPolicy: draft.policy,
    paddingBeforeSeconds: before * 60,
    paddingAfterSeconds: after * 60,
    priority,
    ...(draft.ruleId ? { ruleId: draft.ruleId, expectedRevision: draft.revision! } : {}),
  }
}
export const episodeDraftScopeText = (draft: EpisodeRuleTvDraft) =>
  draft.scope === 'all'
    ? 'All episodes, including later ones'
    : draft.scope === 'episodes'
      ? `${draft.episodeIds.length} chosen episode${draft.episodeIds.length === 1 ? '' : 's'}`
      : 'Not chosen'
export const episodeRulesPath = (titleId?: string) =>
  titleId ? `dvr-episodes/rules?${new URLSearchParams({ titleId })}` : 'dvr-episodes/rules'
export const episodeChoicesPath = (titleId: string, season?: number | null) =>
  `dvr-episodes/series/${encodeURIComponent(titleId)}${season == null ? '' : `?season=${season}`}`
/** A confirmation whose outcome the TV cannot know: network failure or a server error. */
export const uncertainOutcome = (error: unknown) => {
  const status = (error as { status?: number }).status
  return !status || status >= 500
}
export const episodeRuleStatus = (rule: EpisodeRule) =>
  !rule.enabled ? 'Disabled' : rule.status === 'blocked' ? 'Blocked' : 'Active'
