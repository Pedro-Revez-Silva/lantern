import type { Profile, Recording, Recordings, TvProgramme } from '../lib/types.ts'
import { Store, id, digest, fail, HttpError, type Row } from './store.ts'
import { profileDto, active } from './domain.ts'
import { recordingChannel, recordingConfigurationKey, openRecordingSource } from './tv.ts'
import { channelProgrammes, guideState, classificationAge, classifyProgramme } from './tv-guide.ts'
import { recordingStorage, type HeldRecordingAsset } from './dvr-storage.ts'
import { acquireMediaClaim, type MediaClaim } from './media-claims.ts'
import { hlsTracks, hlsParts, type HlsPart } from './dvr-hls.ts'
import { requestedQualityCap, capPlaylist, withQualityCap } from './hls-quality.ts'
import { recordingClassification } from './tv-guide.ts'
import { DEFAULT_RECORDING_PRIORITY } from '../lib/dvr-plan.ts'
import type { DvrRuleAiringPolicy } from '../lib/guide-evidence.ts'
import {
  newOnlyCheck,
  saveGuidePolicySnapshot,
  captureGuidePolicyProblem,
  guidePolicyRefusal,
  noteGuidePolicyCheck,
} from './guide-evidence.ts'
import {
  captureEpisodeIdentityProblem,
  episodeRetryConflict,
  noteEpisodeIdentityCheck,
} from './episode-identity.ts'
import { episodeIdentityRefusal } from '../lib/dvr-episode-identity.ts'
import { checkTunerPolicyAuthority } from './dvr-tuner-policy.ts'
import { borrowRecordingViewer, recordingViewerBody } from './recording-viewers.ts'
import { recordingMediaState } from './recording-media.ts'
import { recordingMediaScope } from './archive-claims.ts'
import { nodeOwnsTVTuners, requireNodeTVTuners } from './tv-tuner-owner.ts'

const terminal = ['complete', 'partial', 'failed', 'cancelled', 'blocked']
/**
 * Optional reviewed-airing hook for scheduleRecording. All three run with the
 * owner re-resolved after the channel refresh. `replay` returns the recording
 * an identical earlier confirmation created; `verify` runs inside the insert
 * transaction and throws when the reviewed airing, channel, source or access
 * changed; `remember` stores the receipt in that same transaction.
 */
export type ReviewedAiringCheck = {
  replay: (p: Profile) => string | null
  verify: (p: Profile, channel: Row) => void
  remember: (p: Profile, recording: string) => void
}
function owner(store: Store, profileId: string) {
  const r = store.one(
    'SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record,a.disabled account_disabled FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?',
    profileId,
  )
  if (!r || r.disabled || r.account_disabled || r.account_id === 'demo-household')
    fail(403, 'The recording owner is unavailable.')
  const p = profileDto(r!)
  if (!p.canRecord) fail(403, 'Recording is disabled for this profile or household.')
  return p
}
function canManage(store: Store, p: Profile, r: Row) {
  if (r.profile_id === p.id) return true
  const a = store.one('SELECT * FROM accounts WHERE id=? AND disabled=0', p.accountId)
  if (!p.isManager || !a || p.accountId === 'demo-household') return false
  return (
    !!a.is_admin ||
    store.one('SELECT account_id FROM profiles WHERE id=?', r.profile_id)?.account_id ===
      p.accountId
  )
}
const allowed = (p: Profile, r: Row) =>
  p.ageLimit == null || (r.age_rating != null && r.age_rating <= p.ageLimit)
function row(store: Store, recording: string) {
  return (
    store.one('SELECT * FROM dvr_recordings WHERE id=?', recording) ??
    fail(404, 'Recording unavailable.')
  )
}
function event(store: Store, recording: string, kind: string, message: string) {
  store.run(
    'INSERT INTO dvr_events VALUES (?,?,?,?,?)',
    id(),
    recording,
    kind,
    message.slice(0, 1000),
    Date.now(),
  )
}
function dto(store: Store, p: Profile, r: Row): Recording {
  const age = recordingClassification(store, r)
  r = { ...r, age_rating: age }
  const permitted = allowed(p, r),
    progress = store.one(
      'SELECT * FROM dvr_progress WHERE recording_id=? AND profile_id=?',
      r.id,
      p.id,
    )
  const duration =
    store.one(
      'SELECT MAX(seconds) seconds FROM (SELECT SUM(f.duration) seconds FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=? GROUP BY f.track_id)',
      r.id,
    )?.seconds ?? 0
  return {
    id: r.id,
    viewerProtocol: 1,
    title: permitted ? r.title : 'Restricted recording',
    description: permitted ? r.description : '',
    metadataRevision: permitted ? digest(JSON.stringify([r.id, r.title, r.description])) : '',
    channelId: r.channel_id,
    channelName:
      store.one('SELECT name FROM tv_channels WHERE id=?', r.channel_id)?.name ??
      'Unavailable channel',
    ownerId: r.profile_id,
    ownerName:
      store.one('SELECT name FROM profiles WHERE id=?', r.profile_id)?.name ??
      'Unavailable profile',
    own: r.profile_id === p.id,
    canManage: canManage(store, p, r),
    restricted: !permitted,
    startsAt: r.starts_at,
    endsAt: r.ends_at,
    paddingBeforeSeconds: r.padding_before,
    paddingAfterSeconds: r.padding_after,
    priority: r.priority,
    state: r.state,
    message: r.message,
    ageRating: permitted ? r.age_rating : null,
    duration,
    position: progress?.position ?? 0,
    completed: !!progress?.completed,
    available:
      permitted &&
      recordingMediaState(store.db, r.id) === 'available' &&
      duration > 0 &&
      !!r.master &&
      !!store.options.recordingsRoot &&
      !store.one(
        'SELECT t.id FROM dvr_tracks t WHERE t.recording_id=? AND NOT EXISTS (SELECT 1 FROM dvr_fragments f WHERE f.track_id=t.id) LIMIT 1',
        r.id,
      ),
    events:
      permitted || canManage(store, p, r)
        ? (store.all(
            'SELECT kind,message,at FROM dvr_events WHERE recording_id=? ORDER BY at DESC,rowid DESC LIMIT 20',
            r.id,
          ) as Recording['events'])
        : [],
  }
}
export function recordings(
  store: Store,
  p: Profile,
  filters: Record<string, string> = {},
): Recordings {
  if (p.accountId === 'demo-household')
    return {
      configured: false,
      items: [],
      more: false,
      nextCursor: null,
      usedBytes: null,
      maximumBytes: null,
    }
  const limit = filters.limit === undefined ? 100 : Number(filters.limit)
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    fail(400, 'Choose a recording page size from 1 to 100.')
  if ((filters.q?.length ?? 0) > 160) fail(400, 'Keep recording searches within 160 characters.')
  const scope = digest(
    JSON.stringify([
      p.id,
      p.ageLimit,
      p.isManager,
      filters.q ?? '',
      filters.own === 'true',
      filters.continue === 'true',
    ]),
  )
  const account = store.one('SELECT * FROM accounts WHERE id=? AND disabled=0', p.accountId)
  const admin = !!(p.isManager && account?.is_admin && p.accountId !== 'demo-household')
  const args: any[] = [
    p.id,
    p.ageLimit == null ? 1 : 0,
    p.ageLimit,
    p.id,
    admin ? 1 : 0,
    p.isManager ? 1 : 0,
    p.accountId,
  ]
  let where = `(?=1 OR (r.age_rating IS NOT NULL AND r.age_rating<=?) OR r.profile_id=? OR ?=1 OR (?=1 AND owner.account_id=?))`
  if (filters.own === 'true') {
    where += ' AND r.profile_id=?'
    args.push(p.id)
  }
  if (filters.q) {
    where +=
      " AND LOWER(CASE WHEN ?=1 OR (r.age_rating IS NOT NULL AND r.age_rating<=?) THEN r.title ELSE 'Restricted recording' END) LIKE ?"
    args.push(p.ageLimit == null ? 1 : 0, p.ageLimit, '%' + filters.q.toLowerCase() + '%')
  }
  if (filters.continue === 'true') where += ' AND progress.position>0 AND progress.completed=0'
  if (filters.cursor) {
    try {
      if (filters.cursor.length > 512) throw new Error()
      const cursor = JSON.parse(Buffer.from(filters.cursor, 'base64url').toString())
      if (
        !Number.isSafeInteger(cursor.at) ||
        typeof cursor.id !== 'string' ||
        !/^[a-f0-9]{32}$/.test(cursor.id) ||
        cursor.scope !== scope
      )
        throw new Error()
      where += ' AND (r.starts_at<? OR (r.starts_at=? AND r.id<?))'
      args.push(cursor.at, cursor.at, cursor.id)
    } catch {
      fail(400, 'This recording page expired. Start again with the current filters.')
    }
  }
  const rows = store.all(
    `SELECT r.* FROM dvr_recordings r JOIN profiles owner ON owner.id=r.profile_id LEFT JOIN dvr_progress progress ON progress.recording_id=r.id AND progress.profile_id=? WHERE ${where} ORDER BY r.starts_at DESC,r.id DESC LIMIT ?`,
    ...args,
    limit + 1,
  )
  const page = rows.slice(0, limit),
    last = page[page.length - 1]
  const items = page
    .map((r) => dto(store, p, r))
    .filter(
      (r) =>
        (!r.restricted || r.canManage) &&
        (!filters.q || r.title.toLowerCase().includes(filters.q.toLowerCase())),
    )
    .filter((r) => filters.continue !== 'true' || r.available)
  return {
    configured: !!store.options.recordingsRoot,
    items,
    more: rows.length > limit,
    nextCursor:
      rows.length > limit && last
        ? Buffer.from(JSON.stringify({ at: last.starts_at, id: last.id, scope })).toString(
            'base64url',
          )
        : null,
    usedBytes: null,
    maximumBytes: store.options.recordingsBytes ?? 20 * 1024 ** 3,
  }
}
export function recordingDetails(store: Store, p: Profile, recording: string) {
  if (p.accountId === 'demo-household') fail(404, 'Recording unavailable.')
  const r = row(store, recording)
  r.age_rating = recordingClassification(store, r)
  if (!allowed(p, r) && !canManage(store, p, r)) fail(404, 'Recording unavailable.')
  return dto(store, p, r)
}
export function editRecordingMetadata(
  store: Store,
  p: Profile,
  recording: string,
  input: { title: string; description: string; revision?: string },
) {
  return store.transaction(() => {
    const r = row(store, recording)
    r.age_rating = recordingClassification(store, r)
    if (!canManage(store, p, r))
      fail(403, 'Only the recording owner or a manager can edit this recording.')
    if (!allowed(p, r)) fail(403, 'This recording is unavailable under your content limits.')
    if (
      input.revision !== undefined &&
      input.revision !== digest(JSON.stringify([r.id, r.title, r.description]))
    )
      fail(409, 'Recording details changed. Refresh and review the latest details before saving.')
    const title = input.title.trim(),
      description = input.description.trim()
    if (!title || title.length > 200 || description.length > 4000)
      fail(400, 'Use a title up to 200 characters and description up to 4000 characters.')
    if (title !== r.title || description !== r.description) {
      store.run(
        'UPDATE dvr_recordings SET title=?,description=?,updated_at=? WHERE id=?',
        title,
        description,
        Date.now(),
        recording,
      )
      event(
        store,
        recording,
        'metadata-updated',
        'The recording title or description was edited. Capture, content limits and viewing history are unchanged.',
      )
    }
    return dto(store, p, row(store, recording))
  })
}
export async function scheduleRecording(
  store: Store,
  p: Profile,
  channelId: string,
  input: {
    programmeId?: string
    durationSeconds?: number
    paddingBeforeSeconds?: number
    paddingAfterSeconds?: number
    priority?: number
    /**
     * Recurring-rule airing policy. guide-new-only rechecks the broadcast's
     * guide evidence after the refresh and stores a snapshot that capture
     * start rechecks; all-airings (and manual schedules) keep no snapshot.
     */
    airingPolicy?: { policy: DvrRuleAiringPolicy; ruleId: string }
    /** Reviewed-airing contract from programme search (docs/programme-search.md). */
    reviewed?: ReviewedAiringCheck
  },
  device?: string,
) {
  if (!store.options.recordingsRoot)
    fail(409, 'An administrator must configure recording storage first.')
  p = owner(store, p.id)
  const channel = await recordingChannel(store, p, channelId)
  p = owner(store, p.id)
  if (device) {
    const current = active(store, device)
    if (current.id !== p.id) fail(409, 'The active profile changed.')
    p = owner(store, current.id)
  }
  if (channel.sample) fail(409, 'Demo trailers cannot be recorded.')
  // A retried confirmation returns its recording's current state; never a second insert.
  const replayed = input.reviewed?.replay(p)
  if (replayed) return dto(store, p, row(store, replayed))
  const programmeRow =
    input.programmeId && guideState(store, channel).status === 'matched'
      ? store.one(
          'SELECT p.*,r.ratings FROM tv_programmes p LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id WHERE p.id=? AND p.channel_id=?',
          input.programmeId,
          channelId,
        )
      : null
  const programme = programmeRow
    ? classifyProgramme(store, p, channel, {
        id: programmeRow.id,
        title: programmeRow.title,
        description: programmeRow.description,
        start: programmeRow.starts_at,
        end: programmeRow.ends_at,
        category: programmeRow.category,
        ratings: JSON.parse(programmeRow.ratings ?? '[]'),
        ageRating: null,
        restricted: false,
      })
    : null
  if (input.programmeId && !programme)
    fail(409, 'Refresh the current guide before scheduling this programme.')
  if (programme?.restricted) fail(403, 'This programme is unavailable for this profile.')
  const before = input.paddingBeforeSeconds ?? 0,
    after = input.paddingAfterSeconds ?? 0
  const priority = input.priority ?? DEFAULT_RECORDING_PRIORITY
  if (!Number.isInteger(priority) || priority < 0 || priority > 100)
    fail(400, 'Choose a recording priority from 0 to 100.')
  if (
    !Number.isInteger(before) ||
    before < 0 ||
    before > 1800 ||
    !Number.isInteger(after) ||
    after < 0 ||
    after > 3600
  )
    fail(400, 'Padding must be up to 30 minutes before and 60 minutes after a programme.')
  if (!programme && (before || after))
    fail(400, 'Padding applies to guide programmes; choose a duration for a manual recording.')
  if (
    input.durationSeconds !== undefined &&
    (!Number.isInteger(input.durationSeconds) ||
      input.durationSeconds < 10 ||
      input.durationSeconds > 28800)
  )
    fail(400, 'Choose a recording duration from ten seconds to eight hours.')
  if (
    programme &&
    (Date.parse(programme.start) > Date.now() + 7 * 86400000 ||
      (programme.end && Date.parse(programme.end) <= Date.now()))
  )
    fail(400, 'Choose a programme that has not ended and starts within seven days.')
  const starts = programme
      ? Math.max(Date.now(), Date.parse(programme.start) - before * 1000)
      : Date.now(),
    ends = programme?.end
      ? Date.parse(programme.end) + after * 1000
      : starts + (input.durationSeconds ?? 1800) * 1000
  if (
    (programme && !programme.end) ||
    !Number.isFinite(starts) ||
    !Number.isFinite(ends) ||
    ends <= starts ||
    ends - starts > 8 * 3600000 ||
    starts > Date.now() + 7 * 86400000
  )
    fail(400, 'Choose a known programme end within eight hours and seven days.')
  const age = programme?.ageRating ?? classificationAge(store, channel)
  if (p.ageLimit != null && (age == null || age > p.ageLimit))
    fail(403, 'This programme is unavailable for this profile.')
  const newOnly = input.airingPolicy?.policy === 'guide-new-only'
  if (newOnly && !programme) fail(400, 'Only guide programmes can use a new-broadcast policy.')
  return store.transaction(() => {
    // BEGIN IMMEDIATE may wait for another connection. Resolve authority only
    // after acquiring it, so a permission/profile change committed while we
    // waited cannot authorize this insert with the earlier snapshot.
    p = owner(store, p.id)
    if (device) {
      const current = active(store, device)
      if (current.id !== p.id) fail(409, 'The active profile changed.')
      p = owner(store, current.id)
    }
    if (p.ageLimit != null && (age == null || age > p.ageLimit))
      fail(403, 'This programme is unavailable for this profile.')
    // Evaluated after the refresh, in the same transaction as the insert.
    // The exact reviewed airing, rechecked after the refresh, before any insert.
    input.reviewed?.verify(p, channel)
    const evidence = newOnly ? newOnlyCheck(store, channel, programme!.id) : null
    if (evidence && !evidence.eligible) fail(409, evidence.reason)
    if (
      store.one(
        "SELECT COUNT(*) n FROM dvr_recordings WHERE profile_id=? AND state IN ('scheduled','recording')",
        p.id,
      )!.n >= 10
    )
      fail(409, 'This profile already has ten scheduled or active recordings.')
    if (
      programme &&
      store.one(
        "SELECT id FROM dvr_recordings WHERE profile_id=? AND programme_id=? AND state IN ('scheduled','recording','complete')",
        p.id,
        programme.id,
      )
    )
      fail(409, 'You already scheduled this programme.')
    const recording = id(),
      now = Date.now()
    store.run(
      'INSERT INTO dvr_recordings (id,profile_id,channel_id,programme_id,title,description,starts_at,ends_at,age_rating,source_key,created_at,updated_at,padding_before,padding_after,priority) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      recording,
      p.id,
      channelId,
      programme?.id ?? null,
      programme?.title ?? channel.name,
      programme?.description ?? 'Manual live TV recording',
      starts,
      ends,
      age,
      recordingConfigurationKey(store, channelId),
      now,
      now,
      before,
      after,
      priority,
    )
    if (evidence?.eligible)
      saveGuidePolicySnapshot(store, recording, {
        policy: 'guide-new-only',
        ruleId: input.airingPolicy!.ruleId,
        programmeId: programme!.id,
        namespace: evidence.namespace,
      })
    input.reviewed?.remember(p, recording)
    event(store, recording, 'scheduled', 'Recording scheduled. Captured media is kept.')
    return dto(store, p, row(store, recording))
  })
}
export function changeRecording(
  store: Store,
  p: Profile,
  recording: string,
  action: 'stop' | 'retry',
) {
  const r = row(store, recording)
  if (!canManage(store, p, r))
    fail(
      403,
      'Only the owner, household manager or server administrator can manage this recording.',
    )
  if (action === 'retry') {
    requireNodeTVTuners(store)
    store.transaction(() => {
      const current = row(store, recording)
      owner(store, current.profile_id)
      if (current.ends_at <= Date.now())
        fail(409, 'This programme has ended. Its captured media and history are retained.')
      if (!terminal.includes(current.state))
        fail(409, 'This recording is already scheduled or running.')
      // Hidden/purged media is never revived by a retry (docs/recording-lifecycle.md).
      if (recordingMediaState(store.db, recording) !== 'available')
        fail(409, 'This recording’s media is unavailable now. Its history is retained.')
      if (
        current.programme_id &&
        store.one(
          "SELECT id FROM dvr_recordings WHERE profile_id=? AND channel_id=? AND programme_id=? AND id<>? AND state IN ('scheduled','recording','complete') LIMIT 1",
          current.profile_id,
          current.channel_id,
          current.programme_id,
          recording,
        )
      )
        fail(
          409,
          'Another recording already covers this programme. Existing media and history are kept.',
        )
      // Native-episode rule schedules: never retried into a duplicate of the
      // episode's automatic replacement (docs/dvr-episode-identity.md).
      const episodeConflict = episodeRetryConflict(store, current)
      if (episodeConflict) fail(409, episodeConflict)
      store.run(
        "UPDATE dvr_recordings SET state='scheduled',retry_at=0,lease_owner=NULL,lease_until=0,message='Retry requested.',updated_at=? WHERE id=?",
        Date.now(),
        recording,
      )
    })
  } else if (!['scheduled', 'recording'].includes(r.state))
    fail(409, 'This recording is no longer running.')
  if (action === 'stop')
    store.run(
      "UPDATE dvr_recordings SET state='cancelled',message='Stopped by a viewer. Captured media is retained.',updated_at=? WHERE id=?",
      Date.now(),
      recording,
    )
  event(
    store,
    recording,
    action,
    action === 'stop'
      ? 'Recording stopped; existing media is preserved.'
      : 'Viewer requested a retry for the remaining programme time.',
  )
  workers.get(store)?.interrupt(recording)
  startDvr(store).wake()
  return dto(store, p, row(store, recording))
}
function segmentAge(store: Store, p: Profile, channelId: string, part: HlsPart) {
  const c = store.one('SELECT * FROM tv_channels WHERE id=?', channelId)!,
    floor = classificationAge(store, c),
    state = guideState(store, c)
  if (state.status === 'disabled') return floor
  if (state.status !== 'matched' || part.at == null) return null
  const end = part.at + part.duration * 1000
  const entries = store.all(
    'SELECT p.*,r.ratings FROM tv_programmes p LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id WHERE p.channel_id=? AND p.starts_at<? AND (p.ends_at>? OR p.ends_at IS NULL) ORDER BY p.starts_at LIMIT 101',
    channelId,
    new Date(end).toISOString(),
    new Date(part.at).toISOString(),
  )
  if (entries.length > 100) return null
  let covered = part.at,
    age = floor
  for (const e of entries) {
    if (!e.ends_at || Date.parse(e.starts_at) > covered) return null
    const value = classifyProgramme(store, { ...p, ageLimit: null }, c, {
      id: e.id,
      title: e.title,
      description: e.description,
      start: e.starts_at,
      end: e.ends_at,
      category: e.category,
      ratings: JSON.parse(e.ratings ?? '[]'),
      ageRating: null,
      restricted: false,
    })
    if (value.ageRating == null) return null
    age = Math.max(age ?? 0, value.ageRating)
    covered = Math.max(covered, Date.parse(e.ends_at))
  }
  return covered >= end ? age : null
}
const masterAttrs = new Set([
  'TYPE',
  'GROUP-ID',
  'NAME',
  'LANGUAGE',
  'CHANNELS',
  'CHARACTERISTICS',
  'DEFAULT',
  'AUTOSELECT',
  'FORCED',
  'BANDWIDTH',
  'AVERAGE-BANDWIDTH',
  'CODECS',
  'RESOLUTION',
  'FRAME-RATE',
  'AUDIO',
  'SUBTITLES',
  'CLOSED-CAPTIONS',
  'VIDEO-RANGE',
])
const quotedMasterAttrs = new Set([
  'GROUP-ID',
  'NAME',
  'LANGUAGE',
  'CHANNELS',
  'CHARACTERISTICS',
  'CODECS',
  'AUDIO',
  'SUBTITLES',
  'CLOSED-CAPTIONS',
])
const formatAttrs = (a: Record<string, string>) =>
  Object.entries(a)
    .map(([key, value]) => {
      const quoted = quotedMasterAttrs.has(key) && !(key === 'CLOSED-CAPTIONS' && value === 'NONE')
      const literal = /^\d+(?:\.\d+)?$|^\d+x\d+$|^(?:YES|NO|NONE|AUDIO|SUBTITLES|VIDEO)$/.test(
        value,
      )
      return `${key}=${quoted || !literal ? JSON.stringify(value) : value}`
    })
    .join(',')
export class DvrWorker {
  private store: Store
  private timer: ReturnType<typeof setInterval> | null = null
  private running = new Map<string, { controller: AbortController; promise: Promise<void> }>()
  private pending = false
  private stopped = false
  constructor(store: Store) {
    this.store = store
    store.disposers.add(() => this.stop())
  }
  start() {
    if (this.timer || this.stopped) return
    this.timer = setInterval(() => this.wake(), 1000)
    this.timer.unref()
    this.wake()
  }
  wake() {
    if (this.pending || this.stopped || this.store.closed) return
    this.pending = true
    void this.tick()
      .catch(() => {})
      .finally(() => (this.pending = false))
  }
  interrupt(recording: string) {
    this.running.get(recording)?.controller.abort()
  }
  stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    for (const r of this.running.values()) r.controller.abort()
  }
  async settled() {
    await Promise.allSettled([...this.running.values()].map((r) => r.promise))
  }
  async tick() {
    const store = this.store
    if (store.closed || this.stopped || !store.options.recordingsRoot || !nodeOwnsTVTuners(store))
      return
    // A tuner policy whose confirming administrator lost authority is paused
    // promptly (docs/dvr-tuner-policy.md); restored rights never resume it.
    checkTunerPolicyAuthority(store)
    const now = Date.now()
    for (const r of store.all(
      "SELECT * FROM dvr_recordings WHERE state IN ('scheduled','recording') AND ends_at+8000<? AND (state<>'recording' OR lease_until<?)",
      now,
      now,
    )) {
      const available = store.one(
        'SELECT id FROM dvr_fragments WHERE track_id IN (SELECT id FROM dvr_tracks WHERE recording_id=?) LIMIT 1',
        r.id,
      )
      store.run(
        "UPDATE dvr_recordings SET state=?,message='The recording window ended before capture could finish.',lease_owner=NULL,lease_until=0,updated_at=? WHERE id=?",
        available ? 'partial' : 'failed',
        now,
        r.id,
      )
      event(store, r.id, 'missed', 'The recording window ended. Existing media is retained.')
    }
    if (this.running.size >= 16) return
    const r = store.one(
      "SELECT * FROM dvr_recordings WHERE starts_at<=? AND ends_at>? AND retry_at<=? AND (state='scheduled' OR (state='recording' AND lease_until<?)) ORDER BY priority DESC,starts_at,created_at,id LIMIT 1",
      now,
      now,
      now,
      now,
    )
    if (!r) return
    if (this.running.has(r.id)) return
    let media: MediaClaim
    try {
      media = acquireMediaClaim(store, 'capture', [recordingMediaScope(r.id)])
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 409) throw error
      store.run(
        "UPDATE dvr_recordings SET retry_at=?,message='Media maintenance is using this recording. Capture will retry.' WHERE id=? AND (state='scheduled' OR (state='recording' AND lease_until<?))",
        Date.now() + 5000,
        r.id,
        Date.now(),
      )
      return
    }
    let handedOff = false
    try {
      const token = id(),
        changed = store.run(
          "UPDATE dvr_recordings SET state='recording',message='',lease_owner=?,lease_until=?,updated_at=? WHERE id=? AND (state='scheduled' OR (state='recording' AND lease_until<?))",
          token,
          now + 30000,
          now,
          r.id,
          now,
        )
      if (!changed.changes) return
      event(
        store,
        r.id,
        'started',
        r.state === 'recording'
          ? 'Recovered an expired recording lease; a discontinuity may remain.'
          : 'Capture started.',
      )
      const controller = new AbortController(),
        promise = this.capture(r.id, token, controller, media).finally(() => {
          if (this.running.get(r.id)?.controller === controller) this.running.delete(r.id)
        })
      this.running.set(r.id, { controller, promise })
      handedOff = true
      const next = setTimeout(() => this.wake(), 0)
      next.unref()
      promise.catch(() => {})
    } finally {
      if (!handedOff) media.release()
    }
  }
  private async capture(
    recording: string,
    token: string,
    controller: AbortController,
    media: MediaClaim,
  ) {
    const store = this.store,
      run = id()
    let source: Awaited<ReturnType<typeof openRecordingSource>> | null = null,
      heartbeat: ReturnType<typeof setInterval> | null = null
    const lostMedia = () => controller.abort()
    media.signal.addEventListener('abort', lostMedia, { once: true })
    const check = () => {
      if (store.closed || this.stopped || controller.signal.aborted) fail(499, 'Recording stopped.')
      media.check()
      const current = row(store, recording)
      if (
        current.state !== 'recording' ||
        current.lease_owner !== token ||
        current.lease_until < Date.now()
      )
        fail(409, 'The recording lease changed.')
      return owner(store, current.profile_id)
    }
    const checkGuidePolicy = () => {
      const actor = check()
      const refusal = captureGuidePolicyProblem(store, row(store, recording))
      noteGuidePolicyCheck(store, recording, refusal)
      if (refusal) fail(403, guidePolicyRefusal(refusal))
      // Native-episode rule schedules recheck their immutable identity snapshot
      // at the same admission points; a read-only no-op for other recordings.
      const identity = captureEpisodeIdentityProblem(store, row(store, recording), actor)
      noteEpisodeIdentityCheck(store, recording, identity)
      if (identity) fail(403, episodeIdentityRefusal(identity))
    }
    try {
      const r = row(store, recording)
      const actor = check()
      // New-only rule schedules recheck their target broadcast at every capture
      // (re)start, before a tuner is used. Guide labels cannot prove what the
      // media contains, so later mid-capture guide changes are not rechecked.
      checkGuidePolicy()
      heartbeat = setInterval(() => {
        try {
          check()
          const result = store.run(
            "UPDATE dvr_recordings SET lease_until=? WHERE id=? AND lease_owner=? AND state='recording'",
            Date.now() + 30000,
            recording,
            token,
          )
          if (!result.changes) controller.abort()
          source?.touch()
        } catch {
          controller.abort()
        }
      }, 5000)
      heartbeat.unref()
      source = await openRecordingSource(
        store,
        r.channel_id,
        actor.id,
        recording,
        r.source_key,
        check,
        controller.signal,
        checkGuidePolicy,
        // This worker's DB lease of a due capture: the only authority that may
        // ask a recording-first tuner policy to stop live-only channels.
        {
          endsAt: r.ends_at,
          verify: () => {
            check()
            const current = row(store, recording)
            if (current.starts_at > Date.now() || current.ends_at <= Date.now())
              fail(409, 'The recording window changed.')
          },
        },
      )
      const storage = recordingStorage(store),
        rootText = (await source.read(source.root)).toString(),
        parsed = hlsTracks(rootText)
      const tracks = parsed.length
        ? parsed
        : [{ uri: source.root, line: 0, attrs: { BANDWIDTH: '10000000' }, kind: 'video' as const }]
      const definitions = tracks.map((t, index) => ({
        id: `${recording}-${index}`,
        index,
        kind: t.kind,
        attrs: Object.fromEntries(Object.entries(t.attrs).filter(([k]) => masterAttrs.has(k))),
      }))
      let master = '#EXTM3U\n#EXT-X-VERSION:7\n'
      for (const t of definitions) {
        const uri = `track/${t.id}`
        master +=
          t.kind === 'video'
            ? `#EXT-X-STREAM-INF:${formatAttrs(t.attrs)}\n${uri}\n`
            : `#EXT-X-MEDIA:${formatAttrs(t.attrs)},URI="${uri}"\n`
      }
      store.transaction(() => {
        check()
        const prior = row(store, recording).master
        if (prior && prior !== master)
          fail(409, 'The source track layout changed. The previous recording is preserved.')
        store.run(
          'UPDATE dvr_recordings SET master=? WHERE id=? AND lease_owner=?',
          master,
          recording,
          token,
        )
        for (const t of definitions)
          store.run(
            'INSERT OR IGNORE INTO dvr_tracks VALUES (?,?,?,?,?)',
            t.id,
            recording,
            t.index,
            t.kind,
            JSON.stringify(t.attrs),
          )
      })
      let lastNew = Date.now(),
        finished = false
      while (Date.now() < r.ends_at + 8000 && !finished) {
        check()
        source.touch()
        let newParts = 0,
          ended = 0
        for (let i = 0; i < tracks.length; i++) {
          const uri = source.resolve(tracks[i].uri, source.root),
            text = (await source.read(uri)).toString(),
            media = hlsParts(text)
          if (media.ended) ended++
          for (const part of media.parts) {
            if (
              part.at != null &&
              (part.at < r.starts_at || part.at + part.duration * 1000 > r.ends_at)
            )
              continue
            if (part.at == null && Date.now() > r.ends_at) continue
            const key = digest(JSON.stringify([part.sequence, part.uri, part.range]))
            if (
              store.one(
                'SELECT id FROM dvr_fragments WHERE track_id=? AND run_id=? AND source_key=?',
                definitions[i].id,
                run,
                key,
              )
            )
              continue
            if (
              part.at != null &&
              store.one(
                'SELECT id FROM dvr_fragments WHERE track_id=? AND starts_at=?',
                definitions[i].id,
                part.at,
              )
            )
              continue
            const p = check(),
              age = segmentAge(store, p, r.channel_id, part)
            if (p.ageLimit != null && (age == null || age > p.ageLimit))
              fail(403, 'The recording fragment is unavailable under the current content limits.')
            if (part.map && part.key)
              fail(502, 'Encrypted initialization fragments are not supported by recording yet.')
            const held: HeldRecordingAsset[] = []
            try {
              const put = async (bytes: Buffer) => {
                const ticket = await storage.putHeld(bytes, 'capture')
                held.push(ticket)
                return ticket.hash
              }
              const asset = await put(await source.read(source.resolve(part.uri, uri), part.range))
              const init = part.map
                ? await put(await source.read(source.resolve(part.map.uri, uri), part.map.range))
                : null
              let keyAsset: string | null = null
              if (part.key) {
                const bytes = await source.read(source.resolve(part.key.uri, uri))
                if (bytes.length !== 16) fail(502, 'A recording key is not a valid AES-128 key.')
                keyAsset = await put(bytes)
              }
              store.transaction(() => {
                const actor = check()
                for (const ticket of held) ticket.check()
                source!.touch()
                const committedAge = segmentAge(store, actor, r.channel_id, part)
                if (
                  actor.ageLimit != null &&
                  (committedAge == null || committedAge > actor.ageLimit)
                )
                  fail(
                    403,
                    'The recording fragment is unavailable under the current content limits.',
                  )
                const prior = row(store, recording)
                store.run(
                  'UPDATE dvr_recordings SET age_rating=?,updated_at=? WHERE id=?',
                  prior.age_rating == null || committedAge == null
                    ? null
                    : Math.max(prior.age_rating, committedAge),
                  Date.now(),
                  recording,
                )
                store.run(
                  'INSERT INTO dvr_fragments VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
                  id(),
                  definitions[i].id,
                  run,
                  key,
                  asset,
                  part.duration,
                  part.at,
                  part.discontinuity ? 1 : 0,
                  init,
                  keyAsset,
                  part.key?.iv ?? null,
                  Date.now(),
                )
              })
              newParts++
            } finally {
              for (const ticket of held) ticket.release()
            }
          }
        }
        if (newParts) lastNew = Date.now()
        if (ended === tracks.length) finished = true
        if (Date.now() - lastNew > 30000 && Date.now() < r.ends_at)
          fail(502, 'The source stopped providing new recording fragments.')
        if (!finished)
          await new Promise<void>((resolveWait) => {
            const timer = setTimeout(() => {
              controller.signal.removeEventListener('abort', abort)
              resolveWait()
            }, 500)
            const abort = () => {
              clearTimeout(timer)
              resolveWait()
            }
            controller.signal.addEventListener('abort', abort, { once: true })
          })
      }
      check()
      const n = store.one(
        'SELECT COUNT(*) n FROM dvr_fragments WHERE track_id IN (SELECT id FROM dvr_tracks WHERE recording_id=?)',
        recording,
      )!.n
      const state = n ? (Date.now() < r.ends_at - 2000 ? 'partial' : 'complete') : 'failed',
        message = n
          ? state === 'complete'
            ? 'Recording finished.'
            : 'The source ended early. Captured media is retained.'
          : 'No usable media was captured.'
      store.run(
        'UPDATE dvr_recordings SET state=?,message=?,lease_owner=NULL,lease_until=0,updated_at=? WHERE id=? AND lease_owner=?',
        state,
        message,
        Date.now(),
        recording,
        token,
      )
      event(store, recording, state, message)
    } catch (e) {
      if (!store.closed) {
        const current = row(store, recording)
        if (current.lease_owner === token && current.state === 'recording') {
          const n = store.one(
            'SELECT id FROM dvr_fragments WHERE track_id IN (SELECT id FROM dvr_tracks WHERE recording_id=?) LIMIT 1',
            recording,
          )
          const error =
            e instanceof HttpError
              ? e
              : new HttpError(502, 'Recording could not continue. Existing media is preserved.')
          const retry =
            error.status === 409 &&
            /tuners|stopping/.test(error.message) &&
            current.ends_at > Date.now()
          const state = retry
            ? 'scheduled'
            : n
              ? 'partial'
              : error.status === 403
                ? 'blocked'
                : controller.signal.aborted
                  ? 'scheduled'
                  : 'failed'
          store.run(
            'UPDATE dvr_recordings SET state=?,retry_at=?,message=?,lease_owner=NULL,lease_until=0,updated_at=? WHERE id=? AND lease_owner=?',
            state,
            retry ? Date.now() + 5000 : 0,
            error.message,
            Date.now(),
            recording,
            token,
          )
          event(store, recording, state, error.message)
        }
      }
    } finally {
      if (heartbeat) clearInterval(heartbeat)
      try {
        source?.close()
      } finally {
        media.signal.removeEventListener('abort', lostMedia)
        media.release()
      }
    }
  }
}
const workers = new WeakMap<Store, DvrWorker>(),
  liveWorkers = new Set<DvrWorker>()
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    for (const w of liveWorkers) w.stop()
    liveWorkers.clear()
  })
export function startDvr(store: Store) {
  let w = workers.get(store)
  if (!w) {
    w = new DvrWorker(store)
    workers.set(store, w)
    liveWorkers.add(w)
    store.disposers.add(() => liveWorkers.delete(w!))
    if (nodeOwnsTVTuners(store)) w.start()
  }
  return w
}
export async function settleDvr(store: Store) {
  await workers.get(store)?.settled()
}

export function saveRecordingProgress(
  store: Store,
  p: Profile,
  recording: string,
  input: { position: number; completed?: boolean },
) {
  if (p.accountId === 'demo-household') fail(404, 'Recording unavailable.')
  const r = row(store, recording)
  r.age_rating = recordingClassification(store, r)
  if (!allowed(p, r)) fail(404, 'Recording unavailable.')
  const d = dto(store, p, r)
  if (!d.duration) fail(409, 'This recording has no captured media yet.')
  const position = Math.min(d.duration, Math.max(0, input.position)),
    completed = input.completed ?? (terminal.includes(r.state) && position >= d.duration * 0.95)
  store.run(
    'INSERT INTO dvr_progress VALUES (?,?,?,?,?,?) ON CONFLICT(recording_id,profile_id) DO UPDATE SET position=excluded.position,duration=excluded.duration,completed=excluded.completed,updated_at=excluded.updated_at',
    recording,
    p.id,
    position,
    d.duration,
    completed ? 1 : 0,
    Date.now(),
  )
  return recordingDetails(store, p, recording)
}
export async function recordingResource(
  store: Store,
  p: Profile,
  recording: string,
  kind: string,
  key: string | null,
  request: Request,
  device: string,
) {
  if (p.accountId === 'demo-household') fail(404, 'Recording unavailable.')
  const check = () => {
    const current = active(store, device)
    if (current.id !== p.id) fail(409, 'The active profile changed.')
    const r = row(store, recording)
    r.age_rating = recordingClassification(store, r)
    if (!allowed(current, r)) fail(404, 'Recording unavailable.')
    if (recordingMediaState(store.db, recording) !== 'available')
      fail(404, 'Recording unavailable.')
    return r
  }
  const url = new URL(request.url)
  if (url.searchParams.getAll('viewer').length > 1) fail(400, 'Invalid recording viewer.')
  const viewer = url.searchParams.get('viewer')
  const cap = requestedQualityCap(url)
  const r = check(),
    base = `/api/recordings/${recording}`,
    profile = `?${new URLSearchParams({ profile: p.id, ...(viewer === null ? {} : { viewer }) })}`,
    trackQuery = withQualityCap(profile, cap)
  const read = borrowRecordingViewer(
    store,
    p,
    device,
    recording,
    viewer,
    check,
    request.method === 'HEAD',
  )
  try {
    let body: Buffer | string,
      type = 'application/vnd.apple.mpegurl'
    if (kind === 'master.m3u8') {
      if (!r.master) fail(409, 'This recording has no captured media yet.')
      // Captured masters keep the source's declared RESOLUTION. A cap removes
      // larger variants; it never relabels a variant or synthesises a new one.
      const master =
        cap == null
          ? r.master
          : capPlaylist(r.master, cap, { top: true, subject: 'recording' }).text
      body = master
        .split('\n')
        .map((line: string) =>
          line.startsWith('track/')
            ? base + '/' + line + trackQuery
            : line.replace(/URI="(track\/[^"]+)"/g, `URI="${base}/$1${trackQuery}"`),
        )
        .join('\n')
    } else if (kind === 'track' && key) {
      if (
        cap != null &&
        (!r.master ||
          !capPlaylist(r.master, cap, { top: true, subject: 'recording' }).allowed.has(
            `track/${key}`,
          ))
      )
        fail(403, 'This recording version is above the selected quality cap. Reopen the recording.')
      const track =
        store.one('SELECT * FROM dvr_tracks WHERE id=? AND recording_id=?', key, recording) ??
        fail(404, 'Recording track unavailable.')
      const parts = store.all(
        'SELECT * FROM dvr_fragments WHERE track_id=? ORDER BY created_at,rowid',
        track.id,
      )
      if (!parts.length) fail(409, 'This recording track is not ready yet.')
      body = `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:${Math.ceil(Math.max(...parts.map((f) => f.duration)))}\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n`
      let previousRun: string | null = null
      for (const part of parts) {
        if (part.discontinuity || (previousRun && previousRun !== part.run_id))
          body += '#EXT-X-DISCONTINUITY\n'
        if (part.init_asset)
          body += `#EXT-X-KEY:METHOD=NONE\n#EXT-X-MAP:URI="${base}/asset/${part.init_asset}${profile}"\n`
        body += part.key_asset
          ? `#EXT-X-KEY:METHOD=AES-128,URI="${base}/asset/${part.key_asset}${profile}",IV=${part.iv}\n`
          : '#EXT-X-KEY:METHOD=NONE\n'
        if (part.starts_at != null)
          body += `#EXT-X-PROGRAM-DATE-TIME:${new Date(part.starts_at).toISOString()}\n`
        body += `#EXTINF:${part.duration.toFixed(6)},\n${base}/asset/${part.asset}${profile}\n`
        previousRun = part.run_id
      }
      if (terminal.includes(r.state)) body += '#EXT-X-ENDLIST\n'
    } else if (kind === 'asset' && key) {
      if (
        !/^[a-f0-9]{64}$/.test(key) ||
        !store.one(
          'SELECT f.id FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=? AND (f.asset=? OR f.init_asset=? OR f.key_asset=?) LIMIT 1',
          recording,
          key,
          key,
          key,
        )
      )
        fail(404, 'Recording asset unavailable.')
      body = await recordingStorage(store).get(key)
      check()
      type =
        body.length === 16
          ? 'application/octet-stream'
          : body.subarray(0, 6).toString() === 'WEBVTT'
            ? 'text/vtt'
            : body[0] === 0x47
              ? 'video/mp2t'
              : body
                    .subarray(4, 8)
                    .toString()
                    .match(/ftyp|styp|moof|moov/)
                ? 'video/mp4'
                : 'video/mp2t'
    } else return fail(404, 'Unknown recording resource.')
    check()
    read.check()
    if (request.method === 'HEAD') read.done()
    return new Response(
      request.method === 'HEAD' ? null : recordingViewerBody(read, body, request),
      {
        headers: {
          'Content-Type': type,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      },
    )
  } catch (error) {
    read.done()
    throw error
  }
}
// Shared with dvr-edits.ts (trimmed copies) so derived recordings use the same
// ownership/permission rules and the same quoted master attribute formatting.
export {
  owner as recordingOwnerProfile,
  canManage as canManageRecording,
  allowed as recordingAllowed,
  formatAttrs as formatArchiveAttrs,
  masterAttrs as archiveMasterAttrs,
}
