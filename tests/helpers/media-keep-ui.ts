/**
 * Fixture for the permanent protection UI tests (docs/media-protections-ui.md):
 * the production handler over SQLite with one native administrator household
 * (owner, a second administrator profile, a viewer and an age-limited
 * administrator profile), a film with two catalogued files, a series with ten
 * known episodes, and a recording with a reviewed trimmed copy. Media files are
 * small placeholder bytes inside the media root; nothing is decoded or played.
 */
import type { TestContext } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, id, digest } from '../../src/server/store.ts'
import { active, attachAccount, createAccount, selectProfile } from '../../src/server/domain.ts'
import { ensureDvrEditSchema } from '../../src/server/dvr-edits.ts'
import { settleDvr } from '../../src/server/dvr.ts'

export const PASSWORD = 'public-keep-ui-fixture'
/** Tables a keep must never change (keep metadata lives only in media_keep_*). */
const GUARDED = [
  'titles',
  'episodes',
  'files',
  'progress',
  'viewing_sessions',
  'favorites',
  'watchlist',
  'dvr_recordings',
  'dvr_progress',
  'dvr_edit_links',
  'profiles',
  'accounts',
]

export async function keepUiFixture(t: TestContext, options: { demo?: boolean } = {}) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'media-keep-ui-'))
  const store = new Store(':memory:', {
    mediaRoot: root,
    playbackCacheRoot: join(root, 'cache'),
    recordingsRoot: join(root, 'archive'),
    demo: !!options.demo,
    allowDemoAdministration: !!options.demo,
    allowDemoAcquisition: !!options.demo,
  })
  t.after(async () => {
    store.close()
    await settleDvr(store)
    await rm(root, { recursive: true, force: true })
  })
  let account: string
  if (options.demo) {
    account = 'demo-household'
    store.run(
      "INSERT OR IGNORE INTO accounts(id,username,name,password,is_admin) VALUES ('demo-household','demo-keep','Demo','unused',1)",
    )
    store.run("UPDATE accounts SET is_admin=1 WHERE id='demo-household'")
    store.run(
      "INSERT OR IGNORE INTO profiles(id,account_id,name,avatar,is_manager) VALUES ('demo-owner','demo-household','Demo owner','blue',1)",
    )
  } else account = await createAccount(store, 'keep-ui-admin', PASSWORD, 'Owner')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 864e5)
  attachAccount(store, device, account)
  const ownerId = options.demo
    ? 'demo-owner'
    : (store.one('SELECT id FROM profiles WHERE account_id=? AND is_manager=1', account)!
        .id as string)
  store.run(
    `INSERT INTO profiles (id,account_id,name,avatar,is_manager,age_limit) VALUES
     ('deputy',?,'Deputy','sage',1,NULL),('viewer',?,'Viewer','blue',0,NULL),('limited',?,'Limited','blue',1,8)`,
    account,
    account,
    account,
  )
  store.run(
    `INSERT INTO titles (id,name,kind,year,age_rating) VALUES
     ('film','Keep film','movie',2024,12),('show','Keep show','series',2023,12),('family','Family film','movie',2022,6)`,
  )
  const episodes = Array.from({ length: 10 }, (_, i) => [
    `show-e${i + 1}`,
    'show',
    1,
    i + 1,
    `Chapter ${i + 1}`,
  ])
  for (const row of episodes) store.run('INSERT INTO episodes VALUES (?,?,?,?,?)', ...row)
  const media: Record<string, string> = {}
  for (const [file, title, episode] of [
    ['film-a', 'film', null],
    ['film-b', 'film', null],
    ['show-e1-file', 'show', 'show-e1'],
    ['family-a', 'family', null],
  ] as const) {
    const path = join(root, title, `${file}.mp4`)
    await mkdir(join(root, title), { recursive: true })
    await writeFile(path, `placeholder ${file}`)
    media[file] = path
    store.run(
      "INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution) VALUES (?,?,?,?,'video/mp4',60,'90p')",
      file,
      title,
      episode,
      path,
    )
  }
  // A completed recording and a reviewed trimmed copy of it (production tables).
  const now = Date.now()
  store.run(
    "INSERT INTO tv_channels (id,guide_id,name,number,age_rating) VALUES ('keep-channel','keep-guide','Keep channel',1,6)",
  )
  ensureDvrEditSchema(store)
  const recording = (recordingId: string, title: string) =>
    store.run(
      `INSERT INTO dvr_recordings(id,profile_id,channel_id,title,starts_at,ends_at,age_rating,source_key,state,created_at,updated_at)
       VALUES (?,?,'keep-channel',?,?,?,6,?,'complete',?,?)`,
      recordingId,
      ownerId,
      title,
      now - 7200000,
      now - 3600000,
      `source-${recordingId}`,
      now,
      now,
    )
  const source = id(),
    copy = id(),
    job = id()
  recording(source, 'Evening news')
  recording(copy, 'Evening news (trimmed)')
  store.run(
    `INSERT INTO dvr_edit_jobs(id,source_id,requester_id,requested_start,requested_end,start_time,end_time,source_revision,confirmation,copy_title,state,copy_id,created_at,updated_at)
     VALUES (?,?,?,0,1,0,1,'fixture-revision',?,'Evening news (trimmed)','complete',?,?,?)`,
    job,
    source,
    ownerId,
    id(),
    copy,
    now,
    now,
  )
  store.run(
    'INSERT INTO dvr_edit_links VALUES (?,?,?,0,1,25,?,?,?,?)',
    copy,
    source,
    job,
    'fixture-revision',
    id(),
    '{}',
    now,
  )
  /** Leaves exactly one enabled profile so the web app opens it without a picker. */
  const only = async (profileId: string) => {
    store.run(
      'UPDATE profiles SET disabled=CASE WHEN id=? THEN 0 ELSE 1 END WHERE account_id=?',
      profileId,
      account,
    )
    await selectProfile(store, device, profileId)
  }
  const enableAll = () => store.run('UPDATE profiles SET disabled=0 WHERE account_id=?', account)
  await selectProfile(store, device, ownerId)
  const keeps = () =>
    store.one("SELECT name FROM sqlite_master WHERE name='media_keep_current'")
      ? store.all(
          'SELECT scope,scope_id,kept,revision FROM media_keep_current ORDER BY scope,scope_id',
        )
      : []
  const changes = () =>
    store.one("SELECT name FROM sqlite_master WHERE name='media_keep_changes'")
      ? Number(store.one('SELECT COUNT(*) n FROM media_keep_changes')!.n)
      : 0
  /** Everything a keep must leave alone: rows and the media bytes themselves. */
  const guarded = async () => {
    const rows = GUARDED.map((table) => [
      table,
      store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table)
        ? store.all(`SELECT * FROM ${table} ORDER BY rowid`)
        : null,
    ])
    const bytes = await Promise.all(
      Object.values(media).map(async (path) =>
        createHash('sha256')
          .update(await readFile(path))
          .digest('hex'),
      ),
    )
    // Per-table digests, so a failure names what changed.
    return Object.fromEntries([
      ...rows.map(([table, value]) => [table, digest(JSON.stringify(value))]),
      ['media bytes', digest(JSON.stringify(bytes))],
    ]) as Record<string, string>
  }
  return {
    store,
    root,
    raw,
    device,
    account,
    ownerId,
    media,
    recordings: { source, copy },
    only,
    enableAll,
    keeps,
    changes,
    guarded,
    fresh: () => active(store, device),
  }
}
export type KeepUiFixture = Awaited<ReturnType<typeof keepUiFixture>>
