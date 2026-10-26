import { resolve } from 'node:path'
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
  seedDemo,
} from './store.ts'
import {
  active,
  attachAccount,
  bootstrap,
  catalogue,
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
import { libraryStatus, scanLibrary, streamFile, subtitleFile } from './library.ts'
import {
  recordings,
  recordingDetails,
  scheduleRecording,
  changeRecording,
  saveRecordingProgress,
  recordingResource,
  startDvr,
} from './dvr.ts'
import {
  classifyChannel,
  favoriteChannel,
  refreshTv,
  streamChannel,
  tvChannel,
  tvGuide,
  startTvPlayback,
  touchTvPlayback,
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
  automationStatus,
  configureAutomation,
  retryBackgroundJob,
  startBackgroundJobs,
} from './jobs.ts'
import {
  startPlayback,
  playbackResource,
  stopPlayback,
  playbackStats,
  recordPlaybackMetrics,
  recentPlaybackMetrics,
} from './playback.ts'
import { viewingHistory } from './history.ts'
import { inbox, readNotifications, mediaIssues, reportIssue, commentIssue } from './activity.ts'
import { discover, importMetadata, loadSeason } from './metadata.ts'
import { tvManagement, setGuideMapping, setRatingRule } from './tv-guide.ts'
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
  ageLimit: age,
  isAdmin: z.boolean(),
  disabled: z.boolean(),
  requestLimit: z.number().int().min(0).max(10000),
  requiresApproval: z.boolean(),
}
const tokenName = 'lantern_device'
const rateLimits = new Map<string, { count: number; expires: number }>()
let scanning = false
function rateLimit(key: string, maximum = 10) {
  const now = Date.now()
  if (rateLimits.size > 5000)
    for (const [k, v] of rateLimits) if (v.expires < now) rateLimits.delete(k)
  const bucket = rateLimits.get(key)
  if (!bucket || bucket.expires < now) rateLimits.set(key, { count: 1, expires: now + 60000 })
  else if (++bucket.count > maximum) fail(429, 'Too many attempts. Please try again in a minute.')
}
async function body<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  if (Number(request.headers.get('content-length')) > 16384) return fail(413, 'Request too large.')
  const text = await request.text()
  if (text.length > 16384) return fail(413, 'Request too large.')
  try {
    return schema.parse(JSON.parse(text || '{}'))
  } catch {
    return fail(400, 'Check the fields and try again.')
  }
}
function session(store: Store, request: Request) {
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

export async function handleRequest(store: Store, request: Request): Promise<Response> {
  try {
    if (new URL(request.url).pathname === '/api/health' && request.method === 'GET')
      return json({ ok: true })
    const url = new URL(request.url),
      path = url.pathname.replace(/^\/api\//, '').replace(/\/$/, '')
    const method = request.method
    if (!['GET', 'HEAD'].includes(method)) {
      if (request.headers.get('X-Lantern-Request') !== '1')
        fail(403, 'This request must originate from Lantern.')
      const origin = request.headers.get('Origin')
      if (origin && origin !== url.origin) fail(403, 'Cross-origin requests are not allowed.')
    }
    const device = session(store, request)
    if (path === 'bootstrap' && method === 'GET') return json(bootstrap(store, device))
    if (path.startsWith('auth/') && method === 'POST') {
      let accountId: string
      let credential: string | undefined
      if (path === 'auth/demo') {
        if (!store.options.demo) fail(404, 'Demo access is disabled.')
        accountId = 'demo-household'
      } else if (path === 'auth/login') {
        const input = await body(request, z.object({ username, password }))
        rateLimit(`login:${input.username.normalize('NFKC').trim().toLowerCase()}`)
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
          live.can_request !== account.can_request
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
          'INSERT INTO profiles (id,account_id,name,avatar,age_limit,can_request,pin) VALUES (?,?,?,?,?,?,?)',
          profileId,
          account.id,
          input.name,
          input.avatar,
          input.ageLimit,
          input.canRequest ? 1 : 0,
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
    touchGrant(store, device, current.accountId)
    const expectedProfile =
      request.headers.get('X-Lantern-Profile') || url.searchParams.get('profile')
    if (expectedProfile && expectedProfile !== current.id)
      fail(409, 'The active profile changed. Choose your profile again.')
    if (path === 'recordings' && method === 'GET')
      return json(recordings(store, current, Object.fromEntries(url.searchParams)))
    if (path.startsWith('recordings/')) {
      const [, recording, section, key] = path.split('/')
      const fresh = () => {
        const p = active(store, device)
        if (p.id !== current.id) fail(409, 'The active profile changed.')
        return p
      }
      if (!section && method === 'GET') return json(recordingDetails(store, current, recording))
      if (section === 'schedule' && method === 'POST') {
        const input = await body(
          request,
          z
            .object({
              programmeId: z.string().max(150).optional(),
              durationSeconds: z.number().int().min(10).max(28800).optional(),
            })
            .strict(),
        )
        const result = await scheduleRecording(store, fresh(), recording, input, device)
        startDvr(store).wake()
        return json(result, 201)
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
      if (playback[2] === 'stop' && method === 'POST') {
        stopPlayback(store, current, device, playback[1])
        return json({ ok: true })
      }
      if (['GET', 'HEAD'].includes(method))
        return await playbackResource(store, current, device, playback[1], playback[2], request)
    }
    if (path === 'discovery' && method === 'GET')
      return json(await discover(store, current, url.searchParams))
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
        return json(await importDownload(store, current, jobId, input.files))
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
      readNotifications(store, current, input.all ? null : (input.ids ?? []))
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
          current,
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
      return json(commentIssue(store, current, path.slice(7), input.message, input.state))
    }
    if (path === 'feed' && method === 'GET') return json(feed(store, current))
    if (path === 'manage/requests' && method === 'GET') return json(managedRequests(store, current))
    if (path === 'manage/automation' && method === 'GET')
      return json(automationStatus(store, current))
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
    if (path === 'catalogue/facets' && method === 'GET') {
      const titles = catalogue(store, current)
      return json({
        genres: [...new Set(titles.flatMap((t) => t.genres))].sort(),
        years: [...new Set(titles.map((t) => t.year).filter(Boolean))].sort((a, b) => b - a),
      })
    }
    if (path === 'tv' && method === 'GET')
      return json(await tvGuide(store, current, Object.fromEntries(url.searchParams), device))
    if (path === 'tv/refresh' && method === 'POST') {
      requireManager(store, current, true)
      await refreshTv(store, true)
      const live = active(store, device)
      if (live.id !== current.id)
        fail(409, 'The active profile changed. Choose your profile again.')
      requireManager(store, live, true)
      return json(await tvGuide(store, live, {}, device))
    }
    if (path.startsWith('tv/')) {
      const [, section, channelId] = path.split('/')
      if (section === 'playback' && channelId && method === 'POST')
        return json(await startTvPlayback(store, current, channelId, device))
      if (section === 'session' && channelId && ['POST', 'DELETE'].includes(method))
        return json(touchTvPlayback(store, current, channelId, device, method === 'DELETE'))
      if (section === 'manage') {
        requireManager(store, current, true)
        await refreshTv(store)
        const live = active(store, device)
        if (live.id !== current.id)
          fail(409, 'The active profile changed. Choose your profile again.')
        requireManager(store, live, true)
        if (method === 'GET' && !channelId)
          return json(tvManagement(store, live, Object.fromEntries(url.searchParams)))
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
        const input = await body(request, z.object({ ageRating: age }))
        classifyChannel(store, current, channelId, input.ageRating)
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
    if (path === 'list' && method === 'GET')
      return json(catalogue(store, current).filter((t) => t.inList))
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
        }),
      )
      const previous = JSON.parse(
        store.one('SELECT preferences FROM profiles WHERE id=?', current.id)!.preferences,
      )
      store.run(
        'UPDATE profiles SET preferences=? WHERE id=?',
        JSON.stringify({ ...previous, ...input }),
        current.id,
      )
      return json(input)
    }
    if (path === 'library/status' && method === 'GET') return json(libraryStatus(store))
    if (path === 'library/scan' && method === 'POST') {
      requireManager(store, current, true)
      if (scanning) fail(409, 'A library scan is already running.')
      scanning = true
      try {
        return json(await scanLibrary(store))
      } finally {
        scanning = false
      }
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
        store.run('UPDATE titles SET age_rating=? WHERE id=?', input.ageRating, itemId)
        store.run('INSERT OR IGNORE INTO title_overrides (title_id) VALUES (?)', itemId)
      })
      return json({ ok: true })
    }
    if (resource === 'watched' && method === 'POST') {
      const input = await body(
        request,
        z.object({ watched: z.boolean(), episodeId: z.string().optional() }),
      )
      setWatched(store, current, itemId, input.watched, input.episodeId)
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
      return json(requestDetails(store, current, itemId))
    }
    if (resource === 'requests' && method === 'POST') {
      const input = await body(
        request,
        z.object({
          seasons: z.array(z.number().int().min(0).max(999)).max(100).nullable().optional(),
        }),
      )
      requestTitle(store, current, itemId, input.seasons ?? null)
      return json(requestDetails(store, current, itemId), 201)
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
        )
          store.run('DELETE FROM watchlist WHERE profile_id=? AND title_id=?', current.id, itemId)
        else store.run('INSERT INTO watchlist VALUES (?,?)', current.id, itemId)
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
        current,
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
      return await streamFile(store, current, itemId, request)
    if (resource === 'subtitles' && method === 'GET')
      return await subtitleFile(store, current, itemId)
    return fail(404, 'Unknown endpoint.')
  } catch (error) {
    if (error instanceof HttpError) return json({ error: error.message }, error.status)
    console.error('Lantern request failed:', error instanceof Error ? error.name : 'Unknown error')
    return json({ error: 'Lantern could not complete this request.' }, 500)
  }
}

const globalStore = globalThis as typeof globalThis & { __lanternStore?: Promise<Store> }
export function getStore() {
  if (!globalStore.__lanternStore)
    globalStore.__lanternStore = (async () => {
      const demo = process.env.LANTERN_DEMO !== 'false'
      const store = new Store(process.env.LANTERN_DB || resolve('.data/lantern.sqlite'), {
        demo,
        mediaRoot: process.env.LANTERN_MEDIA_ROOT,
        demoRoot: resolve('.data/demo-media'),
        playbackCacheRoot: process.env.LANTERN_PLAYBACK_CACHE_ROOT,
        playbackCacheBytes:
          Number(process.env.LANTERN_PLAYBACK_CACHE_MB) > 0
            ? Number(process.env.LANTERN_PLAYBACK_CACHE_MB) * 1048576
            : undefined,
        playbackConcurrency: Number(process.env.LANTERN_PLAYBACK_CONCURRENCY) || undefined,
        jellyfinUrl: process.env.JELLYFIN_URL,
        allowSignup:
          process.env.LANTERN_ALLOW_SIGNUP === 'true' ||
          (demo && process.env.LANTERN_ALLOW_SIGNUP !== 'false'),
        prowlarrUrl: process.env.LANTERN_PROWLARR_URL,
        prowlarrKey: process.env.LANTERN_PROWLARR_KEY,
        ptPtIndexerId: Number(process.env.LANTERN_PT_PT_INDEXER_ID) || undefined,
        qbittorrentUrl: process.env.LANTERN_QBITTORRENT_URL,
        qbittorrentUsername: process.env.LANTERN_QBITTORRENT_USERNAME,
        qbittorrentPassword: process.env.LANTERN_QBITTORRENT_PASSWORD,
        downloadRoot: process.env.LANTERN_DOWNLOAD_ROOT,
        downloadClientPath: process.env.LANTERN_DOWNLOAD_CLIENT_PATH,
        metadataToken: process.env.LANTERN_TMDB_TOKEN,
        metadataLanguage: process.env.LANTERN_METADATA_LANGUAGE,
        metadataCountry: process.env.LANTERN_METADATA_COUNTRY,
        iptvPlaylist: process.env.LANTERN_IPTV_PLAYLIST,
        recordingsRoot: process.env.LANTERN_RECORDINGS_ROOT,
        recordingsBytes:
          Number(process.env.LANTERN_RECORDINGS_MB) > 0
            ? Number(process.env.LANTERN_RECORDINGS_MB) * 1048576
            : undefined,
        iptvTuners: Number(process.env.LANTERN_IPTV_TUNERS) || undefined,
        iptvCacheRoot: process.env.LANTERN_IPTV_CACHE_ROOT,
        iptvCacheBytes:
          Number(process.env.LANTERN_IPTV_CACHE_MB) > 0
            ? Number(process.env.LANTERN_IPTV_CACHE_MB) * 1048576
            : undefined,
        iptvGuide: process.env.LANTERN_IPTV_GUIDE,
        iptvAllowedOrigins: process.env.LANTERN_IPTV_ALLOWED_ORIGINS?.split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      })
      if (demo) {
        await seedDemo(store)
        registerDemoFiles(store)
      }
      startBackgroundJobs(store)
      return store
    })()
  return globalStore.__lanternStore.then((store) => {
    startBackgroundJobs(store)
    return store
  })
}
