// Reviewed guide-to-native episode links and native-episode recording rules
// (docs/dvr-episode-identity.md). Real SQLite (two connections where noted),
// the production XMLTV parser/refresh, handleRequest, scheduleRecording,
// changeRecording and the real DvrWorker over the deterministic loopback
// IPTV/XMLTV fixture with generated HLS. No real provider, metadata or stream.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/server/store.ts'
import { refreshTv } from '../src/server/tv.ts'
import { DvrWorker, changeRecording, settleDvr } from '../src/server/dvr.ts'
import { createDvrRule, evaluateDvrRules, ensureDvrRuleSchema } from '../src/server/dvr-rules.ts'
import {
  evaluateEpisodeRules,
  previewEpisodeRule,
  confirmEpisodeRule,
  startDvrEpisodeRules,
  settleDvrEpisodeRules,
} from '../src/server/dvr-episode-rules.ts'
import {
  captureEpisodeIdentityProblem,
  disableRestoredEpisodeRules,
  EPISODE_IDENTITY_RESTORE_SQL,
  programmeIdentity,
} from '../src/server/episode-identity.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import { settleLiveStreams } from '../src/server/tv-sessions.ts'
import {
  episodeIdentityReasons as reasons,
  episodeScopedIdentifier,
} from '../src/lib/dvr-episode-identity.ts'
import {
  ep42,
  ep43,
  hour,
  identityFixture,
  listing,
  loadProfile,
  ns,
  protectedState,
  six,
  streamRequests,
} from './helpers/dvr-episode-identity.ts'

test('only genuinely episode-scoped identifier classes can establish identity', () => {
  assert.deepEqual(episodeScopedIdentifier('dd_progid', 'EP01234567.0042'), {
    system: 'dd_progid',
    value: 'EP01234567.0042',
    kind: 'schedules-direct-episode',
  })
  assert.equal(episodeScopedIdentifier('dd_progid', 'EP012345670042')?.value, 'EP01234567.0042')
  for (const value of ['SH01234567.0000', 'MV01234567.0001', 'SP01234567.0002', 'EP01234567.0000'])
    assert.equal(episodeScopedIdentifier('dd_progid', value), null, value)
  assert.equal(episodeScopedIdentifier('thetvdb.com', 'episode/0042')?.value, 'episode/42')
  assert.equal(episodeScopedIdentifier('thetvdb.com', 'series/42'), null)
  assert.equal(episodeScopedIdentifier('themoviedb.org', 'movie/42'), null)
  assert.equal(episodeScopedIdentifier('imdb.com', 'title/tt0000042'), null)
  assert.equal(episodeScopedIdentifier('onscreen', 'S01E02'), null)
})

test('a reviewed link maps guide S1E2 to native S3E7 and one identity rule schedules once across channels', async (t) => {
  const f = await identityFixture(t)
  const before = protectedState(f.store)

  // Legacy exact-title behaviour is unchanged: one rule per channel, two schedules.
  for (const channel of [f.alpha, f.beta])
    await createDvrRule(f.store, f.owner, {
      channelId: channel.id,
      programmeId: f.programme(channel.id, 'One episode').id,
    })
  await evaluateDvrRules(f.store)
  const legacy = f.recordings()
  assert.equal(legacy.length, 2)
  for (const r of legacy) changeRecording(f.store, f.owner, r.id, 'stop')
  f.store.run('DELETE FROM dvr_rule_matches')
  f.store.run('DELETE FROM dvr_rule_events')
  f.store.run('DELETE FROM dvr_rules')

  // Admin candidates: one entry per identifier, opaque handles, no raw identifiers or sources.
  const candidates = await f.api('dvr-episodes/links/candidates')
  assert.equal(candidates.status, 200)
  assert.equal(candidates.body.state, 'ok')
  assert.deepEqual(
    candidates.body.items.map((c: { broadcast: { title: string }; airings: number }) => [
      c.broadcast.title,
      c.airings,
    ]),
    [
      ['One episode', 4],
      ['Another episode', 2],
    ],
    'series-level, unnumbered and display-only coordinates never become candidates',
  )
  for (const secret of ['EP01234567', 'dd_progid', f.origin, 'namespace', 'public-provider'])
    assert.ok(!candidates.text.includes(secret), `candidates expose ${secret}`)
  assert.equal(candidates.body.items[0].broadcast.guideEpisode.coordinates.season, 1)
  assert.equal(candidates.body.items[0].broadcast.guideEpisode.coordinates.episode, 2)
  assert.equal(candidates.body.items[0].current, null)

  // Nothing matches before an explicit review, even with the native series title and numbering.
  const unlinked = await f.rule({})
  assert.equal(unlinked.receipt!.status, 200, unlinked.receipt!.text)
  assert.equal(unlinked.receipt!.body.rule.enabled, true)
  assert.equal(f.recordings().length, 0, 'an enabled rule with no reviewed links schedules nothing')
  assert.match(unlinked.receipt!.body.rule.message, /No upcoming airing/)

  // Review shows guide facts and native facts separately; nothing is preselected.
  const handle = candidates.body.items[0].handle
  assert.match(handle, /^tv-[a-f0-9]{24}-[a-f0-9]{32}\.[0-7]$/)
  const preview = await f.api('dvr-episodes/links/previews', 'POST', {
    handle,
    episodeId: 'native-episode',
  })
  assert.equal(preview.status, 201, preview.text)
  assert.equal(preview.body.broadcast.guideEpisode.coordinates.episode, 2)
  assert.deepEqual(
    [preview.body.proposed.season, preview.body.proposed.number],
    [3, 7],
    'the native target differs deliberately from the guide numbering',
  )
  assert.equal(preview.body.airings, 4)
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM dvr_episode_links')!.n,
    0,
    'review writes no link',
  )
  // Strict bodies and explicit acknowledgement.
  assert.equal(
    (
      await f.api(`dvr-episodes/links/previews/${preview.body.id}/confirm`, 'POST', {
        digest: preview.body.digest,
      })
    ).status,
    400,
  )
  assert.equal(
    (
      await f.api('dvr-episodes/links/previews', 'POST', {
        handle,
        episodeId: 'native-episode',
        extra: 1,
      })
    ).status,
    400,
  )
  const confirm = () =>
    f.api(`dvr-episodes/links/previews/${preview.body.id}/confirm`, 'POST', {
      digest: preview.body.digest,
      acknowledge: true,
    })
  const receipt = await confirm()
  assert.equal(receipt.status, 200, receipt.text)
  assert.equal(receipt.body.action, 'linked')
  assert.equal(receipt.body.replayed, false)
  // A lost reply is replayed at most once, reporting the link as stored now.
  const replay = await confirm()
  assert.equal(replay.body.replayed, true)
  assert.equal(replay.body.changeId, receipt.body.changeId)
  assert.equal(replay.body.current.superseded, false)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_episode_links')!.n, 1)

  // One schedule for the native episode across both channels and both airings.
  await evaluateEpisodeRules(f.store)
  let scheduled = f.recordings()
  assert.equal(scheduled.length, 1)
  const first = f.programme(f.alpha.id, 'One episode')
  assert.equal(
    scheduled[0].programme_id,
    first.id,
    'earliest airing, lower channel number wins the tie',
  )
  const snapshot = f.store.one(
    'SELECT * FROM dvr_recording_episode_identity WHERE recording_id=?',
    scheduled[0].id,
  )!
  assert.equal(snapshot.episode_id, 'native-episode')
  assert.equal(snapshot.link_id, receipt.body.current.link.id)
  assert.deepEqual(JSON.parse(snapshot.guard), {
    status: 'listed',
    season: 1,
    episode: 2,
    part: null,
  })
  const matches = f.store.all(
    'SELECT state FROM dvr_episode_rule_matches WHERE rule_id=? ORDER BY starts_at,channel_id',
    unlinked.receipt!.body.rule.id,
  )
  assert.deepEqual(
    matches.map((m) => m.state),
    ['scheduled', 'duplicate', 'duplicate', 'duplicate'],
    'the other channel and the renamed repeat are covered by the one claim',
  )
  // Repeated and concurrent passes never add a second schedule.
  await Promise.all([evaluateEpisodeRules(f.store), evaluateEpisodeRules(f.store)])
  assert.equal(f.recordings().length, 1)

  // A distinct native episode is linked and scheduled separately.
  await f.link('Another episode', 'native-other')
  await evaluateEpisodeRules(f.store)
  scheduled = f.recordings()
  assert.equal(scheduled.length, 2)
  assert.equal(
    f.store.one(
      'SELECT episode_id FROM dvr_recording_episode_identity WHERE recording_id=?',
      scheduled[1].id,
    )!.episode_id,
    'native-other',
  )
  // The renamed airing still carries the identity (title is never the key).
  const renamed = f.programme(f.alpha.id, 'One episode (renamed)')
  const identity = programmeIdentity(
    f.store,
    f.store.one('SELECT * FROM tv_channels WHERE id=?', f.alpha.id)!,
    renamed.id,
  )
  assert.ok(identity.ok)
  // The display-numbered decoy and series-level id never resolve.
  for (const [title, reason] of [
    ['Native series', reasons.none],
    ['Show level', reasons.none],
  ] as const) {
    const decoy = programmeIdentity(
      f.store,
      f.store.one('SELECT * FROM tv_channels WHERE id=?', f.alpha.id)!,
      f.programme(f.alpha.id, title).id,
    )
    assert.deepEqual(decoy, { ok: false, reason })
  }
  // DTOs carry native facts and guide titles only.
  const details = await f.api(`dvr-episodes/rules/${unlinked.receipt!.body.rule.id}`)
  for (const secret of ['EP01234567', f.origin, 'source_key', 'identity_key'])
    assert.ok(!details.text.includes(secret), `rule DTO exposes ${secret}`)
  assert.equal(
    protectedState(f.store),
    before,
    'catalogue, files, requests, progress and history unchanged',
  )
  assert.equal(
    streamRequests(f.state.requests),
    0,
    'no stream opened while reviewing or scheduling',
  )
})

test('missing, reused, conflicting, drifted, re-sourced and stale identities refuse with no schedule or provider open', async (t) => {
  const tvdb = (n: number) => `<episode-num system="thetvdb.com">episode/${n}</episode-num>`
  const f = await identityFixture(t, {
    guide: (base) =>
      listing(base + hour, base + 1.5 * hour, 'One episode', six + ep42 + ns(1, 2)) +
      listing(base + 2 * hour, base + 2.5 * hour, 'Tvdb episode', six + tvdb(77)) +
      listing(base + 3 * hour, base + 3.5 * hour, 'Two ids', six + ep43 + tvdb(77)),
  })
  await f.link('One episode', 'native-episode')
  await f.link('Tvdb episode', 'native-other')
  const { receipt } = await f.rule({})
  assert.equal(receipt!.status, 200, receipt!.text)
  const ruleId = receipt!.body.rule.id
  const channel = () => f.store.one('SELECT * FROM tv_channels WHERE id=?', f.alpha.id)!
  // Conflicting reviewed ids on one programme: ep43 unlinked → uses tvdb; link ep43 elsewhere → conflict.
  await f.link('Two ids', 'native-episode', 0)
  const conflict = programmeIdentity(f.store, channel(), f.programme(f.alpha.id, 'Two ids').id)
  assert.equal(conflict.ok, false)
  assert.equal((conflict as { reason: string }).reason, reasons.conflicting)

  await evaluateEpisodeRules(f.store)
  const scheduled = f.recordings()
  assert.deepEqual(
    scheduled.map((r) => r.programme_id).sort(),
    [f.programme(f.alpha.id, 'One episode').id, f.programme(f.alpha.id, 'Tvdb episode').id].sort(),
  )
  const conflicted = f.store.one(
    'SELECT * FROM dvr_episode_rule_matches WHERE rule_id=? AND programme_id=?',
    ruleId,
    f.programme(f.alpha.id, 'Two ids').id,
  )!
  assert.equal(conflicted.state, 'skipped')
  assert.equal(conflicted.message, reasons.conflicting)
  const target = scheduled.find(
    (r) => r.programme_id === f.programme(f.alpha.id, 'One episode').id,
  )!
  const owner = loadProfile(f.store, f.owner.id)
  assert.equal(captureEpisodeIdentityProblem(f.store, target, owner), null)

  // Provider reuse: the same identifier now asserts different coordinates.
  await f.setGuide(
    listing(f.base + hour, f.base + 1.5 * hour, 'One episode', six + ep42 + ns(1, 5)),
  )
  assert.equal(captureEpisodeIdentityProblem(f.store, target, owner), reasons.drift)
  // Missing identifier, ambiguous identifiers.
  await f.setGuide(listing(f.base + hour, f.base + 1.5 * hour, 'One episode', six + ns(1, 2)))
  assert.equal(captureEpisodeIdentityProblem(f.store, target, owner), reasons.none)
  await f.setGuide(
    listing(
      f.base + hour,
      f.base + 1.5 * hour,
      'One episode',
      six + ep42 + ep43.replace('0043', '0044') + ns(1, 2),
    ),
  )
  assert.equal(captureEpisodeIdentityProblem(f.store, target, owner), reasons.ambiguous)
  // Back to the reviewed facts: valid again (a renamed title still matches).
  await f.setGuide(
    listing(f.base + hour, f.base + 1.5 * hour, 'One episode', six + ep42 + ns(1, 2)),
  )
  assert.equal(captureEpisodeIdentityProblem(f.store, target, owner), null)
  // Native identity drift (simulated catalogue renumbering of the test-owned row).
  f.store.run("UPDATE episodes SET number=9 WHERE id='native-episode'")
  assert.equal(captureEpisodeIdentityProblem(f.store, target, owner), reasons.native)
  f.store.run("UPDATE episodes SET number=7 WHERE id='native-episode'")
  // Native series access: an age change cuts off the owner's capture start.
  f.store.run("UPDATE titles SET age_rating=18 WHERE id='native-series'")
  assert.equal(
    captureEpisodeIdentityProblem(f.store, target, loadProfile(f.store, f.child.id)),
    reasons.access,
  )
  f.store.run("UPDATE titles SET age_rating=6 WHERE id='native-series'")
  // A different configured guide is a different namespace: links no longer apply.
  const guideUrl = f.store.options.iptvGuide
  f.store.options.iptvGuide = `${f.origin}/guide-other.xml`
  await refreshTv(f.store, true)
  const moved = f.store.one('SELECT * FROM dvr_recordings WHERE id=?', target.id)!
  assert.notEqual(captureEpisodeIdentityProblem(f.store, moved, owner), null)
  await evaluateEpisodeRules(f.store)
  assert.equal(f.recordings().length, 2, 'no new schedule from the untrusted namespace')
  f.store.options.iptvGuide = guideUrl
  await refreshTv(f.store, true)
  assert.equal(captureEpisodeIdentityProblem(f.store, target, owner), null)
  // A reviewed correction (or retirement) blocks the old unstarted schedule; it is never re-pointed.
  await f.link('One episode', 'native-other')
  assert.equal(captureEpisodeIdentityProblem(f.store, target, owner), reasons.changed)
  await f.link('One episode', null)
  assert.equal(captureEpisodeIdentityProblem(f.store, target, owner), reasons.unlinked)
  assert.deepEqual(
    f.store
      .all('SELECT action FROM dvr_episode_link_changes ORDER BY at,rowid')
      .map((c) => c.action)
      .slice(-2),
    ['corrected', 'retired'],
  )
  // A playlist source change blocks the rule until it is reviewed again.
  f.state.playlist += '#EXTINF:-1 tvg-id="guide-family",Gamma\n' + `${f.origin}/master.m3u8?c\n`
  f.store.options.iptvPlaylist = `${f.origin}/channels.m3u?v=2`
  await refreshTv(f.store, true)
  await evaluateEpisodeRules(f.store)
  const blocked = f.store.one('SELECT * FROM dvr_episode_rules WHERE id=?', ruleId)!
  assert.equal(blocked.status, 'blocked')
  assert.match(blocked.message, /source changed/)
  // Recording permission revoked: blocked, and the capture-start owner check refuses too.
  f.store.run('UPDATE profiles SET can_record=0 WHERE id=?', f.owner.id)
  await evaluateEpisodeRules(f.store)
  assert.match(
    f.store.one('SELECT message FROM dvr_episode_rules WHERE id=?', ruleId)!.message,
    /Recording is disabled/,
  )
  f.store.run('UPDATE profiles SET can_record=1 WHERE id=?', f.owner.id)
  assert.equal(f.recordings().length, 2)
  assert.equal(streamRequests(f.state.requests), 0)
})

test('two SQLite connections racing one native episode schedule it once; replay reports the true current rule', async (t) => {
  const f = await identityFixture(t)
  await f.link('One episode', 'native-episode')
  // Create the rule disabled-free but evaluate only from the racing connections.
  const owner = loadProfile(f.store, f.owner.id)
  const preview = await previewEpisodeRule(f.store, () => loadProfile(f.store, f.owner.id), {
    titleId: 'native-series',
    channelIds: [f.alpha.id, f.beta.id],
    scope: { kind: 'all' },
    airingPolicy: 'all-airings',
    paddingBeforeSeconds: 0,
    paddingAfterSeconds: 0,
    priority: 50,
  })
  const other = new Store(f.path, { ...f.store.options })
  t.after(async () => {
    await settleDvrEpisodeRules(other)
    other.close()
    await settleDvr(other)
    await settleLiveStreams(other)
  })
  await refreshTv(other, true)
  // Confirm on connection A, but race its first evaluation against connection B.
  const confirmed = confirmEpisodeRule(f.store, () => owner, preview.id, {
    digest: preview.digest,
    acknowledge: true,
  })
  const [receipt] = await Promise.all([
    confirmed,
    evaluateEpisodeRules(other),
    evaluateEpisodeRules(other),
  ])
  await Promise.all([evaluateEpisodeRules(f.store), evaluateEpisodeRules(other)])
  const claims = f.store.all(
    "SELECT r.id FROM dvr_recording_episode_identity s JOIN dvr_recordings r ON r.id=s.recording_id WHERE s.episode_id='native-episode' AND r.state='scheduled'",
  )
  assert.equal(claims.length, 1, 'exactly one schedule across both connections')
  assert.equal(receipt.rule!.enabled, true)

  // Someone disables the rule; a lost-reply replay must not claim it is enabled.
  const disabled = await f.api(`dvr-episodes/rules/${receipt.rule!.id}/disable`, 'POST', {
    expectedRevision: receipt.rule!.revision,
  })
  assert.equal(disabled.status, 200, disabled.text)
  const replay = await f.api(`dvr-episodes/rules/previews/${preview.id}/confirm`, 'POST', {
    digest: preview.digest,
    acknowledge: true,
  })
  assert.equal(replay.status, 200)
  assert.equal(replay.body.replayed, true)
  assert.equal(replay.body.rule.enabled, false)
  assert.equal(replay.body.superseded, true)
  // A stale revision is refused rather than overwriting the newer change.
  const stale = await f.api(`dvr-episodes/rules/${receipt.rule!.id}/disable`, 'POST', {
    expectedRevision: receipt.rule!.revision,
  })
  assert.equal(stale.status, 409)
})

test('capture start rechecks the snapshot with the real worker; a refused schedule cannot be retried into a duplicate', async (t) => {
  const f = await identityFixture(t, {
    guide: (base) =>
      listing(base + 10 * 60000, base + hour, 'One episode', six + ep42 + ns(1, 2)) +
      listing(base + 20 * 60000, base + hour, 'One episode', six + ep42 + ns(1, 2), 'guide-family'),
  })
  const worker = new DvrWorker(f.store)
  t.after(async () => {
    worker.stop()
    await worker.settled()
  })
  const first = await f.link('One episode', 'native-episode')
  const { receipt } = await f.rule({ channelIds: [f.alpha.id], paddingBeforeSeconds: 1800 })
  assert.equal(receipt!.status, 200, receipt!.text)
  const scheduled = f.recordings()
  assert.equal(scheduled.length, 1)
  assert.ok(scheduled[0].starts_at <= Date.now(), 'padding makes the first airing due now')
  const airing1 = f.programme(f.alpha.id, 'One episode', f.base + 10 * 60000)
  const airing2 = f.programme(f.alpha.id, 'One episode', f.base + 20 * 60000)
  assert.equal(scheduled[0].programme_id, airing1.id)
  f.store.run(
    "INSERT INTO episodes(id,title_id,season,number,name) VALUES ('native-third','native-series',3,9,'Native third')",
  )
  const before = protectedState(f.store)

  // The provider reuses the identifier with other coordinates on the first airing before capture.
  await f.setGuide(
    listing(f.base + 10 * 60000, f.base + hour, 'One episode', six + ep42 + ns(1, 5)) +
      listing(f.base + 20 * 60000, f.base + hour, 'One episode', six + ep42 + ns(1, 2)),
  )
  await worker.tick()
  await worker.settled()
  const refused = f.store.one('SELECT * FROM dvr_recordings WHERE id=?', scheduled[0].id)!
  assert.equal(refused.state, 'blocked')
  assert.match(refused.message, /reviewed Lantern episode link/)
  assert.match(refused.message, /numbers for this identifier changed/)
  assert.equal(
    streamRequests(f.state.requests),
    0,
    'no tuner or provider request before the refusal',
  )
  const snapshot = f.store.one(
    'SELECT * FROM dvr_recording_episode_identity WHERE recording_id=?',
    refused.id,
  )!
  assert.equal(snapshot.link_id, first.receipt.current.link.id)
  assert.ok(snapshot.refused_at)
  assert.throws(
    () =>
      f.store.run(
        "UPDATE dvr_recording_episode_identity SET episode_id='native-other' WHERE recording_id=?",
        refused.id,
      ),
    /immutable/,
  )
  assert.throws(() => f.store.run('DELETE FROM dvr_episode_links'), /immutable/)

  // The rule releases the refused claim and schedules the other airing of the same episode.
  await evaluateEpisodeRules(f.store)
  const replacement = f.recordings().find((r) => r.state === 'scheduled')!
  assert.equal(replacement.programme_id, airing2.id)
  const drifted = f.store.one(
    'SELECT * FROM dvr_episode_rule_matches WHERE programme_id=?',
    airing1.id,
  )!
  assert.equal(drifted.state, 'skipped')
  assert.equal(drifted.message, reasons.drift)
  // The refused schedule cannot be retried into a second capture of the episode.
  assert.throws(
    () => changeRecording(f.store, f.owner, refused.id, 'retry'),
    /already covers this Lantern episode/,
  )
  assert.equal(
    f.store.one('SELECT state FROM dvr_recordings WHERE id=?', refused.id)!.state,
    'blocked',
  )

  // The current head captures from the local generated HLS.
  await worker.tick()
  const deadline = Date.now() + 8000
  while (
    !f.store.one(
      'SELECT g.id FROM dvr_fragments g JOIN dvr_tracks t ON t.id=g.track_id WHERE t.recording_id=?',
      replacement.id,
    )
  ) {
    assert.ok(Date.now() < deadline, 'the eligible schedule must capture')
    await new Promise((r) => setTimeout(r, 20))
  }
  // A correction after capture started never relabels the capture or its snapshot.
  const correction = await f.link('One episode', 'native-third', 0)
  assert.equal(correction.receipt.action, 'corrected')
  await worker.settled()
  assert.notEqual(
    f.store.one('SELECT state FROM dvr_recordings WHERE id=?', replacement.id)!.state,
    'blocked',
  )
  assert.equal(
    f.store.one(
      'SELECT episode_id FROM dvr_recording_episode_identity WHERE recording_id=?',
      replacement.id,
    )!.episode_id,
    'native-episode',
  )
  assert.equal(
    f.store.one("SELECT COUNT(*) n FROM dvr_episode_link_changes WHERE action='corrected'")!.n,
    1,
  )
  assert.equal(
    protectedState(f.store),
    before,
    'catalogue, files, requests, progress and history unchanged',
  )
  assert.ok(
    streamRequests(f.state.requests) > 0,
    'the eligible schedule used the local generated HLS',
  )
})

test('profiles are isolated, scopes are explicit and the shared rule limit holds across rule kinds', async (t) => {
  const f = await identityFixture(t)
  await f.link('One episode', 'native-episode')
  await f.link('Another episode', 'native-other')
  // Explicit subset: only the listed episode.
  const subset = await f.rule({ scope: { kind: 'episodes', episodeIds: ['native-other'] } })
  assert.equal(subset.receipt!.status, 200, subset.receipt!.text)
  assert.deepEqual(
    f.store
      .all('SELECT s.episode_id FROM dvr_recording_episode_identity s')
      .map((r) => r.episode_id),
    ['native-other'],
  )
  // Explicit "all listed" stays a list: a later episode is not covered.
  f.store.run(
    "INSERT INTO episodes(id,title_id,season,number,name) VALUES ('native-future','native-series',4,1,'Native future')",
  )
  const listed = await f.rule({
    scope: { kind: 'episodes', episodeIds: ['native-episode', 'native-other'] },
  })
  assert.equal(listed.receipt!.status, 200)
  // Cross-rule deduplication: native-other is already claimed by the subset rule.
  assert.equal(f.store.all('SELECT * FROM dvr_recording_episode_identity').length, 2)
  // An "all" scope covers future additions once a link names them.
  await f.setGuide(
    listing(f.base + hour, f.base + 1.5 * hour, 'One episode', six + ep42 + ns(1, 2)) +
      listing(f.base + 5 * hour, f.base + 5.5 * hour, 'Another episode', six + ep43 + ns(1, 3)) +
      listing(
        f.base + 6 * hour,
        f.base + 6.5 * hour,
        'Future episode',
        six + '<episode-num system="dd_progid">EP01234567.0050</episode-num>',
      ),
  )
  await f.link('Future episode', 'native-future')
  await evaluateEpisodeRules(f.store)
  assert.equal(
    f.store.one(
      "SELECT COUNT(*) n FROM dvr_recording_episode_identity WHERE episode_id='native-future'",
    )!.n,
    0,
    'explicit lists never widen to later episodes',
  )
  const all = await f.rule({})
  assert.equal(all.receipt!.status, 200)
  assert.equal(
    f.store.one(
      "SELECT COUNT(*) n FROM dvr_recording_episode_identity WHERE episode_id='native-future'",
    )!.n,
    1,
  )
  // Another household's profile gets its own schedule; it cannot see or change these rules.
  const other = await f.household('neighbour')
  f.store.run('UPDATE tv_channels SET age_rating=6')
  const theirs = await other.call('dvr-episodes/rules/previews', 'POST', {
    titleId: 'native-series',
    channelIds: [f.alpha.id],
    scope: { kind: 'episodes', episodeIds: ['native-episode'] },
    airingPolicy: 'all-airings',
    paddingBeforeSeconds: 0,
    paddingAfterSeconds: 0,
    priority: 50,
  })
  assert.equal(theirs.status, 201, theirs.text)
  // A preview handle of one profile cannot be confirmed by another.
  assert.equal(
    (
      await f.api(`dvr-episodes/rules/previews/${theirs.body.id}/confirm`, 'POST', {
        digest: theirs.body.digest,
        acknowledge: true,
      })
    ).status,
    404,
  )
  const confirmed = await other.call(
    `dvr-episodes/rules/previews/${theirs.body.id}/confirm`,
    'POST',
    {
      digest: theirs.body.digest,
      acknowledge: true,
    },
  )
  assert.equal(confirmed.status, 200, confirmed.text)
  assert.equal(
    f.store.one(
      "SELECT COUNT(*) n FROM dvr_recording_episode_identity WHERE episode_id='native-episode'",
    )!.n,
    2,
    'each profile has its own claim',
  )
  assert.equal((await other.call(`dvr-episodes/rules/${all.receipt!.body.rule.id}`)).status, 404)
  assert.equal(
    (await other.call('dvr-episodes/links/candidates')).status,
    403,
    'link review is native-admin only',
  )
  // The 25-rule limit counts both kinds; switching endpoint is no bypass.
  ensureDvrRuleSchema(f.store)
  for (let i = 0; i < 22; i++)
    f.store.run(
      "INSERT INTO dvr_rules (id,profile_id,channel_id,title,title_key,source_key,enabled,created_at,updated_at) VALUES (?,?,?,?,?,'fixture',0,0,0)",
      `quota-${i}`,
      f.owner.id,
      f.alpha.id,
      `Quota ${i}`,
      `quota ${i}`,
    )
  const full = await f.rule({})
  assert.equal(full.preview.status, 409)
  assert.match(full.preview.text, /25 recording rules/)
  await assert.rejects(
    createDvrRule(f.store, f.owner, { channelId: f.alpha.id, title: 'Over the limit' }),
    /25 recording rules/,
  )
})

test('restore keeps links and snapshots, disables native-episode rules and drops pending reviews; CLI SQL matches the reference', async (t) => {
  const f = await identityFixture(t)
  await f.link('One episode', 'native-episode')
  const { receipt } = await f.rule({})
  assert.equal(receipt!.status, 200)
  // A pending link review and rule review that must not survive restore.
  const pendingLink = await f.api('dvr-episodes/links/previews', 'POST', {
    handle: `${f.programme(f.alpha.id, 'Another episode').id}.0`,
    episodeId: 'native-other',
  })
  assert.equal(pendingLink.status, 201)
  assert.ok(f.store.one('SELECT COUNT(*) n FROM dvr_recording_episode_identity')!.n >= 1)
  await settleDvrEpisodeRules(f.store)
  const source = await readFile('src/server/operations.ts', 'utf8')
  assert.equal(/from '\.\/episode-identity/.test(source), false, 'operations.ts stays standalone')
  for (const statement of Object.values(EPISODE_IDENTITY_RESTORE_SQL))
    assert.ok(source.includes(statement), statement)
  const backup = join(f.root, 'backup')
  await createBackup({ database: f.path, destination: backup })
  const restored = await restoreBackup({ source: backup, destination: join(f.root, 'restored') })
  const helperCopy = join(f.root, 'helper.sqlite')
  {
    const db = new DatabaseSync(f.path, { readOnly: true })
    db.exec(`VACUUM INTO '${helperCopy}'`)
    db.close()
  }
  const helper = new DatabaseSync(helperCopy)
  helper.exec('BEGIN IMMEDIATE')
  disableRestoredEpisodeRules(helper)
  helper.exec('COMMIT')
  const cli = new DatabaseSync(restored.database, { readOnly: true })
  const view = (db: DatabaseSync) => [
    db
      .prepare('SELECT id,enabled,status,revision,message FROM dvr_episode_rules ORDER BY id')
      .all(),
    db.prepare('SELECT COUNT(*) n FROM dvr_episode_link_previews WHERE confirmed_at IS NULL').get(),
    db.prepare('SELECT COUNT(*) n FROM dvr_episode_rule_previews WHERE confirmed_at IS NULL').get(),
    db.prepare("SELECT COUNT(*) n FROM dvr_episode_rule_events WHERE kind='restored'").get(),
    db.prepare('SELECT * FROM dvr_episode_links ORDER BY id').all(),
    db.prepare('SELECT * FROM dvr_recording_episode_identity ORDER BY recording_id').all(),
    db.prepare('SELECT * FROM dvr_episode_link_changes ORDER BY id').all(),
  ]
  const [a, b] = [view(cli), view(helper)]
  assert.deepEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)))
  assert.equal((a[0] as { enabled: number }[])[0].enabled, 0)
  assert.equal((a[1] as { n: number }).n, 0)
  assert.equal((a[4] as unknown[]).length, 1, 'confirmed link kept')
  cli.close()
  helper.close()
  // The restored instance schedules nothing until a rule is reviewed and enabled again.
  const instance = new Store(restored.database, {
    ...f.store.options,
    recordingsRoot: join(f.root, 'restored-archive'),
  })
  t.after(async () => {
    await settleDvrEpisodeRules(instance)
    instance.close()
    await settleDvr(instance)
  })
  startDvrEpisodeRules(instance)
  await settleDvrEpisodeRules(instance)
  assert.equal(instance.one("SELECT COUNT(*) n FROM dvr_recordings WHERE state='scheduled'")!.n, 0)
  // Old backups without these tables are unaffected by the helper.
  const empty = new DatabaseSync(':memory:')
  disableRestoredEpisodeRules(empty)
  empty.close()
})

test('an explicit guide refresh wakes eligible native-episode rules without waiting five minutes', async (t) => {
  const f = await identityFixture(t)
  await f.link('One episode', 'native-episode')
  const { receipt } = await f.rule({ airingPolicy: 'guide-new-only' })
  assert.equal(receipt!.status, 200)
  assert.equal(f.recordings().length, 0, 'the original airing has no new-broadcast label')
  startDvrEpisodeRules(f.store)
  await settleDvrEpisodeRules(f.store)
  const protectedBefore = protectedState(f.store)
  const mediaBefore = streamRequests(f.state.requests)
  f.state.guide = f.state.guide.replace(
    '<title>One episode</title>',
    '<title>One episode</title><new/>',
  )
  const refreshed = await f.api('tv/refresh', 'POST', {})
  assert.equal(refreshed.status, 200)
  await settleDvrEpisodeRules(f.store)
  assert.equal(f.recordings().length, 1, 'manual refresh requests a rule pass immediately')
  assert.equal(
    f.store.one('SELECT episode_id FROM dvr_recording_episode_identity')!.episode_id,
    'native-episode',
  )
  assert.equal(streamRequests(f.state.requests), mediaBefore)
  assert.equal(protectedState(f.store), protectedBefore)
})

test('strict HTTP contracts: admin-only review, limited and delayed-body profiles, expiry and unknown fields', async (t) => {
  const f = await identityFixture(t)
  const handle = `${f.programme(f.alpha.id, 'One episode').id}.0`
  // A limited non-admin profile cannot review links.
  f.store.run('UPDATE devices SET active_profile_id=? WHERE token=?', f.child.id, f.device)
  assert.equal((await f.api('dvr-episodes/links/candidates')).status, 403)
  assert.equal(
    (await f.api('dvr-episodes/links/previews', 'POST', { handle, episodeId: 'native-episode' }))
      .status,
    403,
  )
  f.store.run('UPDATE devices SET active_profile_id=? WHERE token=?', f.owner.id, f.device)
  assert.equal((await f.api('dvr-episodes/links/candidates?bogus=1')).status, 400)
  assert.equal(
    (
      await f.api('dvr-episodes/links/previews', 'POST', {
        handle: 'EP01234567.0042',
        episodeId: null,
      })
    ).status,
    400,
  )
  assert.equal(
    (await f.api('dvr-episodes/links/previews', 'POST', { handle, episodeId: null })).status,
    400,
    'nothing to retire',
  )
  assert.equal(
    (await f.api('dvr-episodes/links/previews', 'POST', { handle, episodeId: 'missing' })).status,
    400,
  )
  // A review expires after ten minutes.
  const preview = await f.api('dvr-episodes/links/previews', 'POST', {
    handle,
    episodeId: 'native-episode',
  })
  f.store.run(
    'UPDATE dvr_episode_link_previews SET expires_at=? WHERE id=?',
    Date.now() - 1,
    preview.body.id,
  )
  const expired = await f.api(`dvr-episodes/links/previews/${preview.body.id}/confirm`, 'POST', {
    digest: preview.body.digest,
    acknowledge: true,
  })
  assert.equal(expired.status, 409)
  assert.match(expired.text, /expired/)
  // The guide changes between review and confirm: refused.
  const again = await f.api('dvr-episodes/links/previews', 'POST', {
    handle,
    episodeId: 'native-episode',
  })
  await f.setGuide(
    listing(f.base + hour, f.base + 1.5 * hour, 'One episode', six + ep42 + ns(1, 4)),
  )
  const changed = await f.api(`dvr-episodes/links/previews/${again.body.id}/confirm`, 'POST', {
    digest: again.body.digest,
    acknowledge: true,
  })
  assert.equal(changed.status, 409)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_episode_links')!.n, 0)
  // A profile switch while a write body is delayed is refused after the body is read.
  const rulePreview = await f.rule({ channelIds: [f.alpha.id] })
  assert.equal(rulePreview.preview.status, 201)
  let release!: () => void
  const gate = new Promise<void>((done) => (release = done))
  const slow = new ReadableStream({
    async start(controller) {
      await gate
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ expectedRevision: 1 })))
      controller.close()
    },
  })
  const base = f.request(
    `dvr-episodes/rules/${rulePreview.receipt!.body.rule.id}/disable`,
    'POST',
    {},
    f.owner.id,
  )
  const pending = (await import('../src/server/http.ts')).handleRequest(
    f.store,
    new Request(base.url, {
      method: 'POST',
      headers: base.headers,
      body: slow,
      duplex: 'half',
    } as RequestInit),
  )
  f.store.run('UPDATE devices SET active_profile_id=? WHERE token=?', f.child.id, f.device)
  release()
  assert.equal((await pending).status, 409)
  f.store.run('UPDATE devices SET active_profile_id=? WHERE token=?', f.owner.id, f.device)
  assert.equal(f.store.one('SELECT enabled FROM dvr_episode_rules')!.enabled, 1)
  assert.equal(
    (await f.api('dvr-episodes/rules/previews', 'POST', { titleId: 'native-series' })).status,
    400,
  )
  assert.equal((await f.api('dvr-episodes/unknown')).status, 404)
})
