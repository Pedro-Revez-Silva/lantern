export type Profile = {
  id: string
  accountId: string
  accountName: string
  name: string
  avatar: string
  ageLimit: number | null
  canRequest: boolean
  locked: boolean
  isManager: boolean
}
export type Episode = {
  id: string
  name: string
  season: number
  number: number
  fileId: string | null
  duration: number
  position: number
  completed: boolean
  subtitles: Title['subtitles']
}
export type Account = {
  id: string
  name: string
  username: string
  isAdmin: boolean
  canRequest: boolean
  ageLimit: number | null
}
export type Title = {
  id: string
  name: string
  kind: 'movie' | 'series'
  year: number
  overview: string
  genres: string[]
  ageRating: number | null
  duration: number
  poster: string
  backdrop: string
  available: boolean
  fileId: string | null
  resolution: string | null
  requested: boolean
  inList: boolean
  progress: number
  position: number
  completed: boolean
  reason?: string
  subtitles: { id: string; language: string; label: string }[]
  sample: boolean
  episodes: Episode[]
}
export type RequestItem = {
  id: string
  title: Title
  requestedAt: string
  status: 'ready' | 'requested'
  alsoWanted: number
}
export type Bootstrap = {
  accounts: Account[]
  profiles: Profile[]
  activeProfile: Profile | null
  demo: boolean
  jellyfinMigration: boolean
  allowSignup: boolean
}
export type Feed = {
  featured: Title | null
  continuing: Title[]
  ready: Title[]
  recommended: Title[]
  family: Title[]
  recent: Title[]
}
export type LibraryStatus = {
  mediaRootConfigured: boolean
  files: number
  titles: number
  lastScan: string | null
  demoMediaReady: boolean
  acquisition: 'not-configured'
  playback: 'direct'
  subtitleLanguages: string[]
}
