// Source-bound XMLTV episode/repeat evidence and the opt-in "Only guide-labelled
// new broadcasts" airing policy for exact-title recurring rules. Real SQLite,
// the production parser/refresh, handleRequest, scheduleRecording and the real
// DvrWorker over the deterministic loopback IPTV/XMLTV fixture.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tvFixture, guideXml, listing } from './helpers/tv.ts'
import { refreshTv, tvGuide, tvChannel, classifyChannel } from '../src/server/tv.ts'
import { parseXmltvDocument, setGuideMapping, tvManagement } from '../src/server/tv-guide.ts'
import { DvrWorker, scheduleRecording, settleDvr } from '../src/server/dvr.ts'
import { handleRequest } from '../src/server/http.ts'
import { Store } from '../src/server/store.ts'
import { profileDto } from '../src/server/domain.ts'
import { settleLiveStreams } from '../src/server/tv-sessions.ts'
import { captureGuidePolicyProblem, newOnlyCheck } from '../src/server/guide-evidence.ts'
import {
  createDvrRule,
  dvrRuleDetails,
  dvrRules,
  editDvrRule,
  ensureDvrRuleSchema,
  evaluateDvrRules,
  settleDvrRules,
} from '../src/server/dvr-rules.ts'
import {
  guideEpisodeLabel,
  guideEpisodeText,
  guideSkipReasons,
  parseXmltvNs,
} from '../src/lib/guide-evidence.ts'
import type { Profile } from '../src/lib/types.ts'

const hour = 3600000
const now = () => Math.floor(Date.now() / 1000) * 1000
const six = '<rating system="age"><value>6+</value></rating>'
const fresh = six + '<new/>'
const repeat = six + '<previously-shown start="20200101000000 +0000" channel="other.example"/>'
const providerId = 'EP01234567.0042'
const loadProfile = (store: Store, profileId: string): Profile =>
  profileDto(
    store.one(
      'SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?',
      profileId,
    )!,
  )

async function fixture(t: TestContext, programmes: string, persistent = false) {
  const f = await tvFixture(t, persistent)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  f.state.playlistId = 'guide-family'
  f.state.guide = guideXml(programmes)
  t.after(() => settleDvrRules(f.store))
  await refreshTv(f.store, true)
  const channel = (await tvGuide(f.store, f.owner)).channels[0]
  classifyChannel(f.store, f.owner, channel.id, 6)
  const programme = (start: number, title = 'Quiz night') =>
    f.store.one(
      'SELECT * FROM tv_programmes WHERE channel_id=? AND title=? AND starts_at=?',
      channel.id,
      title,
      new Date(start).toISOString(),
    )!
  const setGuide = async (xml: string) => {
    f.state.guide = guideXml(xml)
    await refreshTv(f.store, true)
  }
  const matches = (ruleId: string) =>
    f.store.all('SELECT * FROM dvr_rule_matches WHERE rule_id=? ORDER BY starts_at', ruleId)
  return { ...f, channel, programme, setGuide, matches }
}
const entry = (xml: string) =>
  parseXmltvDocument(
    guideXml(
      `<programme channel="guide-family" start="20300101120000 +0000" stop="20300101130000 +0000"><title>Probe</title>${xml}</programme>`,
    ),
  ).programmes[0]

test('xmltv_ns coordinates follow the DTD: zero-based, optional totals, spaces, three fields', () => {
  assert.deepEqual(parseXmltvNs('1 . 1 . 0/1'), {
    season: 2,
    seasonTotal: null,
    episode: 2,
    episodeTotal: null,
    part: 1,
    partTotal: 1,
  })
  // The DTD's own examples.
  assert.equal(parseXmltvNs('1.0.0/2')!.part, 1)
  assert.equal(parseXmltvNs('1.0.1/2')!.part, 2)
  assert.deepEqual(parseXmltvNs('0 . 12/13 . 0/3'), {
    season: 1,
    seasonTotal: null,
    episode: 13,
    episodeTotal: 13,
    part: 1,
    partTotal: 3,
  })
  assert.deepEqual(parseXmltvNs('0..'), {
    season: 1,
    seasonTotal: null,
    episode: null,
    episodeTotal: null,
    part: null,
    partTotal: null,
  })
  // Year-style season numbers within the bound.
  assert.equal(parseXmltvNs('2023.4.')!.season, 2024)
  for (const bad of [
    '1.2', // two fields (common but non-conforming)
    '1.2.3.4',
    'S01E02',
    '0.12/12.', // zero-based index must be below the total
    '0./0.',
    '0./12.', // a total without an index is not understood
    '-1.2.',
    '1.2.x',
    '123456.0.',
    '',
  ])
    assert.equal(parseXmltvNs(bad), null, bad)
})

test('the parser keeps explicit new/repeat/premiere labels distinct and never infers newness', () => {
  assert.equal('evidence' in entry(six), false, 'no fields: no evidence object at all')
  assert.equal(entry('<new/>').evidence!.newness, 'new')
  assert.equal(entry('<new></new>').evidence!.newness, 'new')
  assert.equal(entry('<previously-shown/>').evidence!.newness, 'repeat')
  assert.equal(entry(repeat).evidence!.newness, 'repeat')
  assert.equal(entry('<new/><previously-shown/>').evidence!.newness, 'conflicting')
  // EMPTY per DTD: content or attributes are not understood.
  const malformed = entry('<new>yes</new>').evidence!
  assert.equal(malformed.newness, 'unknown')
  assert.deepEqual(malformed.notes, ['malformed-new'])
  assert.equal(entry('<new flag="1"/>').evidence!.newness, 'unknown')
  assert.equal(entry('<new>yes</new><previously-shown/>').evidence!.newness, 'conflicting')
  assert.equal(entry('<new/><new>x</new>').evidence!.newness, 'unknown')
  // premiere has no clear meaning in the DTD: a label, never new.
  const premiere = entry('<premiere>First showing on this channel</premiere>').evidence!
  assert.equal(premiere.newness, 'unknown')
  assert.equal(premiere.premiere, true)
  // Numbering alone, last-chance, dates and descriptions never imply newness.
  const numbered = entry(
    '<date>20300101</date><last-chance/><episode-num system="xmltv_ns">0.0.</episode-num>',
  ).evidence!
  assert.equal(numbered.newness, 'unknown')
  assert.equal(numbered.coordinates.status, 'listed')
  assert.equal(numbered.coordinates.episode, 1)
})

test('episode numbers: onscreen labels, provider identifiers and malformed values are bounded', () => {
  const e = entry(
    `<episode-num>S01E05</episode-num><episode-num system="xmltv_ns">0.4/12.</episode-num>` +
      `<episode-num system="dd_progid">${providerId}</episode-num>` +
      `<episode-num system="thetvdb.com">episode/123456</episode-num>` +
      `<episode-num system="imdb.com">title/tt0123456</episode-num>` +
      `<episode-num system="dd_progid">not-an-id</episode-num>` +
      `<episode-num system="http://example.com/numbering">7</episode-num>`,
  ).evidence!
  assert.equal(e.onScreen, 'S01E05', 'default system is onscreen')
  assert.equal(e.coordinates.status, 'listed')
  assert.equal(e.coordinates.season, 1)
  assert.equal(e.coordinates.episode, 5)
  assert.equal(e.coordinates.episodeTotal, 12)
  assert.deepEqual(e.identifiers, [
    { system: 'dd_progid', value: providerId },
    { system: 'thetvdb.com', value: 'episode/123456' },
    { system: 'imdb.com', value: 'title/tt0123456' },
  ])
  assert.equal(e.unsupported, 2, 'malformed identifier and unknown system are not trusted')
  // The public label never carries identifiers or notes.
  const label = guideEpisodeLabel(e)!
  assert.deepEqual(Object.keys(label).sort(), ['coordinates', 'newness', 'onScreen', 'premiere'])
  assert.ok(!JSON.stringify(label).includes(providerId))
  assert.equal(guideEpisodeText(label), 'S1 E5 of 12')
  assert.equal(guideEpisodeText(guideEpisodeLabel(entry('<new/>').evidence!)), 'Guide: new')

  const conflicting = entry(
    '<episode-num system="xmltv_ns">0.4.</episode-num><episode-num system="xmltv_ns">0.5.</episode-num>' +
      '<episode-num>S01E05</episode-num><episode-num>S01E06</episode-num>',
  ).evidence!
  assert.equal(conflicting.coordinates.status, 'conflicting')
  assert.equal(conflicting.coordinates.episode, null)
  assert.equal(conflicting.onScreen, null)
  assert.equal(
    entry(
      '<episode-num system="xmltv_ns">0.4.</episode-num><episode-num system="xmltv_ns">bad</episode-num>',
    ).evidence!.coordinates.status,
    'conflicting',
  )
  assert.equal(
    entry('<episode-num system="xmltv_ns">0.4</episode-num>').evidence!.coordinates.status,
    'invalid',
  )
  assert.equal(
    entry('<episode-num system="xmltv_ns"><b>0.4.</b></episode-num>').evidence!.coordinates.status,
    'invalid',
  )
  assert.equal(entry('<episode-num>https://example.com/e5</episode-num>').evidence!.onScreen, null)
  assert.equal(entry(`<episode-num>${'x'.repeat(40)}</episode-num>`).evidence!.onScreen, null)
  assert.equal(entry('<episode-num>S01&amp;E02</episode-num>').evidence!.onScreen, 'S01&E02')
  // Too many values make the evidence invalid without rejecting the guide.
  const flood = entry(
    '<new/>' +
      Array.from(
        { length: 20 },
        (_, i) => `<episode-num system="xmltv_ns">0.${i}.</episode-num>`,
      ).join(''),
  ).evidence!
  assert.equal(flood.coordinates.status, 'invalid')
  assert.deepEqual(flood.identifiers, [])
  assert.equal(flood.newness, 'new', 'the explicit flag is independent of numbering')
  // One bad optional field never rejects an otherwise valid guide.
  const guide = parseXmltvDocument(
    guideXml(
      listing(Date.parse('2030-01-01T10:00:00Z'), null, 'Good', six) +
        listing(
          Date.parse('2030-01-01T11:00:00Z'),
          null,
          'Odd',
          `${six}<episode-num system="xmltv_ns">${'9'.repeat(300)}</episode-num><new>?</new>`,
        ),
    ),
  )
  assert.equal(guide.programmes.length, 2)
  assert.equal(guide.programmes[1].evidence!.coordinates.status, 'invalid')
  assert.throws(() => parseXmltvDocument('<!DOCTYPE tv [<!ENTITY x "boom">]><tv/>'), /entity/)
})

test('evidence is projected source-bound with unchanged broadcast ids, survives refreshes and masks like titles', async (t) => {
  const base = now()
  const [a, b] = [base + 2 * hour, base + 4 * hour]
  const adultFresh = '<rating system="age"><value>18+</value></rating><new/>'
  const f = await fixture(
    t,
    listing(a, a + hour, 'Quiz night', six) +
      listing(b, b + hour, 'Late quiz', `${adultFresh}<episode-num>S09E09</episode-num>`),
  )
  const plain = f.programme(a)
  // Adding evidence to the same broadcast keeps its programme id (broadcast identity).
  await f.setGuide(
    listing(
      a,
      a + hour,
      'Quiz night',
      `${fresh}<episode-num system="xmltv_ns">1.4/10.</episode-num><episode-num system="dd_progid">${providerId}</episode-num>`,
    ) + listing(b, b + hour, 'Late quiz', `${adultFresh}<episode-num>S09E09</episode-num>`),
  )
  assert.equal(f.programme(a).id, plain.id)
  const row = f.store.one(
    'SELECT * FROM tv_programme_episode_evidence WHERE programme_id=?',
    plain.id,
  )!
  assert.equal(row.newness, 'new')
  assert.ok(JSON.parse(row.evidence).identifiers.length === 1, 'identifier kept server-side')
  const namespace = row.namespace
  // An ordinary refresh of the same feed keeps the namespace.
  await refreshTv(f.store, true)
  assert.equal(
    f.store.one(
      'SELECT namespace FROM tv_programme_episode_evidence WHERE programme_id=?',
      plain.id,
    )!.namespace,
    namespace,
  )

  // Owner DTO: safe label only; HTTP response carries no identifiers or namespace.
  const owner = await tvChannel(f.store, f.owner, f.channel.id)
  const shown = owner.programmes.find((p) => p.id === plain.id)!
  assert.equal(shown.guideEpisode!.newness, 'new')
  assert.equal(shown.guideEpisode!.coordinates.season, 2)
  const response = await handleRequest(f.store, f.request(`tv/channel/${f.channel.id}`))
  const body = await response.text()
  assert.ok(body.includes('"guideEpisode"'))
  for (const secret of [providerId, 'dd_progid', namespace, 'identifiers', f.origin])
    assert.ok(!body.includes(secret), `public channel DTO leaked ${secret}`)

  // A child sees the restricted programme without any of its guide labels.
  const child = await tvChannel(f.store, f.child, f.channel.id)
  const hidden = child.programmes.find((p) => p.start === new Date(b).toISOString())!
  assert.equal(hidden.restricted, true)
  assert.equal('guideEpisode' in hidden, false)
  assert.ok(!JSON.stringify(child).includes('S09E09'))

  // Changed evidence replaces the old assertion on the next refresh.
  await f.setGuide(listing(a, a + hour, 'Quiz night', repeat))
  assert.equal(
    f.store.one('SELECT newness FROM tv_programme_episode_evidence WHERE programme_id=?', plain.id)!
      .newness,
    'repeat',
  )
  await f.setGuide(listing(a, a + hour, 'Quiz night', six))
  assert.equal(
    f.store.one('SELECT * FROM tv_programme_episode_evidence WHERE programme_id=?', plain.id),
    undefined,
    'labels removed by the guide are not remembered',
  )

  // A different configured feed is a different namespace, even with identical content.
  await f.setGuide(listing(a, a + hour, 'Quiz night', fresh))
  f.store.options.iptvGuide = `${f.origin}/guide-other.xml`
  await refreshTv(f.store, true)
  const other = f.store.one(
    'SELECT namespace FROM tv_programme_episode_evidence WHERE programme_id=?',
    plain.id,
  )!
  assert.notEqual(other.namespace, namespace)

  // Remapping the channel to another guide channel changes both id and namespace.
  f.state.guide =
    '<tv><channel id="guide-family"><display-name>Family</display-name></channel><channel id="guide-other"><display-name>Other</display-name></channel>' +
    listing(a, a + hour, 'Quiz night', fresh) +
    listing(a, a + hour, 'Quiz night', fresh, 'guide-other') +
    '</tv>'
  await refreshTv(f.store, true)
  setGuideMapping(f.store, f.owner, f.channel.id, {
    mode: 'manual',
    guideId: 'guide-other',
    reason: 'test',
    sourceRevision: tvManagement(f.store, f.owner).sourceRevision,
  })
  const remapped = f.programme(a)
  assert.notEqual(remapped.id, plain.id)
  assert.notEqual(
    f.store.one(
      'SELECT namespace FROM tv_programme_episode_evidence WHERE programme_id=?',
      remapped.id,
    )!.namespace,
    other.namespace,
  )
})

test('new-only schedules only explicit guide-new airings; all-airings still records repeats', async (t) => {
  const base = now()
  const [a, b, c, d, e] = [2, 4, 6, 8, 10].map((h) => base + h * hour)
  const guide =
    listing(a, a + hour, 'Quiz night', fresh) +
    listing(b, b + hour, 'Quiz night', repeat) +
    listing(c, c + hour, 'Quiz night', six) +
    listing(d, d + hour, 'Quiz night', `${six}<new/><previously-shown/>`) +
    listing(e, e + hour, 'Quiz night', `${six}<new>maybe</new><premiere/>`)
  const f = await fixture(t, guide, true)
  const rule = await createDvrRule(f.store, f.owner, {
    channelId: f.channel.id,
    programmeId: f.programme(a).id,
    airingPolicy: 'guide-new-only',
  })
  assert.equal(rule.airingPolicy, 'guide-new-only')
  const byStart = () => new Map(f.matches(rule.id).map((m) => [m.starts_at, m]))
  let m = byStart()
  assert.equal(m.get(a)!.state, 'scheduled')
  assert.equal(m.get(b)!.message, guideSkipReasons.repeat)
  assert.equal(m.get(c)!.message, guideSkipReasons.unknown)
  assert.equal(m.get(d)!.message, guideSkipReasons.conflicting)
  assert.equal(m.get(e)!.message, guideSkipReasons.unknown, 'premiere/malformed new is not new')
  for (const start of [b, c, d, e]) assert.equal(m.get(start)!.state, 'skipped')
  const snapshot = f.store.one(
    'SELECT * FROM dvr_recording_guide_policy WHERE recording_id=?',
    m.get(a)!.recording_id,
  )!
  assert.equal(snapshot.policy, 'guide-new-only')
  assert.equal(snapshot.programme_id, f.programme(a).id)
  assert.equal(snapshot.rule_id, rule.id)
  assert.ok(rule.events.some((e) => /only guide-labelled new broadcasts/.test(e.message)))

  // A later authoritative correction makes a skipped airing schedulable; the
  // claim row was not poisoned. Repeated passes never duplicate.
  await f.setGuide(
    guide.replace(
      listing(c, c + hour, 'Quiz night', six),
      listing(c, c + hour, 'Quiz night', fresh),
    ),
  )
  await evaluateDvrRules(f.store)
  await evaluateDvrRules(f.store)
  m = byStart()
  assert.equal(m.get(c)!.state, 'scheduled')
  assert.equal(m.get(b)!.state, 'skipped')
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM dvr_recordings WHERE profile_id=?', f.owner.id)!.n,
    2,
  )

  // Older clients omit the policy: priority-only edits keep new-only.
  const edited = await editDvrRule(f.store, f.owner, rule.id, {
    priority: 70,
    expectedRevision: dvrRuleDetails(f.store, f.owner, rule.id).revision,
  })
  assert.equal(edited.airingPolicy, 'guide-new-only')
  assert.equal(f.store.one('SELECT airing_policy FROM dvr_rules')!.airing_policy, 'guide-new-only')

  // Switching to all-airings affects new schedules only; existing ones keep their snapshot.
  const all = await editDvrRule(f.store, f.owner, rule.id, {
    airingPolicy: 'all-airings',
    expectedRevision: edited.revision,
  })
  assert.equal(all.airingPolicy, 'all-airings')
  assert.ok(
    all.events.some((e) =>
      /Existing schedules keep the policy they were created with/.test(e.message),
    ),
  )
  m = byStart()
  for (const start of [a, b, c, d, e]) assert.equal(m.get(start)!.state, 'scheduled')
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM dvr_recording_guide_policy')!.n,
    2,
    'all-airings schedules keep no new-only snapshot',
  )
  assert.equal(
    f.store.one(
      'SELECT policy FROM dvr_recording_guide_policy WHERE recording_id=?',
      m.get(a)!.recording_id,
    )!.policy,
    'guide-new-only',
  )

  // Switching back never stops the repeat schedules already created.
  await editDvrRule(f.store, f.owner, rule.id, {
    airingPolicy: 'guide-new-only',
    expectedRevision: all.revision,
  })
  assert.equal(
    f.store.one(
      "SELECT COUNT(*) n FROM dvr_recordings WHERE profile_id=? AND state='scheduled'",
      f.owner.id,
    )!.n,
    5,
  )

  // Restart over the same database: policy and matches persist, nothing duplicates.
  const options = { ...f.store.options }
  f.store.close()
  await settleDvr(f.store)
  await settleLiveStreams(f.store)
  const restarted = new Store(f.path, options)
  t.after(async () => {
    restarted.close()
    await settleDvrRules(restarted)
    await settleDvr(restarted)
    await settleLiveStreams(restarted)
  })
  const summary = await evaluateDvrRules(restarted)
  assert.equal(summary.scheduled, 0)
  assert.equal(
    restarted.one('SELECT airing_policy FROM dvr_rules')!.airing_policy,
    'guide-new-only',
  )
  assert.equal(restarted.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 5)
})

test('guide corrections while scheduling awaits a refresh never schedule an ineligible airing', async (t) => {
  const base = now()
  const a = base + 2 * hour
  const f = await fixture(t, listing(a, a + hour, 'Other show', fresh))
  const rule = await createDvrRule(f.store, f.owner, {
    channelId: f.channel.id,
    title: 'Quiz night',
    airingPolicy: 'guide-new-only',
  })
  assert.equal(rule.matches.length, 0)
  await f.setGuide(listing(a, a + hour, 'Quiz night', fresh))
  let flipped = false
  await evaluateDvrRules(f.store, {
    ruleId: rule.id,
    beforeSchedule: async () => {
      // The provider relabels the claimed broadcast as a repeat during the await;
      // scheduleRecording's own refresh then sees the correction.
      f.state.guide = guideXml(listing(a, a + hour, 'Quiz night', repeat))
      await refreshTv(f.store, true)
      flipped = true
    },
  })
  assert.ok(flipped)
  let match = f.matches(rule.id)[0]
  assert.equal(match.state, 'skipped')
  assert.equal(match.message, guideSkipReasons.repeat)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 0)
  // The skipped claim is retried once the guide labels it new again.
  await f.setGuide(listing(a, a + hour, 'Quiz night', fresh))
  await evaluateDvrRules(f.store, { ruleId: rule.id })
  match = f.matches(rule.id)[0]
  assert.equal(match.state, 'scheduled')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 1)
})

test('strict contracts: validation, permissions, old databases and HTTP adapter', async (t) => {
  const base = now()
  const a = base + 2 * hour
  const f = await fixture(t, listing(a, a + hour, 'Quiz night', repeat))
  // Old database: rule table predates airing policies.
  f.store.db.exec(`CREATE TABLE dvr_rules (
      id TEXT PRIMARY KEY,profile_id TEXT NOT NULL REFERENCES profiles(id),channel_id TEXT NOT NULL REFERENCES tv_channels(id),
      title TEXT NOT NULL,title_key TEXT NOT NULL,source_key TEXT NOT NULL,
      padding_before INTEGER NOT NULL DEFAULT 0,padding_after INTEGER NOT NULL DEFAULT 0,
      priority INTEGER NOT NULL DEFAULT 50,
      enabled INTEGER NOT NULL DEFAULT 1,status TEXT NOT NULL DEFAULT 'active',message TEXT NOT NULL DEFAULT '',
      revision INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
      evaluated_at INTEGER NOT NULL DEFAULT 0,
      UNIQUE(profile_id,channel_id,title_key))`)
  f.store.run(
    "INSERT INTO dvr_rules (id,profile_id,channel_id,title,title_key,source_key,enabled,created_at,updated_at) VALUES ('legacy',?,?,'Quiz night','quiz night','old',0,1,1)",
    f.owner.id,
    f.channel.id,
  )
  const legacy = dvrRules(f.store, f.owner).items[0]
  assert.equal(legacy.airingPolicy, 'all-airings', 'old rules keep recording every airing')
  assert.equal(f.store.one('SELECT airing_policy FROM dvr_rules')!.airing_policy, 'all-airings')
  f.store.run("DELETE FROM dvr_rules WHERE id='legacy'")

  const programmeId = f.programme(a).id
  // Direct callers get the same strict validation as HTTP.
  await assert.rejects(
    createDvrRule(f.store, f.owner, {
      channelId: f.channel.id,
      programmeId,
      airingPolicy: 'new-episodes' as never,
    }),
    /all matching airings or only guide-labelled new broadcasts/,
  )
  const api = async (path: string, method = 'GET', body?: unknown) => {
    const response = await handleRequest(f.store, f.request(path, method, body))
    return { status: response.status, body: await response.json() }
  }
  const invalid = await api('dvr-rules', 'POST', {
    channelId: f.channel.id,
    programmeId,
    airingPolicy: true,
  })
  assert.equal(invalid.status, 400)
  const created = await api('dvr-rules', 'POST', {
    channelId: f.channel.id,
    programmeId,
    airingPolicy: 'guide-new-only',
  })
  assert.equal(created.status, 201)
  assert.equal(created.body.airingPolicy, 'guide-new-only')
  assert.equal(created.body.scheduledCount, 0, 'the only airing is labelled a repeat')
  assert.equal(created.body.matches[0].message, guideSkipReasons.repeat)
  // An older client's edit without the field keeps new-only.
  const old = await api(`dvr-rules/${created.body.id}`, 'POST', {
    paddingAfterSeconds: 60,
    expectedRevision: created.body.revision,
  })
  assert.equal(old.status, 200)
  assert.equal(old.body.airingPolicy, 'guide-new-only')
  const reloaded = await api(`dvr-rules/${created.body.id}`)
  assert.equal(reloaded.body.airingPolicy, 'guide-new-only')
  const stale = await api(`dvr-rules/${created.body.id}`, 'POST', {
    airingPolicy: 'all-airings',
    expectedRevision: created.body.revision,
  })
  assert.equal(stale.status, 409)
  assert.equal(f.store.one('SELECT airing_policy FROM dvr_rules')!.airing_policy, 'guide-new-only')

  // A content-limited owner may change priority but not broaden the airings.
  f.store.run('UPDATE dvr_rules SET profile_id=? WHERE id=?', f.child.id, created.body.id)
  const child = loadProfile(f.store, f.child.id)
  const childRule = dvrRuleDetails(f.store, child, created.body.id)
  assert.equal(childRule.canEdit, false)
  assert.equal(childRule.canPrioritize, true)
  await assert.rejects(
    editDvrRule(f.store, child, created.body.id, {
      airingPolicy: 'all-airings',
      expectedRevision: childRule.revision,
    }),
    /which airings this rule records/,
  )
  const prioritised = await editDvrRule(f.store, child, created.body.id, {
    priority: 10,
    expectedRevision: childRule.revision,
  })
  assert.equal(prioritised.airingPolicy, 'guide-new-only')

  // Guide skip reasons are masked with the programme for a viewer who may not see it.
  f.store.run('UPDATE dvr_rules SET profile_id=? WHERE id=?', f.owner.id, created.body.id)
  f.store.run('UPDATE profiles SET age_limit=4 WHERE id=?', f.owner.id)
  const limited = loadProfile(f.store, f.owner.id)
  const masked = dvrRuleDetails(f.store, limited, created.body.id).matches[0]
  assert.equal(masked.restricted, true)
  assert.equal(masked.title, 'Restricted programme')
  assert.equal(masked.message, 'Not scheduled.')
})

test('capture start rechecks the new-only snapshot with the real worker, including padding', async (t) => {
  const base = now()
  // A repeat is on now; the target new airing starts later and is due through padding.
  const current = base - 5 * 60000,
    target = base + 10 * 60000
  const guide = (label: string) =>
    listing(current, target, 'Quiz night', repeat) +
    listing(target, target + hour, 'Quiz night', label)
  const f = await fixture(t, guide(fresh))
  const worker = new DvrWorker(f.store)
  t.after(async () => {
    worker.stop()
    await worker.settled()
  })
  const rule = await createDvrRule(f.store, f.owner, {
    channelId: f.channel.id,
    programmeId: f.programme(target).id,
    paddingBeforeSeconds: 1800,
    airingPolicy: 'guide-new-only',
  })
  const scheduled = f.store.one(
    "SELECT r.* FROM dvr_recordings r JOIN dvr_rule_matches m ON m.recording_id=r.id WHERE m.rule_id=? AND m.state='scheduled'",
    rule.id,
  )!
  assert.equal(scheduled.programme_id, f.programme(target).id)
  assert.ok(scheduled.starts_at <= Date.now(), 'padding makes the schedule due now')
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n,
    1,
    'the current repeat was not scheduled',
  )

  // The guide relabels the target as a repeat before capture starts.
  await f.setGuide(guide(repeat))
  assert.equal(captureGuidePolicyProblem(f.store, scheduled), guideSkipReasons.repeat)
  const requestsBefore = f.state.requests.filter((r) => r.includes('master')).length
  await worker.tick()
  await worker.settled()
  const refused = f.store.one('SELECT * FROM dvr_recordings WHERE id=?', scheduled.id)!
  assert.equal(refused.state, 'blocked')
  assert.match(refused.message, /only broadcasts the guide labels as new/)
  assert.match(refused.message, /labels this airing as a repeat/)
  assert.equal(
    f.state.requests.filter((r) => r.includes('master')).length,
    requestsBefore,
    'no tuner or provider request for a refused capture',
  )
  assert.equal(
    f.store.one(
      'SELECT COUNT(*) n FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=?',
      scheduled.id,
    )!.n,
    0,
  )
  assert.ok(
    f.store.one(
      'SELECT refused_at FROM dvr_recording_guide_policy WHERE recording_id=?',
      scheduled.id,
    )!.refused_at,
  )

  // The rule releases the airing; as a repeat it stays skipped (no new recording).
  await evaluateDvrRules(f.store)
  let match = f.matches(rule.id).find((m) => m.starts_at === target)!
  assert.equal(match.state, 'skipped')
  assert.equal(match.message, guideSkipReasons.repeat)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 1)

  // A later correction makes it schedulable again, and capture then proceeds
  // even though the programme on air during padding is a repeat.
  await f.setGuide(guide(fresh))
  await evaluateDvrRules(f.store)
  match = f.matches(rule.id).find((m) => m.starts_at === target)!
  assert.equal(match.state, 'scheduled')
  assert.notEqual(match.recording_id, scheduled.id)
  await worker.tick()
  const deadline = Date.now() + 8000
  while (
    !f.store.one(
      'SELECT f.id FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=?',
      match.recording_id,
    )
  ) {
    assert.ok(Date.now() < deadline, 'the eligible schedule must capture')
    await new Promise((r) => setTimeout(r, 20))
  }
  await worker.settled()
  assert.notEqual(
    f.store.one('SELECT state FROM dvr_recordings WHERE id=?', match.recording_id)!.state,
    'blocked',
  )
  assert.equal(
    f.store.one(
      'SELECT refused_at FROM dvr_recording_guide_policy WHERE recording_id=?',
      match.recording_id,
    )!.refused_at,
    null,
  )
})

test('capture fails closed when evidence becomes unknown or untrusted; manual and all-airings schedules are unaffected', async (t) => {
  const base = now()
  const target = base + 10 * 60000
  const f = await fixture(t, listing(target, target + hour, 'Quiz night', fresh))
  const rule = await createDvrRule(f.store, f.owner, {
    channelId: f.channel.id,
    programmeId: f.programme(target).id,
    paddingBeforeSeconds: 1800,
    airingPolicy: 'guide-new-only',
  })
  const recording = f.store.one(
    'SELECT r.* FROM dvr_recordings r JOIN dvr_rule_matches m ON m.recording_id=r.id WHERE m.rule_id=?',
    rule.id,
  )!
  assert.equal(captureGuidePolicyProblem(f.store, recording), null)
  // Labels disappear (unknown): refused.
  await f.setGuide(listing(target, target + hour, 'Quiz night', six))
  assert.equal(captureGuidePolicyProblem(f.store, recording), guideSkipReasons.unknown)
  // Conflicting labels: refused.
  await f.setGuide(listing(target, target + hour, 'Quiz night', `${fresh}<previously-shown/>`))
  assert.equal(captureGuidePolicyProblem(f.store, recording), guideSkipReasons.conflicting)
  // The broadcast moved or vanished: its evidence cannot be trusted.
  await f.setGuide(listing(target + 60000, target + hour, 'Quiz night', fresh))
  assert.equal(captureGuidePolicyProblem(f.store, recording), guideSkipReasons.missing)
  // Guide unavailable (not current for the configured source): refused.
  await f.setGuide(listing(target, target + hour, 'Quiz night', fresh))
  assert.equal(captureGuidePolicyProblem(f.store, recording), null)
  f.store.run("UPDATE settings SET value='other' WHERE key='tv_guide_source'")
  assert.equal(captureGuidePolicyProblem(f.store, recording), guideSkipReasons.unavailable)
  await refreshTv(f.store, true)
  // Same broadcast and labels from another namespace (snapshot mismatch): refused.
  f.store.run("UPDATE dvr_recording_guide_policy SET namespace='elsewhere'")
  assert.equal(captureGuidePolicyProblem(f.store, recording), guideSkipReasons.source)
  f.store.run(
    "UPDATE tv_programme_episode_evidence SET namespace='elsewhere' WHERE programme_id=?",
    recording.programme_id,
  )
  const channel = f.store.one('SELECT * FROM tv_channels WHERE id=?', f.channel.id)!
  assert.deepEqual(newOnlyCheck(f.store, channel, recording.programme_id), {
    eligible: false,
    reason: guideSkipReasons.source,
  })

  // A manual recording of a repeat has no snapshot and is never rechecked.
  await f.setGuide(
    listing(target, target + hour, 'Quiz night', repeat) +
      listing(target + 2 * hour, target + 3 * hour, 'Other show', repeat),
  )
  const manual = await scheduleRecording(f.store, f.owner, f.channel.id, {
    programmeId: f.programme(target + 2 * hour, 'Other show').id,
  })
  assert.equal(
    captureGuidePolicyProblem(
      f.store,
      f.store.one('SELECT * FROM dvr_recordings WHERE id=?', manual.id)!,
    ),
    null,
  )
  // scheduleRecording itself refuses a new-only schedule without positive evidence.
  await assert.rejects(
    scheduleRecording(f.store, f.owner, f.channel.id, {
      programmeId: f.programme(target + 2 * hour, 'Other show').id,
      airingPolicy: { policy: 'guide-new-only', ruleId: rule.id },
    }),
    /labels this airing as a repeat/,
  )
  await assert.rejects(
    scheduleRecording(f.store, f.owner, f.channel.id, {
      durationSeconds: 600,
      airingPolicy: { policy: 'guide-new-only', ruleId: rule.id },
    }),
    /Only guide programmes/,
  )
})
