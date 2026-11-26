/** Synthetic fixtures for job-event timeline export tests. Never touches real data. */
import type { TestContext } from 'node:test'
import { Store, digest, fail, id } from '../../src/server/store.ts'
import { active, attachAccount, createAccount } from '../../src/server/domain.ts'
import { handleRequest } from '../../src/server/http.ts'
import { JOB_EVENT_EXPORT_EVENT_KINDS } from '../../src/lib/job-event-export.ts'
import type { Profile } from '../../src/lib/types.ts'

export const DAY = 86400000
/** Shared timestamp of the large equal-time block (UTC). */
export const T = Date.UTC(2026, 9, 1, 12)
/** Every value here must never appear in an export. */
export const MARK = 'FORBIDDEN-MARKER'
export const FORBIDDEN = [
  MARK,
  'magnet:',
  '://',
  '.mkv',
  '/media/',
  'lease-owner',
  'Owner Person',
  'Hidden household',
]
export const COUNTS = { family: 320, adult: 5, unrated: 3, library: 14, iptv: 2, old: 40 }
export const TOTAL = Object.values(COUNTS).reduce((a, b) => a + b, 0)

/** A device signed in to `accountId` with `profileId` active. */
export function device(store: Store, accountId: string, profileId?: string) {
  const raw = id() + id(),
    token = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', token, Date.now() + DAY)
  attachAccount(store, token, accountId)
  if (profileId) store.run('UPDATE devices SET active_profile_id=? WHERE token=?', profileId, token)
  return { raw, token, profile: () => active(store, token) }
}

/** The parent HTTP adapter's `checkedProfile`, for direct adapter calls. */
export function checked(store: Store, token: string, current: Profile) {
  return () => {
    const fresh = active(store, token)
    if (fresh.id !== current.id) fail(409, 'The active profile changed.')
    return fresh
  }
}

export function caller(store: Store, raw: string) {
  return (path: string, extra: Record<string, string> = {}, method = 'GET') =>
    handleRequest(
      store,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
          ...extra,
        },
        ...(method === 'GET' ? {} : { body: '{}' }),
      }),
    )
}

/**
 * A household administrator, a limited administrator profile, a child, a
 * second (non-admin) household, three titles and six jobs with marker-laden
 * private columns and events. Ids are fixed so tests can name them.
 */
export async function seeded(t: TestContext, path = ':memory:') {
  const store = new Store(path, { demo: false })
  t.after(() => {
    if (!store.closed) store.close()
  })
  const accountId = await createAccount(store, `admin-${id().slice(0, 6)}`, 'fixture-pw', 'Owner')
  const adminId = store.one('SELECT id FROM profiles WHERE account_id=?', accountId)!.id as string
  store.run("UPDATE profiles SET name='Owner Person' WHERE id=?", adminId)
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit,is_manager) VALUES ('limited-admin',?,'Limited','blue',12,1),('child',?,'Child','sage',6,0)",
    accountId,
    accountId,
  )
  const otherAccount = await createAccount(
    store,
    `other-${id().slice(0, 6)}`,
    'fixture-pw',
    'Hidden household',
  )
  store.run(
    "INSERT INTO titles (id,name,kind,age_rating) VALUES ('family',?,'movie',6),('adult',?,'movie',18),('unrated',?,'movie',NULL)",
    `Family ${MARK}`,
    `Adult ${MARK}`,
    `Unrated ${MARK}`,
  )
  const ids = {
    family: id(),
    adult: id(),
    unrated: id(),
    library: id(),
    iptv: id(),
    old: id(),
  }
  const job = (
    jobId: string,
    kind: string,
    target: string,
    titleId: string | null,
    state: string,
    updatedAt: number,
  ) =>
    store.run(
      `INSERT INTO background_jobs (id,kind,target,title_id,state,signature,data,attempts,next_at,lease_until,owner,message,updated_at)
       VALUES (?,?,?,?,?,?,?,4,?,?,?,?,?)`,
      jobId,
      kind,
      target,
      titleId,
      state,
      `sig-${MARK}`,
      JSON.stringify({
        downloadId: `dl-${MARK}`,
        url: `https://indexer.example/${MARK}`,
        magnet: `magnet:?xt=urn:btih:${MARK}`,
        path: `/media/${MARK}.mkv`,
      }),
      T + 3 * DAY,
      state === 'running' ? T + DAY : 0,
      'lease-owner',
      `Job message ${MARK} /media/file.mkv`,
      updatedAt,
    )
  job(ids.family, 'acquire', `${MARK}-family`, 'family', 'review', T + 500)
  job(ids.adult, 'acquire', `${MARK}-adult`, 'adult', 'completed', T + 400)
  job(ids.unrated, 'acquire', `${MARK}-unrated`, 'unrated', 'waiting', T + 300)
  job(ids.library, 'library', 'default', null, 'waiting', T + 200)
  job(ids.iptv, 'iptv', 'default', null, 'completed', T + 100)
  job(ids.old, 'library', `${MARK}-old`, null, 'completed', T - 500 * DAY)
  const kinds = JOB_EVENT_EXPORT_EVENT_KINDS
  let n = 0
  const events = (jobId: string, ats: number[]) =>
    ats.forEach((at) =>
      store.run(
        'INSERT INTO background_events VALUES (?,?,?,?,?,?)',
        id(),
        jobId,
        adminId,
        kinds[n++ % kinds.length],
        `Event ${MARK} https://provider.example/x /media/a.mkv`,
        at,
      ),
    )
  store.transaction(() => {
    // More equal-time events than any dashboard page or per-job display shows.
    events(ids.family, Array(COUNTS.family).fill(T))
    events(
      ids.adult,
      Array.from({ length: COUNTS.adult }, (_, i) => T - 1000 + i),
    )
    events(
      ids.unrated,
      Array.from({ length: COUNTS.unrated }, (_, i) => T - 2000 + i),
    )
    // Ties with the family block across jobs.
    events(ids.library, [
      ...Array.from({ length: COUNTS.library - 2 }, (_, i) => T + 10 * (i + 1)),
      T,
      T,
    ])
    events(ids.iptv, [T - 5, T + 5])
    events(
      ids.old,
      Array.from({ length: COUNTS.old }, (_, i) => T - 400 * DAY + i),
    )
  })
  const admin = device(store, accountId, adminId)
  return { store, accountId, adminId, otherAccount, ids, admin }
}

/** A digest per table (except the given ones), for unchanged-data checks. */
export function tableDigests(store: Store, except: string[] = []) {
  return store
    .all("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .map((r) => String(r.name))
    .filter((name) => !except.includes(name))
    .map(
      (name) =>
        `${name}:${digest(JSON.stringify(store.all(`SELECT * FROM "${name}" ORDER BY rowid`)))}`,
    )
    .join('\n')
}
export const schemaDigest = (store: Store) =>
  digest(JSON.stringify(store.all('SELECT type,name,sql FROM sqlite_master ORDER BY name')))
