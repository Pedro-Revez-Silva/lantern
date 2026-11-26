import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { z } from 'zod'
import { tvFixture, guideXml, listing } from './helpers/tv.ts'
import { tvGuide, refreshTv, classifyChannel } from '../src/server/tv.ts'
import { scheduleRecording, changeRecording, recordings, settleDvr } from '../src/server/dvr.ts'
import { Store, id } from '../src/server/store.ts'
import { createAccount, profileDto } from '../src/server/domain.ts'
import { settleLiveStreams } from '../src/server/tv-sessions.ts'
import {
  createDvrRule,
  dvrRules,
  dvrRuleDetails,
  editDvrRule,
  deleteDvrRule,
  evaluateDvrRules,
  evaluateDvrRuleNow,
  ensureDvrRuleSchema,
  routeDvrRules,
  startDvrRules,
  settleDvrRules,
} from '../src/server/dvr-rules.ts'
import { normalizeProgrammeTitle } from '../src/lib/dvr-rules.ts'
import type { Profile } from '../src/lib/types.ts'

const hour = 3600000
/** XMLTV times have second precision. */
const now = () => Math.floor(Date.now() / 1000) * 1000
const adult = '<rating system="age"><value>18+</value></rating>'
const unknown = '<rating system="MPAA"><value>PG</value></rating>'

async function fixture(t: TestContext, programmes: string, persistent = false) {
  const f = await tvFixture(t, persistent)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  f.state.playlistId = 'guide-family'
  f.state.guide = guideXml(programmes)
  t.after(() => settleDvrRules(f.store))
  await refreshTv(f.store, true)
  const channel = (await tvGuide(f.store, f.owner)).channels[0]
  classifyChannel(f.store, f.owner, channel.id, 6)
  const programme = (title: string, start: number) =>
    f.store.one(
      'SELECT * FROM tv_programmes WHERE channel_id=? AND title=? AND starts_at=?',
      channel.id,
      title,
      new Date(start).toISOString(),
    )!
  const ruleRecordings = (ruleId: string) =>
    f.store.all(
      "SELECT r.* FROM dvr_recordings r JOIN dvr_rule_matches m ON m.recording_id=r.id WHERE m.rule_id=? AND m.state='scheduled' ORDER BY r.starts_at",
      ruleId,
    )
  const ownerRecordings = (profileId: string) =>
    f.store.all('SELECT * FROM dvr_recordings WHERE profile_id=? ORDER BY starts_at', profileId)
  return { ...f, channel, programme, ruleRecordings, ownerRecordings }
}
const future = (base: number, ...hours: number[]) => hours.map((h) => base + h * hour)

test('title normalisation is exact apart from Unicode compatibility, case and whitespace', () => {
  assert.equal(normalizeProgrammeTitle('  Daily   NEWS '), 'daily news')
  assert.equal(normalizeProgrammeTitle('Ｄaily News'), 'daily news')
  assert.notEqual(normalizeProgrammeTitle('Daily News: Special'), 'daily news')
  assert.notEqual(normalizeProgrammeTitle('Notícias'), normalizeProgrammeTitle('Noticias'))
})

test('a rule schedules every future exact-title programme once through scheduleRecording, across refresh and restart', async (t) => {
  const base = now()
  const [a, b, c, d] = future(base, 1, 25, 49, 73)
  const guide =
    listing(base - 10 * 60000, base + 20 * 60000, 'Daily News') + // already started
    listing(a, a + 1800000, 'Daily News') +
    listing(b, b + 1800000, '  daily   NEWS ') +
    listing(c, c + 1800000, 'Daily News: Special') +
    listing(d, d + 1800000, 'Daily News') +
    listing(base + 8 * 86400000, base + 8 * 86400000 + 1800000, 'Daily News') // beyond horizon
  const f = await fixture(t, guide, true)
  const rule = await createDvrRule(f.store, f.owner, {
    channelId: f.channel.id,
    programmeId: f.programme('Daily News', a).id,
    paddingBeforeSeconds: 120,
    paddingAfterSeconds: 300,
  })
  assert.equal(rule.title, 'Daily News')
  assert.equal(rule.status, 'active')
  const scheduled = f.ruleRecordings(rule.id)
  assert.deepEqual(
    scheduled.map((r) => r.starts_at),
    [a, b, d].map((s) => s - 120000),
  )
  assert.deepEqual(
    scheduled.map((r) => r.ends_at),
    [a, b, d].map((s) => s + 1800000 + 300000),
  )
  assert.equal(
    f.ownerRecordings(f.owner.id).length,
    3,
    'started/other-title/far programmes skipped',
  )
  assert.equal(rule.scheduledCount, 3)
  assert.ok(rule.matches.every((m) => m.state === 'scheduled' && m.recordingState === 'scheduled'))
  assert.equal(
    recordings(f.store, f.owner, { own: 'true' }).items.length,
    3,
    'rule recordings are ordinary recordings',
  )

  // Repeated evaluation, concurrent passes and a guide refresh never duplicate.
  await Promise.all([
    evaluateDvrRules(f.store),
    evaluateDvrRules(f.store),
    evaluateDvrRules(f.store),
  ])
  await refreshTv(f.store, true)
  await evaluateDvrRules(f.store, { forceRefresh: true })
  assert.equal(f.ownerRecordings(f.owner.id).length, 3)

  // Restart: a new process over the same database keeps rule state and history.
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
  ensureDvrRuleSchema(restarted)
  const summary = await evaluateDvrRules(restarted)
  assert.equal(summary.rules, 1)
  assert.equal(summary.scheduled, 0)
  assert.equal(summary.duplicates + summary.skipped, 0)
  assert.equal(
    restarted.one('SELECT COUNT(*) n FROM dvr_recordings WHERE profile_id=?', f.owner.id)!.n,
    3,
  )
  const owner = profileDto(
    restarted.one(
      'SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?',
      f.owner.id,
    )!,
  )
  const after = dvrRuleDetails(restarted, owner, rule.id)
  assert.equal(after.status, 'active')
  assert.ok(after.events.some((e) => e.kind === 'created'))
  assert.equal(after.matches.filter((m) => m.state === 'scheduled').length, 3)
})

test('an interrupted claim is linked or retried after restart without a second recording', async (t) => {
  const base = now()
  const [a, b] = future(base, 2, 26)
  const f = await fixture(t, listing(a, a + 1800000, 'Quiz') + listing(b, b + 1800000, 'Quiz'))
  const rule = await createDvrRule(f.store, f.owner, {
    channelId: f.channel.id,
    title: 'Quiz',
  })
  assert.equal(f.ruleRecordings(rule.id).length, 2)
  // Simulate a crash after scheduleRecording (first) and before it (second).
  const [first, second] = f.store.all(
    'SELECT * FROM dvr_rule_matches WHERE rule_id=? ORDER BY starts_at',
    rule.id,
  )
  f.store.run(
    "UPDATE dvr_rule_matches SET state='pending',claim='lost-claim',recording_id=NULL WHERE id=?",
    first.id,
  )
  changeRecording(f.store, f.owner, second.recording_id, 'stop')
  f.store.run(
    "UPDATE dvr_rule_matches SET state='pending',claim='lost-claim',recording_id=NULL WHERE id=?",
    second.id,
  )
  await evaluateDvrRules(f.store)
  const matches = f.store.all(
    'SELECT * FROM dvr_rule_matches WHERE rule_id=? ORDER BY starts_at',
    rule.id,
  )
  assert.equal(matches[0].state, 'scheduled')
  assert.equal(matches[0].recording_id, first.recording_id, 'existing recording linked')
  assert.equal(matches[1].state, 'scheduled')
  assert.notEqual(matches[1].recording_id, second.recording_id, 'released claim rescheduled')
  assert.equal(
    f.store.one(
      "SELECT COUNT(*) n FROM dvr_recordings WHERE profile_id=? AND state='scheduled'",
      f.owner.id,
    )!.n,
    2,
  )
})

test('restricted, unknown and unbounded programmes are inspectable but never queued', async (t) => {
  const base = now()
  const [a, b, c, d] = future(base, 1, 3, 5, 7)
  const f = await fixture(
    t,
    listing(a, a + 1800000, 'Cartoons') +
      listing(b, b + 1800000, 'Cartoons', adult) +
      listing(c, c + 1800000, 'Cartoons', unknown) +
      listing(d, null, 'Cartoons'),
  )
  await assert.rejects(
    createDvrRule(f.store, f.child, { channelId: f.channel.id, title: 'Cartoons' }),
    /content limits create rules from a permitted guide programme/,
  )
  await assert.rejects(
    createDvrRule(f.store, f.child, {
      channelId: f.channel.id,
      programmeId: f.programme('Cartoons', b).id,
    }),
    /unavailable for this profile/,
  )
  const rule = await createDvrRule(f.store, f.child, {
    channelId: f.channel.id,
    programmeId: f.programme('Cartoons', a).id,
  })
  assert.deepEqual(
    f.ruleRecordings(rule.id).map((r) => r.starts_at),
    [a],
  )
  const byStart = new Map(rule.matches.map((m) => [m.startsAt, m]))
  assert.equal(byStart.get(b)!.state, 'skipped')
  assert.equal(byStart.get(b)!.title, 'Restricted programme', 'masked for the limited owner')
  assert.equal(byStart.get(b)!.programmeId, null)
  assert.equal(byStart.get(c)!.state, 'skipped')
  assert.equal(byStart.get(c)!.restricted, true)
  const unbounded = f.store.one(
    'SELECT * FROM dvr_rule_matches WHERE rule_id=? AND starts_at=?',
    rule.id,
    d,
  )
  // The guide parser infers no end for the last programme; it must not be queued.
  assert.equal(unbounded?.state, 'skipped')
  assert.match(unbounded!.message, /no end time/)
  // The owner keeps seeing their own rule title; an unlimited manager sees all.
  assert.equal(rule.title, 'Cartoons')
  const managerView = dvrRuleDetails(f.store, f.owner, rule.id)
  assert.equal(managerView.restricted, false)
  assert.equal(managerView.matches.find((m) => m.startsAt === b)!.title, 'Cartoons')

  // A later classification correction lets the skipped programme be recorded.
  f.state.guide = guideXml(
    listing(a, a + 1800000, 'Cartoons') +
      listing(b, b + 1800000, 'Cartoons') +
      listing(c, c + 1800000, 'Cartoons', unknown),
  )
  await evaluateDvrRules(f.store, { forceRefresh: true })
  assert.deepEqual(
    f.ruleRecordings(rule.id).map((r) => r.starts_at),
    [a, b],
  )
})

test('permission loss during the guide refresh blocks the rule and it resumes when restored', async (t) => {
  const base = now()
  const [a, b] = future(base, 1, 2)
  const f = await fixture(t, listing(a, a + 1800000, 'Match') + listing(b, b + 1800000, 'Match'))
  f.store.options.recordingsRoot = undefined
  await assert.rejects(
    createDvrRule(f.store, f.owner, { channelId: f.channel.id, title: 'Match' }),
    /configure recording storage/,
  )
  f.store.options.recordingsRoot = join(f.root, 'archive')
  const rule = await createDvrRule(f.store, f.owner, { channelId: f.channel.id, title: 'Match' })
  assert.equal(f.ruleRecordings(rule.id).length, 2)
  f.state.guide = guideXml(
    listing(a, a + 1800000, 'Match') +
      listing(b, b + 1800000, 'Match') +
      listing(b + hour, b + hour + 1800000, 'Match'),
  )
  f.state.beforeGuide = async () => {
    f.store.run('UPDATE profiles SET can_record=0 WHERE id=?', f.owner.id)
  }
  await evaluateDvrRules(f.store, { forceRefresh: true })
  f.state.beforeGuide = null
  let details = dvrRuleDetails(f.store, f.owner, rule.id)
  assert.equal(details.status, 'blocked')
  assert.match(details.message, /Recording is disabled/)
  assert.equal(f.ownerRecordings(f.owner.id).length, 2, 'no new schedule after revocation')
  f.store.run('UPDATE profiles SET can_record=1 WHERE id=?', f.owner.id)
  await evaluateDvrRules(f.store)
  details = dvrRuleDetails(f.store, f.owner, rule.id)
  assert.equal(details.status, 'active')
  assert.equal(f.ruleRecordings(rule.id).length, 3)
  assert.ok(details.events.some((e) => e.kind === 'resumed'))
})

test('permission loss while scheduleRecording awaits a refresh prevents a new recording', async (t) => {
  const base = now()
  const [a] = future(base, 1)
  const f = await fixture(t, listing(a, a + 1800000, 'Late Show'))
  const rule = await createDvrRule(f.store, f.owner, {
    channelId: f.channel.id,
    title: 'Late Show',
  })
  const [scheduled] = f.ruleRecordings(rule.id)
  changeRecording(f.store, f.owner, scheduled.id, 'stop')
  // Release the stopped broadcast so the next pass schedules it again.
  f.store.run("UPDATE dvr_rule_matches SET state='skipped' WHERE rule_id=?", rule.id)
  let refreshed: Promise<void> | undefined
  f.state.beforeGuide = async () => {
    f.store.run('UPDATE accounts SET can_record=0 WHERE id=?', f.owner.accountId)
  }
  await evaluateDvrRules(f.store, {
    beforeSchedule: () => {
      // A refresh begins after the claim; scheduleRecording awaits it.
      refreshed = refreshTv(f.store, true)
    },
  })
  await refreshed
  f.state.beforeGuide = null
  const all = f.ownerRecordings(f.owner.id)
  assert.equal(all.length, 1)
  assert.ok(
    all.every((r) => r.state === 'cancelled'),
    'the original stopped recording remains and no new capture is queued',
  )
  const match = f.store.one('SELECT * FROM dvr_rule_matches WHERE rule_id=?', rule.id)!
  assert.equal(match.state, 'skipped')
  assert.match(match.message, /Recording is disabled/)
  const details = dvrRuleDetails(f.store, f.owner, rule.id)
  assert.equal(details.status, 'blocked')
})

test('disable keeps history, optional stop releases unstarted schedules, and viewer stops are respected', async (t) => {
  const base = now()
  const [a, b, c] = future(base, 1, 2, 3)
  const f = await fixture(
    t,
    listing(a, a + 1800000, 'Gardening') +
      listing(b, b + 1800000, 'Gardening') +
      listing(c, c + 1800000, 'Gardening'),
  )
  const rule = await createDvrRule(f.store, f.owner, {
    channelId: f.channel.id,
    title: 'Gardening',
  })
  const [first] = f.ruleRecordings(rule.id)
  // A viewer stops one broadcast; the rule must not resurrect it.
  changeRecording(f.store, f.owner, first.id, 'stop')
  await evaluateDvrRuleNow(f.store, f.owner, rule.id)
  assert.equal(f.ownerRecordings(f.owner.id).length, 3)
  assert.equal(
    dvrRuleDetails(f.store, f.owner, rule.id).matches.find((m) => m.startsAt === a)!.state,
    'scheduled',
  )

  await assert.rejects(
    editDvrRule(f.store, f.owner, rule.id, { cancelScheduled: true }),
    /applies when disabling/,
  )
  const disabled = await editDvrRule(f.store, f.owner, rule.id, {
    enabled: false,
    cancelScheduled: true,
  })
  assert.equal(disabled.status, 'disabled')
  assert.match(disabled.message, /2 unstarted recordings were stopped/)
  assert.ok(f.ownerRecordings(f.owner.id).every((r) => r.state === 'cancelled'))
  assert.equal(disabled.matches.length, 3, 'match history retained')
  assert.ok(
    f.store.one("SELECT COUNT(*) n FROM dvr_events WHERE recording_id=? AND kind='stop'", first.id)!
      .n,
  )
  // Disabled rules are not evaluated.
  assert.equal((await evaluateDvrRules(f.store)).rules, 0)
  await assert.rejects(evaluateDvrRuleNow(f.store, f.owner, rule.id), /Enable this rule/)

  const enabled = await editDvrRule(f.store, f.owner, rule.id, {
    enabled: true,
    paddingAfterSeconds: 600,
  })
  assert.equal(enabled.status, 'active')
  const active = f.store.all(
    "SELECT * FROM dvr_recordings WHERE profile_id=? AND state='scheduled' ORDER BY starts_at",
    f.owner.id,
  )
  assert.deepEqual(
    active.map((r) => r.starts_at),
    [b, c],
    'released broadcasts return; the viewer-stopped one does not',
  )
  assert.ok(active.every((r) => r.padding_after === 600))
  assert.equal(f.ownerRecordings(f.owner.id).length, 5, 'cancelled history is kept')

  const removed = await deleteDvrRule(f.store, f.owner, rule.id, { cancelScheduled: true })
  assert.equal(removed.stopped, 2)
  assert.equal(f.store.one('SELECT id FROM dvr_rules WHERE id=?', rule.id), undefined)
  assert.equal(f.ownerRecordings(f.owner.id).length, 5, 'recordings survive rule deletion')
})

test('source changes block until an explicit re-enable rebinds the current source', async (t) => {
  const base = now()
  const [a, b] = future(base, 1, 2)
  const f = await fixture(t, listing(a, a + 1800000, 'Weather'))
  const rule = await createDvrRule(f.store, f.owner, { channelId: f.channel.id, title: 'Weather' })
  assert.equal(f.ruleRecordings(rule.id).length, 1)
  f.store.options.iptvAllowedOrigins = [f.origin]
  f.state.guide = guideXml(listing(a, a + 1800000, 'Weather') + listing(b, b + 1800000, 'Weather'))
  await evaluateDvrRules(f.store, { forceRefresh: true })
  let details = dvrRuleDetails(f.store, f.owner, rule.id)
  assert.equal(details.status, 'blocked')
  assert.match(details.message, /source changed/)
  assert.equal(f.ownerRecordings(f.owner.id).length, 1)
  assert.doesNotMatch(JSON.stringify(details), /127\.0\.0\.1|token=|provider-fixture/)
  details = await editDvrRule(f.store, f.owner, rule.id, { enabled: true })
  assert.equal(details.status, 'active')
  assert.equal(f.ownerRecordings(f.owner.id).length, 2)
})

test('guide corrections supersede an unstarted rule schedule instead of duplicating it', async (t) => {
  const base = now()
  const [a] = future(base, 2)
  const f = await fixture(t, listing(a, a + 1800000, 'Documentary'))
  const rule = await createDvrRule(f.store, f.owner, {
    channelId: f.channel.id,
    title: 'Documentary',
  })
  const [old] = f.ruleRecordings(rule.id)
  // Moved by ten minutes: a new guide identity overlapping the old window.
  f.state.guide = guideXml(listing(a + 600000, a + 2400000, 'Documentary'))
  await evaluateDvrRules(f.store, { forceRefresh: true })
  const moved = f.ruleRecordings(rule.id)
  assert.equal(moved.length, 1)
  assert.equal(moved[0].starts_at, a + 600000)
  assert.equal(
    f.store.one('SELECT state FROM dvr_recordings WHERE id=?', old.id)!.state,
    'cancelled',
  )
  const states = dvrRuleDetails(f.store, f.owner, rule.id)
    .matches.map((m) => m.state)
    .sort()
  assert.deepEqual(states, ['scheduled', 'superseded'])
  // A guide that drops the programme without a replacement leaves the schedule alone.
  f.state.guide = guideXml('')
  await evaluateDvrRules(f.store, { forceRefresh: true })
  assert.equal(
    f.store.one('SELECT state FROM dvr_recordings WHERE id=?', moved[0].id)!.state,
    'scheduled',
  )
})

test('existing manual recordings and the profile limit prevent duplicate or excess schedules', async (t) => {
  const base = now()
  const starts = Array.from({ length: 12 }, (_, i) => base + (i + 1) * hour)
  const f = await fixture(t, starts.map((s) => listing(s, s + 1800000, 'Hourly')).join(''))
  const manual = await scheduleRecording(f.store, f.owner, f.channel.id, {
    programmeId: f.programme('Hourly', starts[0]).id,
  })
  const rule = await createDvrRule(f.store, f.owner, { channelId: f.channel.id, title: 'Hourly' })
  const details = dvrRuleDetails(f.store, f.owner, rule.id)
  const first = details.matches.find((m) => m.startsAt === starts[0])!
  assert.equal(first.state, 'duplicate')
  assert.equal(first.recordingId, manual.id)
  assert.equal(
    f.store.one(
      "SELECT COUNT(*) n FROM dvr_recordings WHERE profile_id=? AND state='scheduled'",
      f.owner.id,
    )!.n,
    10,
    'profile limit enforced by scheduleRecording',
  )
  const skipped = f.store.all(
    "SELECT * FROM dvr_rule_matches WHERE rule_id=? AND state='skipped'",
    rule.id,
  )
  assert.equal(skipped.length, 2)
  assert.ok(skipped.every((m) => /ten scheduled/.test(m.message)))
})

test('owner, household manager and administrator controls with masking across households', async (t) => {
  const base = now()
  const [a, b] = future(base, 1, 2)
  const f = await fixture(
    t,
    listing(a, a + 1800000, 'Late Film') + listing(b, b + 1800000, 'Late Film', adult),
  )
  // Second household: manager + unlimited member.
  const accountId = await createAccount(f.store, 'second-home', 'public-second-fixture', 'Second')
  const memberId = id()
  f.store.run(
    'INSERT INTO profiles (id,account_id,name,avatar) VALUES (?,?,?,?)',
    memberId,
    accountId,
    'Member',
    'sage',
  )
  const load = (profileId: string): Profile =>
    profileDto(
      f.store.one(
        'SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?',
        profileId,
      )!,
    )
  const manager = load(
    f.store.one('SELECT id FROM profiles WHERE account_id=? AND is_manager=1', accountId)!.id,
  )
  const member = load(memberId)
  const rule = await createDvrRule(f.store, member, { channelId: f.channel.id, title: 'Late Film' })
  assert.equal(f.ruleRecordings(rule.id).length, 2)

  // Unrelated non-manager (first household child) cannot see the rule at all.
  assert.throws(() => dvrRuleDetails(f.store, f.child, rule.id), /unavailable/)
  assert.equal(dvrRules(f.store, f.child).items.length, 0)
  await assert.rejects(editDvrRule(f.store, f.child, rule.id, { enabled: false }), /unavailable/)
  // Administrator (first household manager) can see and manage it.
  assert.equal(dvrRuleDetails(f.store, f.owner, rule.id).title, 'Late Film')
  assert.ok(dvrRules(f.store, f.owner).items.some((r) => r.id === rule.id))
  assert.equal(dvrRules(f.store, f.owner, { own: 'true' }).items.length, 0)
  // A household manager with a content limit sees a masked rule but can still disable it.
  f.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', manager.id)
  const limited = load(manager.id)
  const masked = dvrRuleDetails(f.store, limited, rule.id)
  assert.equal(masked.restricted, true)
  assert.equal(masked.title, 'Restricted rule')
  assert.deepEqual(masked.matches, [])
  assert.equal(masked.canEdit, false)
  assert.doesNotMatch(JSON.stringify(masked), /Late Film/)
  await assert.rejects(
    editDvrRule(f.store, limited, rule.id, { title: 'Something else' }),
    /Only an unrestricted owner or manager/,
  )
  const disabled = await editDvrRule(f.store, limited, rule.id, { enabled: false })
  assert.equal(disabled.status, 'disabled')
  // Removing the member's recording permission prevents re-enabling.
  f.store.run('UPDATE profiles SET can_record=0 WHERE id=?', memberId)
  await assert.rejects(
    editDvrRule(f.store, f.owner, rule.id, { enabled: true }),
    /Recording is disabled/,
  )
  // Duplicate rules for one owner/channel/title are rejected.
  f.store.run('UPDATE profiles SET can_record=1 WHERE id=?', memberId)
  await assert.rejects(
    createDvrRule(f.store, member, { channelId: f.channel.id, title: '  late   FILM ' }),
    /already have a rule/,
  )
})

test('the HTTP adapter validates strict bodies and the worker evaluates in the background', async (t) => {
  const base = now()
  const [a] = future(base, 1)
  const f = await fixture(t, listing(a, a + 1800000, 'Cooking'))
  const call = (method: string, path: string, body: unknown = {}) =>
    routeDvrRules({
      store: f.store,
      current: f.owner,
      fresh: () => f.active(),
      device: f.device,
      method,
      path,
      query: new URLSearchParams(),
      parse: async <T>(schema: z.ZodType<T>) => schema.parse(body),
    })
  assert.equal(await call('GET', 'recordings'), null)
  await assert.rejects(
    call('POST', 'dvr-rules', { channelId: f.channel.id, title: 'Cooking', programmeId: 'x' }),
    /Choose a guide programme or enter a title/,
  )
  await assert.rejects(
    call('POST', 'dvr-rules', { channelId: f.channel.id, title: 'Cooking', streamUrl: 'x' }),
  )
  const created = await call('POST', 'dvr-rules', { channelId: f.channel.id, title: 'Cooking' })
  assert.equal(created!.status, 201)
  const ruleId = (created!.body as { id: string }).id
  assert.equal(f.ruleRecordings(ruleId).length, 1)
  const listed = await call('GET', 'dvr-rules')
  assert.equal((listed!.body as { items: unknown[] }).items.length, 1)
  await call('POST', `dvr-rules/${ruleId}`, { enabled: false, cancelScheduled: true })
  await call('POST', `dvr-rules/${ruleId}`, { enabled: true })
  assert.equal(f.ruleRecordings(ruleId).length, 1)
  await assert.rejects(call('POST', `dvr-rules/${ruleId}/unknown`), /Unknown recording rule/)

  // Background worker picks up a new guide programme after wake.
  f.state.guide = guideXml(
    listing(a, a + 1800000, 'Cooking') + listing(a + hour, a + hour + 1800000, 'Cooking'),
  )
  await refreshTv(f.store, true)
  const worker = startDvrRules(f.store, 60000)
  await worker.settled()
  assert.equal(f.ruleRecordings(ruleId).length, 2)
  const deleted = await call('POST', `dvr-rules/${ruleId}/delete`, {})
  assert.deepEqual(deleted!.body, { ok: true, stopped: 0 })
})
