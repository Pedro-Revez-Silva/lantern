import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile, symlink, rename } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { Store, digest, id, seedDemo, hashPassword } from '../src/server/store.ts'
import {
  active,
  attachAccount,
  bootstrap,
  catalogue,
  createAccount,
  feed,
  profileDto,
  profiles,
  requestTitle,
  requests,
  saveProgress,
  selectProfile,
  signIn,
  titleDto,
  titleRow,
} from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import { parseRange, scanLibrary, streamFile } from '../src/server/library.ts'

async function fixture() {
  const store = new Store(':memory:', { demo: true, allowSignup: true })
  await seedDemo(store)
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, 'demo-household')
  await selectProfile(store, device, 'pedro')
  return {
    store,
    device,
    cookie: `lantern_device=${raw}`,
    pedro: active(store, device),
    sofia: profiles(store, device).find((p) => p.id === 'sofia')!,
    kids: profiles(store, device).find((p) => p.id === 'kids')!,
  }
}
const req = (
  path: string,
  method = 'GET',
  payload?: unknown,
  cookie?: string,
  extra: Record<string, string> = {},
) =>
  new Request(`http://lantern.local/api/${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Lantern-Request': '1',
      Origin: 'http://lantern.local',
      ...(cookie ? { Cookie: cookie } : {}),
      ...extra,
    },
    body: ['GET', 'HEAD'].includes(method) ? undefined : JSON.stringify(payload ?? {}),
  })

test('anonymous requests cannot read catalogue, requests, progress or streams', async (t) => {
  const { store } = await fixture()
  t.after(() => store.close())
  for (const path of [
    'catalogue',
    'feed',
    'requests',
    'titles/sintel',
    'stream/demo-sintel',
    'subtitles/demo-sintel-en',
  ])
    assert.equal((await handleRequest(store, req(path))).status, 401, path)
  const publicData = await (await handleRequest(store, req('bootstrap'))).json()
  assert.deepEqual(publicData.accounts, [])
  assert.deepEqual(publicData.profiles, [])
})
test('a device can hold independent households, and profiles stay under their account', async (t) => {
  const { store, device } = await fixture()
  t.after(() => store.close())
  const second = await createAccount(store, 'friend', 'a-public-test-password', 'Friend')
  attachAccount(store, device, second)
  const state = bootstrap(store, device)
  assert.equal(state.accounts.length, 2)
  assert.equal(state.profiles.length, 4)
  assert.equal(state.activeProfile, null)
  assert.equal(store.one('SELECT is_admin FROM accounts WHERE id=?', second)!.is_admin, 1) // First real account; demo is excluded.
  assert.throws(() => active(store, device), /Choose a profile/)
})
test('server applies both household and profile permission ceilings', async (t) => {
  const { store, kids, pedro } = await fixture()
  t.after(() => store.close())
  assert.ok(catalogue(store, kids).every((t) => t.ageRating != null && t.ageRating <= 8))
  assert.throws(() => titleRow(store, kids, 'sintel'), /not available/)
  store.run("INSERT INTO titles (id,name) VALUES ('unknown','Unclassified title')")
  assert.ok(!catalogue(store, kids).some((t) => t.id === 'unknown'))
  assert.ok(catalogue(store, pedro).some((t) => t.id === 'unknown'))
  store.run('UPDATE accounts SET age_limit=6,can_request=0 WHERE id=?', 'demo-household')
  const effective = profiles(store, await fixtureDevice(store)).find((p) => p.id === 'pedro')!
  assert.equal(effective.ageLimit, 6)
  assert.equal(effective.canRequest, false)
  assert.throws(() => requestTitle(store, effective, 'spring'), /disabled/)
})
async function fixtureDevice(store: Store) {
  const device = id()
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, 'demo-household')
  return device
}

test('requests retain each person’s interest and share a single acquisition', async (t) => {
  const { store, pedro, sofia } = await fixture()
  t.after(() => store.close())
  requestTitle(store, pedro, 'agent-327')
  requestTitle(store, pedro, 'agent-327')
  requestTitle(store, sofia, 'agent-327')
  assert.equal(
    store.one("SELECT count(*) count FROM acquisitions WHERE title_id='agent-327'")!.count,
    1,
  )
  assert.equal(
    store.one("SELECT count(*) count FROM interests WHERE title_id='agent-327'")!.count,
    2,
  )
  store.run("UPDATE interests SET withdrawn=1 WHERE title_id='agent-327' AND profile_id='pedro'")
  assert.ok(!requests(store, pedro).some((r) => r.title.id === 'agent-327'))
  assert.ok(requests(store, sofia).some((r) => r.title.id === 'agent-327'))
  assert.equal(
    store.one("SELECT count(*) count FROM interests WHERE title_id='agent-327'")!.count,
    2,
  )
})
test('extra profiles cannot multiply the household request allowance', async (t) => {
  const { store, pedro, sofia } = await fixture()
  t.after(() => store.close())
  store.run('UPDATE accounts SET request_limit=1 WHERE id=?', 'demo-household')
  store.run("UPDATE interests SET requested_at=datetime('now','-2 days')")
  requestTitle(store, pedro, 'agent-327')
  requestTitle(store, sofia, 'agent-327')
  assert.throws(() => requestTitle(store, sofia, 'charge'), /allowance/)
  store.run("UPDATE interests SET withdrawn=1 WHERE title_id='agent-327'")
  assert.throws(() => requestTitle(store, sofia, 'wing-it'), /allowance/)
})
test('progress is isolated by profile and by episode, and survives file loss', async (t) => {
  const { store, pedro, sofia } = await fixture()
  t.after(() => store.close())
  saveProgress(store, pedro, 'film-club', 'film-club-1', 52, 52, true)
  saveProgress(store, pedro, 'film-club', 'film-club-2', 12, 33, false)
  const mine = titleDto(store, pedro, titleRow(store, pedro, 'film-club')),
    hers = titleDto(store, sofia, titleRow(store, sofia, 'film-club'))
  assert.equal(mine.episodes[0].completed, true)
  assert.equal(mine.episodes[1].position, 12)
  assert.equal(hers.episodes[0].completed, false)
  assert.equal(hers.episodes[1].position, 0)
  store.run('UPDATE files SET present=0')
  assert.ok(titleRow(store, pedro, 'film-club'))
  assert.equal(
    store.one("SELECT position FROM progress WHERE profile_id='pedro' AND item_id='film-club-2'")!
      .position,
    12,
  )
  assert.throws(
    () => saveProgress(store, pedro, 'film-club', 'invented', 1, 33, false),
    /Unknown episode/,
  )
})
test('recommendation reasons use the active profile’s explicit requests', async (t) => {
  const { store, pedro, sofia } = await fixture()
  t.after(() => store.close())
  requestTitle(store, pedro, 'tears-of-steel')
  const mine = feed(store, pedro),
    hers = feed(store, sofia)
  assert.ok(mine.recommended.some((t) => t.reason?.includes('requested')))
  assert.ok(!hers.recommended.some((t) => t.reason?.includes('Tears of Steel')))
})
test('PIN protection is checked server-side and selection cannot cross devices', async (t) => {
  const { store, device } = await fixture()
  t.after(() => store.close())
  store.run('UPDATE profiles SET pin=? WHERE id=?', await hashPassword('1234'), 'pedro')
  store.run('UPDATE devices SET active_profile_id=NULL WHERE token=?', device)
  await assert.rejects(() => selectProfile(store, device, 'pedro'), /PIN/)
  await assert.rejects(() => selectProfile(store, device, 'pedro', '9999'), /PIN/)
  await selectProfile(store, device, 'pedro', '1234')
  assert.equal(active(store, device).id, 'pedro')
  const isolated = id()
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', isolated, Date.now() + 86400000)
  await assert.rejects(() => selectProfile(store, isolated, 'pedro', '1234'), /not available/)
})
test('profile management needs the household password and cannot raise permissions', async (t) => {
  const { store, cookie } = await fixture()
  t.after(() => store.close())
  const fields = {
    accountId: 'demo-household',
    name: 'Child',
    avatar: 'blue',
    ageLimit: 8,
    canRequest: true,
    password: 'wrong-password',
  }
  assert.equal(
    (await handleRequest(store, req('profiles/create', 'POST', fields, cookie))).status,
    403,
  )
  store.run("UPDATE accounts SET age_limit=12,can_request=0 WHERE id='demo-household'")
  assert.equal(
    (
      await handleRequest(
        store,
        req(
          'profiles/create',
          'POST',
          { ...fields, password: 'lantern-demo', ageLimit: 18, canRequest: false },
          cookie,
        ),
      )
    ).status,
    403,
  )
  assert.equal(
    (
      await handleRequest(
        store,
        req('profiles/create', 'POST', { ...fields, password: 'lantern-demo' }, cookie),
      )
    ).status,
    403,
  )
  assert.equal(
    (
      await handleRequest(
        store,
        req(
          'profiles/create',
          'POST',
          { ...fields, password: 'lantern-demo', canRequest: false },
          cookie,
        ),
      )
    ).status,
    201,
  )
})
test('state changes reject cross-origin requests and stale profile writes', async (t) => {
  const { store, cookie } = await fixture()
  t.after(() => store.close())
  assert.equal(
    (
      await handleRequest(
        store,
        req('requests/spring', 'POST', {}, cookie, { Origin: 'https://other.example' }),
      )
    ).status,
    403,
  )
  assert.equal(
    (
      await handleRequest(
        store,
        new Request('http://lantern.local/api/requests/spring', {
          method: 'POST',
          headers: { Cookie: cookie },
          body: '{}',
        }),
      )
    ).status,
    403,
  )
  assert.equal(
    (
      await handleRequest(
        store,
        req(
          'progress/sintel',
          'POST',
          { itemId: 'sintel', position: 10, duration: 52, completed: false },
          cookie,
          { 'X-Lantern-Profile': 'sofia' },
        ),
      )
    ).status,
    409,
  )
  assert.equal(
    (
      await handleRequest(
        store,
        req('library/scan', 'POST', {}, cookie, { 'X-Lantern-Profile': 'kids' }),
      )
    ).status,
    409,
  )
})

test('a new profile can inherit a restricted household ceiling without widening it', async (t) => {
  const { store, cookie } = await fixture()
  t.after(() => store.close())
  store.run("UPDATE accounts SET age_limit=12,can_request=0 WHERE id='demo-household'")
  const response = await handleRequest(
    store,
    req(
      'profiles/create',
      'POST',
      {
        accountId: 'demo-household',
        name: 'Inherited limits',
        avatar: 'sage',
        ageLimit: null,
        canRequest: false,
        password: 'lantern-demo',
        isManager: true,
      },
      cookie,
    ),
  )
  assert.equal(response.status, 201)
  const result = await response.json(),
    profile = result.profiles.find((p: { name: string }) => p.name === 'Inherited limits')
  assert.equal(profile.ageLimit, 12)
  assert.equal(profile.canRequest, false)
  assert.equal(profile.isManager, false)
})
test('Jellyfin is used only for first-login migration; subsequent authentication is native', async (t) => {
  const store = new Store(':memory:', { jellyfinUrl: 'https://jellyfin.test' })
  t.after(() => store.close())
  const original = globalThis.fetch
  let authentications = 0,
    logouts = 0
  t.after(() => {
    globalThis.fetch = original
  })
  globalThis.fetch = async (input, options) => {
    if (String(input).endsWith('/Sessions/Logout')) {
      logouts++
      return new Response(null, { status: 204 })
    }
    authentications++
    assert.match(
      String((options?.headers as Record<string, string>).Authorization),
      /Client="Lantern migration"/,
    )
    assert.equal(JSON.parse(options!.body as string).Username, 'legacy')
    return Response.json({
      User: { Id: 'upstream-id', Name: 'Legacy user', Policy: { IsAdministrator: true } },
      AccessToken: 'public-fixture-upstream-token',
    })
  }
  const account = await signIn(store, 'legacy', 'fixture-password')
  assert.equal(await signIn(store, 'legacy', 'fixture-password'), account)
  assert.equal(authentications, 1)
  assert.equal(logouts, 1)
  assert.equal(store.one('SELECT is_admin FROM accounts WHERE id=?', account)!.is_admin, 0)
  await assert.rejects(() => signIn(store, 'legacy', 'wrong'), /incorrect/)
  assert.equal(authentications, 1)
  const encoded = JSON.stringify(store.all('SELECT * FROM accounts'))
  assert.ok(!encoded.includes('fixture-password'))
  assert.ok(!encoded.includes('public-fixture-upstream-token'))
  assert.match(encoded, /scrypt:/)
  const owner = await createAccount(store, 'native-owner', 'another-public-test-password', 'Owner')
  assert.equal(store.one('SELECT is_admin FROM accounts WHERE id=?', owner)!.is_admin, 1)
})
test('turning demo off blocks its public credentials and existing demo sessions', async (t) => {
  const { store, device } = await fixture()
  t.after(() => store.close())
  store.options.demo = false
  assert.equal(bootstrap(store, device).accounts.length, 0)
  assert.equal(bootstrap(store, device).profiles.length, 0)
  await assert.rejects(() => signIn(store, 'demo', 'lantern-demo'), /incorrect/)
  assert.throws(() => active(store, device), /not available/)
})
test('range parser covers seeks, suffixes, open ranges and invalid requests', () => {
  assert.deepEqual(parseRange('bytes=3-7', 10), { start: 3, end: 7 })
  assert.deepEqual(parseRange('bytes=3-', 10), { start: 3, end: 9 })
  assert.deepEqual(parseRange('bytes=-3', 10), { start: 7, end: 9 })
  assert.deepEqual(parseRange('bytes=0-1000', 10), { start: 0, end: 9 })
  for (const range of [
    'bytes=10-',
    'bytes=2-1',
    'bytes=-0',
    'bytes=',
    'bytes=0-1,3-4',
    'bytes=100000000000000000000-',
  ])
    assert.throws(() => parseRange(range, 10), /Invalid/)
})
test('filesystem discovery, streaming, subtitle variants and rescans keep catalogue history', async (t) => {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const scratch = await mkdtemp(join(base, 'library-'))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  const root = join(scratch, 'media')
  await mkdir(root)
  await writeFile(join(root, 'Our.Film.2020.mp4'), '0123456789')
  await writeFile(join(root, 'Our.Film.2020.en.srt'), '1\n00:00:00,000 --> 00:00:02,000\nHello\n')
  await writeFile(join(root, 'Our.Film.2020.pt-PT.vtt'), 'WEBVTT\n\n00:00.000 --> 00:02.000\nOlá\n')
  await writeFile(join(root, 'Our.Film.2020.pt-BR.vtt'), 'WEBVTT\n')
  await writeFile(join(root, 'Our.Film.2020.pt.vtt'), 'WEBVTT\n')
  await writeFile(join(scratch, 'outside.mp4'), 'private')
  await symlink(join(scratch, 'outside.mp4'), join(root, 'escape.mp4'))
  const { store, pedro, kids, cookie } = await fixture()
  t.after(() => store.close())
  store.options.mediaRoot = root
  assert.equal((await scanLibrary(store)).files, 1)
  const title = catalogue(store, pedro).find((t) => t.name === 'Our Film')!
  assert.ok(title.available)
  assert.equal(title.ageRating, null)
  assert.deepEqual(title.subtitles.map((s) => s.language).sort(), ['en', 'pt-PT'])
  assert.ok(!catalogue(store, kids).some((t) => t.id === title.id))
  const response = await streamFile(
    store,
    pedro,
    title.fileId!,
    new Request('http://lantern.local', { headers: { Range: 'bytes=3-6' } }),
  )
  assert.equal(response.status, 206)
  assert.equal(response.headers.get('Content-Range'), 'bytes 3-6/10')
  assert.equal(await response.text(), '3456')
  assert.equal(
    (
      await streamFile(
        store,
        pedro,
        title.fileId!,
        new Request('http://lantern.local', { headers: { Range: 'bytes=40-' } }),
      )
    ).status,
    416,
  )
  await assert.rejects(
    () => streamFile(store, kids, title.fileId!, new Request('http://lantern.local')),
    /not available/,
  )
  const sub = await handleRequest(
    store,
    req(
      `subtitles/${title.subtitles.find((s) => s.language === 'en')!.id}`,
      'GET',
      undefined,
      cookie,
    ),
  )
  assert.match(await sub.text(), /WEBVTT[\s\S]*00:00:00\.000/)
  requestTitle(store, pedro, title.id)
  saveProgress(store, pedro, title.id, title.id, 4, 10, false)
  await rename(join(root, 'Our.Film.2020.mp4'), join(scratch, 'removed.mp4'))
  await scanLibrary(store)
  const removed = titleDto(store, pedro, titleRow(store, pedro, title.id))
  assert.equal(removed.available, false)
  assert.equal(removed.position, 4)
  assert.equal(removed.requested, true)
  store.run(
    'UPDATE files SET present=1,path=? WHERE id=?',
    join(scratch, 'outside.mp4'),
    title.fileId!,
  )
  await assert.rejects(
    () => streamFile(store, pedro, title.fileId!, new Request('http://lantern.local')),
    /outside/,
  )
})
test('SQLite state persists across server restarts', async (t) => {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const scratch = await mkdtemp(join(base, 'persistence-'))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  const path = join(scratch, 'lantern.sqlite'),
    store = new Store(path, { demo: true })
  await seedDemo(store)
  const device = await fixtureDevice(store)
  await selectProfile(store, device, 'pedro')
  requestTitle(store, active(store, device), 'wing-it')
  store.close()
  const reopened = new Store(path, { demo: true })
  t.after(() => reopened.close())
  assert.ok(requests(reopened, active(reopened, device)).some((r) => r.title.id === 'wing-it'))
})
