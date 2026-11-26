const REQUIRED = {
  BaseItemDto: ['Id', 'Type'],
  BaseItemDtoQueryResult: ['Items', 'TotalRecordCount', 'StartIndex'],
  BaseItemPerson: ['Id'],
  NameGuidPair: ['Id'],
  UserItemDataDto: ['PlaybackPositionTicks', 'PlayCount', 'IsFavorite', 'Played', 'Key', 'ItemId'],
  MediaSourceInfo: [
    'Protocol',
    'Type',
    'IsRemote',
    'ReadAtNativeFramerate',
    'IgnoreDts',
    'IgnoreIndex',
    'GenPtsInput',
    'SupportsTranscoding',
    'SupportsDirectStream',
    'SupportsDirectPlay',
    'IsInfiniteStream',
    'RequiresOpening',
    'RequiresClosing',
    'RequiresLooping',
    'SupportsProbing',
    'TranscodingSubProtocol',
    'HasSegments',
  ],
  MediaStream: [
    'IsInterlaced',
    'IsDefault',
    'IsForced',
    'IsHearingImpaired',
    'Type',
    'Index',
    'IsExternal',
    'IsTextSubtitleStream',
    'SupportsExternalStream',
  ],
  PlaybackInfoResponse: ['MediaSources'],
  AuthenticationResult: [],
  UserDto: ['Id', 'HasPassword', 'HasConfiguredPassword', 'HasConfiguredEasyPassword'],
  UserPolicy: [
    'IsAdministrator',
    'IsHidden',
    'IsDisabled',
    'EnableUserPreferenceAccess',
    'EnableRemoteControlOfOtherUsers',
    'EnableSharedDeviceControl',
    'EnableRemoteAccess',
    'EnableLiveTvManagement',
    'EnableLiveTvAccess',
    'EnableMediaPlayback',
    'EnableAudioPlaybackTranscoding',
    'EnableVideoPlaybackTranscoding',
    'EnablePlaybackRemuxing',
    'ForceRemoteSourceTranscoding',
    'EnableContentDeletion',
    'EnableContentDownloading',
    'EnableSyncTranscoding',
    'EnableMediaConversion',
    'EnableAllDevices',
    'EnableAllChannels',
    'EnableAllFolders',
    'InvalidLoginAttemptCount',
    'LoginAttemptsBeforeLockout',
    'MaxActiveSessions',
    'EnablePublicSharing',
    'RemoteClientBitrateLimit',
    'AuthenticationProviderId',
    'PasswordResetProviderId',
    'SyncPlayAccess',
  ],
  UserConfiguration: [
    'PlayDefaultAudioTrack',
    'DisplayMissingEpisodes',
    'GroupedFolders',
    'SubtitleMode',
    'DisplayCollectionsView',
    'EnableLocalPassword',
    'OrderedViews',
    'LatestItemsExcludes',
    'MyMediaExcludes',
    'HidePlayedInLatest',
    'RememberAudioSelections',
    'RememberSubtitleSelections',
    'EnableNextEpisodeAutoPlay',
  ],
} as const

const ENUMS: Record<string, readonly string[]> = {
  'BaseItemDto.Type': [
    'AggregateFolder',
    'Audio',
    'AudioBook',
    'BasePluginFolder',
    'Book',
    'BoxSet',
    'Channel',
    'ChannelFolderItem',
    'CollectionFolder',
    'Episode',
    'Folder',
    'Genre',
    'ManualPlaylistsFolder',
    'Movie',
    'LiveTvChannel',
    'LiveTvProgram',
    'MusicAlbum',
    'MusicArtist',
    'MusicGenre',
    'MusicVideo',
    'Person',
    'Photo',
    'PhotoAlbum',
    'Playlist',
    'PlaylistsFolder',
    'Program',
    'Recording',
    'Season',
    'Series',
    'Studio',
    'Trailer',
    'TvChannel',
    'TvProgram',
    'UserRootFolder',
    'UserView',
    'Video',
    'Year',
  ],
  'BaseItemDto.CollectionType': [
    'unknown',
    'movies',
    'tvshows',
    'music',
    'musicvideos',
    'trailers',
    'homevideos',
    'boxsets',
    'books',
    'photos',
    'livetv',
    'playlists',
    'folders',
  ],
  'BaseItemDto.LocationType': ['FileSystem', 'Remote', 'Virtual', 'Offline'],
  'BaseItemDto.MediaType': ['Unknown', 'Video', 'Audio', 'Photo', 'Book'],
  'BaseItemDto.VideoType': ['VideoFile', 'Iso', 'Dvd', 'BluRay'],
  'BaseItemDto.PlayAccess': ['Full', 'None'],
  'BaseItemPerson.Type': [
    'Unknown',
    'Actor',
    'Director',
    'Composer',
    'Writer',
    'GuestStar',
    'Producer',
    'Conductor',
    'Lyricist',
    'Arranger',
    'Engineer',
    'Mixer',
    'Remixer',
    'Creator',
    'Artist',
    'AlbumArtist',
    'Author',
    'Illustrator',
    'Penciller',
    'Inker',
    'Colorist',
    'Letterer',
    'CoverArtist',
    'Editor',
    'Translator',
  ],
  'MediaSourceInfo.Protocol': ['File', 'Http', 'Rtmp', 'Rtsp', 'Udp', 'Rtp', 'Ftp'],
  'MediaSourceInfo.Type': ['Default', 'Grouping', 'Placeholder'],
  'MediaSourceInfo.VideoType': ['VideoFile', 'Iso', 'Dvd', 'BluRay'],
  'MediaSourceInfo.TranscodingSubProtocol': ['http', 'hls'],
  'MediaStream.Type': ['Audio', 'Video', 'Subtitle', 'EmbeddedImage', 'Data', 'Lyric'],
  'MediaStream.DeliveryMethod': ['Encode', 'Embed', 'External', 'Hls', 'Drop'],
  'MediaStream.VideoRange': ['Unknown', 'SDR', 'HDR'],
  'UserPolicy.BlockUnratedItems': [
    'Movie',
    'Trailer',
    'Series',
    'Music',
    'Book',
    'LiveTvChannel',
    'LiveTvProgram',
    'ChannelContent',
    'Other',
  ],
  'UserPolicy.SyncPlayAccess': ['CreateAndJoinGroups', 'JoinGroups', 'None'],
  'UserConfiguration.SubtitleMode': ['Default', 'Always', 'OnlyForced', 'None', 'Smart'],
  'MediaStream.VideoRangeType': [
    'Unknown',
    'SDR',
    'HDR10',
    'HLG',
    'DOVI',
    'DOVIWithHDR10',
    'DOVIWithHLG',
    'DOVIWithSDR',
    'HDR10Plus',
  ],
}

type Kind = keyof typeof REQUIRED

const USER_DATA_TYPES = ['Movie', 'Series', 'Season', 'Episode', 'Playlist', 'BoxSet']

export function sdkContractProblems(kind: Kind, value: unknown, path: string = kind): string[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return [`${path}: expected an object`]
  const object = value as Record<string, unknown>
  const problems = REQUIRED[kind]
    .filter((field) => object[field] === undefined || object[field] === null)
    .map((field) => `${path}.${field}: required by @jellyfin/sdk-kotlin 1.7.1 and 1.8.12`)
  for (const [key, allowed] of Object.entries(ENUMS)) {
    const [owner, field] = key.split('.')
    if (owner !== kind || object[field] == null) continue
    for (const value of Array.isArray(object[field])
      ? (object[field] as unknown[])
      : [object[field]])
      if (!allowed.includes(String(value)))
        problems.push(`${path}.${field}: ${JSON.stringify(value)} is not a known value`)
  }
  const nested = (child: Kind, entries: unknown, at: string) =>
    Array.isArray(entries)
      ? entries.flatMap((entry, i) => sdkContractProblems(child, entry, `${at}[${i}]`))
      : []
  if (kind === 'BaseItemDtoQueryResult')
    problems.push(...nested('BaseItemDto', object.Items, `${path}.Items`))
  if (kind === 'PlaybackInfoResponse')
    problems.push(...nested('MediaSourceInfo', object.MediaSources, `${path}.MediaSources`))
  if (kind === 'BaseItemDto') {
    problems.push(...nested('MediaSourceInfo', object.MediaSources, `${path}.MediaSources`))
    problems.push(...nested('MediaStream', object.MediaStreams, `${path}.MediaStreams`))
    problems.push(...nested('BaseItemPerson', object.People, `${path}.People`))
    problems.push(...nested('NameGuidPair', object.Studios, `${path}.Studios`))
    if (object.UserData != null)
      problems.push(...sdkContractProblems('UserItemDataDto', object.UserData, `${path}.UserData`))
    else if (USER_DATA_TYPES.includes(String(object.Type)))
      problems.push(`${path}.UserData: Android TV 0.19.10 reads it for every ${object.Type}`)
  }
  if (kind === 'AuthenticationResult' && object.User != null)
    problems.push(...sdkContractProblems('UserDto', object.User, `${path}.User`))
  if (kind === 'UserDto') {
    if (object.Policy != null)
      problems.push(...sdkContractProblems('UserPolicy', object.Policy, `${path}.Policy`))
    if (object.Configuration != null)
      problems.push(
        ...sdkContractProblems('UserConfiguration', object.Configuration, `${path}.Configuration`),
      )
  }
  if (kind === 'MediaSourceInfo')
    problems.push(...nested('MediaStream', object.MediaStreams, `${path}.MediaStreams`))
  return problems
}
