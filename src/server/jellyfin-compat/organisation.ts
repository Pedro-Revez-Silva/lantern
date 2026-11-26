import { playlistDetails, playlists } from '../playlists.ts'
import { collectionDetails, collections } from '../collections.ts'
import type { Row } from '../store.ts'
import type { CompatContext } from './auth.ts'
import { episodeItem, seriesDetail, titleItems, titleRowsByIds, userData } from './items.ts'

export const ORGANISATION_VIEWS = ['playlists', 'collections'] as const
export type OrganisationView = (typeof ORGANISATION_VIEWS)[number]

function viewItem(context: CompatContext, view: OrganisationView, count: number): Row {
  const id = context.ids.id('view', view)
  return {
    Name: view === 'playlists' ? 'Playlists' : 'Collections',
    ServerId: context.config.serverId,
    Id: id,
    Type: view === 'playlists' ? 'ManualPlaylistsFolder' : 'CollectionFolder',
    CollectionType: view === 'playlists' ? 'playlists' : 'boxsets',
    IsFolder: true,
    LocationType: 'Virtual',
    ChildCount: count,
    ImageTags: {},
    BackdropImageTags: [],
    PlayAccess: 'Full',
    DisplayPreferencesId: id,
  }
}

export function organisationViews(context: CompatContext): Row[] {
  const lists = playlists(context.store, context.profile)
  const sets = collections(context.store, context.profile)
  return [
    ...(lists.length ? [viewItem(context, 'playlists', lists.length)] : []),
    ...(sets.length ? [viewItem(context, 'collections', sets.length)] : []),
  ]
}

export function organisationView(context: CompatContext, view: string): Row[] {
  if (view === 'playlists')
    return playlists(context.store, context.profile).map((p) => playlistItem(context, p))
  if (view === 'collections')
    return collections(context.store, context.profile).map((c) => collectionItem(context, c))
  return []
}

export function playlistItem(
  context: CompatContext,
  summary: { id: string; name: string; description: string; count: number },
): Row {
  const id = context.ids.id('playlist', summary.id)
  return {
    Name: summary.name,
    ServerId: context.config.serverId,
    Id: id,
    Type: 'Playlist',
    MediaType: 'Video',
    IsFolder: true,
    Overview: summary.description || undefined,
    ParentId: context.ids.id('view', 'playlists'),
    ChildCount: summary.count,
    LocationType: 'Virtual',
    PlayAccess: 'Full',
    CanDelete: false,
    ImageTags: {},
    BackdropImageTags: [],
    UserData: userData(id, undefined, false, { PlayedPercentage: undefined }),
  }
}

export function collectionItem(
  context: CompatContext,
  summary: { id: string; name: string; description: string; count: number },
): Row {
  const id = context.ids.id('collection', summary.id)
  return {
    Name: summary.name,
    ServerId: context.config.serverId,
    Id: id,
    Type: 'BoxSet',
    IsFolder: true,
    Overview: summary.description || undefined,
    ParentId: context.ids.id('view', 'collections'),
    ChildCount: summary.count,
    LocationType: 'Virtual',
    PlayAccess: 'Full',
    CanDelete: false,
    ImageTags: {},
    BackdropImageTags: [],
    UserData: userData(id, undefined, false, { PlayedPercentage: undefined }),
  }
}

export function playlistDetail(context: CompatContext, playlistId: string) {
  const playlist = playlistDetails(context.store, context.profile, playlistId)
  return playlistItem(context, playlist)
}

export function collectionDetail(context: CompatContext, collectionId: string) {
  const collection = collectionDetails(context.store, context.profile, collectionId)
  return collectionItem(context, collection)
}

export function playlistEntries(context: CompatContext, playlistId: string): Row[] {
  const playlist = playlistDetails(context.store, context.profile, playlistId)
  const series = new Map<string, ReturnType<typeof seriesDetail>>()
  const titles = new Map(
    titleItems(
      context,
      titleRowsByIds(context.store, [
        ...new Set(playlist.entries.filter((e) => !e.episode).map((e) => e.title.id)),
      ]),
    ).map((item) => [item.Id as string, item]),
  )
  return playlist.entries.flatMap((entry) => {
    let item: Row | undefined
    if (entry.episode) {
      let detail = series.get(entry.title.id)
      if (!detail) {
        detail = seriesDetail(context, entry.title.id)
        series.set(entry.title.id, detail)
      }
      item = episodeItem(context, detail.row, detail.title, entry.episode.id)
    } else item = titles.get(context.ids.id(entry.title.kind, entry.title.id))
    return item ? [{ ...item, PlaylistItemId: entry.id }] : []
  })
}

export function collectionTitles(context: CompatContext, collectionId: string): Row[] {
  const collection = collectionDetails(context.store, context.profile, collectionId)
  const items = new Map(
    titleItems(
      context,
      titleRowsByIds(
        context.store,
        collection.titles.map((t) => t.id),
      ),
    ).map((item) => [item.Id as string, item]),
  )
  return collection.titles.flatMap((title) => {
    const item = items.get(context.ids.id(title.kind, title.id))
    return item ? [item] : []
  })
}
