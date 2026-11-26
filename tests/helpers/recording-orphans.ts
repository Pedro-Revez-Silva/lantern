import type { TestContext } from 'node:test'
import { mkdir, mkdtemp, rm, readFile, readdir, lstat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, digest, id } from '../../src/server/store.ts'
import { RecordingStorage } from '../../src/server/dvr-storage.ts'
import { inspectRecordingOrphans } from '../../src/server/recording-orphan-inventory.ts'

export async function orphanFixture(t: TestContext) {
  const base = process.env.LANTERN_TEST_TMPDIR ?? process.env.TMPDIR ?? resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'recording-orphans-'))
  const database = join(root, 'db.sqlite'),
    recordingsRoot = join(root, 'archive')
  const store = new Store(database, { demo: false, recordingsRoot })
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const storage = new RecordingStorage(store)
  store.db
    .exec(`INSERT INTO accounts(id,username,name,password) VALUES('account','fixture','Fixture','fixture');
    INSERT INTO profiles(id,account_id,name,avatar,is_manager) VALUES('owner','account','Owner','blue',1);
    INSERT INTO tv_channels(id,name,number,channel_group,guide_id) VALUES('channel','Fixture',1,'Fixture','fixture');
    INSERT INTO dvr_recordings(id,profile_id,channel_id,title,starts_at,ends_at,source_key,state,master,created_at,updated_at)
      VALUES('recording','owner','channel','Generated recording',0,1000,'fixture','complete','#EXTM3U',0,0);
    INSERT INTO dvr_tracks VALUES('track','recording',0,'video','{}');`)
  const data = Buffer.from('generated unreferenced media'),
    hash = await storage.put(data)
  const inspect = (hashes: readonly string[] = [hash], signal?: AbortSignal) =>
    inspectRecordingOrphans({ database, recordingsRoot, hashes, signal })
  const addReference = (hash: string, role: 'asset' | 'init_asset' | 'key_asset' = 'asset') => {
    const payload = role === 'asset' ? hash : 'a'.repeat(64)
    store.run(
      'INSERT INTO dvr_fragments VALUES(?,?,?,?,?,1,0,0,?,?,NULL,0)',
      id(),
      'track',
      'run',
      id(),
      payload,
      role === 'init_asset' ? hash : null,
      role === 'key_asset' ? hash : null,
    )
  }
  const archive = async () =>
    Object.fromEntries(
      await Promise.all(
        (await readdir(join(recordingsRoot, 'assets')))
          .sort()
          .map(async (n) => [
            n,
            digest((await readFile(join(recordingsRoot, 'assets', n))).toString('base64')),
          ]),
      ),
    )
  const native = () =>
    JSON.stringify(
      ['dvr_recordings', 'dvr_tracks', 'dvr_fragments', 'dvr_progress', 'profiles', 'accounts'].map(
        (n) => store.all(`SELECT * FROM ${n} ORDER BY rowid`),
      ),
    )
  const age = (at?: number) => {
    const now = at ?? Date.now() + 72 * 3600000
    t.mock.method(Date, 'now', () => now)
    return now
  }
  const identity = () =>
    store.one("SELECT value FROM settings WHERE key='recording_storage_id'")!.value as string
  return {
    root,
    database,
    recordingsRoot,
    store,
    storage,
    data,
    hash,
    inspect,
    addReference,
    archive,
    native,
    age,
    identity,
    file: (hash: string) => join(recordingsRoot, 'assets', hash + '.bin'),
    stat: (hash: string) => lstat(join(recordingsRoot, 'assets', hash + '.bin'), { bigint: true }),
  }
}
