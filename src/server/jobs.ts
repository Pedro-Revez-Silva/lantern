import { Store, id, digest, fail, HttpError, type Row } from './store.ts'
import { profileDto, titleDto, titleRow } from './domain.ts'
import type { Profile, AutomationSettings, BackgroundJob } from '../lib/types.ts'
import { requireAcquisitionAdmin, approvedScope } from './acquisition.ts'
import { acquisitionPolicy } from './acquisition-policy.ts'
import { automaticAcquisition, type JobOutcome } from './automatic-acquisition.ts'
import { scanLibrary } from './library.ts'
import { scheduledTvRefresh } from './tv.ts'
import { withExecution } from './execution.ts'
import { startDvr } from './dvr.ts'

const defaults: AutomationSettings = {
  acquisition: false,
  library: false,
  iptv: false,
  searchMinutes: 30,
  libraryMinutes: 60,
  iptvMinutes: 360,
}
type Configuration = AutomationSettings & { actorId: string | null; revision: string }
export function automationSettings(store: Store): Configuration {
  const raw = store.one("SELECT value FROM settings WHERE key='automation'")
  return raw
    ? { ...defaults, ...JSON.parse(raw.value) }
    : { ...defaults, actorId: null, revision: '' }
}
function actorFor(store: Store, actorId: string | null) {
  const row = store.one(
    `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?`,
    actorId,
  )
  if (!row) return fail(403, 'The administrator who enabled automation is no longer available.')
  const actor = profileDto(row)
  requireAcquisitionAdmin(store, actor)
  return actor
}
function event(store: Store, jobId: string, kind: string, message: string, at: number) {
  store.run(
    'INSERT INTO background_events VALUES (?,?,?,?,?,?)',
    id(),
    jobId,
    automationSettings(store).actorId,
    kind,
    message.slice(0, 1000),
    at,
  )
}
export function configureAutomation(store: Store, actor: Profile, input: AutomationSettings) {
  requireAcquisitionAdmin(store, actor)
  const config = { ...input, actorId: actor.id, revision: id() }
  store.run(
    "INSERT INTO settings (key,value) VALUES ('automation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    JSON.stringify(config),
  )
  workers.get(store)?.interrupt()
  workers.get(store)?.wake()
  return automationStatus(store, actor)
}
function jobDto(store: Store, row: Row): BackgroundJob {
  return {
    id: row.id,
    kind: row.kind,
    titleId: row.title_id,
    titleName: row.title_id
      ? (store.one('SELECT name FROM titles WHERE id=?', row.title_id)?.name ?? 'Unavailable title')
      : null,
    state: row.state,
    attempts: row.attempts,
    nextAt: row.next_at,
    message: row.message,
    updatedAt: row.updated_at,
    events: store.all(
      'SELECT kind,message,at FROM background_events WHERE job_id=? ORDER BY at DESC,rowid DESC LIMIT 10',
      row.id,
    ) as BackgroundJob['events'],
  }
}
export function automationStatus(store: Store, actor: Profile) {
  requireAcquisitionAdmin(store, actor)
  const { actorId, revision, ...settings } = automationSettings(store)
  return {
    settings,
    jobs: store
      .all('SELECT * FROM background_jobs ORDER BY updated_at DESC,rowid DESC LIMIT 100')
      .filter(
        (j) =>
          !j.title_id ||
          (() => {
            try {
              titleRow(store, actor, j.title_id)
              return true
            } catch {
              return false
            }
          })(),
      )
      .map((j) => jobDto(store, j)),
  }
}
export function retryBackgroundJob(store: Store, actor: Profile, jobId: string) {
  requireAcquisitionAdmin(store, actor)
  const row =
    store.one('SELECT * FROM background_jobs WHERE id=?', jobId) ??
    fail(404, 'Background job unavailable.')
  if (row.title_id) titleRow(store, actor, row.title_id)
  if (row.state === 'running' && row.lease_until > Date.now())
    fail(409, 'This job is still running.')
  store.run(
    "UPDATE background_jobs SET state='queued',next_at=0,data=?,message='Retry requested.',updated_at=? WHERE id=?",
    JSON.stringify({ ...JSON.parse(row.data), failures: 0 }),
    Date.now(),
    jobId,
  )
  event(
    store,
    jobId,
    'retry',
    'Administrator requested a retry. Existing payload association is retained.',
    Date.now(),
  )
  workers.get(store)?.wake()
}
const workers = new WeakMap<Store, BackgroundWorker>()
const liveWorkers = new Set<BackgroundWorker>()
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    for (const worker of liveWorkers) worker.stop()
    liveWorkers.clear()
  })
export function startBackgroundJobs(store: Store) {
  startDvr(store)
  let worker = workers.get(store)
  if (!worker) {
    worker = new BackgroundWorker(store)
    workers.set(store, worker)
    liveWorkers.add(worker)
    store.disposers.add(() => liveWorkers.delete(worker!))
    worker.start()
  }
  return worker
}
export class BackgroundWorker {
  private store: Store
  private pending?: Promise<boolean>
  private interval?: ReturnType<typeof setInterval>
  private timer?: ReturnType<typeof setTimeout>
  private controller?: AbortController
  private stopped = false
  private cursor = ''
  constructor(store: Store) {
    this.store = store
    store.disposers.add(() => this.stop())
  }
  start() {
    if (this.interval || this.stopped) return
    this.interval = setInterval(() => this.wake(), 5000)
    this.interval.unref()
    this.wake()
  }
  wake() {
    if (this.stopped || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.runOnce()
        .then((worked) => {
          if (worked) this.wake()
        })
        .catch((error) =>
          console.error(
            'Lantern background worker failed:',
            error instanceof Error ? error.name : 'Unknown error',
          ),
        )
    }, 0)
    this.timer.unref()
  }
  interrupt() {
    this.controller?.abort()
  }
  stop() {
    this.stopped = true
    this.interrupt()
    clearInterval(this.interval)
    clearTimeout(this.timer)
  }
  runOnce() {
    if (this.pending) return this.pending
    this.pending = this.execute().finally(() => {
      this.pending = undefined
    })
    return this.pending
  }
  private enqueue(
    kind: string,
    target: string,
    titleId: string | null,
    signature: string,
    enabled: boolean,
  ) {
    const store = this.store,
      now = Date.now(),
      old = store.one('SELECT * FROM background_jobs WHERE kind=? AND target=?', kind, target)
    if (!old && !enabled) return
    if (!old) {
      store.run(
        'INSERT INTO background_jobs (id,kind,target,title_id,signature,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(kind,target) DO NOTHING',
        id(),
        kind,
        target,
        titleId,
        signature,
        now,
      )
      return
    }
    if (old.state === 'running' && old.lease_until > now) return
    if (!enabled) {
      if (old.state !== 'cancelled') {
        const result = store.run(
          "UPDATE background_jobs SET state='cancelled',owner=NULL,lease_until=0,message='Automation is disabled or no approved interest remains.',updated_at=? WHERE id=? AND (state<>'running' OR lease_until<=?)",
          now,
          old.id,
          now,
        )
        if (result.changes)
          event(
            store,
            old.id,
            'cancelled',
            'Existing media and downloader payloads were left intact.',
            now,
          )
      }
    } else if (old.signature !== signature || old.state === 'cancelled') {
      store.run(
        "UPDATE background_jobs SET state='queued',signature=?,next_at=0,owner=NULL,lease_until=0,message='Request or configuration changed.',updated_at=? WHERE id=? AND (state<>'running' OR lease_until<=?)",
        signature,
        now,
        old.id,
        now,
      )
    }
  }
  private synchronize(config: Configuration) {
    const store = this.store
    let actor: Profile | undefined
    try {
      actor = actorFor(store, config.actorId)
    } catch {}
    const rows = store.all(
      `SELECT id FROM titles WHERE id>? AND (EXISTS (SELECT 1 FROM interests i WHERE i.title_id=titles.id AND i.withdrawn=0) OR EXISTS (SELECT 1 FROM background_jobs j WHERE j.kind='acquire' AND j.title_id=titles.id)) ORDER BY id LIMIT 200`,
      this.cursor,
    )
    this.cursor = rows.length === 200 ? rows[rows.length - 1].id : ''
    for (const row of rows) {
      const scope = approvedScope(store, row.id)
      let signature = config.revision
      if (actor && scope.approved) {
        try {
          const title = titleDto(store, actor, titleRow(store, actor, row.id))
          signature = digest(
            JSON.stringify([
              config.revision,
              scope,
              acquisitionPolicy(store, titleRow(store, actor, row.id)).signature,
              title.fileId,
              title.episodes.map((e) => [e.id, e.fileId]),
              title.seasons.map((s) => [s.number, s.episodeCount]),
            ]),
          )
        } catch {
          signature += ':restricted'
        }
      }
      this.enqueue('acquire', row.id, row.id, signature, config.acquisition && scope.approved)
    }
    this.enqueue('library', 'default', null, config.revision, config.library)
    this.enqueue('iptv', 'default', null, config.revision, config.iptv)
  }
  private async execute() {
    const store = this.store
    if (this.stopped || store.closed) return false
    const config = automationSettings(store)
    this.synchronize(config)
    const now = Date.now(),
      owner = id()
    const row: Row | undefined = store.transaction(() => {
      const due = store.one(
        `SELECT * FROM background_jobs WHERE ((state IN ('queued','waiting','retry') AND next_at<=?) OR (state='running' AND lease_until<=?)) ORDER BY next_at,updated_at,rowid LIMIT 1`,
        now,
        now,
      )
      if (!due) return undefined
      store.run(
        "UPDATE background_jobs SET state='running',owner=?,lease_until=?,attempts=attempts+1,updated_at=? WHERE id=?",
        owner,
        now + 120000,
        now,
        due.id,
      )
      if (due.state !== 'waiting')
        event(
          store,
          due.id,
          due.state === 'running' ? 'recovered' : 'started',
          due.state === 'running'
            ? 'Recovered an expired worker lease.'
            : 'Background job started.',
          now,
        )
      return {
        ...store.one('SELECT * FROM background_jobs WHERE id=?', due.id)!,
        previousState: due.state,
        previousMessage: due.message,
      }
    })
    if (!row) return false
    const controller = (this.controller = new AbortController()),
      data: Row = JSON.parse(row.data)
    const owns = () =>
      !store.closed &&
      !this.stopped &&
      !controller.signal.aborted &&
      !!store.one(
        'SELECT id FROM background_jobs WHERE id=? AND owner=? AND state=? AND lease_until>?',
        row.id,
        owner,
        'running',
        Date.now(),
      )
    const check = () => {
      if (!owns()) fail(499, 'Background work was cancelled or its lease expired.')
      const current = automationSettings(store),
        enabled =
          row.kind === 'acquire'
            ? current.acquisition
            : row.kind === 'library'
              ? current.library
              : current.iptv
      if (!enabled || current.revision !== config.revision)
        fail(499, 'Automation configuration changed.')
      const liveActor = actorFor(store, current.actorId)
      if (row.title_id) titleRow(store, liveActor, row.title_id)
      if (row.kind === 'acquire' && !approvedScope(store, row.target).approved)
        fail(409, 'No active approved request remains.')
    }
    const heartbeat = setInterval(() => {
      if (!owns()) {
        controller.abort()
        return
      }
      store.run(
        'UPDATE background_jobs SET lease_until=? WHERE id=? AND owner=?',
        Date.now() + 120000,
        row.id,
        owner,
      )
    }, 15000)
    heartbeat.unref()
    try {
      const outcome = await withExecution(
        {
          signal: controller.signal,
          checkpoint: check,
          linkDownload: (downloadId) => {
            check()
            data.downloadId = downloadId
            store.run(
              'UPDATE background_jobs SET data=? WHERE id=? AND owner=?',
              JSON.stringify(data),
              row.id,
              owner,
            )
          },
        },
        async () => {
          check()
          const actor = actorFor(store, config.actorId)
          if (row.kind === 'acquire') return automaticAcquisition(store, actor, row.target, data)
          if (row.kind === 'library') {
            await scanLibrary(store)
            check()
            return {
              state: 'waiting',
              message: 'Library refreshed without deleting source media.',
              delay: config.libraryMinutes * 60000,
            } as JobOutcome
          }
          await scheduledTvRefresh(store)
          check()
          return {
            state: 'waiting',
            message: 'Channels and programme guide refreshed.',
            delay: config.iptvMinutes * 60000,
          } as JobOutcome
        },
      )
      if (owns()) {
        data.failures = 0
        store.run(
          'UPDATE background_jobs SET data=? WHERE id=? AND owner=?',
          JSON.stringify(data),
          row.id,
          owner,
        )
        this.finish(
          row,
          owner,
          outcome.state,
          outcome.message,
          outcome.delay ?? config.searchMinutes * 60000,
        )
      }
    } catch (error) {
      if (
        !store.closed &&
        !this.stopped &&
        store.one('SELECT id FROM background_jobs WHERE id=? AND owner=?', row.id, owner)
      ) {
        const cancelled =
          controller.signal.aborted || (error instanceof HttpError && error.status === 499)
        const review = error instanceof HttpError && [400, 403, 404, 409].includes(error.status)
        data.failures = cancelled || review ? 0 : Number(data.failures || 0) + 1
        store.run(
          'UPDATE background_jobs SET data=? WHERE id=? AND owner=?',
          JSON.stringify(data),
          row.id,
          owner,
        )
        this.finish(
          row,
          owner,
          cancelled ? 'queued' : review ? 'review' : 'retry',
          cancelled
            ? 'Configuration changed or work was interrupted.'
            : review
              ? (error as HttpError).message
              : 'The service could not complete this job. Last known state is retained; retry is scheduled.',
          cancelled
            ? 0
            : Math.min(3600000, 30000 * 2 ** Math.min(7, Math.max(0, data.failures - 1))),
        )
      }
    } finally {
      clearInterval(heartbeat)
      if (this.controller === controller) this.controller = undefined
    }
    return true
  }
  private finish(row: Row, owner: string, state: string, message: string, delay: number) {
    const now = Date.now(),
      store = this.store
    store.transaction(() => {
      const result = store.run(
        'UPDATE background_jobs SET state=?,message=?,next_at=?,owner=NULL,lease_until=0,updated_at=? WHERE id=? AND owner=?',
        state,
        message.slice(0, 1000),
        now + delay,
        now,
        row.id,
        owner,
      )
      if (result.changes && (state !== row.previousState || message !== row.previousMessage))
        event(store, row.id, state, message, now)
    })
  }
}
