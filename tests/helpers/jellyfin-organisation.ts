import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { digest, type Store } from '../../src/server/store.ts'
import { JF, KEY, MOVIES, SHOWS, USERS, migrationFixture } from './jellyfin-migration.ts'

const hex = (n: number) => n.toString(16).padStart(32, '0')

export const GROUPS = {
  villeneuve: hex(0xbb01),
  favourites: hex(0xbb02),
  pedroMix: hex(0xcc01),
  family: hex(0xcc02),
  songs: hex(0xcc03),
  kidPicks: hex(0xcc04),
  open: hex(0xcc05),
}
export const ENTRY = (n: number) => hex(0xee00 + n)
export const SONG = hex(0xdd01)

type Member = { itemId: string; entryId?: string }
type SourceGroup = {
  id: string
  kind: 'BoxSet' | 'Playlist'
  name: string
  mediaType?: string
  owner?: string
  shares?: string[]
  open?: boolean
  members: Member[]
}

export function sourceGroups(): SourceGroup[] {
  return [
    {
      id: GROUPS.villeneuve,
      kind: 'BoxSet',
      name: 'Denis Villeneuve',
      members: [
        { itemId: JF.blade },
        { itemId: JF.arrival },
        { itemId: JF.heat },
        { itemId: JF.show },
        { itemId: JF.ep1 },
      ],
    },
    {
      id: GROUPS.favourites,
      kind: 'BoxSet',
      name: 'Favourites',
      members: [{ itemId: JF.edited }, { itemId: JF.kids }],
    },
    {
      id: GROUPS.pedroMix,
      kind: 'Playlist',
      name: 'Pedro mix',
      mediaType: 'Video',
      owner: USERS.pedro,
      members: [
        { itemId: JF.ep2, entryId: ENTRY(1) },
        { itemId: JF.blade, entryId: ENTRY(2) },
        { itemId: JF.ep2, entryId: ENTRY(1) },
        { itemId: JF.ep3, entryId: ENTRY(3) },
        { itemId: JF.arrival, entryId: ENTRY(4) },
      ],
    },
    {
      id: GROUPS.family,
      kind: 'Playlist',
      name: 'Family night',
      mediaType: 'Video',
      owner: USERS.pedro,
      shares: [USERS.sofia],
      members: [
        { itemId: JF.kids, entryId: ENTRY(10) },
        { itemId: JF.blade, entryId: ENTRY(11) },
      ],
    },
    {
      id: GROUPS.songs,
      kind: 'Playlist',
      name: 'Songs',
      mediaType: 'Audio',
      owner: USERS.pedro,
      members: [{ itemId: SONG, entryId: ENTRY(20) }],
    },
    {
      id: GROUPS.kidPicks,
      kind: 'Playlist',
      name: 'Kid picks',
      mediaType: 'Video',
      owner: USERS.kid,
      members: [
        { itemId: JF.kids, entryId: ENTRY(30) },
        { itemId: JF.edited, entryId: ENTRY(31) },
        { itemId: JF.adult, entryId: ENTRY(32) },
      ],
    },
  ]
}

const EXTRA_ITEMS: Record<string, { Type: string; Name: string }> = {
  [SONG]: { Type: 'Audio', Name: 'A song' },
}

export type Logged = { method: string; path: string }

export async function organisationFixture(
  t: Pick<TestContext, 'after'>,
  options: { media?: (path: string) => Promise<void> } = {},
) {
  let upstream = 0
  const source = {
    groups: sourceGroups(),
    log: [] as Logged[],
    hiddenFrom: new Map<string, Set<string>>([
      [USERS.sofia, new Set([JF.show, JF.ep1, JF.ep2, JF.ep3])],
      [USERS.kid, new Set([JF.adult])],
    ]),
    overflow: null as string | null,
    totalDrift: null as string | null,
    failNext: null as RegExp | null,
  }
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const url = new URL(request.url!, 'http://fixture')
    const path = url.pathname.replace(/^\/jf/, '')
    source.log.push({ method: request.method!, path: `${path}${url.search}` })
    const send = (status: number, value?: unknown) => {
      response.statusCode = status
      if (value !== undefined) {
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify(value))
      } else response.end()
    }
    if (source.failNext?.test(path)) {
      source.failNext = null
      return send(503)
    }
    const userId = url.searchParams.get('userId')
    const groupsQuery =
      path === '/Items' && url.searchParams.get('IncludeItemTypes') === 'BoxSet,Playlist'
    const boxSetQuery = path === '/Items' && url.searchParams.get('ParentId')
    const playlistQuery = /^\/Playlists\/([a-f0-9]{32})\/Items$/.exec(path)
    if (groupsQuery || boxSetQuery || playlistQuery) {
      if (request.method !== 'GET') return send(405)
      if (!String(request.headers.authorization).includes(`Token="${KEY}"`)) return send(401)
      if (!userId) return send(400)
      const hidden = source.hiddenFrom.get(userId) ?? new Set<string>()
      const sees = (itemId: string) => !hidden.has(itemId)
      const canOpen = (g: SourceGroup) =>
        g.kind === 'BoxSet'
          ? g.members.length === 0 || g.members.some((m) => sees(m.itemId))
          : !!g.open || g.owner === userId || (g.shares ?? []).includes(userId)
      const page = (items: unknown[], key: string) => {
        const start = Number(url.searchParams.get('StartIndex') ?? 0),
          limit = Number(url.searchParams.get('Limit') ?? 100)
        const total = source.totalDrift === key ? items.length + 1 : items.length
        const slice = items.slice(start, start + limit)
        while (source.overflow === key && slice.length && slice.length <= limit)
          slice.push(slice[slice.length - 1])
        return send(200, { Items: slice, TotalRecordCount: total, StartIndex: start })
      }
      if (groupsQuery)
        return page(
          source.groups
            .filter(canOpen)
            .sort((a, b) => (a.name < b.name ? -1 : 1))
            .map((g) => ({
              Id: g.id,
              Type: g.kind,
              Name: g.name,
              ...(g.kind === 'Playlist' ? { MediaType: g.mediaType ?? 'Video' } : {}),
            })),
          'groups',
        )
      const groupId = playlistQuery ? playlistQuery[1] : url.searchParams.get('ParentId')!
      const group = source.groups.find(
        (g) => g.id === groupId && g.kind === (playlistQuery ? 'Playlist' : 'BoxSet'),
      )
      if (!group) return send(404)
      if (!canOpen(group)) return send(403)
      const items = group.members
        .filter((m) => sees(m.itemId))
        .map((m) => {
          const item = itemDto(m.itemId)
          return {
            ...item,
            ...(playlistQuery ? { PlaylistItemId: m.entryId ?? m.itemId } : {}),
          }
        })
      return page(items, groupId)
    }
    const forwarded = await fetch(`http://127.0.0.1:${upstream}${url.pathname}${url.search}`, {
      method: request.method,
      headers: {
        ...(request.headers.authorization ? { Authorization: request.headers.authorization } : {}),
        ...(request.headers['content-type']
          ? { 'Content-Type': String(request.headers['content-type']) }
          : {}),
      },
      ...(['GET', 'HEAD'].includes(request.method!) ? {} : { body: Buffer.concat(chunks) }),
    })
    response.statusCode = forwarded.status
    const type = forwarded.headers.get('content-type')
    if (type) response.setHeader('Content-Type', type)
    response.end(Buffer.from(await forwarded.arrayBuffer()))
  })
  let catalogue: Record<string, unknown>[] = []
  const itemDto = (itemId: string) => {
    const found = catalogue.find((i) => i.Id === itemId)
    if (found)
      return {
        Id: found.Id,
        Type: found.Type,
        Name: found.Name,
        ...(found.SeriesName ? { SeriesName: found.SeriesName } : {}),
        ...(found.ParentIndexNumber != null ? { ParentIndexNumber: found.ParentIndexNumber } : {}),
        ...(found.IndexNumber != null ? { IndexNumber: found.IndexNumber } : {}),
        Path: found.Path,
        ServerId: found.ServerId,
      }
    return { Id: itemId, ...EXTRA_ITEMS[itemId] }
  }
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections()
        server.close(() => r())
      }),
  )
  const port = (server.address() as { port: number }).port
  const f = await migrationFixture(t, {
    ...options,
    storeOptions: {
      metadataSources: {
        jellyfin: {
          url: `http://127.0.0.1:${port}/jf`,
          apiKey: KEY,
          libraries: JSON.stringify([
            { library: 'films', path: MOVIES },
            { library: 'series', path: SHOWS },
          ]),
        },
      },
    },
  })
  upstream = f.port
  catalogue = f.jellyfin.items as Record<string, unknown>[]
  const base = 'manage/jellyfin-organisation'
  const step = (runId: string, number: number) =>
    f.call(`${base}/runs/${runId}/steps`, 'POST', { step: number })
  const drive = async (runId: string) => {
    let view = (await f.call(`${base}/runs/${runId}`)).body
    for (let guard = 0; guard < 500 && ['inventory', 'applying'].includes(view.state); guard++) {
      const result = await step(runId, view.step + 1)
      if (result.status !== 200)
        throw new Error(`step failed ${result.status} ${JSON.stringify(result.body)}`)
      view = result.body.run
    }
    return view
  }
  const start = async () => {
    const started = await f.call(`${base}/runs`, 'POST', {})
    assert.equal(started.status, 201, JSON.stringify(started.body))
    const view = await drive(started.body.id)
    assert.equal(view.state, 'review', JSON.stringify(view))
    return view
  }
  const groups = async (runId: string) => {
    const reply = await f.call(`${base}/runs/${runId}/groups`)
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    return reply.body.groups as any[]
  }
  const group = async (runId: string, name: string) =>
    (await groups(runId)).find((g) => g.name === name)
  const plan = async (runId: string, name: string, person: string) =>
    (await group(runId, name))?.plans.find((p: any) => p.personName === person)
  const members = async (runId: string, name: string, person: string) => {
    const g = await group(runId, name)
    const p = g.plans.find((x: any) => x.personName === person)
    const reply = await f.call(
      `${base}/runs/${runId}/groups/${g.ref}/members?person=${p.personRef}`,
    )
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    return reply.body.members as any[]
  }
  const choose = async (runId: string, name: string, person: string, decision: string) => {
    const g = await group(runId, name)
    const p = g.plans.find((x: any) => x.personName === person)
    return f.call(`${base}/runs/${runId}/groups/${g.ref}/plans/${p.personRef}`, 'POST', {
      decision,
    })
  }
  const confirm = async (view: any) => {
    const reply = await f.call(`${base}/runs/${view.id}/confirm`, 'POST', {
      digest: view.digest,
      acknowledge: true,
    })
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    return drive(view.id)
  }
  const view = async (runId: string) => (await f.call(`${base}/runs/${runId}`)).body
  return {
    ...f,
    migrationDrive: f.drive,
    sourcePort: port,
    source,
    base,
    step,
    drive,
    start,
    groups,
    group,
    plan,
    members,
    choose,
    confirm,
    view,
  }
}

export type OrganisationFixture = Awaited<ReturnType<typeof organisationFixture>>

const userRef = (view: any, name: string) => view.users.find((u: any) => u.name === name).ref

export async function migrateEveryone(f: OrganisationFixture) {
  const started = await f.call('manage/jellyfin-migration/migrations', 'POST', {
    libraries: ['films', 'series'],
  })
  assert.equal(started.status, 201, JSON.stringify(started.body))
  let view = await f.migrationDrive(started.body.id)
  assert.equal(view.state, 'review')
  const decide = async (name: string, decision: unknown) => {
    const reply = await f.call(
      `manage/jellyfin-migration/migrations/${view.id}/users/${userRef(view, name)}`,
      'POST',
      { decision },
    )
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    view = reply.body
  }
  await decide('pedro', { kind: 'profile', profileId: f.owner })
  await decide('sofia', {
    kind: 'new-household',
    username: 'sofia',
    name: 'Sofia',
    acknowledge: true,
  })
  await decide('kid', { kind: 'new-profile', accountId: f.accountId, name: 'Kid' })
  const confirmed = await f.call(
    `manage/jellyfin-migration/migrations/${view.id}/confirm`,
    'POST',
    {
      digest: view.digest,
      acknowledge: true,
    },
  )
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
  const done = await f.migrationDrive(view.id)
  assert.equal(done.state, 'completed', JSON.stringify(done))
  const profileOf = (userId: string) =>
    f.store.one(
      "SELECT native_id FROM external_identities WHERE source='jellyfin' AND kind='user' AND external_id=?",
      userId,
    )!.native_id as string
  return {
    pedro: profileOf(USERS.pedro),
    sofia: profileOf(USERS.sofia),
    kid: profileOf(USERS.kid),
  }
}

export function protectedState(store: Store) {
  const table = (sql: string) => digest(JSON.stringify(store.all(sql)))
  const exists = (name: string) =>
    !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
  return {
    progress: table('SELECT * FROM progress ORDER BY profile_id,item_id'),
    favorites: table('SELECT * FROM favorites ORDER BY profile_id,title_id'),
    watchlist: table('SELECT * FROM watchlist ORDER BY profile_id,title_id'),
    feedback: table('SELECT * FROM recommendation_feedback ORDER BY profile_id,title_id'),
    viewing: table('SELECT * FROM viewing_sessions ORDER BY id'),
    interests: table('SELECT * FROM interests ORDER BY id'),
    titles: table('SELECT * FROM titles ORDER BY id'),
    episodes: table('SELECT * FROM episodes ORDER BY id'),
    files: table('SELECT * FROM files ORDER BY id'),
    accounts: table(
      'SELECT id,username,password,is_admin,disabled,age_limit FROM accounts ORDER BY id',
    ),
    profiles: table('SELECT * FROM profiles ORDER BY id'),
    identities: table(
      'SELECT * FROM external_identities ORDER BY source,server_id,kind,external_id',
    ),
    notifications: table('SELECT * FROM notifications ORDER BY rowid'),
    deliveries: exists('notification_deliveries')
      ? table('SELECT * FROM notification_deliveries ORDER BY id')
      : 'absent',
    downloads: table('SELECT * FROM download_jobs ORDER BY rowid'),
    jobs: table('SELECT * FROM background_jobs ORDER BY rowid'),
  }
}
