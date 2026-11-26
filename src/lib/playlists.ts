import type { Title } from './types.ts'

export const PLAYLIST_LIMITS = {
  playlistsPerProfile: 200,
  entriesPerPlaylist: 1000,
  name: 100,
  description: 1000,
} as const

export type PlaylistSummary = {
  id: string
  name: string
  description: string
  count: number
  revision: number
  updatedAt: number
}

export type PlaylistEpisode = {
  id: string
  name: string
  season: number
  number: number
  available: boolean
}

export type PlaylistTitle = Pick<
  Title,
  'id' | 'name' | 'kind' | 'year' | 'ageRating' | 'poster' | 'backdrop'
> & { available: boolean }

export type PlaylistEntry = {
  id: string
  position: number
  title: PlaylistTitle
  episode: PlaylistEpisode | null
}

export type Playlist = PlaylistSummary & { entries: PlaylistEntry[] }

export const playlistEntryLabel = (entry: PlaylistEntry) =>
  entry.episode
    ? `${entry.title.name} · S${entry.episode.season} E${entry.episode.number} · ${entry.episode.name}`
    : entry.title.name
