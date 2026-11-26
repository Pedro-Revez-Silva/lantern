import { test } from 'node:test'
import assert from 'node:assert/strict'
import { id } from '../src/server/store.ts'
import { recordingConfigurationKey } from '../src/server/tv.ts'
import { evaluateEpisodeRules } from '../src/server/dvr-episode-rules.ts'
import { ensureEpisodeIdentitySchema } from '../src/server/episode-identity.ts'
import {
  ep42,
  hour,
  identityFixture,
  listing,
  ns,
  six,
  protectedState,
  streamRequests,
} from './helpers/dvr-episode-identity.ts'

test('stopped, failed and partial rule airings stay suppressed across later passes and replaced match rows', async (t) => {
  for (const state of ['cancelled', 'failed', 'partial'])
    await t.test(state, async (t) => {
      const f = await identityFixture(t, {
        guide: (base) =>
          listing(base + 2 * hour, base + 2.5 * hour, 'One episode', six + ep42 + ns(1, 2)),
      })
      await f.link('One episode', 'native-episode')
      const baseline = protectedState(f.store)
      const made = await f.rule({ channelIds: [f.alpha.id] })
      assert.equal(made.receipt!.status, 200)
      const first = f.recordings()[0]
      assert.equal(f.recordings().length, 1)
      if (state === 'cancelled') {
        const stopped = await f.api(`recordings/${first.id}/control`, 'POST', { action: 'stop' })
        assert.equal(stopped.status, 200, stopped.text)
      } else f.store.run('UPDATE dvr_recordings SET state=? WHERE id=?', state, first.id)
      for (let pass = 0; pass < 4; pass++) {
        if (pass === 2) {
          // These are replaceable diagnostics. A recording's identity snapshot
          // must continue to suppress it even if that projection is rebuilt.
          f.store.run(
            'DELETE FROM dvr_episode_rule_matches WHERE rule_id=?',
            first.rule_id ?? made.receipt!.body.rule.id,
          )
        }
        await evaluateEpisodeRules(f.store)
        assert.deepEqual(
          f.store
            .all('SELECT id,state FROM dvr_recordings WHERE programme_id=?', first.programme_id)
            .map((r) => ({ id: r.id, state: r.state })),
          [{ id: first.id, state }],
        )
        const match = f.store.one(
          'SELECT state,message,recording_id FROM dvr_episode_rule_matches WHERE programme_id=?',
          first.programme_id,
        )!
        assert.equal(match.state, 'duplicate')
        assert.match(match.message, /not rescheduled|not retried automatically/)
        assert.equal(match.recording_id, first.id)
      }
      assert.equal(protectedState(f.store), baseline)
      assert.equal(streamRequests(f.state.requests), 0)
    })
})

test('a capped 100-rule, 2000-row pass services timers and production HTTP while it evaluates', async (t) => {
  const perChannel = 1000,
    slot = 9 * 60000
  const f = await identityFixture(t, {
    guide: (base) =>
      Array.from({ length: perChannel }, (_, n) =>
        listing(
          base + hour + n * slot,
          base + hour + (n + 1) * slot,
          n ? `Unlinked ${n}` : 'One episode',
          six +
            (n
              ? `<episode-num system="dd_progid">EP09999999.${1000 + n}</episode-num>` + ns(1, 1)
              : ep42 + ns(1, 2)),
        ),
      ).join(''),
  })
  await f.link('One episode', 'native-episode')
  ensureEpisodeIdentitySchema(f.store)
  const baseline = protectedState(f.store)
  const now = Date.now(),
    channels = [f.alpha.id, f.beta.id].map((c) => [c, recordingConfigurationKey(f.store, c)])
  for (let n = 0; n < 100; n++) {
    const owner = Math.floor(n / 20),
      profile = owner ? `load-owner-${owner}` : f.owner.id
    if (owner && n % 20 === 0)
      f.store.run(
        'INSERT INTO profiles(id,account_id,name,avatar) VALUES(?,?,?,?)',
        profile,
        f.owner.accountId,
        `Owner ${owner}`,
        'blue',
      )
    const rule = id()
    f.store.run(
      "INSERT INTO dvr_episode_rules(id,profile_id,title_id,scope,created_at,updated_at) VALUES(?,?,'native-series','all',?,?)",
      rule,
      profile,
      now,
      now,
    )
    for (const [channel, key] of channels)
      f.store.run('INSERT INTO dvr_episode_rule_channels VALUES(?,?,?)', rule, channel, key)
  }
  let done = false,
    ticks = 0,
    maximumGap = 0,
    previous = performance.now()
  const interval = setInterval(() => {
    const now = performance.now()
    maximumGap = Math.max(maximumGap, now - previous)
    previous = now
    if (!done) ticks++
  }, 5)
  let answeredDuringPass = false
  const http = new Promise<void>((resolve, reject) =>
    setTimeout(() => {
      f.api('tv')
        .then((response) => {
          assert.equal(response.status, 200)
          answeredDuringPass = !done
          resolve()
        })
        .catch(reject)
    }, 10),
  )
  try {
    const summary = await evaluateEpisodeRules(f.store)
    done = true
    assert.equal(summary.rules, 100)
    await http
    assert.ok(ticks > 0, 'capture and lease heartbeat timers run during the pass')
    assert.ok(answeredDuringPass, 'HTTP is answered before the pass finishes')
    assert.ok(
      maximumGap < 1000,
      `event-loop gap ${Math.round(maximumGap)} ms stays below capture lease intervals`,
    )
    t.diagnostic(
      `100 rules × 2000 rows: ${ticks} heartbeat ticks, maximum gap ${Math.round(maximumGap)} ms, HTTP answered during evaluation`,
    )
    assert.equal(protectedState(f.store), baseline)
    assert.equal(streamRequests(f.state.requests), 0)
  } finally {
    clearInterval(interval)
  }
})
