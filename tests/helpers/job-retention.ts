/** Synthetic fixtures for job event retention tests. Never touches real data. */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { TestContext } from 'node:test'
import { Store, digest, id, type StoreOptions } from '../../src/server/store.ts'
import { attachAccount, createAccount, profiles } from '../../src/server/domain.ts'
import type { Profile } from '../../src/lib/types.ts'

export const DAY = 86400000
/** A fixed "now" well after every synthetic event. */
export const NOW = Date.UTC(2026, 10, 1, 12)

export async function scratch(t: TestContext, prefix = 'job-retention-') {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const root = await mkdtemp(resolve('.data/test-tmp', prefix))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

/** A store whose first native account is the household administrator. */
export async function household(t: TestContext, path = ':memory:', options: StoreOptions = {}) {
  const store = new Store(path, { demo: false, ...options })
  t.after(() => store.close())
  const accountId = await createAccount(store, `admin-${id().slice(0, 6)}`, 'fixture-pw', 'Owner')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + DAY)
  attachAccount(store, device, accountId)
  const admin = profiles(store, device)[0]
  return { store, accountId, admin, device, raw }
}

/** A second native administrator account on its own device. */
export async function secondAdmin(store: Store) {
  const accountId = await createAccount(store, `other-${id().slice(0, 6)}`, 'fixture-pw', 'Other')
  store.run('UPDATE accounts SET is_admin=1 WHERE id=?', accountId)
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + DAY)
  attachAccount(store, device, accountId)
  return { accountId, profile: profiles(store, device)[0] as Profile, device, raw }
}

let sequence = 0
export function job(
  store: Store,
  state: string,
  extra: { id?: string; leaseUntil?: number; kind?: string; target?: string } = {},
) {
  const jobId = extra.id ?? id()
  store.run(
    "INSERT INTO background_jobs (id,kind,target,state,signature,data,attempts,next_at,lease_until,owner,message,updated_at) VALUES (?,?,?,?,'sig','{\"failures\":0}',3,?,?,?,'Current job message',?)",
    jobId,
    extra.kind ?? 'acquire',
    extra.target ?? `target-${++sequence}-${jobId.slice(0, 6)}`,
    state,
    Math.max(NOW, Date.now()) + 365 * DAY,
    extra.leaseUntil ?? 0,
    extra.leaseUntil ? 'lease-owner' : null,
    NOW - 400 * DAY,
  )
  return jobId
}
/** Inserts events in the given order (insertion order = rowid order). */
export function events(store: Store, jobId: string, ats: number[], ids?: string[]) {
  store.transaction(() =>
    ats.forEach((at, i) =>
      store.run(
        "INSERT INTO background_events VALUES (?,?,NULL,'state','Synthetic event message',?)",
        ids?.[i] ?? id(),
        jobId,
        at,
      ),
    ),
  )
}
export const count = (store: Store, where = '1=1', ...values: (string | number)[]) =>
  Number(store.one(`SELECT COUNT(*) n FROM background_events WHERE ${where}`, ...values)!.n)

/** A digest per table (all tables except the given ones), for unchanged-data checks. */
export function snapshot(store: Store, except: string[] = []) {
  const tables = store
    .all("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .map((r) => String(r.name))
    .filter((name) => !except.includes(name))
  return Object.fromEntries(
    tables.map((name) => [
      name,
      digest(JSON.stringify(store.all(`SELECT * FROM "${name}" ORDER BY rowid`))),
    ]),
  )
}
export { join }
