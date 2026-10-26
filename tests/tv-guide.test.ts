import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/server/store.ts'
import { selectProfile } from '../src/server/domain.ts'
import {
  refreshTv,
  tvChannel,
  tvGuide,
  classifyChannel,
  favoriteChannel,
} from '../src/server/tv.ts'
import {
  parseXmltvDocument,
  tvManagement,
  setGuideMapping,
  setRatingRule,
} from '../src/server/tv-guide.ts'
import { handleRequest } from '../src/server/http.ts'
import { tvFixture, listing, guideXml } from './helpers/tv.ts'

test('XMLTV preserves declared channels and content ratings without confusing star scores with ages', () => {
  const d = parseXmltvDocument(
    guideXml(
      listing(
        Date.now(),
        null,
        'One',
        '<rating system="age"><value>6+</value></rating><rating><value>PG</value></rating><star-rating><value>9/10</value></star-rating>',
      ) + listing(Date.now() + 3600000, null, 'Two', '<rating system="custom"/>', 'undeclared'),
    ),
  )
  assert.deepEqual(d.channels, [
    { id: 'guide-family', name: 'Family guide' },
    { id: 'undeclared', name: 'undeclared' },
  ])
  assert.deepEqual(d.programmes[0].ratings, [
    { system: 'age', value: '6+' },
    { system: '', value: 'PG' },
  ])
  assert.deepEqual(d.programmes[1].ratings, [{ system: 'custom', value: '' }])
  assert.throws(() => parseXmltvDocument('<tv><channel id="a"/><channel id="a"/></tv>'), /unique/)
  assert.throws(() => parseXmltvDocument(`<tv><channel id="${'x'.repeat(513)}"/></tv>`), /512/)
  assert.throws(
    () =>
      parseXmltvDocument(
        guideXml(
          listing(Date.now(), null, 'Bad', `<rating><value>${'x'.repeat(101)}</value></rating>`),
        ),
      ),
    /100 characters/,
  )
})
function mapping(
  f: Awaited<ReturnType<typeof tvFixture>>,
  mode: 'auto' | 'manual' | 'none' = 'manual',
) {
  return {
    mode,
    guideId: 'guide-family',
    sourceRevision: tvManagement(f.store, f.owner).sourceRevision,
    reason: 'Verified fixture channel listings',
  }
}
test('manual guide mapping repairs mismatched IDs immediately and persists with personal favourites and audit', async (t) => {
  const f = await tvFixture(t, true),
    { store, owner, child, channel } = f
  assert.equal((await tvChannel(store, child, channel.id)).guideStatus, 'unmapped')
  assert.equal((await tvChannel(store, child, channel.id)).playbackAllowed, false)
  favoriteChannel(store, child, channel.id, true)
  const count = f.state.requests.length
  setGuideMapping(store, owner, channel.id, mapping(f))
  assert.equal(f.state.requests.length, count, 'Mapping does not refetch the source')
  assert.equal((await tvChannel(store, child, channel.id)).now?.title, 'Family now')
  assert.equal((await tvChannel(store, child, channel.id)).playbackAllowed, true)
  const management = tvManagement(store, owner)
  assert.equal(management.channels[0].mode, 'manual')
  assert.equal(management.events[0].detail.reason, 'Verified fixture channel listings')
  assert.ok(!JSON.stringify(management).includes(f.origin))
  assert.ok(!JSON.stringify(management).includes('public-provider-fixture'))
  setRatingRule(store, owner, {
    system: 'age',
    value: '6+',
    age: 8,
    reason: 'Fixture classification override retained after restart',
    sourceRevision: management.sourceRevision,
  })
  await refreshTv(store, true)
  assert.equal((await tvGuide(store, child, { favorite: 'true' })).channels[0].id, channel.id)
  const options = { ...store.options }
  store.close()
  const reopened = new Store(f.path, options)
  try {
    assert.equal(tvManagement(reopened, owner).channels[0].guideId, 'guide-family')
    assert.equal(tvManagement(reopened, owner).sourceRevision, management.sourceRevision)
    assert.equal(tvManagement(reopened, owner).ratings.find((r) => r.value === '6+')?.age, 8)
    assert.equal(tvManagement(reopened, owner).events.length, 2)
    assert.equal(
      (await tvGuide(reopened, child, { favorite: 'true' })).channels[0].now?.title,
      'Family now',
    )
  } finally {
    reopened.close()
  }
})
test('programme boundaries mask metadata and deny cached HLS resources, HEAD and backdated guide queries', async (t) => {
  const f = await tvFixture(t),
    { store, owner, child, channel, device, request } = f
  setGuideMapping(store, owner, channel.id, mapping(f))
  await selectProfile(store, device, child.id)
  let now = f.start + 120000
  t.mock.method(Date, 'now', () => now)
  const root = await handleRequest(store, request(`tv/stream/${channel.id}`))
  assert.equal(root.status, 200)
  const variant = (await root.text()).split('\n').find((l) => l.startsWith('/api/'))!
  const media = await handleRequest(store, request(variant.slice(5)))
  assert.equal(media.status, 200)
  const segment = (await media.text()).split('\n').find((l) => l.startsWith('/api/'))!
  assert.equal((await handleRequest(store, request(segment.slice(5)))).status, 200)
  const before = await tvChannel(store, child, channel.id)
  assert.equal(before.accessChangeAt, new Date(f.boundary).toISOString())
  assert.equal(before.next?.title, 'Restricted programme')
  now = f.boundary
  for (const path of [`tv/stream/${channel.id}`, variant.slice(5), segment.slice(5)]) {
    assert.equal((await handleRequest(store, request(path))).status, 403)
    assert.equal((await handleRequest(store, request(path, 'HEAD'))).status, 403)
  }
  const after = await tvChannel(store, child, channel.id)
  assert.equal(after.playbackAllowed, false)
  assert.equal(after.now?.title, 'Restricted programme')
  assert.ok(!JSON.stringify(after).includes('Adult later'))
  assert.equal(after.now?.description, '')
  assert.equal(
    (await tvGuide(store, child, { at: new Date(f.start + 1000).toISOString() })).channels[0]
      .playbackAllowed,
    false,
  )
  await selectProfile(store, device, owner.id)
  assert.equal((await handleRequest(store, request(`tv/stream/${channel.id}`))).status, 200)
  assert.equal((await tvChannel(store, owner, channel.id)).now?.title, 'Adult later')
})
test('unknown and multiple rating systems require explicit review; channel age remains a minimum', async (t) => {
  const f = await tvFixture(t),
    { store, owner, child, channel } = f
  f.state.guide = guideXml(
    listing(
      f.start,
      f.boundary,
      'Mixed',
      '<rating system="age"><value>6+</value></rating><rating system="Provider"><value>FAMILY</value></rating>',
    ),
  )
  await refreshTv(store, true)
  setGuideMapping(store, owner, channel.id, mapping(f))
  assert.equal((await tvChannel(store, child, channel.id)).playbackAllowed, false)
  const rule = {
    system: 'Provider',
    value: 'FAMILY',
    age: 6,
    reason: 'Reviewed provider classification',
    sourceRevision: tvManagement(store, owner).sourceRevision,
  }
  setRatingRule(store, owner, rule)
  assert.equal((await tvChannel(store, child, channel.id)).playbackAllowed, true)
  assert.equal(tvManagement(store, owner, { ratingq: 'family' }).ratings[0].custom, true)
  classifyChannel(store, owner, channel.id, 16)
  assert.equal((await handleRequest(store, f.request(`tv/channel/${channel.id}`))).status, 200)
  await assert.rejects(() => tvChannel(store, child, channel.id), /unavailable/)
  classifyChannel(store, owner, channel.id, 6)
  setRatingRule(store, owner, { ...rule, age: null })
  assert.equal((await tvChannel(store, child, channel.id)).playbackAllowed, false)
  f.state.guide = guideXml(
    listing(
      f.start,
      f.boundary,
      'Missing label',
      '<rating system="age"><value>6+</value></rating><rating system="Provider"/>',
    ),
  )
  await refreshTv(store, true)
  assert.equal((await tvChannel(store, child, channel.id)).playbackAllowed, false)
})
test('programme gaps, unknown end times and overlapping adult slots block restricted playback', async (t) => {
  const f = await tvFixture(t),
    { store, owner, child, channel } = f
  setGuideMapping(store, owner, channel.id, mapping(f))
  for (const programmes of [
    listing(f.boundary, f.boundary + 3600000, 'Future'),
    listing(f.start, null, 'No end'),
    listing(f.start, f.boundary, 'Family') +
      listing(
        f.start + 1000,
        f.boundary,
        'Adult overlap',
        '<rating system="age"><value>18+</value></rating>',
      ),
  ]) {
    f.state.guide = guideXml(programmes)
    await refreshTv(store, true)
    assert.equal((await tvChannel(store, child, channel.id)).playbackAllowed, false)
    assert.equal((await tvChannel(store, owner, channel.id)).playbackAllowed, true)
  }
  setGuideMapping(store, owner, channel.id, mapping(f, 'none'))
  assert.equal((await tvChannel(store, child, channel.id)).playbackAllowed, true)
  assert.equal((await tvChannel(store, child, channel.id)).guideStatus, 'disabled')
})
test('source changes reject stale forms and classifications, invalidate cached URLs and retain preferences', async (t) => {
  const f = await tvFixture(t),
    { store, owner, child, channel, request } = f
  const original = mapping(f)
  setGuideMapping(store, owner, channel.id, original)
  favoriteChannel(store, child, channel.id, true)
  const root = await handleRequest(store, request(`tv/stream/${channel.id}`))
  const variant = (await root.text()).split('\n').find((l) => l.startsWith('/api/'))!
  store.options.iptvGuide = f.origin + '/guide-new.xml'
  assert.throws(() => setGuideMapping(store, owner, channel.id, original), /source changed/)
  await refreshTv(store, true)
  assert.equal(tvManagement(store, owner).channels[0].mode, 'auto')
  assert.equal((await handleRequest(store, request(variant.slice(5)))).status, 403)
  assert.equal((await tvChannel(store, child, channel.id)).playbackAllowed, false)
  setGuideMapping(store, owner, channel.id, mapping(f))
  store.options.iptvPlaylist = f.origin + '/channels-new.m3u'
  f.state.badPlaylist = true
  await refreshTv(store, true)
  assert.equal((await tvChannel(store, owner, channel.id)).available, false)
  assert.throws(() => classifyChannel(store, owner, channel.id, 6), /Refresh/)
  f.state.badPlaylist = false
  await refreshTv(store, true)
  assert.equal(tvManagement(store, owner).channels[0].classificationStale, true)
  await assert.rejects(() => tvChannel(store, child, channel.id), /unavailable/)
  classifyChannel(store, owner, channel.id, 6)
  assert.equal((await tvGuide(store, child, { favorite: 'true' })).channels[0].id, channel.id)
})
test('old root URLs and in-flight manifests cannot bypass source, account or age changes', async (t) => {
  const f = await tvFixture(t),
    { store, owner, child, device, channel, request } = f
  setGuideMapping(store, owner, channel.id, mapping(f))
  const first = await handleRequest(store, request(`tv/stream/${channel.id}`))
  const old = (await first.text()).split('\n').find((l) => l.startsWith('/api/'))!
  f.state.root = '/new-master.m3u8'
  await refreshTv(store, true)
  assert.equal((await handleRequest(store, request(old.slice(5)))).status, 403)
  for (const action of ['profile', 'account', 'source'] as const) {
    await selectProfile(store, device, child.id)
    let ready!: () => void, release!: () => void
    const pending = new Promise<void>((r) => (ready = r)),
      gate = new Promise<void>((r) => (release = r))
    f.state.beforeManifest = async () => {
      ready()
      await gate
    }
    const response = handleRequest(store, request(`tv/stream/${channel.id}`))
    await pending
    if (action === 'profile') await selectProfile(store, device, owner.id)
    if (action === 'account')
      store.run('UPDATE accounts SET age_limit=0 WHERE id=?', owner.accountId)
    if (action === 'source') {
      f.state.root = '/another-master.m3u8'
      await refreshTv(store, true)
    }
    release()
    assert.ok([403, 404, 409].includes((await response).status))
    f.state.beforeManifest = null
    store.run('UPDATE accounts SET age_limit=NULL WHERE id=?', owner.accountId)
  }
})
test('management APIs require a native administrator and exact current source revision', async (t) => {
  const f = await tvFixture(t),
    { store, owner, child, device, channel, request } = f
  const body = { ...mapping(f), channelId: channel.id }
  assert.equal(
    (await handleRequest(store, request('tv/manage/mapping', 'POST', { ...body, reason: 'x' })))
      .status,
    400,
  )
  assert.equal(
    (
      await handleRequest(
        store,
        request('tv/manage/mapping', 'POST', { ...body, sourceRevision: '0'.repeat(32) }),
      )
    ).status,
    409,
  )
  assert.equal((await handleRequest(store, request('tv/manage/mapping', 'POST', body))).status, 200)
  await selectProfile(store, device, child.id)
  assert.equal((await handleRequest(store, request('tv/manage'))).status, 403)
  assert.equal((await handleRequest(store, request('tv/manage/mapping', 'POST', body))).status, 403)
  assert.equal(
    (await handleRequest(store, request('tv/manage/mapping', 'POST', body, owner.id))).status,
    409,
  )
  const cross = new Request(request('tv/manage/mapping', 'POST', body), {
    headers: {
      ...Object.fromEntries(request('tv/manage/mapping', 'POST', body).headers),
      Origin: 'http://untrusted.invalid',
    },
  })
  assert.equal((await handleRequest(store, cross)).status, 403)
})
test('failed refresh retains known guide and mappings without repeatedly hammering the provider', async (t) => {
  const f = await tvFixture(t),
    { store, owner, child, channel } = f
  setGuideMapping(store, owner, channel.id, mapping(f))
  f.state.badGuide = true
  await refreshTv(store, true)
  assert.equal((await tvChannel(store, child, channel.id)).now?.title, 'Family now')
  assert.match((await tvGuide(store, owner)).warning!, /guide/)
  f.state.badPlaylist = true
  await refreshTv(store, true)
  const count = f.state.requests.length
  await refreshTv(store)
  await refreshTv(store)
  assert.equal(f.state.requests.length, count)
  assert.equal((await tvChannel(store, child, channel.id)).now?.title, 'Family now')
})

test('guide refresh rechecks the active profile and current account limits before returning metadata', async (t) => {
  const f = await tvFixture(t),
    { store, owner, child, device, request } = f
  for (const path of ['tv', `tv/channel/${f.channel.id}`, 'tv/manage', 'tv/refresh']) {
    await selectProfile(store, device, owner.id)
    store.options.iptvGuide = f.origin + `/guide-${path.replaceAll('/', '-')}.xml`
    let ready!: () => void, release!: () => void
    const pending = new Promise<void>((r) => (ready = r)),
      gate = new Promise<void>((r) => (release = r))
    f.state.beforeGuide = async () => {
      ready()
      await gate
    }
    const result = handleRequest(store, request(path, path === 'tv/refresh' ? 'POST' : 'GET'))
    await pending
    await selectProfile(store, device, child.id)
    release()
    assert.equal((await result).status, 409)
    f.state.beforeGuide = null
  }
  await selectProfile(store, device, owner.id)
  store.options.iptvGuide = f.origin + '/guide-restricted.xml'
  let release!: () => void, ready!: () => void
  const gate = new Promise<void>((r) => (release = r)),
    pending = new Promise<void>((r) => (ready = r))
  f.state.beforeGuide = async () => {
    ready()
    await gate
  }
  const result = handleRequest(store, request('tv'))
  await pending
  store.run('UPDATE accounts SET age_limit=0 WHERE id=?', owner.accountId)
  release()
  const response = await result
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).channels, [])
})
test('an invalid replacement guide rolls back the whole refresh rather than publishing a partial snapshot', async (t) => {
  const f = await tvFixture(t),
    { store, owner, child, channel } = f
  setGuideMapping(store, owner, channel.id, mapping(f))
  const before = store.all('SELECT id FROM tv_guide_programmes ORDER BY id')
  const duplicate = listing(f.start, f.boundary, 'Duplicate')
  f.state.guide = guideXml(duplicate + duplicate)
  await refreshTv(store, true)
  assert.deepEqual(store.all('SELECT id FROM tv_guide_programmes ORDER BY id'), before)
  assert.equal((await tvChannel(store, child, channel.id)).now?.title, 'Family now')
  assert.equal(tvManagement(store, owner).channels[0].mode, 'manual')
  assert.match((await tvGuide(store, owner)).warning!, /could not be refreshed/)
})
