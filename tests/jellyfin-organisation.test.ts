import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { rm } from 'node:fs/promises'
import { JF, SERVER_ID, USERS } from './helpers/jellyfin-migration.ts'
import {
  ENTRY,
  GROUPS,
  migrateEveryone,
  organisationFixture,
  protectedState,
  type OrganisationFixture,
} from './helpers/jellyfin-organisation.ts'
import { DatabaseSync } from 'node:sqlite'
import { id } from '../src/server/store.ts'
import { bindExternalIdentity } from '../src/server/external-identities.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'

const nativeTitle = (f: OrganisationFixture, sourceId: string) => {
  const row = f.store.one(
    "SELECT native_id FROM external_identities WHERE source='jellyfin' AND server_id=? AND external_id=? AND kind IN ('movie','series','episode')",
    SERVER_ID,
    sourceId,
  )
  assert.ok(row, `no exact identity for ${sourceId}`)
  return row.native_id as string
}

async function prepared(t: Parameters<typeof organisationFixture>[0]) {
  const f = await organisationFixture(t)
  const profiles = await migrateEveryone(f)
  const sessions = {
    pedro: f.ownerRaw,
    sofia: await f.session(
      f.store.one('SELECT account_id FROM profiles WHERE id=?', profiles.sofia)!.account_id,
      profiles.sofia,
    ),
    kid: await f.session(f.accountId, profiles.kid),
  }
  const as = (who: keyof typeof sessions, path: string, method = 'GET', body?: unknown) =>
    f.callAs(sessions[who], profiles[who], path, method, body)
  return { f, profiles, as }
}

const titles = (playlist: any) =>
  playlist.entries.map((e: any) => (e.episode ? `${e.title.name}/${e.episode.name}` : e.title.name))

test('baseline: the earlier migration leaves no native groups and no route for them', async (t) => {
  const { f, profiles } = await prepared(t)
  assert.equal(Number(f.store.one('SELECT COUNT(*) n FROM collections')!.n), 0)
  const report = await f.call(
    `manage/jellyfin-migration/migrations/${
      f.store.one('SELECT id FROM jellyfin_migrations')!.id
    }/report`,
  )
  assert.ok(report.body.limits.some((l: string) => /Collections, playlists/.test(l)))
  const status = await f.call(f.base)
  assert.equal(status.status, 200, 'the organisation move is reachable')
  const lists = await f.callAs(f.ownerRaw, profiles.pedro, 'playlists')
  assert.equal(lists.status, 200, 'native playlists are reachable')
})

test('a reviewed move creates private native collections and ordered playlists from exact identities only', async (t) => {
  const { f, profiles, as } = await prepared(t)
  const native = await f.call('collections', 'POST', { name: 'Favourites', description: 'mine' })
  assert.equal(native.status, 200)
  const before = protectedState(f.store)
  f.source.log.length = 0
  const view = await f.start()
  assert.deepEqual(
    view.people.map((p: any) => [p.sourceName, p.target?.profileId ?? null]),
    [
      ['guest', null],
      ['kid', profiles.kid],
      ['old', null],
      ['pedro', profiles.pedro],
      ['sofia', profiles.sofia],
    ],
  )
  const villeneuve = await f.group(view.id, 'Denis Villeneuve')
  assert.equal(villeneuve.audience, 5, 'every person who can open it in Jellyfin')
  const pedroMembers = await f.members(view.id, 'Denis Villeneuve', 'pedro')
  assert.deepEqual(
    pedroMembers.map((m: any) => [m.name, m.outcome]),
    [
      ['Blade Runner 2049', 'attach'],
      ['Arrival', 'attach'],
      ['Heat', 'unproven'],
      ['Show One', 'attach'],
      ['Pilot', 'episode-in-collection'],
    ],
    'Heat exists in Lantern with the same name and year but has no exact identity',
  )
  const sofiaMembers = await f.members(view.id, 'Denis Villeneuve', 'sofia')
  assert.deepEqual(
    sofiaMembers.map((m: any) => m.name),
    ['Blade Runner 2049', 'Arrival', 'Heat'],
    'Jellyfin already hid the series from sofia; Lantern never asks for more',
  )
  const mix = await f.members(view.id, 'Pedro mix', 'pedro')
  assert.deepEqual(
    mix.map((m: any) => [m.name, m.entryKey, m.outcome]),
    [
      ['Second', `${ENTRY(1)}:1`, 'attach'],
      ['Blade Runner 2049', `${ENTRY(2)}:1`, 'attach'],
      ['Second', `${ENTRY(1)}:2`, 'attach'],
      ['Double', `${ENTRY(3)}:1`, 'unproven'],
      ['Arrival', `${ENTRY(4)}:1`, 'attach'],
    ],
    'the multi-episode file is reported, never guessed, and the repeat stays',
  )
  assert.equal((await f.plan(view.id, 'Favourites', 'pedro')).nativeName, 'Favourites (Jellyfin)')
  assert.equal((await f.plan(view.id, 'Songs', 'pedro')).outcome, 'unsupported-media')
  const family = await f.group(view.id, 'Family night')
  assert.deepEqual(
    family.plans.map((p: any) => [p.personName, p.decision, p.shared]),
    [
      ['pedro', 'skip', true],
      ['sofia', 'skip', true],
    ],
    'a shared playlist moves to nobody until people are chosen',
  )
  assert.equal(
    (await f.choose(view.id, 'Family night', 'sofia', 'import')).status,
    200,
    'explicit narrower sharing',
  )
  const kidPicks = await f.members(view.id, 'Kid picks', 'kid')
  assert.deepEqual(
    kidPicks.map((m: any) => [m.name, m.outcome]),
    [
      ['Kids Film', 'attach'],
      ['Edited Film', 'hidden-for-profile'],
    ],
  )
  const reviewed = await f.view(view.id)
  assert.equal(reviewed.canConfirm, true)
  const done = await f.confirm(reviewed)
  assert.equal(done.state, 'completed', JSON.stringify(done))

  const applied = await f.plan(view.id, 'Pedro mix', 'pedro')
  assert.deepEqual([applied.applied, applied.added], ['created', 4])
  const pedroLists = (await as('pedro', 'playlists')).body
  assert.deepEqual(
    pedroLists.map((p: any) => [p.name, p.count]),
    [['Pedro mix', 4]],
  )
  const mixed = (await as('pedro', `playlists/${pedroLists[0].id}`)).body
  assert.deepEqual(titles(mixed), [
    'Show One/Episode 2',
    'Blade Runner 2049',
    'Show One/Episode 2',
    'Arrival',
  ])
  assert.deepEqual(
    mixed.entries.map((e: any) => e.position),
    [1, 2, 3, 4],
  )
  assert.equal(mixed.entries[0].episode.id, nativeTitle(f, JF.ep2))
  assert.notEqual(mixed.entries[0].id, mixed.entries[2].id, 'repeats are separate entries')

  const pedroCollections = (await as('pedro', 'collections')).body
  assert.deepEqual(pedroCollections.map((c: any) => c.name).sort(), [
    'Denis Villeneuve',
    'Favourites',
    'Favourites (Jellyfin)',
  ])
  const nativeFavourites = pedroCollections.find((c: any) => c.name === 'Favourites')
  assert.equal(nativeFavourites.count, 0, 'the same name never merges into a native collection')
  assert.equal(nativeFavourites.description, 'mine')
  const vil = pedroCollections.find((c: any) => c.name === 'Denis Villeneuve')
  const vilDetails = (await as('pedro', `collections/${vil.id}`)).body
  assert.deepEqual(
    vilDetails.titles.map((t: any) => t.id),
    [nativeTitle(f, JF.blade), nativeTitle(f, JF.arrival), nativeTitle(f, JF.show)],
  )
  const heatTitle = f.store.one("SELECT id FROM titles WHERE name='Heat'")
  assert.ok(heatTitle, 'Lantern has its own Heat title')
  assert.ok(!vilDetails.titles.some((t: any) => t.id === heatTitle!.id))

  const sofiaCollections = (await as('sofia', 'collections')).body
  assert.deepEqual(
    sofiaCollections.map((c: any) => [c.name, c.count]).sort(),
    [
      ['Denis Villeneuve', 2],
      ['Favourites', 2],
    ].sort(),
  )
  const sofiaLists = (await as('sofia', 'playlists')).body
  assert.deepEqual(
    sofiaLists.map((p: any) => p.name),
    ['Family night'],
  )
  assert.equal(
    (await as('pedro', 'playlists')).body.some((p: any) => p.name === 'Family night'),
    false,
    'pedro was not chosen for the shared playlist',
  )
  const kidLists = (await as('kid', 'playlists')).body
  assert.deepEqual(
    kidLists.map((p: any) => [p.name, p.count]),
    [['Kid picks', 1]],
  )
  const kidCollections = (await as('kid', 'collections')).body
  for (const c of kidCollections) {
    const details = (await as('kid', `collections/${c.id}`)).body
    for (const title of details.titles) assert.ok(title.ageRating != null && title.ageRating <= 10)
  }

  const after = protectedState(f.store)
  assert.deepEqual(
    after,
    before,
    'no viewing, favourites, requests, notifications, jobs or accounts',
  )
  assert.ok(f.source.log.length > 0)
  assert.deepEqual([...new Set(f.source.log.map((l) => l.method))], ['GET'])
  assert.ok(f.jellyfin.log.every((l) => l.method === 'GET'))
  assert.ok(
    f.source.log.every(
      (l) => !/Users\/[a-f0-9]{32}\/Policy|Sessions|Playlists\/[a-f0-9]{32}\/Users/.test(l.path),
    ),
  )
  const raw = JSON.stringify(
    f.store.all(
      "SELECT * FROM jellyfin_organisation_people UNION ALL SELECT run_id,ref,source_id,kind,name,media_type,'' FROM jellyfin_organisation_groups",
    ),
  )
  assert.ok(!raw.includes('fixtureMigrationApiKey'))
})

test('native edits, order and removals survive a second move; only new source entries are added', async (t) => {
  const { f, profiles, as } = await prepared(t)
  const first = await f.start()
  assert.equal((await f.choose(first.id, 'Family night', 'sofia', 'import')).status, 200)
  await f.confirm(await f.view(first.id))
  const [mix] = (await as('pedro', 'playlists')).body
  let playlist = (await as('pedro', `playlists/${mix.id}`)).body
  const [second, blade, repeat, arrival] = playlist.entries
  playlist = (
    await as('pedro', `playlists/${mix.id}/entries/${arrival.id}/move`, 'POST', {
      before: second.id,
      revision: playlist.revision,
    })
  ).body
  playlist = (
    await as('pedro', `playlists/${mix.id}/entries/${repeat.id}/remove`, 'POST', {
      revision: playlist.revision,
    })
  ).body
  playlist = (
    await as('pedro', `playlists/${mix.id}`, 'POST', {
      name: 'My evening',
      description: 'renamed in Lantern',
      revision: playlist.revision,
    })
  ).body
  assert.deepEqual(titles(playlist), ['Arrival', 'Show One/Episode 2', 'Blade Runner 2049'])
  const kidList = (await as('kid', 'playlists')).body[0]
  assert.equal(
    (await as('kid', `playlists/${kidList.id}/delete`, 'POST', { revision: kidList.revision }))
      .status,
    200,
  )
  const vil = (await as('pedro', 'collections')).body.find(
    (c: any) => c.name === 'Denis Villeneuve',
  )
  await as('pedro', `collections/${vil.id}/titles/${nativeTitle(f, JF.arrival)}`, 'POST', {
    included: false,
  })
  const group = f.source.groups.find((g) => g.id === GROUPS.pedroMix)!
  group.members.push({ itemId: JF.kids, entryId: ENTRY(5) })
  f.source.groups.find((g) => g.id === GROUPS.villeneuve)!.members.push({ itemId: JF.edited })

  const again = await f.start()
  assert.equal((await f.plan(again.id, 'Pedro mix', 'pedro')).outcome, 'update')
  assert.deepEqual(
    (await f.members(again.id, 'Pedro mix', 'pedro')).map((m: any) => m.outcome),
    ['kept', 'kept', 'removed-in-lantern', 'unproven', 'kept', 'attach'],
  )
  assert.equal((await f.plan(again.id, 'Kid picks', 'kid')).outcome, 'removed-in-lantern')
  const shared = await f.group(again.id, 'Family night')
  assert.deepEqual(
    shared.plans.map((p: any) => [p.personName, p.decision, p.outcome]),
    [
      ['pedro', 'skip', 'skip'],
      ['sofia', 'import', 'unchanged'],
    ],
    'a copy moved earlier keeps receiving new entries; nobody new is added',
  )
  assert.deepEqual(
    (await f.members(again.id, 'Denis Villeneuve', 'pedro')).map((m: any) => [m.name, m.outcome]),
    [
      ['Blade Runner 2049', 'kept'],
      ['Arrival', 'removed-in-lantern'],
      ['Heat', 'unproven'],
      ['Show One', 'kept'],
      ['Pilot', 'episode-in-collection'],
      ['Edited Film', 'attach'],
    ],
  )
  const done = await f.confirm(await f.view(again.id))
  assert.equal(done.state, 'completed')
  const final = (await as('pedro', `playlists/${mix.id}`)).body
  assert.equal(final.name, 'My evening')
  assert.equal(final.description, 'renamed in Lantern')
  assert.deepEqual(titles(final), [
    'Arrival',
    'Show One/Episode 2',
    'Blade Runner 2049',
    'Kids Film',
  ])
  assert.equal((await as('pedro', 'playlists')).body.length, 1, 'no duplicate playlist')
  assert.equal((await as('kid', 'playlists')).body.length, 0, 'a deleted playlist stays deleted')
  const vilAfter = (await as('pedro', `collections/${vil.id}`)).body
  assert.deepEqual(
    vilAfter.titles.map((t: any) => t.id),
    [nativeTitle(f, JF.blade), nativeTitle(f, JF.show), nativeTitle(f, JF.edited)],
  )
  assert.equal(
    (await as('pedro', 'collections')).body.filter((c: any) => c.name.startsWith('Denis')).length,
    1,
  )
  const third = await f.start()
  assert.equal((await f.plan(third.id, 'Pedro mix', 'pedro')).outcome, 'unchanged')
  void profiles
})

test('steps, confirmation and lost replies are idempotent and concurrent steps cannot both run', async (t) => {
  const { f, as } = await prepared(t)
  const started = await f.call(`${f.base}/runs`, 'POST', {})
  assert.equal(started.status, 201)
  assert.equal((await f.call(`${f.base}/runs`, 'POST', {})).status, 409, 'one active move')
  const first = await f.step(started.body.id, 1)
  assert.equal(first.status, 200)
  const replay = await f.step(started.body.id, 1)
  assert.equal(replay.body.duplicate, true)
  assert.equal((await f.step(started.body.id, 3)).status, 409)
  const view = await f.drive(started.body.id)
  const confirmed = await f.call(`${f.base}/runs/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200)
  const again = await f.call(`${f.base}/runs/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  assert.equal(again.body.duplicate, true)
  let current = again.body.run
  const racing = await Promise.all([
    f.step(view.id, current.step + 1),
    f.step(view.id, current.step + 1),
  ])
  assert.deepEqual(racing.map((r) => r.status).sort(), [200, 409])
  current = await f.view(view.id)
  const lost = await f.step(view.id, current.step + 1)
  assert.equal(lost.status, 200)
  const retried = await f.step(view.id, current.step + 1)
  assert.equal(retried.body.duplicate, true, 'a lost reply replays the recorded result')
  const done = await f.drive(view.id)
  assert.equal(done.state, 'completed')
  const lists = (await as('pedro', 'playlists')).body
  assert.equal(lists.length, 1)
  assert.equal(lists[0].count, 4)
  assert.equal(
    Number(f.store.one('SELECT COUNT(*) n FROM jellyfin_organisation_links')!.n),
    done.summary.create,
  )
})

test('source, server and target changes between review, confirmation and apply refuse instead of guessing', async (t) => {
  const { f, profiles, as } = await prepared(t)
  const view = await f.start()
  f.store.run('UPDATE profiles SET age_limit=6 WHERE id=?', profiles.sofia)
  const stale = await f.call(`${f.base}/runs/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  assert.equal(stale.status, 409, 'a stricter age limit changes the reviewed plan')
  f.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', profiles.sofia)
  const fresh = await f.view(view.id)
  assert.equal(fresh.digest, view.digest)
  f.source.groups.find((g) => g.id === GROUPS.pedroMix)!.members.reverse()
  const confirmed = await f.call(`${f.base}/runs/${view.id}/confirm`, 'POST', {
    digest: fresh.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200)
  f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', profiles.sofia)
  f.store.run('UPDATE titles SET age_rating=12 WHERE id=?', nativeTitle(f, JF.kids))
  const done = await f.drive(view.id)
  assert.equal(done.state, 'completed')
  assert.equal((await f.plan(view.id, 'Pedro mix', 'pedro')).applied, 'changed-in-jellyfin')
  assert.equal((await as('pedro', 'playlists')).body.length, 0, 'nothing reordered or guessed')
  assert.equal((await f.plan(view.id, 'Denis Villeneuve', 'sofia')).applied, 'target-changed')
  assert.equal((await f.plan(view.id, 'Kid picks', 'kid')).applied, 'refused')
  assert.equal(
    (await as('kid', 'playlists')).body.length,
    0,
    'an entry hidden after the review is not written',
  )
  assert.equal(
    Number(f.store.one('SELECT COUNT(*) n FROM playlists WHERE profile_id=?', profiles.kid)!.n),
    0,
  )
  assert.equal(
    Number(f.store.one('SELECT COUNT(*) n FROM collections WHERE profile_id=?', profiles.sofia)!.n),
    0,
  )
  const next = await f.start()
  f.jellyfin.serverId = 'ffffffffffffffffffffffffffffffff'
  const moved = await f.call(`${f.base}/runs/${next.id}/confirm`, 'POST', {
    digest: next.digest,
    acknowledge: true,
  })
  assert.equal(moved.status, 409)
  assert.equal((await f.view(next.id)).state, 'stale')
})

test('profile scope, age and ownership apply to groupings and every entry without leaking hidden members', async (t) => {
  const { f, profiles, as } = await prepared(t)
  const view = await f.start()
  assert.equal(
    (
      await f.call(
        `${f.base}/runs/${view.id}/groups/${(await f.group(view.id, 'Pedro mix')).ref}/plans/${
          view.people.find((p: any) => p.sourceName === 'sofia').ref
        }`,
        'POST',
        { decision: 'import' },
      )
    ).status,
    404,
    'a playlist sofia could not open in Jellyfin can never be given to her',
  )
  const claim = await f.call(
    `${f.base}/runs/${view.id}/people/${view.people.find((p: any) => p.sourceName === 'guest').ref}`,
    'POST',
    { decision: { kind: 'profile', profileId: profiles.sofia } },
  )
  assert.equal(claim.status, 409, 'a profile bound to another Jellyfin person cannot be claimed')
  await f.confirm(await f.view(view.id))
  const [mix] = (await as('pedro', 'playlists')).body
  for (const source of [JF.show, JF.arrival])
    f.store.run('UPDATE titles SET age_rating=12 WHERE id=?', nativeTitle(f, source))
  f.store.run('UPDATE titles SET age_rating=18 WHERE id=?', nativeTitle(f, JF.blade))
  f.store.run('UPDATE profiles SET age_limit=16 WHERE id=?', profiles.pedro)
  const narrowed = (await as('pedro', `playlists/${mix.id}`)).body
  assert.deepEqual(titles(narrowed), ['Show One/Episode 2', 'Show One/Episode 2', 'Arrival'])
  assert.ok(!JSON.stringify(narrowed).includes(nativeTitle(f, JF.blade)))
  assert.deepEqual(
    narrowed.entries.map((e: any) => e.position),
    narrowed.entries.map((_: any, i: number) => i + 1),
    'no positional gap reveals a hidden entry',
  )
  assert.equal((await as('pedro', 'playlists')).body[0].count, narrowed.entries.length)
  const hiddenId = f.store.one(
    'SELECT id FROM playlist_entries WHERE playlist_id=? AND title_id=?',
    mix.id,
    nativeTitle(f, JF.blade),
  )!.id
  assert.equal(
    (
      await as('pedro', `playlists/${mix.id}/entries/${hiddenId}/remove`, 'POST', {
        revision: narrowed.revision,
      })
    ).status,
    404,
    'a hidden entry cannot be addressed',
  )
  assert.equal((await as('sofia', `playlists/${mix.id}`)).status, 404, 'playlists are private')
  assert.equal(
    (await as('sofia', `playlists/${mix.id}/delete`, 'POST', { revision: 1 })).status,
    404,
  )
  f.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', profiles.pedro)
  assert.equal((await as('pedro', `playlists/${mix.id}`)).body.entries.length, 4)
})

test('limits and unreadable or changing source pages are refused explicitly, never truncated', async (t) => {
  const { f, as } = await prepared(t)
  const big = f.source.groups.find((g) => g.id === GROUPS.villeneuve)!
  big.members = Array.from({ length: 1001 }, () => ({ itemId: JF.blade }))
  f.source.totalDrift = GROUPS.pedroMix
  const view = await f.start()
  assert.equal(
    (await f.plan(view.id, 'Denis Villeneuve', 'pedro')).outcome,
    'too-large-in-jellyfin',
  )
  assert.equal((await f.plan(view.id, 'Pedro mix', 'pedro')).outcome, 'changed-while-reading')
  f.source.totalDrift = null
  await f.call(`${f.base}/runs/${view.id}/cancel`, 'POST', {})
  f.source.overflow = 'groups'
  const started = await f.call(`${f.base}/runs`, 'POST', {})
  let reply
  for (let n = 1; n < 10; n++) {
    reply = await f.step(started.body.id, n)
    if (reply.status !== 200) break
  }
  assert.equal(reply!.status, 502, 'a page longer than requested is unreadable')
  assert.equal((await f.view(started.body.id)).state, 'inventory')
  f.source.overflow = null
  const resumed = await f.drive(started.body.id)
  assert.equal(resumed.state, 'review')
  assert.equal((await as('pedro', 'playlists')).body.length, 0)
})

test('a restored backup stops an unfinished move and keeps provenance so nothing is duplicated', async (t) => {
  const { f, as } = await prepared(t)
  const first = await f.start()
  await f.confirm(first)
  const pending = await f.start()
  const backup = join(f.root, 'backup')
  await createBackup({ database: join(f.root, 'lantern.sqlite'), destination: backup })
  const result = await restoreBackup({ source: backup, destination: join(f.root, 'restored') })
  const restored = new DatabaseSync(result.database)
  t.after(async () => {
    restored.close()
    await rm(backup, { recursive: true, force: true })
  })
  const one = (sql: string, ...values: string[]) =>
    restored.prepare(sql).get(...values) as Record<string, any>
  assert.equal(
    one('SELECT state FROM jellyfin_organisation_runs WHERE id=?', pending.id).state,
    'stale',
  )
  assert.equal(
    one('SELECT active FROM jellyfin_organisation_runs WHERE id=?', pending.id).active,
    null,
  )
  assert.equal(Number(one('SELECT COUNT(*) n FROM playlists').n), 2)
  assert.equal(
    Number(one('SELECT COUNT(*) n FROM jellyfin_organisation_entries').n),
    Number(f.store.one('SELECT COUNT(*) n FROM jellyfin_organisation_entries')!.n),
  )
  assert.equal((await as('pedro', 'playlists')).body.length, 1)
})

test('a profile that another Jellyfin person acquires after confirmation is refused at apply', async (t) => {
  const { f } = await prepared(t)
  const target = id()
  f.store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,'Spare','sage',0)",
    target,
    f.accountId,
  )
  const view = await f.start()
  const pedro = view.people.find((p: any) => p.sourceName === 'pedro')
  const chosen = await f.call(`${f.base}/runs/${view.id}/people/${pedro.ref}`, 'POST', {
    decision: { kind: 'profile', profileId: target },
  })
  assert.equal(chosen.status, 200, JSON.stringify(chosen.body))
  const reviewed = await f.view(view.id)
  const confirmed = await f.call(`${f.base}/runs/${view.id}/confirm`, 'POST', {
    digest: reviewed.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200)
  bindExternalIdentity(f.store, {
    source: 'jellyfin',
    serverId: SERVER_ID,
    kind: 'user',
    externalId: USERS.guest,
    nativeId: target,
  })
  const done = await f.drive(view.id)
  assert.equal(done.state, 'completed')
  assert.equal((await f.plan(view.id, 'Pedro mix', 'pedro')).applied, 'target-changed')
  assert.equal(
    Number(f.store.one('SELECT COUNT(*) n FROM playlists WHERE profile_id=?', target)!.n),
    0,
    'nothing of pedro lands in a profile proven to belong to another Jellyfin person',
  )
  assert.equal(
    Number(f.store.one('SELECT COUNT(*) n FROM collections WHERE profile_id=?', target)!.n),
    0,
  )
})

test('a reviewed collection member removed in Lantern before apply stays removed on the next move', async (t) => {
  const { f, as } = await prepared(t)
  await f.confirm(await f.start())
  const vil = (await as('pedro', 'collections')).body.find(
    (c: any) => c.name === 'Denis Villeneuve',
  )
  const edited = nativeTitle(f, JF.edited)
  assert.equal(
    (await as('pedro', `collections/${vil.id}/titles/${edited}`, 'POST', { included: true }))
      .status,
    200,
  )
  f.source.groups.find((g) => g.id === GROUPS.villeneuve)!.members.push({ itemId: JF.edited })
  const second = await f.start()
  assert.equal(
    (await f.members(second.id, 'Denis Villeneuve', 'pedro')).find(
      (m: any) => m.sourceId === JF.edited,
    ).outcome,
    'already-in-lantern',
  )
  const confirmed = await f.call(`${f.base}/runs/${second.id}/confirm`, 'POST', {
    digest: second.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200)
  await as('pedro', `collections/${vil.id}/titles/${edited}`, 'POST', { included: false })
  assert.equal((await f.drive(second.id)).state, 'completed')
  const third = await f.start()
  assert.equal(
    (await f.members(third.id, 'Denis Villeneuve', 'pedro')).find(
      (m: any) => m.sourceId === JF.edited,
    ).outcome,
    'removed-in-lantern',
  )
  await f.confirm(await f.view(third.id))
  assert.equal(
    (await as('pedro', `collections/${vil.id}`)).body.titles.some((t: any) => t.id === edited),
    false,
    'a removal made while the move was pending is never undone',
  )
})
