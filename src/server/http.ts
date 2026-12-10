import {
  acquisitionOwnedByGo,
  arrOwnedByGo,
  checkLanterndBackgroundStartup,
  checkNodeFileBackgroundStartup,
  lockNodeBackgroundWork,
  requireNodeBackgroundWork,
  upgradesOwnedByGo,
} from './background-work-owner.ts'
import { resolve } from 'node:path'
import { demoEnabled, signupAllowed } from './demo-mode.ts'
import { serverOverview } from './overview.ts'
import { ensureDvrRuleSchema, routeDvrRules, wakeDvrRules } from './dvr-rules.ts'
import { routeDvrEpisodes, wakeDvrEpisodeRules } from './dvr-episode-rules.ts'
import { ensureEpisodeIdentitySchema } from './episode-identity.ts'
import { ensureDvrEditSchema, routeDvrEdits } from './dvr-edits.ts'
import { ensureMediaVersionsSchema, routeMediaVersions } from './media-versions.ts'
import { dvrPlan, setRecordingPriority } from './dvr-plan.ts'
import { ensureTorrentIdentitySchema } from './torrent-identity.ts'
import { ensureDownloaderBindingSchema } from './downloaders.ts'
import { ensureHistoryImportSchema, routeHistoryImport } from './history-import.ts'
import { routeHistoryExport } from './history-export.ts'
import { routeJobEventRetention } from './job-retention.ts'
import { ensureTunerPolicySchema, routeTunerPolicy } from './dvr-tuner-policy.ts'
import { routeJobEventExport } from './job-event-export.ts'
import { routeOperationalMetrics } from './operational-metrics.ts'
import { routeMediaKeep } from './media-keep-http.ts'
import { routeMediaLifecycle } from './media-lifecycle-http.ts'
import { applyLifecyclePolicyAtStartup } from './media-lifecycle-policy.ts'
import { routeRecordingLifecycle } from './recording-lifecycle-http.ts'
import { routeRecordingPurge } from './recording-purge-http.ts'
import { routeRecordingOrphans } from './recording-orphan-http.ts'
// recording-orphan-purge island import (docs/recording-orphan-purge.md)
import { routeRecordingOrphanPurge } from './recording-orphan-purge-http.ts'
import { routeRecordingRetention } from './recording-retention-http.ts'
// library-retention island import (docs/library-retention.md)
import { routeLibraryRetention } from './library-retention-http.ts'
import { applyRecordingLifecycleAtStartup } from './recording-lifecycle.ts'
import { routeFileBindings } from './file-bindings.ts'
import { ensureAcquisitionUpgradeSchema, routeAcquisitionUpgrades } from './acquisition-upgrades.ts'
import { routeCombinedEpisodes } from './combined-episodes.ts'
import { provisionCombinedConversionSchema } from './combined-conversion.ts'
import { provisionCombinedDownloadsSchema, routeCombinedDownloads } from './combined-downloads.ts'
import { routeEpisodeParts } from './episode-parts-review.ts'
import {
  confirmPartsOwnership,
  isPartsSession,
  negotiatePartsPlayback,
  partsPlaybackResource,
  recordPartsMetrics,
  renewPartsOwnership,
  stopPartsPlayback,
} from './episode-parts-playback.ts'
import { ensureSegmentSchema } from './episode-segments.ts'
import { routeSourceCoordinates } from './source-coordinates.ts'
import { ensureAttachmentSchema, routeMetadataAttachment } from './metadata-attachment.ts'
import { routeAttachmentExtension } from './metadata-attachment-extensions.ts'
// metadata-sources island imports (docs/metadata-sources.md)
import {
  ensureMetadataSourcesSchema,
  metadataAdministrator,
  routeMetadataSources,
} from './metadata-sources.ts'
import { ensureExtensionSchema } from './metadata-attachment-effective.ts'
import {
  metadataMoved,
  metadataOwnedByGo,
  nativeMetadataPath,
  ownNodeMetadata,
} from './metadata-owner.ts'
import { seasonPresentation, titlePresentation } from './title-presentation.ts'
import { metadataSourcesOptionsFromEnv } from './jellyfin-source.ts'
import { jellyfinCompatOptionsFromEnv } from './jellyfin-compat/config.ts'
import {
  identityProviderOptionsFromEnv,
  identityProviderState,
} from './identity-provider-config.ts'
import { ensureIdentityProviderSchema, routeIdentityProvider } from './identity-provider.ts'
import { routeArtwork } from './artwork-store.ts'
import { routeJellyfinMigration } from './jellyfin-migration.ts'
import { routeLibraryAccess } from './library-access.ts'
import { ensureTitleConsolidationSchema, routeTitleConsolidation } from './title-consolidation.ts'
import { migratedSubtitle, routeJellyfinMigrationMedia } from './jellyfin-migration-presentation.ts'
import { routeSeerrMigration } from './seerr-migration.ts'
import { ensureSeerrMigrationSchema } from './seerr-migration-store.ts'
import { ensureSeerrWatchlistSchema } from './seerr-watchlist.ts'
import { ensureExternalIdentitiesSchema } from './external-identities.ts'
import { ensureRequestImportHoldsSchema } from './request-import-holds.ts'
import { recordNativeWatchLater } from './watch-later-ledger.ts'
import { routeJellyfinOrganisation } from './jellyfin-organisation.ts'
import { routeAccountSetup, routeAccountSetupManagement } from './account-setup.ts'
import { routePlaylists } from './playlists.ts'
import { seerrMigrationOptionsFromEnv } from './seerr-migration-source.ts'
import { arrOptionsFromEnv } from './arr-config.ts'
import { routeArr } from './arr-http.ts'
import { ensureSeriesSchema } from './arr-series-store.ts'
import { ensureSetupSchema } from './arr-setup.ts'
import { ensureArrSchema } from './arr-store.ts'
import { routeSubtitleEvidence, subtitleEvidenceOptionsFromEnv } from './subtitle-evidence.ts'
// subtitle-owner island import (docs/subtitle-owner.md)
import { routeSubtitleOwner } from './subtitle-owner-http.ts'
import { ensureSubtitleOwnerSchema, subtitleOwnerOptionsFromEnv } from './subtitle-owner.ts'
import {
  protectSubtitleRequests,
  requireNodeSubtitleRequests,
  subtitleRequestOwner,
} from './subtitle-request-owner.ts'
import {
  notificationWebhookOptionsFromEnv,
  routeNotificationDelivery,
} from './notification-delivery.ts'
import {
  collections,
  collectionDetails,
  createCollection,
  editCollection,
  collectTitle,
  recommendationFeedback,
  saveRecommendationFeedback,
  setTaste,
  setWatchLater,
} from './collections.ts'
import {
  nativeSession,
  createPairing,
  pairingStatus,
  pairingDetails,
  approvePairing,
} from './tv-devices.ts'
import { z } from 'zod'
import {
  Store,
  HttpError,
  checkPassword,
  digest,
  fail,
  hashPassword,
  id,
  registerDemoFiles,
  type StoreOptions,
  clearRetiredDemoArtwork,
  seedDemo,
} from './store.ts'
import {
  active,
  attachAccount,
  bootstrap,
  catalogue,
  cataloguePage,
  catalogueFacets,
  watchlistTitles,
  createAccount,
  feed,
  profiles,
  previewAcquisition,
  requestAllowance,
  requestContext,
  requestDetails,
  requestHouseholds,
  managedRequests,
  reviewRequest,
  setRequestPolicy,
  requestTitle,
  requests,
  requireManager,
  saveProgress,
  selectProfile,
  authenticate,
  setWatched,
  titleDto,
  titleRow,
  withdrawRequest,
} from './domain.ts'
import {
  checkNodeFileRecordRoute,
  fileRecordOwner,
  lockNodeFileRecords,
  lockNodeRecordingCleanup,
  lockNodeSubtitleOwner,
  protectFileRecords,
} from './file-record-owner.ts'
import { ensureFileBindingSchema } from './file-bindings.ts'
import { ensureCoordinateSchema } from './source-coordinates.ts'
import { ensureMediaClaimSchema } from './media-claims.ts'
import { libraryStatus, scanLibrary, streamFile, subtitleFile } from './library.ts'
import { ensureLibrarySchema, libraryScanRequest, resolveLibraries } from './library-sources.ts'
import {
  recordings,
  recordingDetails,
  scheduleRecording,
  editRecordingMetadata,
  changeRecording,
  saveRecordingProgress,
  recordingResource,
  startDvr,
} from './dvr.ts'
import {
  openRecordingViewer,
  renewRecordingViewer,
  closeRecordingViewer,
} from './recording-viewers.ts'
import {
  classifyChannel,
  channelClassificationRevision,
  tvSettings,
  favoriteChannel,
  refreshTv,
  streamChannel,
  tvChannel,
  tvGuide,
  startTvPlayback,
  touchTvPlayback,
  timeshiftStatus,
  createTimeshiftView,
  clearTimeshiftView,
  tunerRuntime,
} from './tv.ts'

import {
  acquisitionContext,
  requireAcquisitionAdmin,
  searchReleases,
  dispatchRelease,
  refreshJob,
  reviewDownloadPolicy,
  downloadDetails,
  importDownload,
  refreshDownloads,
} from './acquisition.ts'
import { updateAcquisitionPolicy } from './acquisition-policy.ts'
import {
  matchingContext,
  saveSeriesSource,
  saveEpisodeAlias,
  saveSourceSeason,
} from './series-matching.ts'
import {
  automationSettings,
  automationStatus,
  configureAutomation,
  retryBackgroundJob,
  startBackgroundJobs,
} from './jobs.ts'
import {
  startPlayback,
  playbackResource,
  negotiatePlayback,
  stopPlayback,
  confirmPlaybackOwnership,
  renewPlaybackOwnership,
  playbackStats,
  recordPlaybackMetrics,
  recentPlaybackMetrics,
  checkVodEncoder,
} from './playback.ts'
import { capabilityEvidenceSchema } from './playback-capabilities.ts'
import { vodEncoderConfig, vodEncoderStatus } from './vod-encoder.ts'
import { viewingHistory } from './history.ts'
import { inbox, readNotifications, mediaIssues, reportIssue, commentIssue } from './activity.ts'
import { routeActivityPages } from './activity-pages.ts'
import { discover, importMetadata, loadSeason } from './metadata.ts'
import { setGuideMapping, setRatingRule } from './tv-guide.ts'
import {
  ensureProgrammeReviewReceipts,
  routeProgrammeSearch,
  reviewedAiring,
  reviewPattern,
} from './programme-search.ts'
import { isCatchupPath, routeCatchup } from './tv-catchup-http.ts'
import { ensureCatchupSchema } from './tv-catchup.ts'
import {
  checkNodeDVRCaptureRoute,
  checkNodeTVGuideRoute,
  checkNodeTVCatchupRoute,
  configureTVTunerOwner,
  tvOwnership,
} from './tv-tuner-owner.ts'
import {
  attachedAccount,
  detachGrant,
  identityEvent,
  rotateDevice,
  touchGrant,
} from './sessions.ts'
import {
  householdAccess,
  editProfile,
  changePassword,
  deviceAction,
  managedAccounts,
  createManagedAccount,
  editAccount,
  resetAccountPassword,
} from './identity.ts'

const age = z.number().int().min(0).max(21).nullable()
const username = z.string().trim().min(1).max(100)
const password = z.string().min(1).max(256)
const accountPolicy = {
  name: z.string().trim().min(1).max(60),
  canRequest: z.boolean(),
  canRecord: z.boolean().optional(),
  ageLimit: age,
  isAdmin: z.boolean(),
  disabled: z.boolean(),
  requestLimit: z.number().int().min(0).max(10000),
  requiresApproval: z.boolean(),
}
const tokenName = 'lantern_device'
const rateLimits = new Map<string, { count: number; expires: number }>()
function hitRateLimit(key: string, maximum = 10) {
  const now = Date.now()
  if (rateLimits.size > 5000)
    for (const [k, v] of rateLimits) if (v.expires < now) rateLimits.delete(k)
  const bucket = rateLimits.get(key)
  if (!bucket || bucket.expires < now) rateLimits.set(key, { count: 1, expires: now + 60000 })
  else if (++bucket.count > maximum) fail(429, 'Too many attempts. Please try again in a minute.')
}
async function body<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  if (Number(request.headers.get('content-length')) > 16384) return fail(413, 'Request too large.')
  const bytes = await request.arrayBuffer()
  if (bytes.byteLength > 16384) return fail(413, 'Request too large.')
  const text = new TextDecoder().decode(bytes)
  try {
    return schema.parse(JSON.parse(text || '{}'))
  } catch {
    return fail(400, 'Check the fields and try again.')
  }
}
function session(store: Store, request: Request) {
  if (request.headers.get('Authorization')?.startsWith('LanternDevice '))
    return nativeSession(store, request)
  const token = request.headers
    .get('Cookie')
    ?.split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${tokenName}=`))
    ?.slice(tokenName.length + 1)
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null
  const hashed = digest(token)
  return store.one('SELECT token FROM devices WHERE token=? AND expires_at>?', hashed, Date.now())
    ? hashed
    : null
}
function newSession(store: Store, request: Request) {
  const existing = session(store, request)
  const raw = id() + id(),
    device = digest(raw)
  rotateDevice(store, existing, device)
  return { device, cookie: sessionCookie(request, raw) }
}
function sessionCookie(request: Request, raw: string) {
  const secure =
    new URL(request.url).protocol === 'https:' || process.env.LANTERN_SECURE_COOKIES === 'true'
  return `${tokenName}=${raw}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secure ? '; Secure' : ''}`
}
const json = (value: unknown, status = 200, headers?: HeadersInit) =>
  Response.json(value, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers },
  })

export async function handleRequest(
  store: Store,
  request: Request,
  countedRateFamily?: string,
): Promise<Response> {
  const pair =
    new URL(request.url).pathname === '/api/tv-pairing' ||
    new URL(request.url).pathname === '/api/tv-pairing/status'
  const native = /^Lantern(?:Device|Pair) /.test(request.headers.get('Authorization') ?? '')
  const cors = pair || native || request.method === 'OPTIONS'
  const response =
    request.method === 'OPTIONS'
      ? new Response(null, { status: 204 })
      : await handleApiRequest(store, request, countedRateFamily)
  if (cors) {
    // Packaged TV apps have a local/null origin. They authenticate with a newly
    // paired bearer credential; ambient browser cookies are never enabled by CORS.
    response.headers.set('Access-Control-Allow-Origin', '*')
    response.headers.set('Access-Control-Allow-Methods', 'GET,HEAD,POST,PATCH,DELETE,OPTIONS')
    response.headers.set(
      'Access-Control-Allow-Headers',
      'Authorization,Content-Type,X-Lantern-Request,X-Lantern-Profile',
    )
    response.headers.set('Access-Control-Max-Age', '600')
  }
  return response
}
async function handleApiRequest(
  store: Store,
  request: Request,
  countedRateFamily?: string,
): Promise<Response> {
  const rateLimit = countedRateFamily
    ? (key: string, maximum?: number) => {
        if (key !== countedRateFamily && !key.startsWith(`${countedRateFamily}:`))
          hitRateLimit(key, maximum)
      }
    : hitRateLimit
  try {
    if (new URL(request.url).pathname === '/api/health' && request.method === 'GET')
      return json({ ok: true })
    const url = new URL(request.url),
      path = url.pathname.replace(/^\/api\//, '').replace(/\/$/, '')
    const method = request.method
    if (path === 'tv-pairing' && method === 'POST') {
      if (request.headers.get('X-Lantern-Request') !== '1')
        fail(403, 'This request must originate from Lantern.')
      rateLimit('tv-pairing')
      const input = await body(
        request,
        z.object({ label: z.string().trim().min(1).max(60) }).strict(),
      )
      return json(createPairing(store, input.label), 201)
    }
    if (path === 'tv-pairing/status' && method === 'GET') return json(pairingStatus(store, request))
    if (!['GET', 'HEAD'].includes(method)) {
      if (request.headers.get('X-Lantern-Request') !== '1')
        fail(403, 'This request must originate from Lantern.')
      const origin = request.headers.get('Origin')
      if (origin && origin !== url.origin && !nativeSession(store, request))
        fail(403, 'Cross-origin requests are not allowed.')
    }
    const device = session(store, request)
    if (path === 'bootstrap' && method === 'GET') return json(bootstrap(store, device))
    if (
      path.startsWith('auth/') &&
      request.headers.get('Authorization')?.startsWith('LanternDevice ')
    )
      fail(403, 'Manage TV sign-ins from household settings.')
    if (path.startsWith('auth/oidc/')) {
      const response = await routeIdentityProvider({
        store,
        request,
        url,
        method,
        path,
        device,
        newSession: () => newSession(store, request),
        parse: (schema) => body(request, schema),
        limit: rateLimit,
      })
      if (response) return response
    }
    if (path === 'auth/setup') {
      const result = await routeAccountSetup({
        store,
        method,
        path,
        parse: (schema) => body(request, schema),
        limit: rateLimit,
      })
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    if (path.startsWith('auth/') && method === 'POST') {
      let accountId: string
      let credential: string | undefined
      if (path === 'auth/demo') {
        if (!store.options.demo) fail(404, 'Demo access is disabled.')
        accountId = 'demo-household'
      } else if (path === 'auth/login') {
        const input = await body(request, z.object({ username, password }))
        const storedUsername = input.username
          .normalize('NFKC')
          .trim()
          .toLowerCase()
          .replace(/\p{Cs}/gu, '\uFFFD')
        rateLimit(`login:${storedUsername}`)
        const authenticated = await authenticate(store, input.username, input.password)
        accountId = authenticated.accountId
        credential = authenticated.credential
      } else if (path === 'auth/register') {
        if (!store.options.allowSignup) fail(403, 'Household registration is disabled.')
        const input = await body(
          request,
          z.object({
            username: username.min(3),
            password: password.min(8),
            name: z.string().trim().min(1).max(60),
          }),
        )
        rateLimit('registration')
        accountId = await createAccount(store, input.username, input.password, input.name)
        credential = (await authenticate(store, input.username, input.password)).credential
      } else if (path === 'auth/logout') {
        if (!device) fail(401, 'Sign in to continue.')
        const input = await body(request, z.object({ accountId: z.string() }))
        store.transaction(() => {
          if (
            store.one(
              'SELECT account_id FROM device_accounts WHERE device_token=? AND account_id=?',
              device,
              input.accountId,
            )
          ) {
            detachGrant(store, device!, input.accountId)
            identityEvent(store, input.accountId, null, 'signed-out')
          }
        })
        return json(bootstrap(store, device))
      } else return fail(404, 'Unknown endpoint.')
      const next = store.transaction(() => {
        const live = store.one('SELECT password,disabled FROM accounts WHERE id=?', accountId)
        if (!live || live.disabled || (credential && live.password !== credential))
          fail(401, 'Household access changed. Sign in again.')
        const next = newSession(store, request)
        attachAccount(store, next.device, accountId)
        identityEvent(store, accountId, null, 'signed-in')
        return next
      })
      return json(
        bootstrap(store, next.device),
        200,
        next.cookie ? { 'Set-Cookie': next.cookie } : undefined,
      )
    }
    if (!device) return fail(401, 'Sign in to continue.')
    if (path === 'tv-devices/disconnect' && method === 'POST') {
      if (!store.one('SELECT device_token FROM native_devices WHERE device_token=?', device))
        fail(403, 'This is not a paired TV sign-in.')
      store.run('DELETE FROM devices WHERE token=?', device)
      return json({ ok: true })
    }
    if (path === 'profiles/select' && method === 'POST') {
      const input = await body(
        request,
        z.object({ profileId: z.string(), pin: z.string().max(20).optional() }),
      )
      rateLimit(`profile:${device}:${input.profileId}`)
      await selectProfile(store, device, input.profileId, input.pin)
      return json(bootstrap(store, device))
    }
    if (path === 'profiles/clear' && method === 'POST') {
      store.run('UPDATE devices SET active_profile_id=NULL WHERE token=?', device)
      return json(bootstrap(store, device))
    }
    if (path === 'profiles/create' && method === 'POST') {
      const input = await body(
        request,
        z.object({
          accountId: z.string(),
          password,
          name: z.string().trim().min(1).max(40),
          avatar: z.enum(['amber', 'sage', 'blue', 'rose', 'violet']),
          ageLimit: age,
          canRequest: z.boolean(),
          canRecord: z.boolean().optional(),
          pin: z
            .string()
            .regex(/^\d{4,8}$/)
            .optional(),
        }),
      )
      const account = attachedAccount(store, device, input.accountId)
      rateLimit(`manage:${device}`)
      if (!(await checkPassword(input.password, account.password)))
        fail(403, 'The household password is incorrect.')
      if (account.age_limit != null && input.ageLimit != null && input.ageLimit > account.age_limit)
        fail(403, 'A profile cannot exceed the household age limit.')
      if (input.canRequest && !account.can_request)
        fail(403, 'Requests are disabled for this household.')
      if (input.canRecord === true && !account.can_record)
        fail(403, 'Recording is disabled for this household.')
      if (
        store.one(
          'SELECT COUNT(*) count FROM profiles WHERE account_id=? AND disabled=0',
          account.id,
        )!.count >= 12
      )
        fail(400, 'This household already has 12 profiles.')
      const profileId = id(),
        pin = input.pin ? await hashPassword(input.pin) : null
      store.transaction(() => {
        const live = attachedAccount(store, device, input.accountId)
        if (
          live.password !== account.password ||
          live.age_limit !== account.age_limit ||
          live.can_request !== account.can_request ||
          live.can_record !== account.can_record
        )
          fail(409, 'Household access changed. Try again.')
        if (
          store.one(
            'SELECT COUNT(*) count FROM profiles WHERE account_id=? AND disabled=0',
            account.id,
          )!.count >= 12
        )
          fail(409, 'This household already has 12 enabled profiles.')
        store.run(
          'INSERT INTO profiles (id,account_id,name,avatar,age_limit,can_request,can_record,pin) VALUES (?,?,?,?,?,?,?,?)',
          profileId,
          account.id,
          input.name,
          input.avatar,
          input.ageLimit,
          input.canRequest ? 1 : 0,
          (input.canRecord ?? (input.canRequest && !!account.can_record)) ? 1 : 0,
          pin,
        )
        identityEvent(
          store,
          account.id,
          store.one('SELECT active_profile_id FROM devices WHERE token=?', device)
            ?.active_profile_id ?? null,
          'profile-created',
          profileId,
          { name: input.name },
        )
      })
      return json(bootstrap(store, device), 201)
    }
    if (path === 'profiles/protect' && method === 'POST') {
      const input = await body(
        request,
        z.object({
          profileId: z.string(),
          password,
          pin: z
            .string()
            .regex(/^\d{4,8}$/)
            .nullable(),
        }),
      )
      const profile =
        profiles(store, device).find((p) => p.id === input.profileId) ??
        fail(403, 'Profile unavailable.')
      const account = store.one('SELECT password FROM accounts WHERE id=?', profile.accountId)!
      rateLimit(`manage:${device}`)
      if (!(await checkPassword(input.password, account.password)))
        fail(403, 'The household password is incorrect.')
      const encoded = input.pin ? await hashPassword(input.pin) : null
      store.transaction(() => {
        if (
          attachedAccount(store, device, profile.accountId).password !== account.password ||
          !profiles(store, device).some((p) => p.id === profile.id)
        )
          fail(409, 'Household access changed. Try again.')
        const actorId =
          store.one('SELECT active_profile_id FROM devices WHERE token=?', device)
            ?.active_profile_id ?? null
        store.run('UPDATE profiles SET pin=? WHERE id=?', encoded, profile.id)
        store.run('UPDATE devices SET active_profile_id=NULL WHERE active_profile_id=?', profile.id)
        identityEvent(store, profile.accountId, actorId, 'profile-pin-changed', profile.id)
      })
      return json(bootstrap(store, device))
    }
    if (path === 'profiles/edit' && method === 'POST') {
      rateLimit(`manage:${device}`)
      const input = await body(
        request,
        z
          .object({
            accountId: z.string(),
            profileId: z.string(),
            password,
            name: z.string().trim().min(1).max(40),
            avatar: z.enum(['amber', 'sage', 'blue', 'rose', 'violet']),
            ageLimit: age,
            canRequest: z.boolean(),
            canRecord: z.boolean().optional(),
            disabled: z.boolean(),
            pin: z
              .string()
              .regex(/^\d{4,8}$/)
              .nullable()
              .optional(),
          })
          .strict(),
      )
      await editProfile(store, device, input)
      return json(bootstrap(store, device))
    }
    const current = active(store, device)
    checkNodeDVRCaptureRoute(store, path, method)
    touchGrant(store, device, current.accountId)
    const expectedProfile =
      request.headers.get('X-Lantern-Profile') || url.searchParams.get('profile')
    if (expectedProfile && expectedProfile !== current.id)
      fail(409, 'The active profile changed. Choose your profile again.')
    const checkedProfile = () => {
      const fresh = active(store, device)
      if (fresh.id !== current.id) fail(409, 'The active profile changed.')
      return fresh
    }
    if (
      store.options.nativeSeerrMigration &&
      (path === 'manage/seerr-migration' || path.startsWith('manage/seerr-migration/'))
    )
      fail(503, 'Seerr migration is served by Lantern’s native backend.')
    if (store.options.nativeMetadata && nativeMetadataPath(method, path)) fail(503, metadataMoved)
    if (
      store.options.nativeMetadata &&
      method !== 'GET' &&
      /^(?:manage\/)(?:jellyfin-migration|seerr-migration)(?:\/|$)/.test(path)
    )
      fail(503, metadataMoved)
    if (path === 'notification-delivery' || path.startsWith('notification-delivery/')) {
      if (method !== 'GET') rateLimit(`notification-delivery:${device}`, 20)
      const result = await routeNotificationDelivery({
        store,
        current,
        fresh: checkedProfile,
        method,
        path,
        parse: (schema) => body(request, schema),
      })
      if (result) return json(result.body, result.status)
    }
    if (path === 'history-import' || path.startsWith('history-import/')) {
      if (store.options.nativeHistoryImport)
        fail(503, 'History import is served by Lantern’s native backend.')
      if (method !== 'GET') rateLimit(`history-import:${device}`, 30)
      const result = await routeHistoryImport({
        store,
        current,
        fresh: checkedProfile,
        method,
        path,
        request,
      })
      if (result) return json(result.body, result.status)
    }
    if (path === 'history-export') {
      rateLimit(`history-export:${device}`, 6)
      const result = routeHistoryExport({ store, current, fresh: checkedProfile, method, path })
      if (result) return result
    }
    // BEGIN subtitle-owner island (src/server/subtitle-owner-http.ts). Off by default;
    // native administrators only. Reviewed exact-file owner requests; never a path.
    if (path === 'manage/subtitle-owner' || path.startsWith('manage/subtitle-owner/')) {
      requireNodeSubtitleRequests(store)
      rateLimit(
        `subtitle-owner:${method === 'GET' ? 'read' : 'write'}:${device}`,
        method === 'GET' ? 120 : 20,
      )
      const result = await routeSubtitleOwner({
        store,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
        parse: (schema) => body(request, schema),
      })
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    // END subtitle-owner island
    if (path.startsWith('subtitle-evidence/')) {
      rateLimit(`subtitle-evidence:${device}`, 30)
      const result = await routeSubtitleEvidence({
        store,
        current,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
      })
      if (result) return json(result.body, result.status)
    }
    if (path.startsWith('media-versions/')) {
      if (method === 'POST') {
        if (path.endsWith('/playback')) rateLimit(`playback:${device}`, 30)
        else if (path.includes('/labels/')) rateLimit(`manage:${device}`)
      }
      const result = await routeMediaVersions({
        store,
        current,
        fresh: checkedProfile,
        device,
        method,
        path,
        query: url.searchParams,
        parse: (schema) => body(request, schema),
      })
      if (result) return json(result.body, result.status)
    }
    if (path === 'recording-edits' || path.startsWith('recording-edits/')) {
      if (method !== 'GET')
        rateLimit(`recording-edits:${device}`, path.endsWith('/preview') ? 20 : 10)
      const result = await routeDvrEdits({
        store,
        current,
        fresh: checkedProfile,
        device,
        method,
        path,
        query: url.searchParams,
        parse: (schema) => body(request, schema),
      })
      if (result) return json(result.body, result.status)
    }
    if (path === 'dvr-rules' || path.startsWith('dvr-rules/')) {
      if (method !== 'GET') rateLimit(`dvr-rules:${device}`, 30)
      const result = await routeDvrRules({
        store,
        current,
        fresh: checkedProfile,
        device,
        method,
        path,
        query: url.searchParams,
        parse: (schema) => body(request, schema),
      })
      if (result) {
        if (method !== 'GET') wakeDvrRules(store)
        return json(result.body, result.status)
      }
    }
    // Reviewed guide-to-native episode links and native-episode recording rules
    // (src/server/dvr-episode-rules.ts, docs/dvr-episode-identity.md).
    if (path === 'dvr-episodes' || path.startsWith('dvr-episodes/')) {
      rateLimit(`dvr-episodes:${device}`, method === 'GET' ? 120 : 30)
      const result = await routeDvrEpisodes({
        store,
        current,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
        parse: (schema) => body(request, schema),
      })
      if (result) {
        if (method !== 'GET') wakeDvrEpisodeRules(store)
        return json(result.body, result.status)
      }
    }
    // Activity paging adapter (owned by src/server/activity-pages.ts): read-only keyset pages.
    if (path === 'activity' || path.startsWith('activity/')) {
      const result = routeActivityPages({
        store,
        current,
        method,
        path,
        query: url.searchParams,
      })
      if (result) return json(result.body, result.status)
    }
    if (path.startsWith('tv-pairing/')) {
      requireManager(store, current)
      if (path === 'tv-pairing/approve' && method === 'POST') {
        rateLimit(`tv-approve:${current.accountId}`)
        const input = await body(
          request,
          z.object({ code: z.string().regex(/^[A-Z2-9]{8}$/), password }).strict(),
        )
        return json(await approvePairing(store, device, current, input.code, input.password))
      }
      if (method === 'GET') {
        rateLimit(`tv-code:${current.accountId}`, 30)
        return json(pairingDetails(store, current, path.slice('tv-pairing/'.length)))
      }
    }
    if (path === 'recordings/plan' && method === 'GET') return json(dvrPlan(store, current))
    if (path === 'recordings' && method === 'GET')
      return json(recordings(store, current, Object.fromEntries(url.searchParams)))
    const recordingViewerRoute =
      /^recordings\/([^/]+)\/viewer(?:\/([a-f0-9]{32})(\/heartbeat)?)?$/.exec(path)
    if (recordingViewerRoute) {
      if (current.accountId === 'demo-household') fail(404, 'Recording unavailable.')
      const [, recording, viewer, heartbeat] = recordingViewerRoute
      if (
        (!viewer && method !== 'POST') ||
        (heartbeat && method !== 'POST') ||
        (viewer && !heartbeat && method !== 'DELETE')
      )
        fail(405, 'This recording viewer method is not supported.')
      if (url.searchParams.size)
        fail(400, 'Recording viewer requests do not accept query parameters.')
      rateLimit(`recording-viewer:${device}`, 120)
      await body(request, z.object({}).strict())
      checkedProfile()
      const verify = () => {
        const details = recordingDetails(store, checkedProfile(), recording)
        if (details.restricted) fail(404, 'Recording unavailable.')
        if (!details.available) fail(409, 'This recording’s media is unavailable now.')
      }
      const result = !viewer
        ? openRecordingViewer(store, checkedProfile, device, recording, verify)
        : heartbeat
          ? renewRecordingViewer(store, checkedProfile, device, recording, viewer, verify)
          : await closeRecordingViewer(store, checkedProfile(), device, recording, viewer)
      const response = json(result, viewer ? 200 : 201)
      response.headers.set('Cache-Control', 'private, no-store')
      return response
    }
    if (path.startsWith('recordings/')) {
      const [, recording, section, key] = path.split('/')
      const fresh = () => {
        const p = active(store, device)
        if (p.id !== current.id) fail(409, 'The active profile changed.')
        return p
      }
      if (!section && method === 'GET') return json(recordingDetails(store, current, recording))
      if (section === 'priority' && method === 'POST') {
        rateLimit(`dvr-priority:${device}`, 30)
        const input = await body(
          request,
          z
            .object({
              priority: z.number().int().min(0).max(100),
              expectedPriority: z.number().int().min(0).max(100),
            })
            .strict(),
        )
        const result = setRecordingPriority(
          store,
          fresh(),
          recording,
          input.priority,
          input.expectedPriority,
        )
        startDvr(store).wake()
        return json(result)
      }
      if (section === 'metadata' && method === 'POST') {
        const input = await body(
          request,
          z
            .object({
              title: z.string().trim().min(1).max(200),
              description: z.string().max(4000),
              revision: z
                .string()
                .regex(/^[a-f0-9]{64}$/)
                .optional(),
            })
            .strict(),
        )
        return json(editRecordingMetadata(store, fresh(), recording, input))
      }
      if (section === 'schedule' && method === 'POST') {
        const input = await body(
          request,
          z
            .object({
              programmeId: z.string().max(150).optional(),
              durationSeconds: z.number().int().min(10).max(28800).optional(),
              paddingBeforeSeconds: z.number().int().min(0).max(1800).optional(),
              paddingAfterSeconds: z.number().int().min(0).max(3600).optional(),
              priority: z.number().int().min(0).max(100).optional(),
              // Reviewed-airing evidence from tv/programmes (docs/programme-search.md).
              review: z.string().regex(reviewPattern).optional(),
            })
            .strict()
            .refine(
              (v) =>
                v.review === undefined ||
                (v.programmeId !== undefined &&
                  v.durationSeconds === undefined &&
                  v.paddingBeforeSeconds !== undefined &&
                  v.paddingAfterSeconds !== undefined &&
                  v.priority !== undefined),
            ),
        )
        const { review, ...options } = input
        const reviewed = review
          ? reviewedAiring(store, review, recording, input.programmeId!, {
              paddingBeforeSeconds: input.paddingBeforeSeconds!,
              paddingAfterSeconds: input.paddingAfterSeconds!,
              priority: input.priority!,
            })
          : null
        const result = await scheduleRecording(
          store,
          fresh(),
          recording,
          reviewed ? { ...options, reviewed: reviewed.check } : options,
          device,
        )
        startDvr(store).wake()
        if (!reviewed) return json(result, 201)
        const outcome = reviewed.outcome()
        return json({ ...result, reviewOutcome: outcome }, outcome === 'created' ? 201 : 200)
      }
      if (section === 'control' && method === 'POST') {
        const input = await body(request, z.object({ action: z.enum(['stop', 'retry']) }).strict())
        return json(changeRecording(store, fresh(), recording, input.action))
      }
      if (section === 'progress' && method === 'POST') {
        const input = await body(
          request,
          z
            .object({ position: z.number().min(0).max(28800), completed: z.boolean().optional() })
            .strict(),
        )
        return json(saveRecordingProgress(store, fresh(), recording, input))
      }
      if (['master.m3u8', 'track', 'asset'].includes(section) && ['GET', 'HEAD'].includes(method))
        return await recordingResource(
          store,
          current,
          recording,
          section,
          key ?? null,
          request,
          device,
        )
      return fail(404, 'Unknown recording endpoint.')
    }
    if (path === 'household' && method === 'GET')
      return json(householdAccess(store, device, current))
    if (path === 'household/password' && method === 'POST') {
      rateLimit(`manage:${device}`)
      const input = await body(
        request,
        z.object({ password, newPassword: password.min(8) }).strict(),
      )
      const raw = id() + id(),
        nextDevice = digest(raw)
      await changePassword(store, device, current, input.password, input.newPassword, nextDevice)
      return json(bootstrap(store, nextDevice), 200, { 'Set-Cookie': sessionCookie(request, raw) })
    }
    if (path === 'household/devices' && method === 'POST') {
      rateLimit(`manage:${device}`)
      const input = await body(
        request,
        z.discriminatedUnion('action', [
          z
            .object({
              action: z.literal('rename'),
              password,
              sessionId: z.string(),
              label: z.string().trim().min(1).max(60),
            })
            .strict(),
          z.object({ action: z.literal('revoke'), password, sessionId: z.string() }).strict(),
          z.object({ action: z.literal('revoke-others'), password }).strict(),
        ]),
      )
      await deviceAction(
        store,
        device,
        current,
        input.password,
        input.action,
        'sessionId' in input ? input.sessionId : undefined,
        'label' in input ? input.label : undefined,
      )
      return json(bootstrap(store, device))
    }
    if (path === 'manage/accounts' && method === 'GET') return json(managedAccounts(store, current))
    if (path === 'manage/accounts' && method === 'POST') {
      rateLimit(`manage:${device}`)
      const input = await body(
        request,
        z
          .object({
            ...accountPolicy,
            username: username.min(3),
            password,
            newPassword: password.min(8),
          })
          .strict(),
      )
      const accountId = await createManagedAccount(store, device, current, input.password, input)
      return json({ accountId }, 201)
    }
    const accountMatch = path.match(/^manage\/accounts\/([a-f0-9]{32})(\/password)?$/)
    if (accountMatch && method === 'POST') {
      rateLimit(`manage:${device}`)
      if (accountMatch[2]) {
        const input = await body(
          request,
          z.object({ password, newPassword: password.min(8) }).strict(),
        )
        await resetAccountPassword(
          store,
          device,
          current,
          input.password,
          accountMatch[1],
          input.newPassword,
        )
      } else {
        const input = await body(request, z.object({ ...accountPolicy, password }).strict())
        await editAccount(store, device, current, input.password, accountMatch[1], input)
      }
      return json(bootstrap(store, device))
    }
    if (path === 'playback' && method === 'POST') {
      rateLimit(`playback:${device}`, 30)
      const input = await body(
        request,
        z.object({
          fileId: z.string().max(100),
          mode: z.enum(['auto', 'direct', 'remux']).default('auto'),
          audioTrack: z.number().int().min(0).max(127).optional(),
          startTime: z.number().finite().min(0).max(172800).optional(),
          cap: z.number().int().min(1).max(2160).nullable().default(null),
          burnInSubtitleTrack: z.number().int().min(0).max(127).nullable().optional(),
          burnInSubtitleMode: z.enum(['all', 'forced-only']).nullable().optional(),
          // Reviewed ranges and joined episodes open only through the version route;
          // never stripped silently.
          segmentId: z.never().optional(),
          partsId: z.never().optional(),
          partsContract: z.never().optional(),
        }),
      )
      return json(await startPlayback(store, current, device, input))
    }
    if (path === 'playback/metrics' && method === 'GET')
      return json(recentPlaybackMetrics(store, current))
    if (path === 'playback/status' && method === 'GET') {
      requireManager(store, current, true)
      return json(playbackStats(store))
    }
    const playback = /^playback\/([a-f0-9]{32})\/(.+)$/.exec(path)
    // A reviewed multipart session (episode-parts-playback.ts): same routes and
    // body/query rules, its own registry, ownership and membership checks.
    if (playback && isPartsSession(store, playback[1])) {
      if (playback[2] === 'metrics' && method === 'POST') {
        const input = await body(
          request,
          z.object({
            firstFrameMs: z.number().finite().min(0).max(360000).nullable(),
            stalls: z.number().int().min(0).max(100000),
            bandwidth: z.number().finite().min(0).max(1e10),
            buffer: z.number().finite().min(0).max(3600),
            quality: z.number().int().min(0).max(4320),
            droppedFrames: z.number().int().min(0).max(1e9),
            position: z.number().finite().min(0).max(172800),
          }),
        )
        recordPartsMetrics(store, current, device, playback[1], input)
        return json({ ok: true })
      }
      if (playback[2] === 'capabilities' && method === 'POST') {
        rateLimit(`playback-capabilities:${device}`, 30)
        const input = await body(request, capabilityEvidenceSchema)
        return json(negotiatePartsPlayback(store, current, device, playback[1], input))
      }
      if (playback[2] === 'stop' && method === 'POST') {
        stopPartsPlayback(store, current, device, playback[1])
        return json({ ok: true })
      }
      if (playback[2] === 'ownership' || playback[2] === 'heartbeat') {
        if (method !== 'POST') fail(405, 'This playback ownership method is not supported.')
        if (url.searchParams.size)
          fail(400, 'Playback ownership requests do not accept query parameters.')
        rateLimit(`playback-ownership:${device}`, 120)
        await body(request, z.object({}).strict())
        const fresh = checkedProfile()
        const result =
          playback[2] === 'ownership'
            ? confirmPartsOwnership(store, fresh, device, playback[1])
            : renewPartsOwnership(store, fresh, device, playback[1])
        const response = json(result)
        response.headers.set('Cache-Control', 'private, no-store')
        return response
      }
      if (['GET', 'HEAD'].includes(method))
        return await partsPlaybackResource(
          store,
          current,
          device,
          playback[1],
          playback[2],
          request,
        )
      fail(404, 'Playback resource unavailable.')
    }
    if (playback) {
      if (playback[2] === 'metrics' && method === 'POST') {
        const input = await body(
          request,
          z.object({
            firstFrameMs: z.number().finite().min(0).max(360000).nullable(),
            stalls: z.number().int().min(0).max(100000),
            bandwidth: z.number().finite().min(0).max(1e10),
            buffer: z.number().finite().min(0).max(3600),
            quality: z.number().int().min(0).max(4320),
            droppedFrames: z.number().int().min(0).max(1e9),
            position: z.number().finite().min(0).max(172800),
          }),
        )
        recordPlaybackMetrics(store, current, device, playback[1], input)
        return json({ ok: true })
      }
      if (playback[2] === 'capabilities' && method === 'POST') {
        rateLimit(`playback-capabilities:${device}`, 30)
        const input = await body(request, capabilityEvidenceSchema)
        return json(negotiatePlayback(store, current, device, playback[1], input))
      }
      if (playback[2] === 'stop' && method === 'POST') {
        stopPlayback(store, current, device, playback[1])
        return json({ ok: true })
      }
      // Source-lifetime ownership (docs/playback-ownership.md): strict `{}`, no
      // query, the captured profile header, and no progress or history write.
      if (playback[2] === 'ownership' || playback[2] === 'heartbeat') {
        if (method !== 'POST') fail(405, 'This playback ownership method is not supported.')
        if (url.searchParams.size)
          fail(400, 'Playback ownership requests do not accept query parameters.')
        rateLimit(`playback-ownership:${device}`, 120)
        await body(request, z.object({}).strict())
        const fresh = checkedProfile()
        const result =
          playback[2] === 'ownership'
            ? confirmPlaybackOwnership(store, fresh, device, playback[1])
            : renewPlaybackOwnership(store, fresh, device, playback[1])
        const response = json(result)
        response.headers.set('Cache-Control', 'private, no-store')
        return response
      }
      if (['GET', 'HEAD'].includes(method))
        return await playbackResource(store, current, device, playback[1], playback[2], request)
    }
    // BEGIN metadata-sources island (src/server/metadata-sources.ts, docs/metadata-sources.md).
    // Imported artwork: authenticated and age-checked for the active profile on every request.
    if (path.startsWith('artwork/')) {
      const response = routeArtwork(store, current, method, path, request)
      if (response) return response
    }
    // Unrestricted native administrators; reviewed Jellyfin imports and TMDB status. Never a path.
    if (path === 'manage/metadata-sources' || path.startsWith('manage/metadata-sources/')) {
      rateLimit(
        `metadata-sources:${method === 'GET' ? 'read' : 'write'}:${device}`,
        method === 'GET' ? 240 : 20,
      )
      const result = await routeMetadataSources({
        store,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
        parse: (schema) => body(request, schema),
      })
      if (result instanceof Response) return result
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    // END metadata-sources island
    if (path.startsWith('jellyfin-migration/')) {
      const response = routeJellyfinMigrationMedia(store, current, method, path, request)
      if (response) return response
    }
    if (path === 'manage/jellyfin-migration' || path.startsWith('manage/jellyfin-migration/')) {
      rateLimit(
        `jellyfin-migration:${method === 'GET' ? 'read' : 'write'}:${device}`,
        method === 'GET' ? 240 : 600,
      )
      const result = await routeJellyfinMigration({
        store,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
        parse: (schema) => body(request, schema),
      })
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    if (path.startsWith('manage/account-setup/')) {
      rateLimit(`account-setup:manage:${device}`, 20)
      const result = await routeAccountSetupManagement({
        store,
        fresh: checkedProfile,
        device,
        method,
        path,
        parse: (schema) => body(request, schema),
      })
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    checkNodeFileRecordRoute(store, path)
    checkNodeTVGuideRoute(store, path, method)
    if (path === 'manage/title-consolidations' || path === 'manage/title-consolidations/preview') {
      rateLimit(
        `title-consolidation:${method === 'GET' ? 'read' : 'write'}:${device}`,
        method === 'GET' ? 120 : 30,
      )
      const result = await routeTitleConsolidation({
        store,
        administrator: () => metadataAdministrator(store, checkedProfile),
        method,
        path,
        parse: (schema) => body(request, schema),
      })
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    if (path === 'manage/library-access') {
      rateLimit(
        `library-access:${method === 'GET' ? 'read' : 'write'}:${device}`,
        method === 'GET' ? 120 : 30,
      )
      const result = await routeLibraryAccess({
        store,
        administrator: () => metadataAdministrator(store, checkedProfile),
        method,
        path,
        parse: (schema) => body(request, schema),
      })
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    if (path === 'manage/seerr-migration' || path.startsWith('manage/seerr-migration/')) {
      if (method === 'GET') {
        rateLimit(`seerr-migration:read:${device}`, 240)
      } else {
        rateLimit(`seerr-migration:write:${device}`, 600)
      }
      const result = await routeSeerrMigration({
        store,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
        parse: (schema) => body(request, schema),
      })
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    if (path === 'manage/arr' || path.startsWith('manage/arr/')) {
      rateLimit(`arr:${method === 'GET' ? 'read' : 'write'}:${device}`, method === 'GET' ? 240 : 60)
      const result = await routeArr({
        store,
        fresh: checkedProfile,
        method,
        path,
        parse: (schema) => body(request, schema),
      })
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    if (
      path === 'manage/jellyfin-organisation' ||
      path.startsWith('manage/jellyfin-organisation/')
    ) {
      rateLimit(
        `jellyfin-organisation:${method === 'GET' ? 'read' : 'write'}:${device}`,
        method === 'GET' ? 240 : 600,
      )
      const result = await routeJellyfinOrganisation({
        store,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
        parse: (schema) => body(request, schema),
      })
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    if (path === 'discovery' && method === 'GET')
      return json(await discover(store, current, url.searchParams))
    // Reviewed TMDB attachment of one local series (owned by src/server/metadata-attachment.ts).
    if (path.startsWith('metadata-attachment/')) {
      rateLimit(
        `metadata-attachment:${method === 'GET' ? 'read' : 'write'}:${device}`,
        method === 'GET' ? 60 : 30,
      )
      const attachment = { store, fresh: checkedProfile, method, path, request }
      // Reviewed extensions of an attached series (src/server/metadata-attachment-extensions.ts).
      const result =
        (await routeAttachmentExtension(attachment)) ?? (await routeMetadataAttachment(attachment))
      if (result) return json(result.body, result.status)
      fail(404, 'Unknown attachment endpoint.')
    }
    if (path === 'metadata/import' && method === 'POST') {
      rateLimit(`metadata:${current.accountId}`)
      const input = await body(
        request,
        z.object({
          kind: z.enum(['movie', 'series']),
          providerId: z.number().int().positive().max(2147483647),
          targetId: z.string().max(100).optional(),
        }),
      )
      return json(
        await importMetadata(store, current, input.kind, input.providerId, input.targetId),
      )
    }
    const seasonMatch = /^metadata\/([^/]+)\/seasons\/(\d{1,3})$/.exec(path)
    if (seasonMatch && method === 'POST') {
      rateLimit(`metadata-season:${current.accountId}`)
      return json(await loadSeason(store, current, seasonMatch[1], Number(seasonMatch[2])))
    }
    // Reviewed absolute/date source aliases (owned by src/server/source-coordinates.ts).
    if (/^series\/[^/]+\/matching\/coordinates(?:\/|$)/.test(path)) {
      rateLimit(`source-coordinates:${device}`, 20)
      requireAcquisitionAdmin(store, current)
      const result = await routeSourceCoordinates({
        store,
        fresh: checkedProfile,
        method,
        path,
        parse: (schema) => body(request, schema),
      })
      if (result) return json(result.body, result.status)
      fail(404, 'Unknown numbering endpoint.')
    }
    const matching = /^series\/([^/]+)\/matching(?:\/(sources|aliases|seasons))?$/.exec(path)
    if (matching) {
      requireAcquisitionAdmin(store, current)
      const title = titleRow(store, current, matching[1])
      if (title.kind !== 'series') fail(400, 'Episode numbering belongs to a series.')
      if (method === 'GET' && !matching[2]) return json(matchingContext(store, title.id))
      if (method === 'POST' && matching[2] === 'sources') {
        const input = await body(
          request,
          z.object({
            kind: z.enum(['library', 'prowlarr']),
            indexerId: z.number().int().min(0).max(2147483647),
            group: z
              .string()
              .max(40)
              .regex(/^(?:[a-z][a-z0-9-]{0,39})?$/i)
              .default(''),
            name: z.string().trim().min(1).max(80),
            mode: z.enum(['review', 'native', 'aliases']),
            evidence: z.string().trim().min(5).max(2000),
          }),
        )
        return json(saveSeriesSource(store, title, current.id, input))
      }
      if (method === 'POST' && matching[2] === 'aliases') {
        const input = await body(
          request,
          z.object({
            sourceId: z.string().max(100),
            season: z.number().int().min(0).max(1000),
            number: z.number().int().min(0).max(9999),
            episodeId: z.string().max(100).nullable(),
            evidence: z.string().trim().min(5).max(2000),
          }),
        )
        return json(saveEpisodeAlias(store, title.id, current.id, input))
      }
      if (method === 'POST' && matching[2] === 'seasons') {
        const input = await body(
          request,
          z.object({
            sourceId: z.string().max(100),
            season: z.number().int().min(0).max(1000),
            episodeCount: z.number().int().min(1).max(500),
            evidence: z.string().trim().min(5).max(2000),
          }),
        )
        return json(saveSourceSeason(store, title.id, current.id, input))
      }
    }
    const acquisitionMatch = /^acquisition\/([^/]+)(?:\/(search|dispatch|policy))?$/.exec(path)
    if (acquisitionMatch) {
      const [, titleId, action] = acquisitionMatch
      if (!action && method === 'GET') {
        acquisitionContext(store, current, titleId)
        await refreshDownloads(store, current, [titleId])
        return json(acquisitionContext(store, current, titleId))
      }
      if (action === 'search' && method === 'POST') {
        rateLimit(`acquisition-search:${current.accountId}`)
        const input = await body(
          request,
          z.object({ query: z.string().trim().min(1).max(200).optional() }),
        )
        return json(await searchReleases(store, current, titleId, input.query))
      }
      if (action === 'dispatch' && method === 'POST') {
        const input = await body(
          request,
          z.object({
            candidateId: z.string().max(100),
            evidence: z.string().trim().max(2000).default(''),
            seasons: z.array(z.number().int().min(0).max(999)).max(100).nullable().default(null),
          }),
        )
        return json(
          await dispatchRelease(
            store,
            current,
            titleId,
            input.candidateId,
            input.evidence,
            input.seasons,
          ),
        )
      }
      if (action === 'policy' && method === 'POST') {
        requireAcquisitionAdmin(store, current)
        const input = await body(
          request,
          z.object({
            audioMode: z.enum(['auto', 'pt-PT']),
            originalLanguage: z
              .string()
              .trim()
              .toLowerCase()
              .regex(/^(?:[a-z]{2}|)$/),
            minHeight: z.number().int().min(0).max(4320),
            maxHeight: z.number().int().min(1).max(4320).nullable(),
            note: z.string().trim().max(1000),
          }),
        )
        return json(updateAcquisitionPolicy(store, titleRow(store, current, titleId), input))
      }
    }
    const downloadMatch = /^downloads\/([^/]+)(?:\/(refresh|import|policy))?$/.exec(path)
    if (downloadMatch) {
      const [, jobId, action] = downloadMatch
      if (!action && method === 'GET') return json(await downloadDetails(store, current, jobId))
      if (action === 'policy' && method === 'POST') {
        const input = await body(
          request,
          z.object({ evidence: z.string().trim().min(5).max(2000) }),
        )
        return json(await reviewDownloadPolicy(store, current, jobId, input.evidence))
      }
      if (action === 'refresh' && method === 'POST')
        return json(await refreshJob(store, current, jobId))
      if (action === 'import' && method === 'POST') {
        const input = await body(
          request,
          z.object({
            files: z
              .array(
                z.object({
                  index: z.number().int().min(0),
                  episodeId: z.string().max(100).optional(),
                  audioEvidence: z.string().trim().max(2000).default(''),
                }),
              )
              .min(1)
              .max(100),
          }),
        )
        return json(await importDownload(store, current, jobId, input.files, checkedProfile))
      }
    }
    if (path === 'history' && method === 'GET') return json(viewingHistory(store, current))
    if (path === 'notifications' && method === 'GET') return json(inbox(store, current))
    if (path === 'notifications/read' && method === 'POST') {
      const input = await body(
        request,
        z.object({
          ids: z.array(z.string().max(100)).max(100).optional(),
          all: z.boolean().default(false),
        }),
      )
      readNotifications(store, checkedProfile(), input.all ? null : (input.ids ?? []))
      return json({ ok: true })
    }
    if (path === 'issues' && method === 'GET')
      return json(mediaIssues(store, current, url.searchParams.get('all') === 'true'))
    if (path === 'issues' && method === 'POST') {
      const input = await body(
        request,
        z.object({
          titleId: z.string().max(100),
          episodeId: z.string().max(100).optional(),
          category: z.enum(['playback', 'audio', 'subtitles', 'quality', 'missing', 'other']),
          description: z.string().trim().min(5).max(4000),
        }),
      )
      return json(
        reportIssue(
          store,
          checkedProfile(),
          input.titleId,
          input.category,
          input.description,
          input.episodeId,
        ),
        201,
      )
    }
    if (path.startsWith('issues/') && method === 'POST') {
      const input = await body(
        request,
        z.object({
          message: z.string().trim().max(4000).default(''),
          state: z.enum(['open', 'in-progress', 'resolved', 'closed']).optional(),
        }),
      )
      return json(commentIssue(store, checkedProfile(), path.slice(7), input.message, input.state))
    }
    if (path === 'feed' && method === 'GET') return json(feed(store, current))
    if (path === 'collections' && method === 'GET')
      return json(
        collections(
          store,
          current,
          url.searchParams.get('archived') === 'true',
          url.searchParams.get('title') ?? undefined,
        ),
      )
    if (path === 'collections' && method === 'POST') {
      const input = await body(
        request,
        z
          .object({
            name: z.string().trim().min(1).max(100),
            description: z.string().trim().max(1000).default(''),
          })
          .strict(),
      )
      if (active(store, device).id !== current.id) fail(409, 'The active profile changed.')
      return json(createCollection(store, checkedProfile(), input.name, input.description))
    }
    const collection = /^collections\/([a-f0-9]{32})(?:\/titles\/([^/]+))?$/.exec(path)
    if (collection) {
      if (!collection[2] && method === 'GET')
        return json(collectionDetails(store, current, collection[1]))
      if (method === 'POST') {
        if (collection[2]) {
          const input = await body(request, z.object({ included: z.boolean() }).strict())
          if (active(store, device).id !== current.id) fail(409, 'The active profile changed.')
          return json(
            collectTitle(store, checkedProfile(), collection[1], collection[2], input.included),
          )
        }
        const input = await body(
          request,
          z
            .object({
              name: z.string().trim().min(1).max(100),
              description: z.string().trim().max(1000),
              archived: z.boolean(),
            })
            .strict(),
        )
        if (active(store, device).id !== current.id) fail(409, 'The active profile changed.')
        return json(editCollection(store, checkedProfile(), collection[1], input))
      }
    }
    if (path === 'playlists' || path.startsWith('playlists/')) {
      const result = await routePlaylists({
        store,
        fresh: checkedProfile,
        method,
        path,
        parse: (schema) => body(request, schema),
      })
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    const feedback = /^recommendations\/([^/]+)\/feedback$/.exec(path)
    if (feedback && method === 'GET')
      return json(recommendationFeedback(store, current, feedback[1]))
    if (feedback && method === 'POST') {
      const input = await body(
        request,
        z.object({ signal: z.enum(['like', 'dislike', 'hide']).nullable() }).strict(),
      )
      if (active(store, device).id !== current.id) fail(409, 'The active profile changed.')
      return json(saveRecommendationFeedback(store, checkedProfile(), feedback[1], input.signal))
    }
    // Movie/episode Auto encoder setting and hardware check (src/server/vod-encoder.ts).
    if (path === 'manage/encoder' && method === 'GET') {
      requireManager(store, current, true)
      return json(vodEncoderStatus(store), 200, { 'Cache-Control': 'private, no-store' })
    }
    if (path === 'manage/encoder/check' && method === 'POST') {
      requireManager(store, current, true)
      rateLimit(`vod-encoder-check:${device}`, 6)
      if (vodEncoderConfig(store).backend !== 'vaapi')
        fail(409, 'Hardware video encoding is not configured on this server.')
      const result = await checkVodEncoder(store, true)
      // The check waited for a processing slot and a real encode.
      requireManager(store, checkedProfile(), true)
      return json(result, 200, { 'Cache-Control': 'private, no-store' })
    }
    if (path === 'manage/status' && method === 'GET') {
      rateLimit(`overview:${device}`, 30)
      const result = await serverOverview(store, current)
      if (active(store, device).id !== current.id) fail(409, 'The active profile changed.')
      requireManager(store, current, true)
      return json(result)
    }
    // Explicit permanent-keep metadata; lifecycle actions remain separately reviewed.
    if (path === 'manage/media-keep' || path.startsWith('manage/media-keep/')) {
      rateLimit(
        `media-keep:${method === 'GET' ? 'read' : 'write'}:${device}`,
        method === 'GET' ? 120 : 20,
      )
      const result = await routeMediaKeep({
        store,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
        parse: (schema) => body(request, schema),
      })
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    // Reviewed library quarantine/recovery (src/server/media-lifecycle-http.ts). Never deletion permission.
    if (path === 'manage/media-lifecycle' || path.startsWith('manage/media-lifecycle/')) {
      rateLimit(
        `media-lifecycle:${method === 'GET' ? 'read' : 'write'}:${device}`,
        method === 'GET' ? 120 : 20,
      )
      const result = await routeMediaLifecycle({
        store,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
        request,
      })
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    // Reviewed recording media hide/recovery (src/server/recording-lifecycle-http.ts). Metadata only.
    if (path === 'manage/recording-lifecycle' || path.startsWith('manage/recording-lifecycle/')) {
      rateLimit(
        `recording-lifecycle:${method === 'GET' ? 'read' : 'write'}:${device}`,
        method === 'GET' ? 120 : 20,
      )
      const result = await routeRecordingLifecycle({
        store,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
        request,
      })
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    // Reviewed recording permanent removal (src/server/recording-purge-http.ts). Off by default.
    if (path === 'manage/recording-purge' || path.startsWith('manage/recording-purge/')) {
      rateLimit(
        `recording-purge:${method === 'GET' ? 'read' : 'write'}:${device}`,
        method === 'GET' ? 120 : 20,
      )
      const result = await routeRecordingPurge({
        store,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
        request,
      })
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    // Reviewed recording orphan staging/recovery (src/server/recording-orphan-http.ts). Off by
    // default; moves exact unreferenced archive media into private storage, never deletes it.
    if (path === 'manage/recording-orphans' || path.startsWith('manage/recording-orphans/')) {
      rateLimit(
        `recording-orphans:${method === 'GET' ? 'read' : 'write'}:${device}`,
        method === 'GET' ? 120 : 20,
      )
      const result = await routeRecordingOrphans({
        store,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
        request,
      })
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    // BEGIN recording-orphan-purge island (src/server/recording-orphan-purge-http.ts). Off by
    // default; permanently removes reviewed private items of a known orphan staging.
    if (
      path === 'manage/recording-orphan-purge' ||
      path.startsWith('manage/recording-orphan-purge/')
    ) {
      rateLimit(
        `recording-orphan-purge:${method === 'GET' ? 'read' : 'write'}:${device}`,
        method === 'GET' ? 120 : 20,
      )
      const result = await routeRecordingOrphanPurge({
        store,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
        request,
      })
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    // END recording-orphan-purge island
    // Reviewed recording retention (src/server/recording-retention-http.ts). Off by default;
    // proposes or hides through the reviewed metadata-only hide. Never deletes media.
    if (path === 'manage/recording-retention' || path.startsWith('manage/recording-retention/')) {
      rateLimit(
        `recording-retention:${method === 'GET' ? 'read' : 'write'}:${device}`,
        method === 'GET' ? 120 : 20,
      )
      const result = await routeRecordingRetention({
        store,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
        request,
      })
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    // BEGIN library-retention island (src/server/library-retention-http.ts). Off by
    // default; proposes only, and moves reviewed batches through library quarantine.
    if (path === 'manage/library-retention' || path.startsWith('manage/library-retention/')) {
      rateLimit(
        `library-retention:${method === 'GET' ? 'read' : 'write'}:${device}`,
        method === 'GET' ? 120 : 20,
      )
      const result = await routeLibraryRetention({
        store,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
        request,
      })
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    // END library-retention island
    // Private process-local aggregate metrics (owned by src/server/operational-metrics.ts).
    if (path === 'manage/metrics' || path.startsWith('manage/metrics/')) {
      rateLimit(`operational-metrics:${device}`, 30)
      const result = routeOperationalMetrics({
        store,
        current,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
      })
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    if (path === 'manage/requests' && method === 'GET') return json(managedRequests(store, current))
    if (path === 'manage/job-event-retention' || path.startsWith('manage/job-event-retention/')) {
      if (method !== 'GET') rateLimit(`job-event-retention:${device}`, 20)
      const result = await routeJobEventRetention({
        store,
        current,
        fresh: checkedProfile,
        method,
        path,
        parse: (schema) => body(request, schema),
      })
      if (result) return json(result.body, result.status)
    }
    // Reviewed tuner reservation policy (owned by src/server/dvr-tuner-policy.ts).
    if (path === 'manage/tuner-policy' || path.startsWith('manage/tuner-policy/')) {
      if (method !== 'GET') rateLimit(`tuner-policy:${device}`, 20)
      const result = await routeTunerPolicy({
        store,
        current,
        fresh: checkedProfile,
        method,
        path,
        parse: (schema) => body(request, schema),
        runtime: tunerRuntime(store),
      })
      if (result) return json(result.body, result.status)
    }
    // Reviewed automatic quality/edition upgrades (owned by src/server/acquisition-upgrades.ts).
    if (path === 'manage/acquisition-upgrades' || path.startsWith('manage/acquisition-upgrades/')) {
      rateLimit(
        `acquisition-upgrades:${method === 'GET' ? 'read' : 'write'}:${device}`,
        method === 'GET' ? 60 : 20,
      )
      const result = await routeAcquisitionUpgrades({
        store,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
        request,
      })
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    // Reviewed single-file binding correction (owned by src/server/file-bindings.ts).
    if (path === 'manage/file-bindings' || path.startsWith('manage/file-bindings/')) {
      rateLimit(`file-bindings:${device}`, method === 'GET' ? 120 : 20)
      const result = await routeFileBindings({
        store,
        current,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
        parse: (schema) => body(request, schema),
      })
      if (result) return json(result.body, result.status)
    }
    // BEGIN combined-download review island (combined-downloads.ts): per-file
    // review of a completed download's episode ranges. Inspection probes media.
    if (path === 'manage/combined-downloads' || path.startsWith('manage/combined-downloads/')) {
      const inspection = method === 'GET' && path.includes('/candidates/')
      rateLimit(
        `combined-downloads:${inspection ? 'inspect' : method === 'GET' ? 'read' : 'write'}:${device}`,
        inspection ? 20 : method === 'GET' ? 120 : 30,
      )
      const result = await routeCombinedDownloads({
        store,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
        parse: (schema) => body(request, schema),
      })
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    // END combined-download review island
    // Reviewed multi-episode registration/conversion (combined-episodes.ts).
    if (path === 'manage/combined-episodes' || path.startsWith('manage/combined-episodes/')) {
      const conversionInspection = method === 'GET' && path.includes('/conversions/')
      rateLimit(
        `${conversionInspection ? 'combined-conversion-inspect' : 'combined-episodes'}:${device}`,
        conversionInspection
          ? 20
          : method === 'GET'
            ? path.includes('/candidates/')
              ? 20
              : 120
            : 30,
      )
      const result = await routeCombinedEpisodes({
        store,
        current,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
        parse: (schema) => body(request, schema),
      })
      if (result) return json(result.body, result.status)
    }
    // Reviewed multipart episodes (episode-parts-review.ts). Inspection and review probe media.
    if (path === 'manage/episode-parts' || path.startsWith('manage/episode-parts/')) {
      rateLimit(
        `episode-parts:${method === 'GET' ? 'read' : path.endsWith('/inspect') || path.endsWith('/reviews') ? 'probe' : 'write'}:${device}`,
        method === 'GET' ? 120 : path.endsWith('/inspect') || path.endsWith('/reviews') ? 20 : 30,
      )
      const result = await routeEpisodeParts({
        store,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
        parse: (schema) => body(request, schema),
      })
      if (result) return json(result.body, result.status)
    }
    if (path === 'manage/job-event-export') {
      rateLimit(`job-event-export:${device}`, 6)
      const result = routeJobEventExport({
        store,
        current,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
      })
      if (result) return result
    }
    if (path === 'manage/automation' && method === 'GET')
      return json(automationStatus(store, current, Object.fromEntries(url.searchParams)))
    if (path === 'manage/automation' && method === 'POST') {
      const input = await body(
        request,
        z.object({
          acquisition: z.boolean(),
          library: z.boolean(),
          iptv: z.boolean(),
          searchMinutes: z.number().int().min(5).max(1440),
          libraryMinutes: z.number().int().min(5).max(1440),
          iptvMinutes: z.number().int().min(5).max(1440),
        }),
      )
      return json(configureAutomation(store, current, input))
    }
    if (path.startsWith('manage/jobs/') && method === 'POST') {
      retryBackgroundJob(store, current, path.slice('manage/jobs/'.length))
      return json({ ok: true })
    }
    if (path === 'manage/households' && method === 'GET')
      return json(requestHouseholds(store, current))
    if (path.startsWith('manage/policy/') && method === 'POST') {
      const input = await body(request, z.object({ requiresApproval: z.boolean() }))
      setRequestPolicy(store, current, path.split('/')[2], input.requiresApproval)
      return json({ ok: true })
    }
    if (path.startsWith('manage/review/') && method === 'POST') {
      const input = await body(
        request,
        z.object({
          state: z.enum(['approved', 'declined']),
          note: z.string().max(1000).default(''),
        }),
      )
      reviewRequest(store, current, path.split('/')[2], input.state, input.note)
      return json({ ok: true })
    }
    if (path === 'catalogue/facets' && method === 'GET')
      return json(catalogueFacets(store, current))
    if (path === 'catalogue/page' && method === 'GET') {
      const allowed = new Set([
        'q',
        'kind',
        'available',
        'genre',
        'favorite',
        'liked',
        'watched',
        'sort',
        'year',
        'library',
        'sourceLibrary',
        'offset',
        'limit',
      ])
      for (const key of url.searchParams.keys())
        if (!allowed.has(key) || url.searchParams.getAll(key).length !== 1)
          fail(400, 'Choose valid catalogue filters and one page.')
      const number = (key: string, fallback: number, maximum: number, minimum: number) => {
        const value = url.searchParams.get(key)
        if (value == null) return fallback
        if (!/^(0|[1-9][0-9]*)$/.test(value) || Number(value) < minimum || Number(value) > maximum)
          return fail(400, 'Choose a valid catalogue page.')
        return Number(value)
      }
      const offset = number('offset', 0, 1_000_000, 0),
        limit = number('limit', 48, 60, 1)
      return json(
        cataloguePage(store, current, Object.fromEntries(url.searchParams), offset, limit),
      )
    }
    // Programme title search and exact airing review (src/server/programme-search.ts).
    if (path === 'tv/programmes' || path.startsWith('tv/programmes/')) {
      rateLimit(`programme-search:${device}`, 120)
      const result = await routeProgrammeSearch({
        store,
        fresh: checkedProfile,
        method,
        path,
        query: url.searchParams,
      })
      if (result) return json(result.body, result.status)
    }
    // Reviewed provider catch-up (src/server/tv-catchup-http.ts). Off by default.
    if (isCatchupPath(path)) {
      checkNodeTVCatchupRoute(store)
      if (path === 'tv/catchup/playback' || (path.startsWith('manage/') && method !== 'GET'))
        rateLimit(`tv-catchup:${path.startsWith('manage/') ? 'manage' : 'start'}:${device}`, 30)
      const result = await routeCatchup({
        store,
        current,
        fresh: checkedProfile,
        device,
        method,
        path,
        query: url.searchParams,
        request,
        parse: (schema) => body(request, schema),
      })
      if (result instanceof Response) return result
      if (result) return json(result.body, result.status, { 'Cache-Control': 'private, no-store' })
    }
    if (path === 'tv' && method === 'GET')
      return json(await tvGuide(store, current, Object.fromEntries(url.searchParams), device))
    if (path === 'tv/refresh' && method === 'POST') {
      requireManager(store, current, true)
      await refreshTv(store, true)
      wakeDvrRules(store)
      const live = active(store, device)
      if (live.id !== current.id)
        fail(409, 'The active profile changed. Choose your profile again.')
      requireManager(store, live, true)
      wakeDvrEpisodeRules(store)
      return json(await tvGuide(store, live, {}, device))
    }
    if (path.startsWith('tv/')) {
      const [, section, channelId] = path.split('/')
      // `clock=1` advertises the reordered-snapshot clock (docs/provider-bframes.md).
      const clock = url.searchParams.get('clock') === '1' ? 1 : 0
      if (section === 'playback' && channelId && method === 'POST')
        return json(await startTvPlayback(store, current, channelId, device, clock))
      if (section === 'session' && channelId && ['POST', 'DELETE'].includes(method))
        return json(touchTvPlayback(store, current, channelId, device, method === 'DELETE'))
      // Pause/rewind for the caller's own live lease (docs/live-timeshift.md).
      if (section === 'timeshift' && channelId) {
        if (method === 'GET') return json(timeshiftStatus(store, current, channelId, device, clock))
        if (method === 'DELETE') return json(clearTimeshiftView(store, current, channelId, device))
        if (method === 'POST') {
          const input = await body(
            request,
            z
              .object({
                at: z.number().finite().min(0).max(10_000_000).optional(),
                behind: z.number().finite().min(0).max(3600).optional(),
                oldest: z.literal(true).optional(),
              })
              .strict()
              .refine(
                (v) => [v.at, v.behind, v.oldest].filter((x) => x !== undefined).length === 1,
                'Choose exactly one of at, behind or oldest.',
              ),
          )
          // The profile is re-resolved after the body: never the pre-await one.
          return json(
            createTimeshiftView(store, active(store, device), channelId, device, input, clock),
          )
        }
      }
      if (section === 'manage') {
        requireManager(store, current, true)
        await refreshTv(store)
        const live = active(store, device)
        if (live.id !== current.id)
          fail(409, 'The active profile changed. Choose your profile again.')
        requireManager(store, live, true)
        if (method === 'GET' && !channelId)
          return json(tvSettings(store, live, Object.fromEntries(url.searchParams)))
        if (method === 'POST' && channelId === 'mapping') {
          const input = await body(
            request,
            z
              .object({
                channelId: z.string().max(100),
                mode: z.enum(['auto', 'manual', 'none']),
                sourceRevision: z.string().regex(/^[a-f0-9]{32}$/),
                guideId: z.string().max(512).optional(),
                reason: z.string().trim().min(4).max(500),
              })
              .strict(),
          )
          setGuideMapping(store, live, input.channelId, input)
          return json({ ok: true })
        }
        if (method === 'POST' && channelId === 'rating') {
          const input = await body(
            request,
            z
              .object({
                system: z.string().trim().max(100),
                sourceRevision: z.string().regex(/^[a-f0-9]{32}$/),
                value: z.string().trim().min(1).max(100),
                age: age,
                reason: z.string().trim().min(4).max(500),
              })
              .strict(),
          )
          setRatingRule(store, live, input)
          return json({ ok: true })
        }
        return fail(404, 'Unknown endpoint.')
      }
      if (section === 'channel' && channelId && method === 'GET')
        return json(await tvChannel(store, current, channelId, device))
      if (section === 'stream' && channelId && ['GET', 'HEAD'].includes(method))
        return await streamChannel(store, current, channelId, request, device)
      if (section === 'favorite' && channelId && method === 'POST') {
        const input = await body(request, z.object({ favorite: z.boolean() }))
        favoriteChannel(store, current, channelId, input.favorite)
        return json({ ok: true })
      }
      if (section === 'channel' && channelId && method === 'PATCH') {
        requireManager(store, current, true)
        const before = channelClassificationRevision(store, channelId)
        const input = await body(
          request,
          z.object({
            ageRating: age,
            classificationRevision: z
              .string()
              .regex(/^[a-f0-9]{32}$/)
              .optional(),
          }),
        )
        // Legacy bodies still cannot cross a source change while being read.
        if (before !== channelClassificationRevision(store, channelId))
          fail(
            409,
            'The channel source changed. Reload the channel and review its classification again.',
          )
        classifyChannel(
          store,
          checkedProfile(),
          channelId,
          input.ageRating,
          input.classificationRevision,
        )
        return json({ ok: true })
      }
      return fail(404, 'Unknown endpoint.')
    }
    if (path === 'catalogue' && method === 'GET')
      return json(catalogue(store, current, Object.fromEntries(url.searchParams)))
    if (path === 'requests' && method === 'GET') {
      const own = requests(store, current)
      await refreshDownloads(
        store,
        current,
        own.map((r) => r.title.id),
      )
      return json(requests(store, current, url.searchParams.get('history') === 'true'))
    }
    if (path === 'requests/allowance' && method === 'GET')
      return json(requestAllowance(store, current))
    if (path === 'list' && method === 'GET') return json(watchlistTitles(store, current))
    if (path === 'preferences' && method === 'GET')
      return json(
        JSON.parse(
          store.one('SELECT preferences FROM profiles WHERE id=?', current.id)!.preferences,
        ),
      )
    if (path === 'preferences' && method === 'POST') {
      const locale = z
        .string()
        .trim()
        .min(2)
        .max(35)
        .regex(/^(?:off|original|[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)$/)
      const input = await body(
        request,
        z.object({
          subtitleLanguage: locale.optional(),
          audioLanguage: locale.optional(),
          audioRole: z.enum(['main', 'commentary', 'description']).optional(),
          qualityCap: z.number().int().min(1).max(2160).nullable().optional(),
          liveQualityCap: z.number().int().min(1).max(2160).nullable().optional(),
          recordingQualityCap: z.number().int().min(1).max(2160).nullable().optional(),
        }),
      )
      const previous = JSON.parse(
        store.one('SELECT preferences FROM profiles WHERE id=?', checkedProfile().id)!.preferences,
      )
      store.run(
        'UPDATE profiles SET preferences=? WHERE id=?',
        JSON.stringify({ ...previous, ...input }),
        current.id,
      )
      return json(input)
    }
    if (path === 'library/status' && method === 'GET') {
      const status = libraryStatus(store)
      const administrator =
        current.isManager &&
        current.accountId !== 'demo-household' &&
        store.one('SELECT is_admin FROM accounts WHERE id=?', current.accountId)?.is_admin
      return json(
        administrator
          ? status
          : { ...status, libraries: [], configurationError: null, unassignedFiles: 0 },
      )
    }
    if (path === 'library/scan' && method === 'POST') {
      requireManager(store, current, true)
      const input = await body(request, libraryScanRequest)
      requireManager(store, checkedProfile(), true)
      return json(await scanLibrary(store, { libraryId: input.library }))
    }
    const personal = /^titles\/([^/]+)\/(taste|watch-later)$/.exec(path)
    if (personal && method === 'POST') {
      if (personal[2] === 'taste') {
        const input = await body(
          request,
          z.object({ taste: z.enum(['like', 'dislike', 'hide', 'none']) }).strict(),
        )
        return json(setTaste(store, checkedProfile(), personal[1], input.taste))
      }
      const input = await body(request, z.object({ saved: z.boolean() }).strict())
      return json(setWatchLater(store, checkedProfile(), personal[1], input.saved))
    }
    const presentation = /^titles\/([^/]+)\/presentation(?:\/seasons\/(\d{1,3}))?$/.exec(path)
    if (presentation && method === 'GET') {
      rateLimit(`title-presentation:${device}`, 120)
      return json(
        presentation[2] == null
          ? await titlePresentation(store, checkedProfile, presentation[1])
          : await seasonPresentation(
              store,
              checkedProfile,
              presentation[1],
              Number(presentation[2]),
            ),
        200,
        { 'Cache-Control': 'private, no-store' },
      )
    }
    const [resource, itemId, action] = path.split('/')
    if (!itemId) return fail(404, 'Unknown endpoint.')
    if (resource === 'titles' && method === 'GET')
      return json(titleDto(store, current, titleRow(store, current, itemId)))
    if (resource === 'titles' && method === 'PATCH') {
      requireManager(store, current, true)
      titleRow(store, current, itemId)
      const input = await body(request, z.object({ ageRating: age }))
      store.transaction(() => {
        const fresh = checkedProfile()
        requireManager(store, fresh, true)
        titleRow(store, fresh, itemId)
        store.run('UPDATE titles SET age_rating=? WHERE id=?', input.ageRating, itemId)
        store.run('INSERT OR IGNORE INTO title_overrides (title_id) VALUES (?)', itemId)
      })
      return json({ ok: true })
    }
    if (resource === 'watched' && method === 'POST') {
      const input = await body(
        request,
        z.object({
          watched: z.boolean(),
          episodeId: z.string().optional(),
          // Optional exact whole-series scope the client reviewed (see setWatched).
          reviewedEpisodeIds: z.array(z.string().min(1).max(200)).min(1).max(1000).optional(),
        }),
      )
      // The body may arrive after a profile switch, disable or lowered limit.
      setWatched(
        store,
        checkedProfile(),
        itemId,
        input.watched,
        input.episodeId,
        input.reviewedEpisodeIds,
      )
      return json({ ok: true })
    }
    if (resource === 'favorites' && method === 'POST') {
      titleRow(store, current, itemId)
      const input = await body(request, z.object({ favorite: z.boolean() }))
      if (input.favorite)
        store.run('INSERT OR IGNORE INTO favorites VALUES (?,?)', current.id, itemId)
      else store.run('DELETE FROM favorites WHERE profile_id=? AND title_id=?', current.id, itemId)
      return json({ ok: true })
    }
    if (resource === 'requests' && action === 'context' && method === 'GET')
      return json(requestContext(store, current, itemId))
    if (resource === 'requests' && action === 'demo' && method === 'PATCH') {
      const input = await body(
        request,
        z.object({
          status: z.enum(['requested', 'searching', 'downloading', 'validating', 'failed']),
          progress: z.number().int().min(0).max(99).nullable().default(null),
        }),
      )
      previewAcquisition(store, current, itemId, input.status, input.progress)
      return json(requestDetails(store, current, itemId))
    }
    if (resource === 'requests' && action === 'retry' && method === 'POST') {
      previewAcquisition(store, current, itemId, 'requested', null, true)
      return json(requestDetails(store, current, itemId))
    }
    if (resource === 'requests' && action) return fail(404, 'Unknown endpoint.')
    if (resource === 'requests' && method === 'GET') {
      requestDetails(store, current, itemId)
      await refreshDownloads(store, current, [itemId])
      return json(requestDetails(store, checkedProfile(), itemId))
    }
    if (resource === 'requests' && method === 'POST') {
      const input = await body(
        request,
        z.object({
          seasons: z.array(z.number().int().min(0).max(999)).max(100).nullable().optional(),
        }),
      )
      const fresh = checkedProfile()
      requestTitle(store, fresh, itemId, input.seasons ?? null)
      return json(requestDetails(store, fresh, itemId), 201)
    }
    if (resource === 'requests' && method === 'DELETE') {
      withdrawRequest(store, current, itemId)
      return json(requestDetails(store, current, itemId))
    }
    if (resource === 'list' && method === 'POST') {
      titleRow(store, current, itemId)
      store.transaction(() => {
        if (
          store.one(
            'SELECT title_id FROM watchlist WHERE profile_id=? AND title_id=?',
            current.id,
            itemId,
          )
        ) {
          store.run('DELETE FROM watchlist WHERE profile_id=? AND title_id=?', current.id, itemId)
          recordNativeWatchLater(store, current.id, itemId, false)
        } else {
          store.run('INSERT INTO watchlist VALUES (?,?)', current.id, itemId)
          recordNativeWatchLater(store, current.id, itemId, true)
        }
      })
      return json({ ok: true })
    }
    if (resource === 'progress' && method === 'POST') {
      const input = await body(
        request,
        z.object({
          itemId: z.string(),
          position: z.number().finite().min(0).max(1000000),
          duration: z.number().finite().positive().max(1000000),
          completed: z.boolean(),
          sessionKey: z
            .string()
            .regex(/^[a-zA-Z0-9:_-]{16,100}$/)
            .optional(),
        }),
      )
      saveProgress(
        store,
        checkedProfile,
        itemId,
        input.itemId,
        input.position,
        input.duration,
        input.completed,
        input.sessionKey,
      )
      return json({ ok: true })
    }
    if (resource === 'stream' && (method === 'GET' || method === 'HEAD'))
      return await streamFile(store, current, itemId, request, checkedProfile)
    if (resource === 'subtitles' && method === 'GET')
      return (
        (await migratedSubtitle(store, current, itemId, request, checkedProfile)) ??
        (await subtitleFile(store, current, itemId, request, checkedProfile))
      )
    return fail(404, 'Unknown endpoint.')
  } catch (error) {
    if (error instanceof HttpError)
      return json(
        {
          error: error.message,
          // Optional safe machine code (e.g. a recording stopped this live lease).
          ...('code' in error && typeof error.code === 'string' ? { code: error.code } : {}),
        },
        error.status,
      )
    console.error('Lantern request failed:', error instanceof Error ? error.name : 'Unknown error')
    return json({ error: 'Lantern could not complete this request.' }, 500)
  }
}

const globalStore = globalThis as typeof globalThis & { __lanternStore?: Promise<Store> }
export function getStore() {
  if (!globalStore.__lanternStore)
    globalStore.__lanternStore = (async () => {
      const backgroundWorkOwner = requireNodeBackgroundWork(process.env)
      const demo = demoEnabled(process.env)
      const fileOwner = fileRecordOwner(process.env)
      const tunerOwner = tvOwnership(process.env)
      const subtitleOwner = subtitleRequestOwner(process.env)
      const database = process.env.LANTERN_DB || resolve('.data/lantern.sqlite')
      const nativeMetadata = metadataOwnedByGo(process.env.LANTERN_NATIVE_ROUTES)
      const nativeArr = arrOwnedByGo(process.env)
      const nativeSeerrMigration = process.env.LANTERN_NATIVE_ROUTES?.split(',').some(
        (name) => name.trim() === 'seerr-migration',
      )
      const nativeHistoryImport = process.env.LANTERN_NATIVE_ROUTES?.split(',').some(
        (name) => name.trim() === 'history-import',
      )
      const options: StoreOptions = {
        demo,
        backgroundWorkOwner,
        nativeArr,
        nativeSeerrMigration,
        nativeHistoryImport,
        nativeAcquisition: acquisitionOwnedByGo(process.env),
        nativeUpgrades: upgradesOwnedByGo(process.env),
        fileRecordOwner: fileOwner,
        tvTunerOwner: tunerOwner.tuner,
        nativeTVCatchup:
          tunerOwner.tuner === 'lanternd' &&
          process.env.LANTERN_NATIVE_ROUTES?.split(',').some(
            (name) => name.trim() === 'tv-playback',
          ),
        nativeTVGuide: tunerOwner.guide,
        nativeDVRCapture: tunerOwner.capture,
        subtitleRequestOwner: subtitleOwner,
        mediaRoot: process.env.LANTERN_MEDIA_ROOT,
        libraries: process.env.LANTERN_LIBRARIES,
        libraryScanMaxFiles: process.env.LANTERN_SCAN_MAX_FILES,
        demoRoot: resolve('.data/demo-media'),
        playbackCacheRoot: process.env.LANTERN_PLAYBACK_CACHE_ROOT,
        playbackCacheBytes:
          Number(process.env.LANTERN_PLAYBACK_CACHE_MB) > 0
            ? Number(process.env.LANTERN_PLAYBACK_CACHE_MB) * 1048576
            : undefined,
        playbackConcurrency: Number(process.env.LANTERN_PLAYBACK_CONCURRENCY) || undefined,
        vodEncoder: process.env.LANTERN_VOD_ENCODER,
        vaapiDevice: process.env.LANTERN_VAAPI_DEVICE,
        jellyfinUrl: process.env.JELLYFIN_URL,
        allowSignup: signupAllowed(process.env),
        notificationWebhook: notificationWebhookOptionsFromEnv(process.env),
        subtitleEvidence: subtitleEvidenceOptionsFromEnv(process.env),
        subtitleOwner: subtitleOwnerOptionsFromEnv(process.env),
        // LANTERN_JELLYFIN_IMPORT_* (metadata-sources island); never JELLYFIN_URL sign-in migration.
        metadataSources: metadataSourcesOptionsFromEnv(process.env),
        jellyfinCompat: jellyfinCompatOptionsFromEnv(process.env),
        seerrMigration: seerrMigrationOptionsFromEnv(process.env),
        arr: arrOptionsFromEnv(process.env),
        identityProvider: identityProviderOptionsFromEnv(process.env),
        prowlarrUrl: process.env.LANTERN_PROWLARR_URL,
        prowlarrKey: process.env.LANTERN_PROWLARR_KEY,
        ptPtIndexerId: Number(process.env.LANTERN_PT_PT_INDEXER_ID) || undefined,
        ptPtIndexerName: process.env.LANTERN_PT_PT_INDEXER_NAME,
        ptPtTitleExceptions: process.env.LANTERN_PT_PT_TITLE_EXCEPTIONS?.split(','),
        qbittorrentUrl: process.env.LANTERN_QBITTORRENT_URL,
        qbittorrentUsername: process.env.LANTERN_QBITTORRENT_USERNAME,
        qbittorrentPassword: process.env.LANTERN_QBITTORRENT_PASSWORD,
        downloader: process.env.LANTERN_DOWNLOADER,
        transmissionUrl: process.env.LANTERN_TRANSMISSION_URL,
        transmissionUsername: process.env.LANTERN_TRANSMISSION_USERNAME,
        transmissionPassword: process.env.LANTERN_TRANSMISSION_PASSWORD,
        delugeUrl: process.env.LANTERN_DELUGE_URL,
        delugePassword: process.env.LANTERN_DELUGE_PASSWORD,
        delugeHostId: process.env.LANTERN_DELUGE_HOST_ID,
        downloadRoot: process.env.LANTERN_DOWNLOAD_ROOT,
        downloadClientPath: process.env.LANTERN_DOWNLOAD_CLIENT_PATH,
        nativeMetadata,
        metadataToken: process.env.LANTERN_TMDB_TOKEN,
        metadataLanguage: process.env.LANTERN_METADATA_LANGUAGE,
        metadataCountry: process.env.LANTERN_METADATA_COUNTRY,
        iptvPlaylist: process.env.LANTERN_IPTV_PLAYLIST,
        recordingsRoot: process.env.LANTERN_RECORDINGS_ROOT,
        mediaFilesystemHelper: process.env.LANTERN_MEDIA_FILESYSTEM_HELPER,
        recordingsBytes:
          Number(process.env.LANTERN_RECORDINGS_MB) > 0
            ? Number(process.env.LANTERN_RECORDINGS_MB) * 1048576
            : undefined,
        recordingEditsRoot: process.env.LANTERN_RECORDING_EDITS_ROOT,
        recordingEditsSourceBytes:
          Number(process.env.LANTERN_RECORDING_EDITS_SOURCE_MB) > 0
            ? Number(process.env.LANTERN_RECORDING_EDITS_SOURCE_MB) * 1048576
            : undefined,
        iptvTuners: Number(process.env.LANTERN_IPTV_TUNERS) || undefined,
        iptvTunerGroups: process.env.LANTERN_IPTV_TUNER_GROUPS,
        iptvVideoMode: process.env.LANTERN_IPTV_VIDEO_MODE,
        iptvTimeshiftMinutes: process.env.LANTERN_IPTV_TIMESHIFT_MINUTES,
        iptvProgramSelections: process.env.LANTERN_IPTV_PROGRAM_SELECTIONS,
        iptvCatchup: process.env.LANTERN_IPTV_CATCHUP,
        iptvCacheRoot: process.env.LANTERN_IPTV_CACHE_ROOT,
        iptvCacheBytes:
          Number(process.env.LANTERN_IPTV_CACHE_MB) > 0
            ? Number(process.env.LANTERN_IPTV_CACHE_MB) * 1048576
            : undefined,
        iptvGuide: process.env.LANTERN_IPTV_GUIDE,
        iptvAllowedOrigins: process.env.LANTERN_IPTV_ALLOWED_ORIGINS?.split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      }
      let store: Store | undefined
      let tvLocks: ReturnType<typeof configureTVTunerOwner> = {}
      let unlock: (() => void) | undefined
      let unlockJobs: (() => void) | undefined
      let unlockSubtitle: (() => void) | undefined
      let unlockRecordingCleanup: (() => void) | undefined
      try {
        tvLocks = configureTVTunerOwner(database, tunerOwner)
        if (fileOwner === 'node') unlock = lockNodeFileRecords(database)
        if (subtitleOwner === 'node') unlockSubtitle = lockNodeSubtitleOwner(database)
        if (backgroundWorkOwner === 'node') unlockJobs = lockNodeBackgroundWork(database)
        unlockRecordingCleanup = lockNodeRecordingCleanup(database)
        store = new Store(database, {
          ...options,
          tvTunerLock: tvLocks.tuner,
          tvGuideLock: tvLocks.guide,
        })
        if (
          tunerOwner.tuner === 'lanternd' &&
          !tunerOwner.capture &&
          store.one("SELECT 1 FROM dvr_recordings WHERE state IN ('scheduled','recording') LIMIT 1")
        )
          throw new Error(
            'TV ownership conflict: native TV ownership with pending recordings requires explicit dvr-hls-capture selection.',
          )
        if (backgroundWorkOwner === 'lanternd')
          checkLanterndBackgroundStartup(store, automationSettings(store))
        else if (fileOwner === 'lanternd')
          checkNodeFileBackgroundStartup(store, automationSettings(store))
        await ownNodeMetadata(store, database)
        if (nativeMetadata) {
          ensureAttachmentSchema(store)
          ensureExtensionSchema(store)
          ensureMetadataSourcesSchema(store)
        }
        if (nativeSeerrMigration) {
          ensureExternalIdentitiesSchema(store)
          ensureSeerrMigrationSchema(store)
          ensureSeerrWatchlistSchema(store)
          ensureRequestImportHoldsSchema(store)
        }
        if (nativeArr) {
          ensureArrSchema(store)
          ensureSeriesSchema(store)
          ensureSetupSchema(store)
        }
      } catch (error) {
        store?.close()
        unlockJobs?.()
        unlockRecordingCleanup?.()
        unlockSubtitle?.()
        unlock?.()
        tvLocks.guide?.close()
        tvLocks.tuner?.close()
        throw error
      }
      if (unlockJobs) process.once('exit', unlockJobs)
      if (unlockRecordingCleanup) store.disposers.add(unlockRecordingCleanup)
      if (unlock) store.disposers.add(unlock)
      if (unlockSubtitle) store.disposers.add(unlockSubtitle)
      clearRetiredDemoArtwork(store)
      if (demo) {
        await seedDemo(store)
        registerDemoFiles(store)
      }
      ensureLibrarySchema(store)
      ensureMediaVersionsSchema(store)
      ensureSegmentSchema(store)
      ensureTorrentIdentitySchema(store)
      ensureDownloaderBindingSchema(store)
      ensureHistoryImportSchema(store)
      ensureAcquisitionUpgradeSchema(store)
      if (
        process.env.LANTERN_NATIVE_ROUTES?.split(',').some((name) => name.trim() === 'oidc') &&
        identityProviderState(store).state === 'ready'
      )
        ensureIdentityProviderSchema(store)
      if (tunerOwner.capture) {
        ensureDvrEditSchema(store)
        ensureDvrRuleSchema(store)
        ensureEpisodeIdentitySchema(store)
      }
      // Before any media opens: an enabled reviewed lifecycle policy refuses older players again.
      if (fileOwner === 'lanternd') {
        ensureFileBindingSchema(store)
        ensureCoordinateSchema(store)
        ensureTitleConsolidationSchema(store)
        ensureMediaClaimSchema(store)
        protectFileRecords(store)
      } else {
        applyLifecyclePolicyAtStartup(store)
      }
      applyRecordingLifecycleAtStartup(store)
      startBackgroundJobs(store)
      provisionCombinedConversionSchema(store)
      provisionCombinedDownloadsSchema(store)
      ensureSubtitleOwnerSchema(store)
      protectSubtitleRequests(store)
      ensureCatchupSchema(store)
      ensureTunerPolicySchema(store)
      ensureProgrammeReviewReceipts(store)
      // Establish configured hardware availability early; failures stay visible in Server status.
      if (vodEncoderConfig(store).backend === 'vaapi') void checkVodEncoder(store).catch(() => {})
      return store
    })()
  return globalStore.__lanternStore.then((store) => {
    startBackgroundJobs(store)
    return store
  })
}
