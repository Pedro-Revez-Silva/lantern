/**
 * Bounded archive browsing fixture (docs/recording-orphan-candidates.md) on the
 * recording lifecycle fixture: production handleRequest, on-disk SQLite and a
 * generated content-addressed archive whose referenced assets belong to
 * generated recordings. No native helper, FFmpeg or media decoding. The clock
 * runs 72 hours ahead (still advancing) so files written now are old enough;
 * `clock.offset` can move it further to expire a browse.
 */
import type { TestContext } from 'node:test'
import {
  lstat,
  readdir,
  readFile,
  readlink,
  symlink,
  link,
  mkdir,
  writeFile,
  truncate,
} from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { digest, id } from '../../src/server/store.ts'
import { attachAccount, selectProfile } from '../../src/server/domain.ts'
import { handleRequest } from '../../src/server/http.ts'
import { recordingOrphanCandidatesSettled } from '../../src/server/recording-orphan-candidates.ts'
import { lifecycleFixture } from './recording-lifecycle.ts'

export const CANDIDATES = 'manage/recording-orphans/candidates'
export const HOUR = 3600 * 1000

export async function candidateFixture(t: TestContext) {
  const clock = { offset: 72 * HOUR }
  const original = Date.now,
    real = original.bind(Date)
  Date.now = () => real() + clock.offset
  t.after(() => {
    Date.now = original
  })
  const f = await lifecycleFixture(t)
  t.after(() => recordingOrphanCandidatesSettled(f.store))
  const assets = join(f.recordingsRoot, 'assets')
  const orphans: string[] = []
  const plant = async (n: number, label = 'orphan') => {
    const out: string[] = []
    for (let i = 0; i < n; i++) {
      const hash = await f.storage.put(Buffer.from(`generated unreferenced ${label} ${i} ${id()}`))
      out.push(hash)
      orphans.push(hash)
    }
    return out
  }
  /** Names that are not published assets (consume the examination budget). */
  const junk = async (n: number) => {
    for (let i = 0; i < n; i++) await writeFile(join(assets, `junk-${i}-${id()}.tmp`), 'x')
  }
  /** A second unrestricted administrator profile on its own household account. */
  const admin = async (name = 'Second admin') => {
    const account = id(),
      profile = id()
    f.store.run(
      'INSERT INTO accounts(id,username,name,password,is_admin) VALUES(?,?,?,?,1)',
      account,
      'admin-' + account,
      name,
      'unused-test-only',
    )
    f.store.run(
      'INSERT INTO profiles(id,account_id,name,avatar,is_manager) VALUES(?,?,?,?,1)',
      profile,
      account,
      name,
      'blue',
    )
    return profile
  }
  // Rotating devices keep the 120/minute read limit from shaping a test.
  const readers = new Map<string, { raw: string; reads: number }>()
  const device = async (profile: string) => {
    let current = readers.get(profile)
    if (!current || current.reads >= 100) {
      const account = f.store.one('SELECT account_id FROM profiles WHERE id=?', profile)!.account_id
      const raw = id() + id()
      f.store.run(
        'INSERT INTO devices (token,expires_at) VALUES (?,?)',
        digest(raw),
        Date.now() + 86400000,
      )
      attachAccount(f.store, digest(raw), account)
      await selectProfile(f.store, digest(raw), profile)
      current = { raw, reads: 0 }
      readers.set(profile, current)
    }
    current.reads++
    return current.raw
  }
  type Call = { status: number; body: any; text: string }
  const get = async (path: string, profile = f.owner.id, method = 'GET'): Promise<Call> => {
    const response = await handleRequest(
      f.store,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${await device(profile)}`,
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
          Origin: 'http://lantern.local',
          'X-Lantern-Profile': profile,
        },
        ...(method === 'GET' ? {} : { body: '{}' }),
      }),
    )
    const text = await response.text()
    let body: any = null
    try {
      body = JSON.parse(text)
    } catch {}
    return { status: response.status, body, text }
  }
  const browse = (cursor?: string | null, profile?: string) =>
    get(cursor ? `${CANDIDATES}?cursor=${encodeURIComponent(cursor)}` : CANDIDATES, profile)
  /** Follows a browse to its end; returns every page. */
  const all = async (profile?: string) => {
    const pages: any[] = []
    let r = await browse(null, profile)
    for (;;) {
      if (r.status !== 200) throw new Error(`${r.status} ${r.text}`)
      pages.push(r.body)
      if (!r.body.next) return pages
      r = await browse(r.body.next, profile)
    }
  }
  /** Path → [inode, sha256] of every archive file; the API never does this. */
  const tree = async () => {
    const out: Record<string, [string, string]> = {}
    const walk = async (dir: string, prefix: string) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) await walk(path, prefix + entry.name + '/')
        else if (entry.isSymbolicLink()) out[prefix + entry.name] = ['link', '']
        else
          out[prefix + entry.name] = [
            String((await lstat(path, { bigint: true })).ino),
            createHash('sha256')
              .update(await readFile(path))
              .digest('hex'),
          ]
      }
    }
    await walk(f.recordingsRoot, '')
    return out
  }
  const schema = () =>
    f.store.all('SELECT type,name,sql FROM sqlite_master ORDER BY type,name').map((r) => ({ ...r }))
  const settings = () =>
    f.store.all('SELECT key,value FROM settings ORDER BY key').map((r) => ({ ...r }))
  /** Descriptors of this process currently open on the assets directory. */
  const descriptors = async () => {
    let n = 0
    for (const fd of await readdir('/proc/self/fd'))
      if ((await readlink(`/proc/self/fd/${fd}`).catch(() => '')) === assets) n++
    return n
  }
  /** Directory entries a complete walk of `assets/` sees (fixture-level fact only). */
  const entries = async () => (await readdir(assets)).length
  return {
    ...f,
    clock,
    assets,
    orphans,
    plant,
    junk,
    admin,
    get,
    browse,
    all,
    tree,
    schema,
    settings,
    descriptors,
    entries,
    symlink: (target: string, name: string) => symlink(target, join(assets, name)),
    hardlink: (hash: string, name: string) => link(join(assets, hash + '.bin'), join(assets, name)),
    directory: (name: string) => mkdir(join(assets, name)),
    sparse: async (name: string, bytes: number) => {
      await writeFile(join(assets, name), '')
      await truncate(join(assets, name), bytes)
    },
  }
}
export type CandidateFixture = Awaited<ReturnType<typeof candidateFixture>>
