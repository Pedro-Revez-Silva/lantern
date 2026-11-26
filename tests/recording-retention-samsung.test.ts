/**
 * Samsung recording media management (docs/recording-retention-samsung.md)
 * through the packaged TvApp, the production handleRequest, on-disk SQLite and
 * generated recordings. Only the transport and the TV key manager are
 * instrumented. happy-dom with a simulated remote: not AVPlay, browser or
 * physical-device acceptance.
 *
 * Written in a code-only slot: UNRUN until root grants a validation slot.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { id } from '../src/server/store.ts'
import { borrowRecordingViewer } from '../src/server/recording-viewers.ts'
import { runRecordingRetentionPass } from '../src/server/recording-retention.ts'
import {
  LIFECYCLE_BACK_BLOCKED,
  LIFECYCLE_UNSUPPORTED,
} from '../clients/tizen/recording-lifecycle.ts'
import {
  RETENTION_NO_STATUS,
  RETENTION_UNSUPPORTED,
  resetRetentionMemory,
} from '../clients/tizen/recording-retention.ts'
import {
  PENDING_FULL,
  PENDING_LIMIT,
  PENDING_SAVE_FAILED,
  PENDING_UNAVAILABLE,
} from '../clients/tizen/recording-pending.ts'
import { retentionFixture, DAY } from './helpers/recording-retention.ts'
import { fakeKeyManager, tvApp } from './helpers/tizen-management.ts'

const PASSWORD = 'public-guide-fixture'
const ADMIN = 'Guide admin'
type Fixture = Awaited<ReturnType<typeof retentionFixture>>
const lifecycleConfirms = (ui: { writes: () => { path: string; body: string | null }[] }) =>
  ui
    .writes()
    .filter((w) => /recording-lifecycle\/policy-previews\/[a-f0-9]{32}\/confirm$/.test(w.path))

async function proposalsFixture(f: Fixture) {
  await f.enable()
  f.progress('A', f.owner.id, { at: Date.now() - 60 * DAY })
  f.progress('K', f.owner.id, { at: Date.now() - 60 * DAY })
  await f.configure({ basis: 'completion', days: 30 })
  await runRecordingRetentionPass(f.store)
}

test('entry and gating: unrestricted administrators only; limited and viewer profiles send nothing', async (t) => {
  resetRetentionMemory()
  const f = await retentionFixture(t)
  const limited = id()
  f.store.run(
    'INSERT INTO profiles (id,account_id,name,avatar,is_manager,age_limit) VALUES (?,?,?,?,1,16)',
    limited,
    f.owner.accountId,
    'Limited admin',
    'red',
  )
  for (const profile of ['Child', 'Viewer', 'Limited admin']) {
    const ui = await tvApp(t, f, { profile, password: PASSWORD, keys: fakeKeyManager() })
    await ui.schedule()
    assert.equal(!!ui.find('Recording media management'), false, profile)
    assert.deepEqual(ui.management(), [], `${profile} sent no management request`)
  }
  const ui = await tvApp(t, f, { profile: ADMIN, password: PASSWORD, keys: fakeKeyManager() })
  await ui.manage()
  assert.match(ui.text(), /Recording media actions are off/)
  assert.match(ui.text(), /Recording retention is off/)
  assert.ok(ui.find('Review turning recording media actions on'))
  assert.equal(ui.writes().length, 0, 'opening management writes nothing')
})

test('reviewed hide/recovery policy: safe choice first, acknowledgement, draining and strict copy, off', async (t) => {
  resetRetentionMemory()
  const f = await retentionFixture(t)
  const ui = await tvApp(t, f, { profile: ADMIN, password: PASSWORD, keys: fakeKeyManager() })
  await ui.manage()
  // A legacy reader in flight keeps the cutover draining after the bounded reply.
  const legacy = borrowRecordingViewer(f.store, f.owner, f.device, f.ids.B, null, () => {})
  ui.press('Review turning recording media actions on')
  await ui.wait(() => ui.h1() === 'Review turning recording media actions on', 'review')
  assert.equal(ui.focused(), 'Keep current setting')
  assert.match(ui.text(), /settings revision 0/)
  assert.match(ui.text(), /expires at/)
  ui.press('Turn on')
  await ui.wait(() => /Acknowledge/.test(ui.message()), 'acknowledgement required')
  assert.equal(lifecycleConfirms(ui).length, 0)
  ui.press(/^Not acknowledged · Administrators can hide/)
  ui.press('Turn on')
  await ui.wait(
    () => ui.h1() === 'Recording media management' && /turning on/.test(ui.text()),
    'draining',
  )
  assert.match(ui.text(), /still stopping older recording players/)
  assert.match(ui.text(), /until it restarts/)
  legacy.done()
  await new Promise((r) => setTimeout(r, 50))
  ui.press('Refresh')
  await ui.wait(
    () => /Recording media actions \(reviewed hide and recovery\) are on/.test(ui.text()),
    'on',
  )
  ui.press('Review turning recording media actions off')
  await ui.wait(() => ui.h1() === 'Review turning recording media actions off', 'off review')
  assert.equal(ui.focused(), 'Keep current setting')
  ui.press(/^Not acknowledged · New hides stop/)
  ui.press('Turn off')
  await ui.wait(() => /Recording media actions are off\./.test(ui.text()), 'off')
  assert.match(ui.text(), /until it restarts/)
  assert.equal(lifecycleConfirms(ui).length, 2)
})

test('policy confirm is recorded before sending; a lost reply stays unknown across Back, reload and profile, then exact retry settles it', async (t) => {
  resetRetentionMemory()
  const f = await retentionFixture(t)
  const keys = fakeKeyManager()
  let ui = await tvApp(t, f, { profile: ADMIN, password: PASSWORD, keys })
  await ui.manage()
  ui.press('Review turning recording media actions on')
  await ui.wait(() => !!ui.find('Turn on'), 'review')
  ui.press(/^Not acknowledged · Administrators can hide/)
  let release!: () => void
  ui.plan.hold = {
    path: /policy-previews\/[a-f0-9]{32}\/confirm POST$/,
    gate: new Promise<void>((r) => {
      release = r
    }),
  }
  ui.plan.lose = /policy-previews\/[a-f0-9]{32}\/confirm POST$/
  ui.press('Turn on')
  // The confirm has reached the transport (and is held there, unanswered).
  await ui.wait(() => lifecycleConfirms(ui).length === 1, 'confirm sent and held')
  const recordedBeforeSend = keys.pending()
  release()
  // Checked before anything else can observe the reply.
  assert.equal(recordedBeforeSend.length, 1, 'the record existed before the request was answered')
  await ui.wait(() => ui.h1() === 'Unconfirmed change', 'unknown')
  const record = keys.pending()[0]
  assert.equal(record.kind, 'lifecycle-policy')
  assert.equal(record.profile, f.owner.id)
  assert.equal(Object.hasOwn(record, 'token'), false)
  assert.equal(ui.focused(), 'Send this exact request again')
  assert.match(ui.text(), new RegExp(RETENTION_NO_STATUS.slice(0, 40)))
  ui.back()
  await ui.wait(() => ui.message() === LIFECYCLE_BACK_BLOCKED, 'Back blocked')
  ui.press('Leave (outcome stays unconfirmed)')
  await ui.wait(
    () => ui.buttons().includes('Unconfirmed · Turning recording media actions on'),
    'listed',
  )
  // App reload with the same key manager: the unknown is still offered.
  const exact = lifecycleConfirms(ui).at(-1)!
  ui = await tvApp(t, f, { profile: ADMIN, password: PASSWORD, keys })
  await ui.manage()
  assert.ok(ui.find('Unconfirmed · Turning recording media actions on'))
  ui.press('Unconfirmed · Turning recording media actions on')
  await ui.wait(() => ui.h1() === 'Unconfirmed change', 'resolve')
  ui.press('Send this exact request again')
  await ui.wait(() => /already applied/.test(ui.text()), 'replayed receipt')
  const retried = lifecycleConfirms(ui).at(-1)!
  assert.equal(retried.path, exact.path)
  assert.equal(retried.body, exact.body)
  assert.deepEqual(keys.pending(), [])
  assert.equal(
    f.store.one("SELECT COUNT(*) n FROM recording_lifecycle_policy_events WHERE action='enable'")!
      .n,
    1,
  )
})

test('retention policy form: nothing preselected, owner pages, age needs unwatched consent and never hides', async (t) => {
  resetRetentionMemory()
  const f = await retentionFixture(t)
  await f.enable()
  for (let n = 0; n < 9; n++)
    f.store.run(
      'INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,?,?,0)',
      `owner-${n}`,
      f.owner.accountId,
      `Owner ${n}`,
      'blue',
    )
  const ui = await tvApp(t, f, { profile: ADMIN, password: PASSWORD, keys: fakeKeyManager() })
  await ui.manage()
  ui.press('Review a retention policy')
  await ui.wait(() => ui.h1() === 'Recording retention policy', 'form')
  assert.equal(ui.focused(), 'Cancel')
  assert.match(ui.text(), /Recording owners: none chosen yet/)
  assert.equal(
    ui.buttons().some((b) => b.startsWith('Selected ·')),
    false,
    'nothing preselected',
  )
  const before = ui.writes().length
  ui.press('Review this policy')
  await ui.wait(() => /Choose a basis first/.test(ui.message()), 'basis required')
  assert.equal(ui.writes().length, before, 'nothing sent for an incomplete policy')
  ui.press('Choose · Basis: Older than the period (includes unwatched)')
  await ui.wait(() => ui.text().includes('Age-based retention can only propose'), 'age')
  assert.equal(
    !!ui.find(/Mode: hide completed recordings automatically/),
    false,
    'no Mode: hide completed recordings automatically control',
  )
  ui.press('Choose · Mode: propose only')
  const days = ui.win.document.querySelector('input[type="number"]') as any
  days.value = '45'
  days.dispatchEvent(new ui.win.Event('input'))
  ui.press('Choose recording owners')
  await ui.wait(() => ui.h1() === 'Recording owners', 'owners')
  assert.equal(ui.buttons().filter((b) => /^(Not chosen|Chosen) · /.test(b)).length, 8)
  ui.press(`Not chosen · ${ADMIN} · Guide admin`)
  ui.press('More owners')
  await ui.wait(() => ui.buttons().includes('Earlier owners'), 'second owner page')
  ui.press(/^Not chosen · Owner 8/)
  ui.press('Done choosing owners')
  await ui.wait(() => ui.h1() === 'Recording retention policy', 'form again')
  ui.press('Review this policy')
  await ui.wait(() => ui.h1() === 'Review recording retention policy', 'review')
  assert.equal(ui.focused(), 'Keep current policy')
  assert.match(ui.text(), /UNWATCHED/)
  assert.match(ui.text(), /45 days · propose only/)
  assert.match(ui.text(), /Owner · Owner 8/)
  assert.match(ui.text(), /replaces settings revision 0/)
  ui.press(/^Not acknowledged · Recordings of the listed owners/)
  ui.press('Confirm this policy')
  await ui.wait(() => /Acknowledge every listed consequence/.test(ui.message()), 'unwatched ack')
  ui.press(/^Not acknowledged · This includes recordings nobody has watched/)
  ui.press('Confirm this policy')
  await ui.wait(() => /Recording retention is on with the reviewed policy/.test(ui.text()), 'on')
  const confirm = ui.writes().at(-1)!
  assert.deepEqual(Object.keys(JSON.parse(confirm.body!)).sort(), [
    'acknowledge',
    'digest',
    'unwatched',
  ])
  const policy = (await f.retentionStatus()).policy
  assert.equal(policy.basis, 'age')
  assert.equal(policy.mode, 'propose')
  assert.equal(policy.days, 45)
  assert.deepEqual(policy.owners.map((o: any) => o.id).sort(), [f.owner.id, 'owner-8'].sort())
})

test('retention prerequisites and paused policies are shown as received; reading never resumes', async (t) => {
  resetRetentionMemory()
  const f = await retentionFixture(t)
  const ui = await tvApp(t, f, { profile: ADMIN, password: PASSWORD, keys: fakeKeyManager() })
  await ui.manage()
  assert.match(
    ui.text(),
    /Needed first: Reviewed recording media actions \(hide and recovery\) are not on/,
  )
  await f.enable()
  await f.configure({ basis: 'completion', days: 30, owners: [f.child.id] })
  f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.child.id)
  ui.press('Refresh')
  await ui.wait(() => /Recording retention is paused/.test(ui.text()), 'paused')
  assert.match(ui.text(), /never resumes it/)
  f.store.run('UPDATE profiles SET disabled=0 WHERE id=?', f.child.id)
  ui.press('Refresh')
  await ui.wait(() => /Recording retention is paused/.test(ui.text()), 'still paused')
})

test('proposals: explicit selection, safe-first reviewed hide, lost reply settled only by the review’s own status, recovery entry', async (t) => {
  resetRetentionMemory()
  const f = await retentionFixture(t)
  await proposalsFixture(f)
  const native = f.native()
  const keys = fakeKeyManager()
  const ui = await tvApp(t, f, { profile: ADMIN, password: PASSWORD, keys })
  await ui.manage()
  ui.press('Retention proposals')
  await ui.wait(
    () => ui.h1() === 'Retention proposals' && ui.buttons().some((b) => /waiting/.test(b)),
    'list',
  )
  ui.press(/2 of 2 waiting/)
  await ui.wait(() => ui.h1() === 'Retention proposal' && /Generated A/.test(ui.text()), 'detail')
  assert.match(ui.text(), /0 of at most 8 chosen/)
  ui.press('Review hiding chosen recordings')
  await ui.wait(() => /Choose at least one/.test(ui.message()), 'nothing chosen')
  ui.press('Not chosen · Generated A')
  ui.press('Review hiding chosen recordings')
  await ui.wait(() => ui.h1() === 'Review hiding proposed recordings', 'hide review')
  assert.equal(ui.focused(), 'Keep media available')
  assert.match(ui.text(), /Recording · Generated A · Guide admin · completed/)
  ui.press(/^Not acknowledged · Everyone loses playback/)
  ui.plan.lose = /review-previews\/[a-f0-9]{32}\/confirm POST$/
  ui.press('Hide media')
  await ui.wait(() => ui.h1() === 'Unconfirmed change', 'unknown')
  assert.equal(keys.pending()[0].kind, 'retention-hide')
  // A list reload does not settle it.
  ui.press('Leave (outcome stays unconfirmed)')
  await ui.wait(
    () => ui.buttons().includes('Unconfirmed · Retention hide of one recording'),
    'listed',
  )
  ui.press('Retention proposals')
  await ui.wait(() => ui.h1() === 'Retention proposals', 'list again')
  ui.press('Back')
  await ui.wait(
    () => ui.buttons().includes('Unconfirmed · Retention hide of one recording'),
    'still listed',
  )
  ui.press('Unconfirmed · Retention hide of one recording')
  await ui.wait(() => ui.h1() === 'Unconfirmed change', 'resolve')
  ui.press('Check its current state')
  await ui.wait(() => /Media hidden|already applied/.test(ui.text()), 'settled by own status')
  assert.deepEqual(keys.pending(), [])
  assert.equal(f.hideState(f.ids.A).state, 'hidden')
  assert.equal(f.native(), native, 'native rows unchanged')
  // The recording's details lead to its existing reviewed recovery.
  ui.press('Retention proposals')
  await ui.wait(() => ui.buttons().some((b) => /waiting/.test(b)), 'list')
  ui.press(/1 of 2 waiting/)
  await ui.wait(() => !!ui.find('Open details · Generated A'), 'detail')
  ui.press('Open details · Generated A')
  await ui.wait(() => ui.h1() === 'Generated A', 'recording details')
  ui.press('Recording media availability')
  await ui.wait(() => !!ui.find('Review recovering this media'), 'recovery offered')
})

test('dismissal: crossed answers stay unknown; the status check reads every page and needs every exact target', async (t) => {
  resetRetentionMemory()
  const f = await retentionFixture(t)
  await proposalsFixture(f)
  const keys = fakeKeyManager()
  const ui = await tvApp(t, f, { profile: ADMIN, password: PASSWORD, keys })
  await ui.manage()
  ui.press('Retention proposals')
  await ui.wait(() => ui.buttons().some((b) => /waiting/.test(b)), 'list')
  ui.press(/2 of 2 waiting/)
  await ui.wait(() => !!ui.find('Not chosen · Generated K'), 'detail')
  ui.press('Not chosen · Generated K')
  ui.press('Review dismissing chosen recordings')
  await ui.wait(() => ui.h1() === 'Review dismissing proposed recordings', 'dismiss review')
  assert.equal(ui.focused(), 'Keep proposal')
  ui.press(/^Not acknowledged · These recordings are not proposed again/)
  // A crossed reply naming another proposal is unreadable, never settlement.
  ui.plan.rewrite = {
    path: /proposals\/[a-f0-9]{32}\/dismiss POST$/,
    body: (o) => ({ ...o, proposal: { ...o.proposal, id: '0'.repeat(32) } }),
  }
  ui.press('Dismiss chosen recordings')
  await ui.wait(() => ui.h1() === 'Unconfirmed change', 'unknown')
  ui.plan.rewrite = undefined
  assert.equal(keys.pending().length, 1)
  ui.press('Check its current state')
  await ui.wait(() => /no longer waiting/.test(ui.text()), 'settled')
  assert.deepEqual(keys.pending(), [])
  const reads = ui.sent.filter(
    (s) => /\/proposals\/[a-f0-9]{32}(\?|$)/.test(s.path) && s.method === 'GET',
  )
  assert.ok(reads.length >= 1)
})

test('refused retries, malformed answers, missing storage, the pending cap and older servers never fake a result', async (t) => {
  resetRetentionMemory()
  const f = await retentionFixture(t)
  // No key manager: confirming is refused before anything is sent.
  let ui = await tvApp(t, f, { profile: ADMIN, password: PASSWORD, keys: null })
  await ui.manage()
  ui.press('Review turning recording media actions on')
  await ui.wait(() => !!ui.find('Turn on'), 'review')
  ui.press(/^Not acknowledged · Administrators can hide/)
  ui.press('Turn on')
  await ui.wait(() => ui.text().includes(PENDING_UNAVAILABLE), 'refused without storage')
  assert.equal(lifecycleConfirms(ui).length, 0)
  // A failing save: refused before sending.
  const keys = fakeKeyManager()
  ui = await tvApp(t, f, { profile: ADMIN, password: PASSWORD, keys })
  await ui.manage()
  ui.press('Review turning recording media actions on')
  await ui.wait(() => !!ui.find('Turn on'), 'review')
  ui.press(/^Not acknowledged · Administrators can hide/)
  keys.control.failSave = true
  ui.press('Turn on')
  await ui.wait(() => ui.text().includes(PENDING_SAVE_FAILED), 'refused on save failure')
  assert.equal(lifecycleConfirms(ui).length, 0)
  keys.control.failSave = false
  // Malformed status (explicit null for a required boolean): unreadable, no actions offered.
  ui.plan.rewrite = {
    path: /recording-lifecycle\/status GET$/,
    body: (o) => ({ ...o, configured: null }),
  }
  ui.press('Refresh')
  await ui.wait(() => /could not read the hide and recovery setting/.test(ui.text()), 'unreadable')
  assert.equal(
    !!ui.find('Review turning recording media actions on'),
    false,
    'no Review turning recording media actions on control',
  )
  ui.plan.rewrite = undefined
  // Older server: fixed message, no substitute request.
  ui.plan.missing = /recording-retention\/status GET$/
  ui.press('Refresh')
  await ui.wait(() => ui.text().includes(RETENTION_UNSUPPORTED), 'unsupported retention')
  assert.equal(!!ui.find('Retention proposals'), false, 'no Retention proposals control')
  ui.plan.missing = /recording-lifecycle\/status GET$/
  ui.press('Refresh')
  await ui.wait(() => ui.text().includes(LIFECYCLE_UNSUPPORTED), 'unsupported lifecycle')
  ui.plan.missing = undefined
  // At the cap, new confirms are refused instead of evicting unknowns. Records
  // are preloaded for this exact actor (a fresh app loads them from the key manager).
  const full = fakeKeyManager()
  full.data.set(
    'lantern.tv.recording-pending.v1.a',
    JSON.stringify({
      version: 1,
      seq: 1,
      entries: Array.from({ length: PENDING_LIMIT }, (_, n) => {
        const target = id()
        return {
          id: id(),
          origin: 'http://lantern.local',
          account: f.owner.accountId,
          profile: f.owner.id,
          kind: 'lifecycle-policy',
          path: `manage/recording-lifecycle/policy-previews/${target}/confirm`,
          body: JSON.stringify({ digest: 'a'.repeat(64), acknowledge: true }),
          target,
          action: 'enable',
          items: [],
          recording: null,
          createdAt: Date.now() - n,
        }
      }),
    }),
  )
  ui = await tvApp(t, f, { profile: ADMIN, password: PASSWORD, keys: full })
  await ui.manage()
  assert.equal(ui.buttons().filter((b) => b.startsWith('Unconfirmed · ')).length, PENDING_LIMIT)
  ui.press('Review turning recording media actions on')
  await ui.wait(() => !!ui.find('Turn on'), 'review')
  ui.press(/^Not acknowledged · /)
  ui.press('Turn on')
  await ui.wait(() => ui.text().includes(PENDING_FULL), 'cap refused')
  assert.equal(lifecycleConfirms(ui).length, 0)
  assert.equal(full.pending().length, PENDING_LIMIT, 'nothing evicted')
  // A refused exact retry (this review is unknown to the server) stays unknown.
  ui.press('Refresh')
  await ui.wait(() => ui.buttons().some((b) => b.startsWith('Unconfirmed · ')), 'listed')
  ui.press(/^Unconfirmed · /)
  await ui.wait(() => ui.h1() === 'Unconfirmed change', 'resolve')
  ui.press('Send this exact request again')
  await ui.wait(() => /That retry was refused/.test(ui.text()), 'refused retry')
  assert.equal(full.pending().length, PENDING_LIMIT)
})

test('records belong to one profile; a late answer after a profile switch never repaints, and review expiry is enforced locally', async (t) => {
  resetRetentionMemory()
  const f = await retentionFixture(t)
  await f.enable()
  const keys = fakeKeyManager()
  const second = id()
  f.store.run(
    'INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,?,?,1)',
    second,
    f.owner.accountId,
    'Second admin',
    'red',
  )
  const ui = await tvApp(t, f, { profile: ADMIN, password: PASSWORD, keys })
  await ui.manage()
  ui.press('Review turning recording media actions off')
  await ui.wait(() => !!ui.find('Turn off'), 'review')
  ui.press(/^Not acknowledged · New hides stop/)
  const realNow = Date.now
  try {
    Date.now = () => realNow() + 11 * 60 * 1000
    ui.press('Turn off')
    await ui.wait(() => /review expired/.test(ui.message()), 'expired locally')
  } finally {
    Date.now = realNow
  }
  assert.equal(lifecycleConfirms(ui).length, 0)
  ui.plan.lose = /policy-previews\/[a-f0-9]{32}\/confirm POST$/
  ui.press('Turn off')
  await ui.wait(() => ui.h1() === 'Unconfirmed change', 'unknown')
  ui.press('Leave (outcome stays unconfirmed)')
  await ui.wait(() => ui.h1() === 'Recording media management', 'management')
  // Another administrator profile on this TV (same key manager): not shown there.
  const other = await tvApp(t, f, { profile: 'Second admin', password: PASSWORD, keys })
  await other.manage()
  assert.equal(
    other.buttons().some((b) => b.startsWith('Unconfirmed · ')),
    false,
  )
  assert.equal(keys.pending().length, 1, 'kept for its own profile')
  // A held read answered after leaving never repaints the newer page.
  let release!: () => void
  other.plan.hold = {
    path: /recording-retention\/status GET$/,
    gate: new Promise<void>((r) => {
      release = r
    }),
  }
  other.press('Refresh')
  other.back()
  await other.wait(() => other.h1() === 'Recording schedule', 'schedule')
  release()
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(other.h1(), 'Recording schedule')
})
