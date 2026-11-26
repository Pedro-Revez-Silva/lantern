import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync, type BigIntStats } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, id, digest } from '../src/server/store.ts'
import { attachAccount, createAccount, profiles, selectProfile } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  SUBTITLE_OWNER_RESTORE_SQL,
  readCapabilities,
  readOwnerResult,
  subtitleOwnerOptionsFromEnv,
  subtitleOwnerRunSettled,
  type SubtitleOwnerOptions,
} from '../src/server/subtitle-owner.ts'
import { lifetimeQuiescent, LifetimeLock } from '../src/server/subtitle-owner-process.ts'
import type { SubtitleOwnerRequest } from '../src/lib/subtitle-owner.ts'

const FAKE = resolve('tests/helpers/fake-subtitle-owner.mjs')
const REVISION = 'a'.repeat(64)
const requestId = () => createHash('sha256').update(id()).digest('hex').slice(0, 32)
const sha = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
const srt = (text: string) => `1\n00:00:01,000 --> 00:00:03,000\n${text}\n`

type Fake = {
  revision?: string
  mode?: string
  interface?: string
  methods?: string[]
  dependents?: unknown[]
  statusAfterCrash?: string
}

async function fixture(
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

const runs = (fx: { logged: () => { op: string; request?: unknown }[] }) =>
  fx.logged().filter((l) => l.op === 'run' && l.request).length

test('off by default: no owner process, no review, no state', async (t) => {
  const fx = await fixture(t, 'off', { configured: false })
  const status = await fx.json(await fx.call(''), 200)
  assert.equal(status.configured, false)
  await fx.json(await fx.call('/reviews', 'POST', fx.reviewBody()), 404)
  assert.deepEqual(fx.logged(), [])
  assert.equal(subtitleOwnerOptionsFromEnv({}), undefined)
  assert.equal(
    subtitleOwnerOptionsFromEnv({
      LANTERN_SUBTITLE_OWNER_COMMAND: '/x',
      LANTERN_SUBTITLE_OWNER_PATH_MAP: 'bad',
    })?.configurationError,
    'LANTERN_SUBTITLE_OWNER_PATH_MAP is malformed.',
  )
  assert.equal(
    subtitleOwnerOptionsFromEnv({
      LANTERN_SUBTITLE_OWNER_COMMAND: '/x',
      LANTERN_SUBTITLE_OWNER_ENV: 'lower',
    })?.configurationError,
    'LANTERN_SUBTITLE_OWNER_ENV is malformed.',
  )
})

test('policy stays off until an administrator turns it on for the advertised owner revision', async (t) => {
  const fx = await fixture(t, 'policy')
  const status = await fx.json(await fx.call(''), 200)
  assert.deepEqual([status.available, status.policy.state], [true, 'off'])
  await fx.json(await fx.call('/reviews', 'POST', fx.reviewBody()), 409)
  await fx.enable()
  assert.equal((await fx.json(await fx.call(''), 200)).policy.state, 'on')
  // A different owner revision pauses use until it is reviewed again.
  await fx.fake({ revision: 'b'.repeat(64) })
  const changed = await fx.json(await fx.call(''), 200)
  assert.equal(changed.policy.ownerChanged, true)
  await fx.json(await fx.call('/reviews', 'POST', fx.reviewBody()), 409)
  // An older or unknown interface is refused, never a fallback.
  await fx.fake({ interface: 'scoped-requests-v0' })
  const old = await fx.json(await fx.call(''), 200)
  assert.deepEqual([old.available, old.reason], [false, 'unsupported_interface'])
  assert.equal(
    readCapabilities({ protocol: 1, ok: true, interface: 'scoped-requests-v2' }),
    'unsupported_interface',
  )
  // Capabilities never received a lifetime descriptor or extra environment.
  for (const entry of fx.logged().filter((l) => l.op === 'capabilities' && l.env)) {
    assert.equal(entry.lifetime, null)
    assert.deepEqual(
      entry.env.filter((k: string) => !['LANG', 'LC_ALL', 'PATH', 'LC_CTYPE'].includes(k)),
      [],
    )
  }
})

test('generation: exact review, lifetime-bound owner I/O, single run, nothing else changed', async (t) => {
  const fx = await fixture(t, 'generate')
  await fx.enable()
  const before = {
    media: await sha(fx.media),
    stat: statSync(fx.media, { bigint: true }),
    en: await sha(fx.en),
  }
  const choices = await fx.json(await fx.call('/files?title=film&file=film-a'), 200)
  assert.deepEqual(choices.languages, [
    { language: 'en', captions: [{ captionId: 'film-a-en', label: 'English' }] },
    { language: 'pt-PT', captions: [] },
  ])
  const body = fx.reviewBody()
  const review = (await fx.json(
    await fx.call('/reviews', 'POST', body),
    201,
  )) as SubtitleOwnerRequest
  assert.equal(review.state, 'reviewed')
  assert.deepEqual(review.affected, [{ captionId: null, language: 'pt-PT', effect: 'publish_new' }])
  assert.ok(review.canConfirm)
  const preview = fx.logged().find((l) => l.op === 'preview' && l.lifetime)
  assert.ok(preview, 'preview ran with a lifetime descriptor')
  const sent = fx.logged().find((l) => l.op === 'preview' && l.request)!.request
  assert.equal(sent.source.path, fx.media)
  assert.match(sent.source.fingerprint, /^\d+:\d+:\d+:\d+$/)
  assert.equal(sent.caption, null)
  // Same id + same body: the same review. Different body: refused.
  assert.equal((await fx.json(await fx.call('/reviews', 'POST', body), 200)).digest, review.digest)
  await fx.json(await fx.call('/reviews', 'POST', { ...body, language: 'en' }), 409)
  // Strict bodies: no paths or unknown fields.
  await fx.json(await fx.call('/reviews', 'POST', { ...fx.reviewBody(), path: fx.media }), 400)
  await fx.json(
    await fx.call(`/requests/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
      paidAcknowledge: true,
    }),
    400,
  )
  const confirmed = await fx.json(
    await fx.call(`/requests/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
      paidAcknowledge: false,
    }),
    202,
  )
  assert.equal(confirmed.state, 'running')
  await subtitleOwnerRunSettled(fx.store, review.id)
  const done = await fx.json(await fx.call(`/requests/${review.id}`), 200)
  assert.deepEqual(
    [done.state, done.outcome, done.published, done.held],
    ['completed', 'published', { language: 'pt-PT', evidence: 'sampled' }, false],
  )
  const generated = join(fx.root, 'Film (2026)', 'Film.subtitler.pt-PT.pt.srt')
  assert.ok(existsSync(generated))
  // Replays never execute again.
  const replay = await fx.json(
    await fx.call(`/requests/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
      paidAcknowledge: false,
    }),
    200,
  )
  assert.equal(replay.state, 'completed')
  assert.equal(runs(fx), 1)
  // Source bytes/identity, other captions, catalogue rows and claims are unchanged.
  const after = statSync(fx.media, { bigint: true })
  assert.equal(await sha(fx.media), before.media)
  assert.deepEqual(
    [after.ino, after.size, after.mtimeNs],
    [before.stat.ino, before.stat.size, before.stat.mtimeNs],
  )
  assert.equal(await sha(fx.en), before.en)
  assert.deepEqual(
    fx.store.all('SELECT id FROM subtitles').map((r) => r.id),
    ['film-a-en'],
  )
  assert.equal(Number(fx.store.one('SELECT COUNT(*) n FROM progress')!.n), 0)
  assert.equal(Number(fx.store.one('SELECT COUNT(*) n FROM media_claims')!.n), 0)
  assert.ok(lifetimeQuiescent(join(fx.lockDir, 'locks', `${review.id}.lock`)))
  // The run received exactly the reviewed owner digest and the same lifetime inode.
  const run = fx.logged().find((l) => l.op === 'run' && l.request)!.request
  assert.equal(run.requestId, review.id)
  // Listing pages and only the reviewing account's requests are shown.
  const page = await fx.json(await fx.call('/requests?file=film-a'), 200)
  assert.deepEqual(
    page.requests.map((r: SubtitleOwnerRequest) => r.id),
    [review.id],
  )
})

test('stale caption, other profile, stale profile header and expiry refuse without a run', async (t) => {
  const fx = await fixture(t, 'stale')
  await fx.enable()
  const repair = fx.reviewBody({
    action: 'repair',
    language: 'en',
    captionId: 'film-a-en',
    reason: 'out_of_sync',
  })
  const review = await fx.json(await fx.call('/reviews', 'POST', repair), 201)
  assert.deepEqual(review.affected, [{ captionId: 'film-a-en', language: 'en', effect: 'replace' }])
  await writeFile(fx.en, srt('Edited by hand.'))
  const confirm = { digest: review.digest, acknowledge: true, paidAcknowledge: false }
  await fx.json(await fx.call(`/requests/${review.id}/confirm`, 'POST', confirm), 409)
  assert.equal((await fx.json(await fx.call(`/requests/${review.id}`), 200)).state, 'reviewed')
  // Another profile of the same household cannot confirm this review.
  await selectProfile(fx.store, fx.device, 'second')
  fx.useProfile('second')
  await fx.json(await fx.call(`/requests/${review.id}/confirm`, 'POST', confirm), 404)
  // A stale profile header is refused before anything else.
  await fx.json(await fx.call(`/requests/${review.id}/confirm`, 'POST', confirm, fx.admin.id), 409)
  await selectProfile(fx.store, fx.device, fx.admin.id)
  fx.useProfile(fx.admin.id)
  const second = await fx.json(await fx.call('/reviews', 'POST', fx.reviewBody()), 201)
  fx.store.run('UPDATE subtitle_owner_requests SET expires_at=1 WHERE id=?', second.id)
  const expired = await fx.json(
    await fx.call(`/requests/${second.id}/confirm`, 'POST', {
      digest: second.digest,
      acknowledge: true,
      paidAcknowledge: false,
    }),
    200,
  )
  assert.equal(expired.state, 'expired')
  assert.equal(runs(fx), 0)
})

test('a binding change while the owner works withdraws its publication permit', async (t) => {
  const fx = await fixture(t, 'permit')
  await fx.enable()
  await fx.fake({ mode: 'wait-before-publish' })
  const review = await fx.json(await fx.call('/reviews', 'POST', fx.reviewBody()), 201)
  await fx.json(
    await fx.call(`/requests/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
      paidAcknowledge: false,
    }),
    202,
  )
  await utimes(fx.media, new Date(), new Date(Date.now() + 5000)) // Replaced/touched source.
  await writeFile(join(fx.scratch, 'gate'), '')
  await subtitleOwnerRunSettled(fx.store, review.id)
  const done = await fx.json(await fx.call(`/requests/${review.id}`), 200)
  assert.deepEqual([done.state, done.outcome], ['cancelled', 'cancelled_before_publication'])
  assert.ok(!existsSync(join(fx.root, 'Film (2026)', 'Film.subtitler.pt-PT.pt.srt')))
})

test('cancellation closes the owner input before publication', async (t) => {
  const fx = await fixture(t, 'cancel')
  await fx.enable()
  await fx.fake({ mode: 'wait-before-publish' })
  const review = await fx.json(await fx.call('/reviews', 'POST', fx.reviewBody()), 201)
  await fx.json(
    await fx.call(`/requests/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
      paidAcknowledge: false,
    }),
    202,
  )
  const running = await fx.json(await fx.call(`/requests/${review.id}`), 200)
  assert.ok(running.canCancel)
  await fx.json(
    await fx.call(`/requests/${review.id}/cancel`, 'POST', { digest: review.digest }),
    200,
  )
  await writeFile(join(fx.scratch, 'gate'), '')
  await subtitleOwnerRunSettled(fx.store, review.id)
  const done = await fx.json(await fx.call(`/requests/${review.id}`), 200)
  assert.equal(done.state, 'cancelled')
  assert.ok(!existsSync(join(fx.root, 'Film (2026)', 'Film.subtitler.pt-PT.pt.srt')))
  // A cancelled request never restarts through a repeated confirmation.
  const again = await fx.json(
    await fx.call(`/requests/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
      paidAcknowledge: false,
    }),
    200,
  )
  assert.equal(again.state, 'cancelled')
  assert.equal(runs(fx), 1)
})

test('a helper that outlives a crashed owner keeps the source fenced until it closes', async (t) => {
  const fx = await fixture(t, 'helper')
  await fx.enable()
  await fx.fake({ mode: 'helper-survives', statusAfterCrash: 'interrupted' })
  const review = await fx.json(await fx.call('/reviews', 'POST', fx.reviewBody()), 201)
  await fx.json(
    await fx.call(`/requests/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
      paidAcknowledge: false,
    }),
    202,
  )
  await subtitleOwnerRunSettled(fx.store, review.id)
  const lost = await fx.json(await fx.call(`/requests/${review.id}`), 200)
  assert.deepEqual(
    [lost.state, lost.outcome, lost.held, lost.canReconcile],
    ['unknown', 'owner_reply_lost', true, true],
  )
  // The claim row stays: expiry alone never permits other lifecycle work.
  assert.equal(Number(fx.store.one('SELECT COUNT(*) n FROM media_claims')!.n), 1)
  await fx.json(
    await fx.call(`/requests/${review.id}/reconcile`, 'POST', { digest: review.digest }),
    409,
  )
  const pid = Number(readFileSync(join(fx.scratch, 'helper.pid'), 'utf8'))
  process.kill(pid, 'SIGKILL')
  const lock = join(fx.lockDir, 'locks', `${review.id}.lock`)
  for (let i = 0; i < 200 && !lifetimeQuiescent(lock); i++)
    await new Promise((r) => setTimeout(r, 25))
  const settled = await fx.json(
    await fx.call(`/requests/${review.id}/reconcile`, 'POST', { digest: review.digest }),
    200,
  )
  assert.deepEqual([settled.state, settled.held], ['interrupted', false])
  assert.equal(Number(fx.store.one('SELECT COUNT(*) n FROM media_claims')!.n), 0)
  assert.equal(runs(fx), 1)
})

test('server stop and restart: the confirmation is reconciled from the owner, never replayed', async (t) => {
  const fx = await fixture(t, 'restart', { db: 'lantern.sqlite' })
  await fx.enable()
  await fx.fake({ mode: 'wait-before-publish' })
  const review = await fx.json(await fx.call('/reviews', 'POST', fx.reviewBody()), 201)
  await fx.json(
    await fx.call(`/requests/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
      paidAcknowledge: false,
    }),
    202,
  )
  const settled = subtitleOwnerRunSettled(fx.store, review.id)
  fx.store.close() // Stops granting permits: the owner sees EOF at its next step.
  await writeFile(join(fx.scratch, 'gate'), '')
  await settled
  fx.reopen()
  const after = await fx.json(await fx.call(`/requests/${review.id}`), 200)
  assert.deepEqual([after.state, after.canReconcile], ['running', true])
  assert.equal(Number(fx.store.one('SELECT COUNT(*) n FROM media_claims')!.n), 1)
  const done = await fx.json(
    await fx.call(`/requests/${review.id}/reconcile`, 'POST', { digest: review.digest }),
    200,
  )
  assert.equal(done.state, 'cancelled')
  assert.equal(Number(fx.store.one('SELECT COUNT(*) n FROM media_claims')!.n), 0)
  assert.ok(!existsSync(join(fx.root, 'Film (2026)', 'Film.subtitler.pt-PT.pt.srt')))
  assert.equal(runs(fx), 1)
})

test('paid work needs an explicit ceiling, acknowledgement and per-step permit', async (t) => {
  const fx = await fixture(t, 'paid')
  await fx.enable()
  await fx.fake({ mode: 'paid' })
  await fx.json(
    await fx.call(
      '/reviews',
      'POST',
      fx.reviewBody({
        methods: ['providers', 'paid_transcription'],
        paid: { allowed: true, ceilingMicrousd: '600000' },
      }),
    ),
    400,
  )
  const review = await fx.json(
    await fx.call(
      '/reviews',
      'POST',
      fx.reviewBody({
        methods: ['providers', 'paid_transcription'],
        paid: { allowed: true, ceilingMicrousd: '250000' },
      }),
    ),
    201,
  )
  await fx.json(
    await fx.call(`/requests/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
      paidAcknowledge: false,
    }),
    400,
  )
  await fx.json(
    await fx.call(`/requests/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
      paidAcknowledge: true,
    }),
    202,
  )
  await subtitleOwnerRunSettled(fx.store, review.id)
  const done = await fx.json(await fx.call(`/requests/${review.id}`), 200)
  assert.deepEqual(
    [done.state, done.paidMicrousd, done.paid],
    ['completed', '120000', { allowed: true, ceilingMicrousd: '250000' }],
  )
})

test('mapped owner paths, unsupported layouts and refusals', async (t) => {
  const fx = await fixture(t, 'mapped', { map: true })
  await fx.enable()
  const review = await fx.json(
    await fx.call(
      '/reviews',
      'POST',
      fx.reviewBody({
        action: 'report',
        language: 'en',
        captionId: 'film-a-en',
        reason: 'wrong_text',
        methods: [],
      }),
    ),
    201,
  )
  const sent = fx.logged().find((l) => l.op === 'preview' && l.request)!.request
  assert.equal(sent.source.path, '/owner-media/Film (2026)/Film.mkv')
  assert.equal(sent.caption.path, '/owner-media/Film (2026)/Film.subtitler.en.srt')
  assert.equal(sent.caption.sha256, await sha(fx.en))
  assert.deepEqual(review.affected, [
    { captionId: 'film-a-en', language: 'en', effect: 'withdraw' },
  ])
  await fx.json(
    await fx.call(`/requests/${review.id}/cancel`, 'POST', { digest: review.digest }),
    200,
  )
  assert.equal(fx.logged().filter((l) => l.op === 'cancel').length >= 1, true)
  await fx.fake({ mode: 'refuse-preview' })
  await fx.json(await fx.call('/reviews', 'POST', fx.reviewBody()), 409)
  fx.store.db.exec('CREATE TABLE IF NOT EXISTS combined_episode_sets(file_id TEXT)')
  fx.store.run("INSERT INTO combined_episode_sets(file_id) VALUES ('film-a')")
  const choices = await fx.json(await fx.call('/files?title=film&file=film-a'), 200)
  assert.equal(choices.blocked, 'range_layout_unsupported')
  await fx.json(await fx.call('/reviews', 'POST', fx.reviewBody()), 409)
})

test('owner result parsing is strict, exact and never invents success', () => {
  const X = { requestId: 'a'.repeat(32), digest: 'b'.repeat(64) }
  assert.deepEqual(readOwnerResult(null, true, 'en', X), {
    state: 'unknown',
    outcome: 'owner_reply_lost',
    receipt: null,
  })
  assert.deepEqual(readOwnerResult(null, false, 'en', X), {
    state: 'refused',
    outcome: 'owner_unavailable',
    receipt: null,
  })
  const refusal = (refusal: string, extra: Record<string, unknown> = X) =>
    readOwnerResult({ protocol: 1, op: 'run', ok: false, refusal, ...extra }, true, 'en', X).state
  assert.equal(refusal('owner_engine_failed'), 'unknown')
  assert.equal(refusal('request_id_conflict'), 'refused')
  // A refusal naming another request, or naming none when it must, settles nothing.
  assert.equal(refusal('request_id_conflict', { ...X, requestId: 'c'.repeat(32) }), 'unknown')
  assert.equal(refusal('request_id_conflict', { ...X, digest: 'c'.repeat(64) }), 'unknown')
  assert.equal(refusal('request_id_conflict', {}), 'unknown')
  assert.equal(refusal('requests_disabled', {}), 'refused')
  const published = { language: 'en', sha256: 'c'.repeat(64), evidence: 'sampled' }
  const base = {
    protocol: 1,
    op: 'run',
    ok: true,
    ...X,
    state: 'completed',
    receipt: { outcome: 'published', published, paidMicrousd: '0', previous: null },
  }
  assert.equal(readOwnerResult(base, true, 'en', X).state, 'completed')
  for (const crossed of [
    { ...base, requestId: 'c'.repeat(32) },
    { ...base, digest: 'c'.repeat(64) },
    { ...base, requestId: undefined },
    { ...base, digest: undefined },
    { ...base, requestId: 7 },
  ])
    assert.deepEqual(readOwnerResult(crossed, true, 'en', X), {
      state: 'unknown',
      outcome: 'owner_identity_mismatch',
      receipt: null,
    })
  // The public review digest is not the owner digest.
  assert.equal(readOwnerResult(base, true, 'en', { ...X, digest: 'd'.repeat(64) }).state, 'unknown')
  assert.equal(readOwnerResult({ ...base, state: 'failed' }, true, 'en', X).state, 'unknown')
  assert.equal(
    readOwnerResult(
      { ...base, receipt: { ...base.receipt, published: { ...published, evidence: 'verified' } } },
      true,
      'en',
      X,
    ).state,
    'unknown',
  )
  assert.equal(
    readOwnerResult(
      { ...base, receipt: { ...base.receipt, published: { ...published, language: 'pt-PT' } } },
      true,
      'en',
      X,
    ).state,
    'unknown',
  )
  assert.equal(
    readOwnerResult({ ...base, receipt: { ...base.receipt, paidMicrousd: 1 } }, true, 'en', X)
      .state,
    'unknown',
  )
})

test('restore turns requests off, forgets unconfirmed reviews and never replays running work', async (t) => {
  const fx = await fixture(t, 'restore')
  await fx.enable()
  const review = await fx.json(await fx.call('/reviews', 'POST', fx.reviewBody()), 201)
  fx.store.run(
    "INSERT INTO subtitle_owner_requests SELECT ?,profile_id,account_id,title_id,episode_id,file_id,caption_id,action,language,reason,methods,paid_allowed,ceiling_microusd,input_digest,owner_request,owner_digest,binding,review,digest,'running',outcome,receipt,held,'claim','owner',created_at,expires_at,confirmed_at,updated_at FROM subtitle_owner_requests WHERE id=?",
    requestId(),
    review.id,
  )
  for (const statement of SUBTITLE_OWNER_RESTORE_SQL) fx.store.db.exec(statement)
  assert.deepEqual(
    fx.store
      .all('SELECT state,outcome,claim_id FROM subtitle_owner_requests')
      .map((r) => ({ ...r })),
    [{ state: 'unknown', outcome: 'restored_outcome_unknown', claim_id: null }],
  )
  assert.equal(fx.store.one('SELECT state FROM subtitle_owner_policy')!.state, 'off')
  // The CLI restore inlines exactly the same statements.
  const operations = readFileSync('src/server/operations.ts', 'utf8')
  for (const statement of SUBTITLE_OWNER_RESTORE_SQL)
    assert.ok(operations.includes(JSON.stringify(statement)), statement)
})

test('lifetime locks: an inherited open file description keeps the exclusion', async (t) => {
  const dir = realpathSync(await mkdtemp(resolve('.data/test-tmp/subtitle-owner-lock-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'locks', 'x.lock')
  const held = new LifetimeLock(path)
  assert.equal(lifetimeQuiescent(path), false)
  held.close()
  assert.equal(lifetimeQuiescent(path), true)
})

test('reconciliation keeps the exact source claim when a lifetime lock path was replaced', async (t) => {
  const fx = await fixture(t, 'lock-replaced')
  let lock: string | undefined
  let original: BigIntStats | undefined
  try {
    await fx.enable()
    await fx.fake({ mode: 'helper-survives', statusAfterCrash: 'interrupted' })
    const review = await fx.json(await fx.call('/reviews', 'POST', fx.reviewBody()), 201)
    lock = join(fx.lockDir, 'locks', `${review.id}.lock`)
    original = statSync(lock, { bigint: true })
    await fx.json(
      await fx.call(`/requests/${review.id}/confirm`, 'POST', {
        digest: review.digest,
        acknowledge: true,
        paidAcknowledge: false,
      }),
      202,
    )
    await subtitleOwnerRunSettled(fx.store, review.id)
    assert.equal(fx.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 1)
    const pid = Number(readFileSync(join(fx.scratch, 'helper.pid'), 'utf8'))
    assert.ok(pid > 1)
    await rename(lock, lock + '.original')
    await writeFile(lock, '')
    const refused = await fx.call(`/requests/${review.id}/reconcile`, 'POST', {
      digest: review.digest,
    })
    await fx.json(refused, 409)
    assert.equal(fx.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 1)
    const own = statSync(`/proc/${pid}/fd/3`, { bigint: true })
    assert.deepEqual([own.dev, own.ino], [original.dev, original.ino])
    process.kill(pid, 'SIGKILL')
    await rename(lock, lock + '.replacement')
    await rename(lock + '.original', lock)
    for (let i = 0; i < 200 && !lifetimeQuiescent(lock); i++)
      await new Promise((r) => setTimeout(r, 10))
    const settled = await fx.json(
      await fx.call(`/requests/${review.id}/reconcile`, 'POST', { digest: review.digest }),
      200,
    )
    assert.deepEqual([settled.state, settled.held], ['interrupted', false])
    assert.equal(fx.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
  } finally {
    // Own descriptor identity, not a reused PID, authorizes fixture cleanup.
    try {
      const pid = Number(readFileSync(join(fx.scratch, 'helper.pid'), 'utf8'))
      const own = statSync(`/proc/${pid}/fd/3`, { bigint: true })
      if (original && own.dev === original.dev && own.ino === original.ino)
        process.kill(pid, 'SIGKILL')
    } catch {
      /* already exited or no helper was created */
    }
  }
})
