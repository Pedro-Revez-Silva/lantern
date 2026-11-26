/**
 * Production-handler fixture for subtitle owner tests (on-disk or in-memory
 * Store, the loopback fake owner, synthetic bytes). Same as the fixture in
 * tests/subtitle-owner.test.ts, shared by the authority/identity tests.
 */
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, id, digest } from '../../src/server/store.ts'
import { attachAccount, createAccount, profiles, selectProfile } from '../../src/server/domain.ts'
import { handleRequest } from '../../src/server/http.ts'
import type { SubtitleOwnerOptions } from '../../src/server/subtitle-owner.ts'

const FAKE = resolve('tests/helpers/fake-subtitle-owner.mjs')
export const REVISION = 'a'.repeat(64)
export const requestId = () => createHash('sha256').update(id()).digest('hex').slice(0, 32)
export const sha = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
export const srt = (text: string) => `1\n00:00:01,000 --> 00:00:03,000\n${text}\n`

export type Fake = {
  identity?: { op: string; requestId?: unknown; digest?: unknown; drop?: string[] }
  revision?: string
  mode?: string
  interface?: string
  methods?: string[]
  dependents?: unknown[]
  statusAfterCrash?: string
}

export async function fixture(
  t: TestContext,
  name: string,
  options: { configured?: boolean; db?: string; map?: boolean } = {},
) {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const scratch = realpathSync(await mkdtemp(resolve(`.data/test-tmp/subtitle-owner-${name}-`)))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  const root = join(scratch, 'media'),
    lockDir = join(scratch, 'owner-locks')
  await mkdir(root, { recursive: true })
  const ownerConfig = join(scratch, 'owner-config.json'),
    log = join(scratch, 'owner.log'),
    ownerState = join(scratch, 'owner-state.json')
  const fake = async (extra: Fake = {}) =>
    writeFile(
      ownerConfig,
      JSON.stringify({
        state: ownerState,
        log,
        revision: REVISION,
        gate: join(scratch, 'gate'),
        helper: join(scratch, 'helper.pid'),
        ...extra,
      }),
    )
  await fake()
  const subtitleOwner: SubtitleOwnerOptions | undefined =
    options.configured === false
      ? undefined
      : {
          command: FAKE,
          config: ownerConfig,
          state: lockDir,
          ...(options.map ? { mappings: [{ owner: '/owner-media', local: root }] } : {}),
        }
  const dbPath = options.db ? join(scratch, options.db) : ':memory:'
  const open = () =>
    new Store(dbPath, { mediaRoot: root, playbackCacheRoot: join(scratch, 'cache'), subtitleOwner })
  let store = open()
  const account = await createAccount(store, `owner-${name}`, 'public-owner-fixture', 'Household')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const admin = profiles(store, device)[0]
  await selectProfile(store, device, admin.id)
  store.run(
    "INSERT INTO profiles(id,account_id,name,avatar,is_manager) VALUES ('second',?,'Second','blue',1)",
    account,
  )
  store.run(
    "INSERT INTO titles (id,name,kind,age_rating,year) VALUES ('film','Fixture film','movie',12,2026)",
  )
  const media = join(root, 'Film (2026)', 'Film.mkv')
  await mkdir(join(root, 'Film (2026)'), { recursive: true })
  await writeFile(
    media,
    Buffer.concat([Buffer.from('\x1aE\xdf\xa3'), Buffer.from('fixture-media'.repeat(64))]),
  )
  store.run(
    "INSERT INTO files (id,title_id,path,mime,duration) VALUES ('film-a','film',?,'video/x-matroska',60)",
    media,
  )
  const en = join(root, 'Film (2026)', 'Film.subtitler.en.srt')
  await writeFile(en, srt('English words.'))
  store.run(
    "INSERT INTO subtitles (id,file_id,path,language,label) VALUES ('film-a-en','film-a',?,'en','English')",
    en,
  )
  let profileHeader = admin.id
  const call = (path: string, method = 'GET', body?: unknown, profile = profileHeader) =>
    handleRequest(
      store,
      new Request(`http://lantern.local/api/manage/subtitle-owner${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${raw}`,
          Origin: 'http://lantern.local',
          'Content-Type': 'application/json',
          'X-Lantern-Request': '1',
          'X-Lantern-Profile': profile,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
  const json = async (response: Response, status: number) => {
    const text = await response.text()
    assert.equal(response.status, status, text)
    // Paths, owner identifiers, commands and configuration never leave the server.
    for (const secret of [root, scratch, '/owner-media', ownerConfig, FAKE, REVISION])
      assert.ok(!text.includes(secret), text)
    return JSON.parse(text)
  }
  const logged = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l))
      : []
  const enable = async () => {
    const status = await json(await call(''), 200)
    return json(
      await call('/policy', 'POST', { state: 'on', expectedRevision: status.policy.revision }),
      200,
    )
  }
  const reviewBody = (extra: Record<string, unknown> = {}) => ({
    requestId: requestId(),
    titleId: 'film',
    episodeId: null,
    fileId: 'film-a',
    action: 'generate',
    language: 'pt-PT',
    captionId: null,
    reason: 'missing',
    methods: ['existing', 'providers'],
    paid: { allowed: false, ceilingMicrousd: '0' },
    ...extra,
  })
  t.after(() => store.close())
  return {
    scratch,
    database: dbPath,
    root,
    media,
    en,
    lockDir,
    get store() {
      return store
    },
    reopen() {
      store.close()
      store = open()
      return store
    },
    admin,
    device,
    call,
    json,
    fake,
    logged,
    enable,
    reviewBody,
    useProfile(id: string) {
      profileHeader = id
    },
  }
}

export const runs = (fx: { logged: () => { op: string; request?: unknown }[] }) =>
  fx.logged().filter((l) => l.op === 'run' && l.request).length
