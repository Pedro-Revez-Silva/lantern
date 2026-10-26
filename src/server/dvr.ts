import type { Profile, Recording, Recordings, TvProgramme } from '../lib/types.ts'
import { Store, id, digest, fail, HttpError, type Row } from './store.ts'
import { profileDto, active } from './domain.ts'
import { recordingChannel, recordingConfigurationKey, openRecordingSource } from './tv.ts'
import { channelProgrammes, guideState, classificationAge, classifyProgramme } from './tv-guide.ts'
import { recordingStorage } from './dvr-storage.ts'
import { hlsTracks, hlsParts, type HlsPart } from './dvr-hls.ts'
import { recordingClassification } from './tv-guide.ts'

const terminal = ['complete', 'partial', 'failed', 'cancelled', 'blocked']
function owner(store: Store, profileId: string) {
  const r = store.one(
    'SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.disabled account_disabled FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?',
    profileId,
  )
  if (!r || r.disabled || r.account_disabled || r.account_id === 'demo-household')
    fail(403, 'The recording owner is unavailable.')
  const p = profileDto(r!)
  if (!p.canRequest) fail(403, 'Requests and recording are disabled for this profile.')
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
    title: permitted ? r.title : 'Restricted recording',
    description: permitted ? r.description : '',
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
    state: r.state,
    message: r.message,
    ageRating: permitted ? r.age_rating : null,
    duration,
    position: progress?.position ?? 0,
    completed: !!progress?.completed,
    available:
      permitted &&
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
    return { configured: false, items: [], more: false, usedBytes: null, maximumBytes: null }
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
  const items = store
    .all(
      `SELECT r.* FROM dvr_recordings r JOIN profiles owner ON owner.id=r.profile_id LEFT JOIN dvr_progress progress ON progress.recording_id=r.id AND progress.profile_id=? WHERE ${where} ORDER BY r.starts_at DESC,r.id DESC LIMIT 101`,
      ...args,
    )
    .map((r) => dto(store, p, r))
    .filter(
      (r) =>
        (!r.restricted || r.canManage) &&
        (!filters.q || r.title.toLowerCase().includes(filters.q.toLowerCase())),
    )
    .filter((r) => filters.continue !== 'true' || r.available)
  return {
    configured: !!store.options.recordingsRoot,
    items: items.slice(0, 100),
    more: items.length > 100,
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
export async function scheduleRecording(
  store: Store,
  p: Profile,
  channelId: string,
  input: { programmeId?: string; durationSeconds?: number },
  device?: string,
) {
  if (!store.options.recordingsRoot)
    fail(409, 'An administrator must configure recording storage first.')
  p = owner(store, p.id)
  const channel = await recordingChannel(store, p, channelId)
  if (device) {
    const current = active(store, device)
    if (current.id !== p.id) fail(409, 'The active profile changed.')
    p = owner(store, current.id)
  }
  if (channel.sample) fail(409, 'Demo trailers cannot be recorded.')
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
  const starts = programme ? Math.max(Date.now(), Date.parse(programme.start)) : Date.now(),
    ends = programme?.end
      ? Date.parse(programme.end)
      : starts + (input.durationSeconds ?? 1800) * 1000
  if (
    (programme && !programme.end) ||
    ends <= starts ||
    ends - starts > 8 * 3600000 ||
    starts > Date.now() + 7 * 86400000
  )
    fail(400, 'Choose a known programme end within eight hours and seven days.')
  const age = programme?.ageRating ?? classificationAge(store, channel)
  if (p.ageLimit != null && (age == null || age > p.ageLimit))
    fail(403, 'This programme is unavailable for this profile.')
  return store.transaction(() => {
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
      'INSERT INTO dvr_recordings (id,profile_id,channel_id,programme_id,title,description,starts_at,ends_at,age_rating,source_key,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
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
    )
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
    owner(store, r.profile_id)
    if (r.ends_at <= Date.now())
      fail(409, 'This programme has ended. Its captured media and history are retained.')
    if (!terminal.includes(r.state)) fail(409, 'This recording is already scheduled or running.')
    store.run(
      "UPDATE dvr_recordings SET state='scheduled',retry_at=0,lease_owner=NULL,lease_until=0,message='Retry requested.',updated_at=? WHERE id=?",
      Date.now(),
      recording,
    )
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
const formatAttrs = (a: Record<string, string>) =>
  Object.entries(a)
    .map(
      ([k, v]) =>
        `${k}=${/^\d+(?:\.\d+)?$|^\d+x\d+$|^(?:YES|NO|NONE|AUDIO|SUBTITLES|VIDEO)$/.test(v) ? v : JSON.stringify(v)}`,
    )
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
    if (store.closed || this.stopped || !store.options.recordingsRoot) return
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
      "SELECT * FROM dvr_recordings WHERE starts_at<=? AND ends_at>? AND retry_at<=? AND (state='scheduled' OR (state='recording' AND lease_until<?)) ORDER BY starts_at,id LIMIT 1",
      now,
      now,
      now,
      now,
    )
    if (!r) return
    if (this.running.has(r.id)) return
    const token = id(),
      changed = store.run(
        "UPDATE dvr_recordings SET state='recording',lease_owner=?,lease_until=?,updated_at=? WHERE id=? AND (state='scheduled' OR (state='recording' AND lease_until<?))",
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
      promise = this.capture(r.id, token, controller).finally(() => {
        if (this.running.get(r.id)?.controller === controller) this.running.delete(r.id)
      })
    this.running.set(r.id, { controller, promise })
    const next = setTimeout(() => this.wake(), 0)
    next.unref()
    promise.catch(() => {})
  }
  private async capture(recording: string, token: string, controller: AbortController) {
    const store = this.store,
      run = id()
    let source: Awaited<ReturnType<typeof openRecordingSource>> | null = null,
      heartbeat: ReturnType<typeof setInterval> | null = null
    const check = () => {
      if (store.closed || this.stopped || controller.signal.aborted) fail(499, 'Recording stopped.')
      const current = row(store, recording)
      if (
        current.state !== 'recording' ||
        current.lease_owner !== token ||
        current.lease_until < Date.now()
      )
        fail(409, 'The recording lease changed.')
      return owner(store, current.profile_id)
    }
    try {
      const r = row(store, recording)
      const actor = check()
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
            const asset = await storage.put(
              await source.read(source.resolve(part.uri, uri), part.range),
            )
            const init = part.map
              ? await storage.put(
                  await source.read(source.resolve(part.map.uri, uri), part.map.range),
                )
              : null
            let keyAsset: string | null = null
            if (part.key) {
              const bytes = await source.read(source.resolve(part.key.uri, uri))
              if (bytes.length !== 16) fail(502, 'A recording key is not a valid AES-128 key.')
              keyAsset = await storage.put(bytes)
            }
            store.transaction(() => {
              const actor = check()
              source!.touch()
              const committedAge = segmentAge(store, actor, r.channel_id, part)
              if (actor.ageLimit != null && (committedAge == null || committedAge > actor.ageLimit))
                fail(403, 'The recording fragment is unavailable under the current content limits.')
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
      source?.close()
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
    w.start()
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
    return r
  }
  const r = check(),
    base = `/api/recordings/${recording}`,
    profile = `?profile=${encodeURIComponent(p.id)}`
  let body: Buffer | string,
    type = 'application/vnd.apple.mpegurl'
  if (kind === 'master.m3u8') {
    if (!r.master) fail(409, 'This recording has no captured media yet.')
    body = r.master
      .split('\n')
      .map((line: string) =>
        line.startsWith('track/')
          ? base + '/' + line + profile
          : line.replace(/URI="(track\/[^"]+)"/g, `URI="${base}/$1${profile}"`),
      )
      .join('\n')
  } else if (kind === 'track' && key) {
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
  return new Response(
    request.method === 'HEAD' ? null : typeof body === 'string' ? body : new Uint8Array(body),
    {
      headers: {
        'Content-Type': type,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    },
  )
}
