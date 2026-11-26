export const SEERR_WATCHLIST_PATH = 'manage/seerr-migration/watchlists'

export const SEERR_WATCHLIST_LIMITS = {
  pagesPerPerson: 50,
  people: 200,
  pagesPerStep: 5,
  peoplePerApplyStep: 5,
  restarts: 3,
  itemsPerPage: 100,
  titlesPerMove: 1000,
  titlesPerStep: 10,
  serverErrorsBeforeLeaveOut: 2,
} as const

export type WatchlistMoveState =
  'reading' | 'review' | 'applying' | 'completed' | 'cancelled' | 'stale'

export type WatchlistPersonState =
  'pending' | 'read' | 'unreadable' | 'too-large' | 'missing-in-seerr' | 'profile-unavailable'

export type WatchlistItemOutcome =
  | 'add'
  | 'added'
  | 'already-on-watch-later'
  | 'kept'
  | 'native-choice-kept'
  | 'title-not-in-lantern'
  | 'title-conflict'
  | 'not-classified-for-profile'
  | 'outside-profile-libraries'
  | 'person-refused'
  | 'withdraw'
  | 'source-incomplete'
  | 'consolidated-kept'
  | 'withdrawn'
  | 'changed-in-lantern'
  | 'not-applied'
  | 'create'
  | 'created'
  | 'title-missing-in-seerr'
  | 'title-unreadable'
  | 'title-adult'
  | 'title-identity-conflict'
  | 'title-over-limit'
  | 'title-source-error'

export type WatchlistTitleState =
  | 'wanted'
  | 'described'
  | 'native'
  | 'missing'
  | 'unreadable'
  | 'adult'
  | 'over-limit'
  | 'source-error'

export type WatchlistTitleFailure = {
  kind: 'movie' | 'series'
  tmdbId: number
  serverErrors: number
  status: number | null
  revision: string
  canLeaveOut: boolean
}

export type WatchlistTitlesView = {
  total: number
  counts: Partial<Record<WatchlistTitleState, number>>
  toCreate: number
  failure: WatchlistTitleFailure | null
}

export type WatchlistPersonView = {
  sourceUserId: string
  sourceName: string
  profileId: string
  profileName: string
  householdName: string
  state: WatchlistPersonState
  fromPlex: boolean
  total: number
  unreadableItems: number
  duplicateItems: number
  counts: Partial<Record<WatchlistItemOutcome, number>>
}

export type WatchlistMoveView = {
  id: string
  state: WatchlistMoveState
  step: number
  serverName: string
  problem: string | null
  createdAt: number
  updatedAt: number
  completedAt: number | null
  digest: string | null
  confirmed: boolean
  people: WatchlistPersonView[]
  counts: Partial<Record<WatchlistItemOutcome, number>>
  completeReplacement: boolean
  progress: { done: number; total: number }
  createTitles?: true
  country?: string
  titles?: WatchlistTitlesView
}

export type WatchlistItemView = {
  sourceUserId: string
  profileName: string
  kind: 'movie' | 'series'
  tmdbId: number
  titleId: string | null
  titleName: string | null
  outcome: WatchlistItemOutcome
}

export type WatchlistItemPage = { items: WatchlistItemView[]; total: number; offset: number }

export type WatchlistStatus = {
  active: WatchlistMoveView | null
  recent: {
    id: string
    state: WatchlistMoveState
    serverName: string
    createdAt: number
    completedAt: number | null
  }[]
}

export const WATCHLIST_OUTCOME_TEXT: Record<WatchlistItemOutcome, string> = {
  add: 'Will be added to Watch later',
  added: 'Added to Watch later',
  'already-on-watch-later': 'Already on their Watch later; kept as it is',
  kept: 'Brought across earlier and still on their Watch later',
  'native-choice-kept':
    'They changed this title on their Watch later in Lantern themselves; their choice is kept',
  'title-not-in-lantern': 'Lantern does not have this title, so it is not added',
  'title-conflict': 'Several Lantern titles claim this title; review them first',
  'not-classified-for-profile': 'Not classified for this profile’s age limit',
  'outside-profile-libraries': 'Outside the libraries this profile can see',
  'person-refused': 'This person’s list was not brought across',
  withdraw: 'Removed from their Seerr watchlist; will be removed from Watch later',
  withdrawn: 'Removed from Watch later because it left their Seerr watchlist',
  'consolidated-kept':
    'Lantern combined this title with another since it was brought across, so it stays on Watch later',
  'source-incomplete':
    'Not found in their Seerr watchlist, but Lantern could not confirm the whole list, so it is kept',
  'changed-in-lantern': 'Changed in Lantern after the review; not changed',
  'not-applied': 'Not changed because the move stopped',
  create:
    'Lantern will add this title’s details to its catalogue (no file, nothing downloaded) and put it on Watch later',
  created:
    'Details added to Lantern’s catalogue and put on Watch later; it plays once a file is added',
  'title-missing-in-seerr': 'Seerr no longer has this title, so it is not added',
  'title-unreadable':
    'Seerr described this title in a way Lantern could not check, so it is not added',
  'title-adult': 'Seerr marks this title as adult, so Lantern does not add it',
  'title-identity-conflict':
    'Another Lantern title already has this title’s IMDb or TVDB id; review them first',
  'title-over-limit': 'More than 1,000 new titles in one move; this one is not added',
  'title-source-error':
    'Seerr kept failing to describe this title; left out by an administrator and not added',
}

export const WATCHLIST_PERSON_TEXT: Record<WatchlistPersonState, string> = {
  pending: 'Not read yet',
  read: 'Read completely',
  unreadable: 'Seerr’s list kept changing or could not be read; nothing changes for this person',
  'too-large': 'More than 1,000 titles; nothing changes for this person',
  'missing-in-seerr': 'Seerr no longer has this person; nothing changes for them',
  'profile-unavailable': 'Their Lantern profile is turned off or no longer linked; nothing changes',
}
