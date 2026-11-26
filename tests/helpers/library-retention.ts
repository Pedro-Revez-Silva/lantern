/**
 * Library retention fixture (docs/library-retention.md): on-disk SQLite, two
 * configured libraries each with private recovery storage, two households
 * (an administrator household with an adult viewer and a limited child, and a
 * guest household), and the production handler with per-profile devices.
 * Files are synthetic bytes unless `video` is requested (generated media).
 * SQL seeds only catalogue rows, identities, progress and clocks; every policy,
 * proposal, review, move and recovery goes through the API.
 */
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, digest, id } from '../../src/server/store.ts'
import { attachAccount, createAccount, selectProfile } from '../../src/server/domain.ts'
import { handleRequest } from '../../src/server/http.ts'
import { ensureMediaVersionsSchema } from '../../src/server/media-versions.ts'
import {
  catalogueIdentity,
  recordCatalogueIdentity,
} from '../../src/server/catalogue-identities.ts'
import { runLibraryRetentionPass } from '../../src/server/library-retention.ts'
import { mediaHelper } from './library-quarantine.ts'
import { versionVideo } from './media-versions.ts'

export const RETENTION = 'manage/library-retention'
export const LIFECYCLE = 'manage/media-lifecycle'
export const DAY = 86400000
export const BASIS = 'all-visible-profiles-completed'

type Call = { status: number; body: any; text: string; headers: Headers }
const sqlTime = (at: number) => new Date(at).toISOString().replace('T', ' ').slice(0, 19)

export async function libraryRetentionFixture(
  t: TestContext,
  options: { helper?: boolean; video?: boolean } = {},
) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await realpath(await mkdtemp(join(base, 'library-retention-')))
  const films = join(root, 'films'),
    shows = join(root, 'shows'),
    recovery = join(root, 'films-recovery'),
    showsRecovery = join(root, 'shows-recovery')
  for (const dir of [films, shows]) await mkdir(dir)
  for (const dir of [recovery, showsRecovery]) await mkdir(dir, { mode: 0o700 })
  const helper = options.helper ? (await mediaHelper()).helper : undefined
  const seed = options.video
    ? await versionVideo(join(root, 'seed', 'seed.mp4'), { seconds: 2 })
    : null
  const database = join(root, 'db', 'lantern.sqlite')
  await mkdir(join(root, 'db'))
  const storeOptions = {
    libraries: [
      { id: 'films', name: 'Films', kind: 'movies', path: films, quarantine: recovery },
      { id: 'shows', name: 'Shows', kind: 'series', path: shows, quarantine: showsRecovery },
    ],
    playbackCacheRoot: join(root, 'cache'),
    ...(helper ? { mediaFilesystemHelper: helper } : {}),
  }
  const state = { store: new Store(database, storeOptions as never) }
  t.after(async () => {
    state.store.close()
    await rm(root, { recursive: true, force: true })
  })
  const store = () => state.store
  const ownerAccount = await createAccount(store(), 'retention-owner', 'public-fixture', 'Home')
  const guestAccount = await createAccount(store(), 'retention-guest', 'public-fixture', 'Guest')
  const owner = store().one('SELECT id FROM profiles WHERE account_id=?', ownerAccount)!
    .id as string
  const guest = store().one('SELECT id FROM profiles WHERE account_id=?', guestAccount)!
    .id as string
  store().run(
    "INSERT INTO profiles(id,account_id,name,avatar,is_manager) VALUES('viewer',?,'Viewer','blue',0)",
    ownerAccount,
  )
  store().run(
    "INSERT INTO profiles(id,account_id,name,avatar,age_limit,is_manager) VALUES('kid',?,'Kid','sage',8,0)",
    ownerAccount,
  )
  ensureMediaVersionsSchema(store())
  // Fresh devices so per-device write limits (20/minute) never shape a test.
  const writers = new Map<string, { raw: string; writes: number }>()
  const device = async (profile: string) => {
    let current = writers.get(profile)
    if (!current || current.writes >= 12) {
      const account = store().one('SELECT account_id FROM profiles WHERE id=?', profile)!.account_id
      const raw = id() + id()
      store().run(
        'INSERT INTO devices (token,expires_at) VALUES (?,?)',
        digest(raw),
        Date.now() + 86400000,
      )
      attachAccount(store(), digest(raw), account)
      await selectProfile(store(), digest(raw), profile)
      current = { raw, writes: 0 }
      writers.set(profile, current)
    }
    current.writes++
    return current.raw
  }
  const call = async (
    path: string,
    method = 'GET',
    body?: unknown,
    profile = owner,
    extra: { raw?: string; headers?: Record<string, string> } = {},
  ): Promise<Call> => {
    const token = await device(profile)
    const response = await handleRequest(
      state.store,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${token}`,
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
          Origin: 'http://lantern.local',
          'X-Lantern-Profile': profile,
          ...extra.headers,
        },
        ...(method === 'GET' ? {} : { body: extra.raw ?? JSON.stringify(body ?? {}) }),
      }),
    )
    const text = await response.text()
    let parsed: any = null
    try {
      parsed = JSON.parse(text)
    } catch {}
    return { status: response.status, body: parsed, text, headers: response.headers }
  }
  const ret = (path: string, method = 'GET', body?: unknown, profile = owner) =>
    call(`${RETENTION}${path ? `/${path}` : ''}`, method, body, profile)
  const ok = (result: Call, status = 200) => {
    assert.equal(result.status, status, result.text)
    return result.body
  }
  let order = 0
  const files: Record<string, { fileId: string; titleId: string; itemId: string; path: string }> =
    {}
  /** A present library file with its recorded catalogue identity. */
  const addFile = async (
    name: string,
    opts: {
      library?: 'films' | 'shows'
      age?: number | null
      series?: string
      episode?: number
      path?: string
    } = {},
  ) => {
    const library = opts.library ?? (opts.series ? 'shows' : 'films')
    const path = opts.path ?? join(library === 'films' ? films : shows, `${name}.mp4`)
    if (!opts.path) {
      if (seed) await copyFile(seed, path)
      else await writeFile(path, Buffer.from(`synthetic-${name}-${id()}`))
    }
    let titleId = opts.series ?? `title-${name}`
    let itemId = titleId,
      episodeId: string | null = null
    if (!store().one('SELECT 1 FROM titles WHERE id=?', titleId))
      store().run(
        'INSERT INTO titles(id,name,kind,age_rating,year) VALUES (?,?,?,?,2026)',
        titleId,
        opts.series ? `Series ${opts.series}` : `Film ${name}`,
        opts.series ? 'series' : 'movie',
        opts.age === undefined ? 12 : opts.age,
      )
    if (opts.series) {
      episodeId = `${opts.series}-e${opts.episode ?? 1}`
      itemId = episodeId
      if (!store().one('SELECT 1 FROM episodes WHERE id=?', episodeId))
        store().run(
          'INSERT INTO episodes VALUES (?,?,1,?,?)',
          episodeId,
          titleId,
          opts.episode ?? 1,
          `Episode ${opts.episode ?? 1}`,
        )
    }
    const fileId = `file-${name}`
    store().run(
      "INSERT INTO files(id,title_id,episode_id,path,mime,duration,present,source,library_id) VALUES(?,?,?,?,'video/mp4',60,1,'library',?)",
      fileId,
      titleId,
      episodeId,
      path,
      library,
    )
    recordCatalogueIdentity(store(), fileId, catalogueIdentity(path))
    files[name] = { fileId, titleId, itemId, path }
    return files[name]
  }
  /** One profile's progress through one exact file (version-aware save). */
  const watch = (
    profile: string,
    name: string,
    at: number,
    opts: { completed?: boolean; position?: number; legacy?: boolean; imported?: boolean } = {},
  ) => {
    const f = files[name]
    const completed = opts.completed ?? true
    const position = opts.position ?? (completed ? 60 : 20)
    const activity = opts.imported ? 0 : ++order
    store().run(
      `INSERT INTO progress(profile_id,item_id,title_id,position,duration,completed,updated_at,activity_order) VALUES(?,?,?,?,60,?,?,?)
       ON CONFLICT(profile_id,item_id) DO UPDATE SET position=excluded.position,completed=excluded.completed,updated_at=excluded.updated_at,activity_order=excluded.activity_order`,
      profile,
      f.itemId,
      f.titleId,
      position,
      completed ? 1 : 0,
      sqlTime(at),
      activity,
    )
    if (opts.legacy || opts.imported) return
    store().run(
      `INSERT INTO media_version_progress(profile_id,file_id,title_id,item_id,position,duration,completed,progress_order,updated_at) VALUES(?,?,?,?,?,60,?,?,?)
       ON CONFLICT(profile_id,file_id) DO UPDATE SET position=excluded.position,completed=excluded.completed,progress_order=excluded.progress_order,updated_at=excluded.updated_at`,
      profile,
      f.fileId,
      f.titleId,
      f.itemId,
      position,
      completed ? 1 : 0,
      activity,
      at,
    )
  }
  /** Every profile that can see age-12 media (owner, viewer, guest) completed it `days` ago. */
  const everyone = (name: string, days = 60) => {
    for (const p of [owner, 'viewer', guest]) watch(p, name, Date.now() - days * DAY)
  }
  const enableLifecycle = async () => {
    const status = ok(await call(`${LIFECYCLE}/status`))
    const review = ok(
      await call(`${LIFECYCLE}/policy-previews`, 'POST', {
        action: 'enable',
        expectedRevision: status.policy.revision,
      }),
      201,
    )
    ok(
      await call(`${LIFECYCLE}/policy-previews/${review.id}/confirm`, 'POST', {
        digest: review.digest,
        acknowledge: true,
      }),
    )
    const end = Date.now() + 10000
    while (ok(await call(`${LIFECYCLE}/status`)).policy.state !== 'active') {
      if (Date.now() > end) assert.fail('library recovery actions never became active')
      await new Promise((done) => setTimeout(done, 20))
    }
  }
  const status = async () => ok(await ret('status'))
  const configure = async (libraries = ['films'], days = 30) => {
    const current = await status()
    const review = ok(
      await ret('policy-previews', 'POST', {
        action: 'configure',
        expectedRevision: current.policy.revision,
        libraries,
        basis: BASIS,
        days,
        mode: 'propose',
      }),
      201,
    )
    return ok(
      await ret(`policy-previews/${review.id}/confirm`, 'POST', {
        digest: review.digest,
        acknowledge: true,
      }),
    )
  }
  const pass = () => runLibraryRetentionPass(state.store)
  const proposals = async () => ok(await ret('proposals')).proposals
  /** Every item of every proposal (all pages). */
  const items = async () => {
    const all: any[] = []
    for (const p of await proposals()) {
      let cursor: string | null = null
      do {
        const page: any = ok(await ret(`proposals/${p.id}${cursor ? `?cursor=${cursor}` : ''}`))
        for (const item of page.items) all.push({ ...item, proposalId: p.id })
        cursor = page.nextCursor
      } while (cursor)
    }
    return all
  }
  const proposed = async () => (await items()).map((i) => i.groupId).sort()
  const review = async (groups: string[]) => {
    const all = await items()
    const chosen = groups.map((g) => all.find((i) => i.groupId === g && i.state === 'pending'))
    assert.ok(chosen.every(Boolean), `not proposed: ${groups}`)
    return ret('review-previews', 'POST', {
      proposalId: chosen[0].proposalId,
      items: chosen.map((i) => ({ groupId: i.groupId, evidence: i.evidence })),
    })
  }
  const confirm = (r: { id: string; digest: string }, profile = owner) =>
    ret(`review-previews/${r.id}/confirm`, 'POST', { digest: r.digest, acknowledge: true }, profile)
  return {
    state,
    get store() {
      return state.store
    },
    root,
    films,
    shows,
    recovery,
    database,
    storeOptions,
    helper,
    owner,
    guest,
    ownerAccount,
    guestAccount,
    files,
    call,
    ret,
    ok,
    addFile,
    watch,
    everyone,
    enableLifecycle,
    status,
    configure,
    pass,
    proposals,
    items,
    proposed,
    review,
    confirm,
    device,
    sqlTime,
  }
}
export type LibraryRetentionFixture = Awaited<ReturnType<typeof libraryRetentionFixture>>
