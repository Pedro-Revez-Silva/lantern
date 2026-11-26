/**
 * Recording lifecycle fixture: production handleRequest, on-disk SQLite and a
 * generated content-addressed archive. A shares its payload and init segment
 * with B; A has its own key; T is a trim copy of A (lineage); K is a third
 * recording for keep checks. Nothing is decoded or played.
 */
import type { TestContext } from 'node:test'
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { digest, id } from '../../src/server/store.ts'
import { attachAccount, createAccount, selectProfile, active } from '../../src/server/domain.ts'
import { recordingStorage } from '../../src/server/dvr-storage.ts'
import { ensureDvrEditSchema } from '../../src/server/dvr-edits.ts'
import { handleRequest } from '../../src/server/http.ts'
import { tvFixture } from './tv.ts'

export const BASE = 'manage/recording-lifecycle'
const NATIVE = [
  'dvr_recordings',
  'dvr_tracks',
  'dvr_fragments',
  'dvr_events',
  'dvr_progress',
  'dvr_edit_jobs',
  'dvr_edit_links',
  'progress',
  'viewing_sessions',
  'titles',
  'episodes',
]

export async function lifecycleFixture(t: TestContext) {
  const f = await tvFixture(t, true)
  const recordingsRoot = join(f.root, 'recording-archive')
  f.store.options.recordingsRoot = recordingsRoot
  const storage = recordingStorage(f.store)
  const bytes = {
    shared: Buffer.from(Array.from({ length: 70001 }, (_, n) => (n * 7) % 251)),
    exclusive: Buffer.from('generated exclusive payload A'),
    init: Buffer.from('generated shared initialization'),
    key: Buffer.alloc(16, 0x21),
    other: Buffer.from('generated payload K'),
  }
  const hashes = {} as Record<keyof typeof bytes, string>
  for (const key of Object.keys(bytes) as (keyof typeof bytes)[])
    hashes[key] = await storage.put(bytes[key])
  const ids = { A: id(), B: id(), T: id(), K: id() }
  const insert = (key: keyof typeof ids, fragments: [string, string | null, string | null][]) => {
    const track = id()
    f.store.run(
      `INSERT INTO dvr_recordings(id,profile_id,channel_id,title,starts_at,ends_at,age_rating,source_key,state,master,created_at,updated_at)
       VALUES (?,?,?,?,0,10000,6,'fixture','complete',?,0,0)`,
      ids[key],
      f.owner.id,
      f.channel.id,
      'Generated ' + key,
      `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=320x180\ntrack/${track}\n`,
    )
    f.store.run("INSERT INTO dvr_tracks VALUES(?,?,0,'video','{}')", track, ids[key])
    fragments.forEach(([asset, init, key2], n) =>
      f.store.run(
        'INSERT INTO dvr_fragments VALUES(?,?,?,?,?,4,0,0,?,?,?,0)',
        id(),
        track,
        'run',
        'source-' + n,
        asset,
        init,
        key2,
        key2 ? '0x' + '0'.repeat(32) : null,
      ),
    )
    return track
  }
  const tracks = {
    A: insert('A', [
      [hashes.exclusive, hashes.init, hashes.key],
      [hashes.shared, hashes.init, null],
    ]),
    B: insert('B', [[hashes.shared, hashes.init, null]]),
    T: insert('T', [[hashes.shared, hashes.init, null]]),
    K: insert('K', [[hashes.other, null, null]]),
  }
  ensureDvrEditSchema(f.store)
  const job = id()
  f.store.run(
    `INSERT INTO dvr_edit_jobs (id,source_id,requester_id,requested_start,requested_end,start_time,end_time,source_revision,confirmation,copy_title,state,phase,message,copy_id,created_at,updated_at)
     VALUES (?,?,?,0,4,0,4,'rev','conf','Generated T','complete','done','',?,0,0)`,
    job,
    ids.A,
    f.owner.id,
    ids.T,
  )
  f.store.run(
    "INSERT INTO dvr_edit_links VALUES (?,?,?,0,4,100,'rev','range','{}',0)",
    ids.T,
    ids.A,
    job,
  )
  f.store.run('INSERT INTO dvr_progress VALUES(?,?,3.5,8,0,111)', ids.A, f.owner.id)
  f.store.run('INSERT INTO dvr_progress VALUES(?,?,1.25,8,0,222)', ids.B, f.child.id)

  /** A device signed in to `account` with `profile` selected. */
  const devices = new Map<string, string>()
  const signIn = async (account: string, profile: string, remember = true) => {
    const raw = id() + id(),
      device = digest(raw)
    f.store.run(
      'INSERT INTO devices (token,expires_at) VALUES (?,?)',
      device,
      Date.now() + 86400000,
    )
    attachAccount(f.store, device, account)
    await selectProfile(f.store, device, profile)
    if (remember) devices.set(profile, raw)
    return raw
  }
  // Lifecycle writes rotate their own devices so the per-device write limit
  // (20/minute) never shapes a test; reviews bind to profile and account only.
  const writers = new Map<string, { raw: string; writes: number }>()
  const writer = async (profile: string) => {
    let current = writers.get(profile)
    if (!current || current.writes >= 15) {
      const account = f.store.one('SELECT account_id FROM profiles WHERE id=?', profile)!.account_id
      current = { raw: await signIn(account, profile, false), writes: 0 }
      writers.set(profile, current)
    }
    current.writes++
    return current.raw
  }
  // A second household account, a manager without server administration.
  const other = await createAccount(f.store, 'other-household', 'public-other-fixture', 'Other')
  const otherManager = f.store.one('SELECT id FROM profiles WHERE account_id=?', other)!.id
  const viewer = id()
  f.store.run(
    'INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,?,?,0)',
    viewer,
    f.owner.accountId,
    'Viewer',
    'green',
  )
  const ownerRaw = f.request('x').headers.get('Cookie')!.split('=')[1]
  devices.set(f.owner.id, ownerRaw)
  await signIn(f.owner.accountId, f.child.id)
  await signIn(f.owner.accountId, viewer)
  await signIn(other, otherManager)

  type Call = { status: number; body: any; text: string; headers: Headers }
  const raw = async (
    path: string,
    init: {
      method?: string
      body?: BodyInit | null
      profile?: string
      headers?: Record<string, string>
    } = {},
  ): Promise<Call> => {
    const profile = init.profile ?? f.owner.id
    const method = init.method ?? 'GET'
    const token =
      path.startsWith(BASE) && method !== 'GET' ? await writer(profile) : devices.get(profile)
    const response = await handleRequest(
      f.store,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${token}`,
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
          Origin: 'http://lantern.local',
          'X-Lantern-Profile': profile,
          ...init.headers,
        },
        ...(init.body == null ? {} : { body: init.body }),
      }),
    )
    const text = await response.text()
    let body: any = null
    try {
      body = JSON.parse(text)
    } catch {}
    return { status: response.status, body, text, headers: response.headers }
  }
  const call = (path: string, method = 'GET', body?: unknown, profile?: string) =>
    raw(path, {
      method,
      profile,
      body:
        body === undefined
          ? method === 'GET' || method === 'HEAD'
            ? null
            : '{}'
          : JSON.stringify(body),
    })
  const life = (path: string, method = 'GET', body?: unknown, profile?: string) =>
    call(`${BASE}/${path}`, method, body, profile)

  /** Every native/history row, exactly. */
  const native = () =>
    JSON.stringify(
      NATIVE.map((name) =>
        f.store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
          ? f.store.all(`SELECT * FROM ${name} ORDER BY rowid`)
          : null,
      ),
    )
  /** Name → sha256 of every archive file (assets, staging and marker). */
  const archive = async () => {
    const out: Record<string, string> = {}
    const walk = async (dir: string, prefix: string) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) await walk(path, prefix + entry.name + '/')
        else
          out[prefix + entry.name] = createHash('sha256')
            .update(await readFile(path))
            .digest('hex')
      }
    }
    await walk(recordingsRoot, '')
    return out
  }
  const status = async (key: keyof typeof ids, profile?: string) =>
    (await life(`recordings/${ids[key]}`, 'GET', undefined, profile)).body
  /** Turn actions on through the reviewed HTTP flow. */
  const enable = async () => {
    const current = (await life('status')).body.policy
    const review = await life('policy-previews', 'POST', {
      action: 'enable',
      expectedRevision: current.revision,
    })
    if (review.status !== 201) throw new Error(review.text)
    const done = await life(`policy-previews/${review.body.id}/confirm`, 'POST', {
      digest: review.body.digest,
      acknowledge: true,
    })
    if (done.status !== 200) throw new Error(done.text)
    return done.body
  }
  const hideReview = async (...keys: (keyof typeof ids)[]) => {
    const items = []
    for (const key of keys) items.push({ id: ids[key], revision: (await status(key)).revision })
    return life('hide-previews', 'POST', { items })
  }
  const confirm = (
    kind: 'hide' | 'recovery',
    review: { id: string; digest: string },
    profile?: string,
  ) =>
    life(
      `${kind}-previews/${review.id}/confirm`,
      'POST',
      { digest: review.digest, acknowledge: true },
      profile,
    )
  const hide = async (...keys: (keyof typeof ids)[]) => {
    const review = await hideReview(...keys)
    if (review.status !== 201) throw new Error(review.text)
    const done = await confirm('hide', review.body)
    if (done.status !== 200) throw new Error(done.text)
    return done.body
  }
  const recoveryReview = async (operationId: string, ...keys: (keyof typeof ids)[]) => {
    const items = []
    for (const key of keys) items.push({ id: ids[key], revision: (await status(key)).revision })
    return life('recovery-previews', 'POST', { operationId, items })
  }
  const evidence = () =>
    JSON.stringify(
      [
        'recording_lifecycle_policy_events',
        'recording_lifecycle_operations',
        'recording_lifecycle_operation_items',
        'recording_lifecycle_audit',
        'dvr_recording_media',
      ].map((name) =>
        f.store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
          ? f.store.all(`SELECT * FROM ${name} ORDER BY rowid`)
          : null,
      ),
    )
  return {
    ...f,
    recordingsRoot,
    storage,
    bytes,
    hashes,
    ids,
    tracks,
    viewer,
    otherManager,
    other,
    devices,
    raw,
    call,
    life,
    native,
    archive,
    status,
    enable,
    hideReview,
    confirm,
    hide,
    recoveryReview,
    evidence,
    fresh: () => active(f.store, f.device),
  }
}
