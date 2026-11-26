import type { Profile } from '../../lib/types.ts'
import type { Row, Store } from '../store.ts'
import { COMPAT_API_VERSION, COMPAT_PRODUCT, type JellyfinCompatConfig } from './config.ts'
import type { CompatContext, CompatDeviceRow } from './auth.ts'
import type { CompatIds } from './ids.ts'

export function publicSystemInfo(config: JellyfinCompatConfig, url: URL, basePath = '') {
  return {
    LocalAddress: `${url.origin}${basePath}`,
    ServerName: config.serverName,
    Version: COMPAT_API_VERSION,
    ProductName: COMPAT_PRODUCT,
    OperatingSystem: '',
    Id: config.serverId,
    StartupWizardCompleted: true,
  }
}

export function systemInfo(config: JellyfinCompatConfig, url: URL, basePath = '') {
  return {
    ...publicSystemInfo(config, url, basePath),
    OperatingSystemDisplayName: '',
    PackageName: 'lantern',
    HasPendingRestart: false,
    IsShuttingDown: false,
    SupportsLibraryMonitor: false,
    WebSocketPortNumber: Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
    CompletedInstallations: [],
    CanSelfRestart: false,
    CanLaunchWebBrowser: false,
    CastReceiverApplications: [],
    HasUpdateAvailable: false,
    EncoderLocation: 'System',
    SystemArchitecture: process.arch === 'arm64' ? 'Arm64' : 'X64',
  }
}

export function loginName(store: Store, profile: Row | Profile) {
  const accountId = 'accountId' in profile ? profile.accountId : profile.account_id
  const account = store.one<{ username: string }>(
    'SELECT username FROM accounts WHERE id=?',
    accountId,
  )
  const manager = 'isManager' in profile ? profile.isManager : !!profile.is_manager
  return manager ? account!.username : `${account!.username}/${profile.name}`
}

function preferences(store: Store, profileId: string) {
  try {
    return JSON.parse(
      store.one<{ preferences: string }>('SELECT preferences FROM profiles WHERE id=?', profileId)!
        .preferences,
    )
  } catch {
    return {}
  }
}

export function userDto(
  store: Store,
  config: JellyfinCompatConfig,
  ids: CompatIds,
  profile: Profile,
  lastSeen?: number | null,
) {
  const account = store.one<Row>('SELECT is_admin FROM accounts WHERE id=?', profile.accountId)!
  const administrator =
    !!account.is_admin && profile.isManager && profile.accountId !== 'demo-household'
  const prefs = preferences(store, profile.id)
  return {
    Name: loginName(store, profile),
    ServerId: config.serverId,
    ServerName: config.serverName,
    Id: ids.id('user', profile.id),
    HasPassword: true,
    HasConfiguredPassword: true,
    HasConfiguredEasyPassword: false,
    EnableAutoLogin: false,
    LastLoginDate: lastSeen ? new Date(lastSeen).toISOString() : null,
    LastActivityDate: lastSeen ? new Date(lastSeen).toISOString() : null,
    Configuration: {
      AudioLanguagePreference:
        typeof prefs.audioLanguage === 'string' && prefs.audioLanguage !== 'original'
          ? prefs.audioLanguage
          : '',
      PlayDefaultAudioTrack: true,
      SubtitleLanguagePreference:
        typeof prefs.subtitleLanguage === 'string' ? prefs.subtitleLanguage : '',
      DisplayMissingEpisodes: false,
      GroupedFolders: [],
      SubtitleMode: 'Default',
      DisplayCollectionsView: false,
      EnableLocalPassword: false,
      OrderedViews: [],
      LatestItemsExcludes: [],
      MyMediaExcludes: [],
      HidePlayedInLatest: true,
      RememberAudioSelections: true,
      RememberSubtitleSelections: true,
      EnableNextEpisodeAutoPlay: true,
      CastReceiverId: '',
    },
    Policy: {
      IsAdministrator: administrator,
      IsHidden: true,
      EnableCollectionManagement: false,
      EnableSubtitleManagement: false,
      EnableLyricManagement: false,
      IsDisabled: false,
      MaxParentalRating: profile.ageLimit ?? undefined,
      BlockedTags: [],
      AllowedTags: [],
      EnableUserPreferenceAccess: false,
      AccessSchedules: [],
      BlockUnratedItems: profile.ageLimit != null ? ['Movie', 'Series'] : [],
      EnableRemoteControlOfOtherUsers: false,
      EnableSharedDeviceControl: false,
      EnableRemoteAccess: true,
      EnableLiveTvManagement: false,
      EnableLiveTvAccess: false,
      EnableMediaPlayback: true,
      EnableAudioPlaybackTranscoding: false,
      EnableVideoPlaybackTranscoding: true,
      EnablePlaybackRemuxing: false,
      ForceRemoteSourceTranscoding: false,
      EnableContentDeletion: false,
      EnableContentDeletionFromFolders: [],
      EnableContentDownloading: false,
      EnableSyncTranscoding: false,
      EnableMediaConversion: false,
      EnabledDevices: [],
      EnableAllDevices: true,
      EnabledChannels: [],
      EnableAllChannels: false,
      EnabledFolders: [],
      EnableAllFolders: true,
      InvalidLoginAttemptCount: 0,
      LoginAttemptsBeforeLockout: -1,
      MaxActiveSessions: 0,
      EnablePublicSharing: false,
      BlockedMediaFolders: [],
      BlockedChannels: [],
      RemoteClientBitrateLimit: 0,
      AuthenticationProviderId: 'Lantern',
      PasswordResetProviderId: 'Lantern',
      SyncPlayAccess: 'None',
    },
  }
}

export function sessionDto(context: CompatContext, row: CompatDeviceRow = context.row) {
  let capabilities: Row = {}
  try {
    capabilities = JSON.parse(row.capabilities)
  } catch {}
  const now = new Date().toISOString()
  return {
    PlayState: {
      CanSeek: false,
      IsPaused: false,
      IsMuted: false,
      RepeatMode: 'RepeatNone',
      PlaybackOrder: 'Default',
    },
    AdditionalUsers: [],
    Capabilities: {
      PlayableMediaTypes: capabilities.PlayableMediaTypes ?? [],
      SupportedCommands: [],
      SupportsMediaControl: false,
      SupportsPersistentIdentifier: true,
    },
    RemoteEndPoint: '',
    PlayableMediaTypes: capabilities.PlayableMediaTypes ?? [],
    Id: row.key_id,
    UserId: context.ids.id('user', context.profile.id),
    UserName: loginName(context.store, context.profile),
    Client: row.client,
    LastActivityDate: row.last_seen_at ? new Date(row.last_seen_at).toISOString() : now,
    LastPlaybackCheckIn: now,
    DeviceName: row.device_name,
    DeviceId: row.device_id,
    ApplicationVersion: row.app_version,
    IsActive: true,
    SupportsMediaControl: false,
    SupportsRemoteControl: false,
    NowPlayingQueue: [],
    NowPlayingQueueFullItems: [],
    HasCustomDeviceName: false,
    ServerId: context.config.serverId,
    SupportedCommands: [],
  }
}
