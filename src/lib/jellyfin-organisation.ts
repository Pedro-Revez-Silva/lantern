export const JELLYFIN_ORGANISATION_PATH = 'manage/jellyfin-organisation'

export const JELLYFIN_ORGANISATION_LIMITS = {
  groupPage: 100,
  memberPage: 200,
  groupsPerPerson: 500,
  membersPerGroup: 1000,
  membersPerRun: 20000,
  listPage: 50,
  collectionsPerProfile: 100,
  titlesPerCollection: 500,
} as const

export type OrganisationState =
  'inventory' | 'review' | 'applying' | 'completed' | 'cancelled' | 'stale'
export type OrganisationPhase = 'people' | 'groups' | 'members' | 'apply' | 'done'
export type GroupKind = 'collection' | 'playlist'

export type MemberOutcome =
  | 'attach'
  | 'kept'
  | 'already-in-lantern'
  | 'removed-in-lantern'
  | 'unproven'
  | 'episode-in-collection'
  | 'season-in-collection'
  | 'repeated-in-collection'
  | 'unsupported-kind'
  | 'hidden-for-profile'

export type PlanOutcome =
  | 'create'
  | 'update'
  | 'unchanged'
  | 'skip'
  | 'no-target'
  | 'profile-unavailable'
  | 'unsupported-media'
  | 'too-large-in-jellyfin'
  | 'too-large-for-lantern'
  | 'profile-limit'
  | 'name-taken'
  | 'nothing-to-attach'
  | 'changed-while-reading'
  | 'removed-in-lantern'
  | 'archived-in-lantern'

export type AppliedOutcome =
  | 'created'
  | 'updated'
  | 'unchanged'
  | 'skipped'
  | 'refused'
  | 'changed-in-jellyfin'
  | 'target-changed'
  | 'removed-in-lantern'

export type PersonDecision =
  { kind: 'binding' } | { kind: 'skip' } | { kind: 'profile'; profileId: string }

export type OrganisationProfileChoice = {
  id: string
  name: string
  householdName: string
  ageLimit: number | null
  boundSourceUser: string | null
}

export type OrganisationPerson = {
  ref: string
  sourceName: string
  disabledInSource: boolean
  decision: PersonDecision
  boundProfileId: string | null
  target: { profileId: string; profileName: string; householdName: string } | null
  problem: string | null
}

export type MemberCounts = {
  total: number
  attach: number
  kept: number
  refused: number
  hidden: number
  removedInLantern: number
}

export type OrganisationPlan = {
  personRef: string
  personName: string
  decision: 'import' | 'skip'
  outcome: PlanOutcome
  nativeName: string | null
  members: MemberCounts
  shared: boolean
  applied: AppliedOutcome | null
  appliedReason: string | null
  added: number | null
  nativeId: string | null
}

export type OrganisationGroup = {
  ref: string
  kind: GroupKind
  name: string
  mediaType: string
  audience: number
  plans: OrganisationPlan[]
}

export type OrganisationMember = {
  position: number
  entryKey: string
  sourceId: string
  kind: string
  name: string
  detail: string | null
  outcome: MemberOutcome
}

export type OrganisationSummary = {
  collections: number
  playlists: number
  create: number
  update: number
  unchanged: number
  refused: number
  skipped: number
  attachMembers: number
  refusedMembers: number
}

export type OrganisationView = {
  id: string
  state: OrganisationState
  phase: OrganisationPhase
  step: number
  server: { id: string; name: string; version: string }
  createdAt: number
  updatedAt: number
  completedAt: number | null
  problem: string | null
  progress: { label: string; done: number; total: number | null }
  people: OrganisationPerson[]
  summary: OrganisationSummary
  digest: string
  canConfirm: boolean
  blockers: string[]
  warnings: string[]
  limits: string[]
}

export type OrganisationConfiguration =
  { state: 'off' } | { state: 'invalid'; problem: string } | { state: 'ready' }

export type OrganisationStatus = {
  configuration: OrganisationConfiguration
  active: OrganisationView | null
  recent: { id: string; state: OrganisationState; serverName: string; createdAt: number }[]
  profiles: OrganisationProfileChoice[]
}

export type OrganisationStepResult = {
  step: number
  duplicate: boolean
  run: OrganisationView
}

export const PLAN_OUTCOME_TEXT: Record<PlanOutcome, string> = {
  create: 'Will be created',
  update: 'New entries will be added',
  unchanged: 'Already in Lantern; nothing new',
  skip: 'Not moved',
  'no-target': 'Choose who receives it first',
  'profile-unavailable': 'The chosen profile is disabled or unavailable',
  'unsupported-media': 'Music, photo and book lists are not moved',
  'too-large-in-jellyfin': 'Too large to read in one move; nothing is moved',
  'too-large-for-lantern': 'Larger than Lantern allows; nothing is moved, nothing is cut',
  'profile-limit': 'The profile has no room for another one',
  'name-taken': 'Lantern already has collections with this name and its Jellyfin variant',
  'nothing-to-attach': 'Nothing to add for this profile',
  'changed-while-reading': 'Changed in Jellyfin while it was being read; start again',
  'removed-in-lantern': 'Removed in Lantern after an earlier move; not recreated',
  'archived-in-lantern': 'Archived in Lantern; left as it is',
}

export const MEMBER_OUTCOME_TEXT: Record<MemberOutcome, string> = {
  attach: 'Will be added',
  kept: 'Already moved earlier',
  'already-in-lantern': 'Already in this Lantern collection',
  'removed-in-lantern': 'Removed in Lantern after an earlier move; stays removed',
  unproven: 'Not matched exactly to a Lantern title or episode',
  'episode-in-collection': 'Lantern collections hold films and series, not single episodes',
  'season-in-collection': 'Lantern collections hold films and series, not seasons',
  'repeated-in-collection': 'Repeated; a Lantern collection holds each title once',
  'unsupported-kind':
    'Not moved: music, photos, books, home videos, trailers and seasons stay in Jellyfin',
  'hidden-for-profile': 'Hidden by this profile’s age or library limit in Lantern',
}

export const APPLIED_OUTCOME_TEXT: Record<AppliedOutcome, string> = {
  created: 'Created',
  updated: 'Entries added',
  unchanged: 'Nothing new',
  skipped: 'Not moved',
  refused: 'Not moved',
  'changed-in-jellyfin': 'Changed in Jellyfin after the review; nothing was changed',
  'target-changed': 'The profile changed after the review; nothing was changed',
  'removed-in-lantern': 'Removed in Lantern after the review; not recreated',
}
