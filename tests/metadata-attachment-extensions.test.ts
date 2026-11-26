/**
 * Reviewed additive extension of an attached series. Every request goes
 * through the production `handleRequest` against on-disk SQLite and a
 * loopback synthetic TMDB server (no real provider). Assertions compare small
 * facts and hashes.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Store, digest, id, type Row } from '../src/server/store.ts'
import {
  active,
  attachAccount,
  createAccount,
  profiles,
  selectProfile,
  titleDto,
  titleRow,
} from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import { loadSeason } from '../src/server/metadata.ts'
import { attachedProviderEpisode } from '../src/server/metadata-attachment.ts'
import {
  confirmExtension as confirmDirect,
  extensionFacts,
  previewExtension,
} from '../src/server/metadata-attachment-extensions.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import { saveSeriesSource } from '../src/server/series-matching.ts'
import { HISTORY_SNAPSHOT_FORMAT } from '../src/lib/history-import.ts'
import {
  TOKEN,
  attachmentFixture,
  call,
  confirm,
  fileBytes,
  nativeIdentity,
  protectedState,
  type AttachmentFixture,
} from './helpers/metadata-attachment.ts'
import {
  EVIDENCE,
  EXTENSION_TABLES,
  addNative,
  addProvider,
  attach,
  bust,
  confirmExtension,
  context,
  episodeNames,
  facts,
  originalRows,
  review,
  stamp,
  titleFacts,
} from './helpers/metadata-attachment-extensions.ts'

const n = (f: AttachmentFixture, sql: string, ...args: string[]) =>
  Number(f.store.one(sql, ...args)!.n)
const has = (f: AttachmentFixture, table: string) =>
  !!f.store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table)
const generationsStored = (f: AttachmentFixture) =>
  has(f, 'metadata_attachment_generations')
    ? n(f, 'SELECT COUNT(*) n FROM metadata_attachment_generations')
    : 0

/** Legacy attachment (no stable ids), then provider ids + new episodes and newly arrived native episodes. */
async function legacyWithNewEpisodes(f: AttachmentFixture) {
  const first = await attach(f)
  addProvider(f, 1, 4, 'Encore')
  addProvider(f, 3, 1, 'Third Dawn')
  stamp(f)
  const s2e2 = addNative(f, 2, 2, 'Local encore')
  const s3e1 = addNative(f, 3, 1, 'Local third')
  bust(f)
  return { first, s2e2, s3e1 }
}

test('legacy attachment: explicit baseline recheck, additive extensions, truthful replays; earlier decisions, identity and personal state unchanged', async (t) => {
  const f = await attachmentFixture(t)
  const { first, s2e2, s3e1 } = await legacyWithNewEpisodes(f)
  assert.equal(n(f, 'SELECT COUNT(*) n FROM metadata_attachment_episode_ids'), 0, 'legacy')
  const before = {
    state: protectedState(f.store, EXTENSION_TABLES),
    original: originalRows(f),
    title: titleFacts(f),
    names: episodeNames(f),
    identity: nativeIdentity(f.store, f.titleId),
    bytes: await fileBytes(f.media),
  }
  const ctx = await context(f)
  const effective = ctx.body.attachment.effective
  assert.deepEqual(
    [effective.generation, effective.linked, effective.unlinked, effective.baselineRequired],
    [0, 3, 2, true],
  )
  assert.equal(effective.extendable, true, effective.reason)
  assert.equal(ctx.body.attachment.linked, 3, 'original counts keep their meaning')

  const loaded = await facts(f)
  assert.equal(loaded.status, 200, loaded.text)
  assert.equal(loaded.body.baselineRequired, true)
  assert.equal(loaded.body.prior.length, 5)
  assert.ok(loaded.body.prior.every((p: Row) => p.needsBaseline && p.recordedId === null))
  const arrival = loaded.body.prior.find((p: Row) => p.season === 1 && p.episode === 1)
  assert.deepEqual(
    [arrival.savedName, arrival.episodeId, arrival.current.providerEpisodeId, arrival.current.name],
    ['Arrival', f.native.s1e1, 5001001, 'Arrival'],
  )
  assert.deepEqual(
    loaded.body.candidates.map((c: Row) => [c.season, c.episode, c.providerEpisodeId, c.name]),
    [
      [1, 4, 5001004, 'Encore'],
      [3, 1, 5003001, 'Third Dawn'],
    ],
  )
  assert.equal(has(f, 'metadata_attachment_generations'), false, 'loading facts writes nothing')

  // Without the explicit baseline recheck: refused; nothing written.
  const unchecked = await review(f, [{ season: 1, episode: 4, episodeId: s2e2 }], {
    baselineChecked: false,
  })
  assert.equal(unchecked.preview.status, 400)
  assert.match(unchecked.preview.body.error, /Recheck every earlier decision/)

  // S1 E4 → the newly arrived native S2 E2; S3 E1 stays undecided (not recorded).
  const r = await review(f, [{ season: 1, episode: 4, episodeId: s2e2 }])
  assert.equal(r.preview.status, 201, r.preview.text)
  const p = r.preview.body
  assert.equal(p.generation, 1)
  assert.deepEqual(p.baseline, { required: true, count: 5, linked: 3, unlinked: 2 })
  assert.equal(p.deferred, 1)
  assert.deepEqual(
    [p.kept, p.cumulative],
    [
      { linked: 3, unlinked: 2 },
      { linked: 4, unlinked: 2 },
    ],
  )
  assert.deepEqual(
    [p.links[0].providerEpisodeId, p.links[0].episode.nameBefore, p.links[0].episode.nameAfter],
    [5001004, 'Local encore', 'Encore'],
  )
  for (const text of [ctx.text, loaded.text, r.preview.text]) {
    assert.equal(text.includes(TOKEN), false)
    assert.equal(text.includes(f.root), false)
    assert.equal(text.includes('127.0.0.1'), false)
  }
  // Reviewing (and then keeping the attachment) writes only the expiring review.
  assert.deepEqual(protectedState(f.store, EXTENSION_TABLES), before.state)
  assert.deepEqual(episodeNames(f), before.names)
  assert.equal(generationsStored(f), 0)
  assert.equal(n(f, 'SELECT COUNT(*) n FROM metadata_attachment_extension_previews'), 1)

  const receipt = await confirmExtension(f, p)
  assert.equal(receipt.status, 200, receipt.text)
  const body = receipt.body
  assert.deepEqual(
    [body.replayed, body.generation, body.linked, body.unlinked, body.renamed, body.baselined],
    [false, 1, 1, 0, 1, true],
  )
  assert.deepEqual(
    [body.current.generation, body.current.linked, body.current.unlinked, body.current.superseded],
    [1, 4, 2, false],
  )

  // Only the newly linked native name changed; everything else is byte-identical.
  assert.deepEqual(episodeNames(f), { ...before.names, [s2e2]: 'Encore' })
  assert.deepEqual(protectedState(f.store, EXTENSION_TABLES), before.state)
  assert.equal(originalRows(f), before.original)
  assert.equal(titleFacts(f), before.title)
  assert.equal(nativeIdentity(f.store, f.titleId), before.identity)
  assert.equal(await fileBytes(f.media), before.bytes)
  assert.equal(n(f, 'SELECT COUNT(*) n FROM metadata_attachment_baselines'), 5)
  assert.equal(n(f, 'SELECT COUNT(*) n FROM title_seasons WHERE title_id=?', f.titleId), 0)
  const viewer = titleDto(f.store, f.pedro, titleRow(f.store, f.pedro, f.titleId))
  const encore = viewer.episodes.find((e) => e.id === s2e2)!
  assert.deepEqual([encore.season, encore.number, encore.name], [2, 2, 'Encore'])
  assert.equal(JSON.stringify(viewer).includes('providerEpisodeId'), false, 'no viewer leak')

  // The historical helper reads the effective union; nothing falls back to numbers.
  assert.deepEqual(attachedProviderEpisode(f.store, f.titleId, 1, 4), {
    state: 'linked',
    episodeId: s2e2,
  })
  assert.deepEqual(attachedProviderEpisode(f.store, f.titleId, 2, 1), { state: 'unlinked' })
  assert.deepEqual(attachedProviderEpisode(f.store, f.titleId, 3, 1), { state: 'unknown' })

  const after = (await context(f)).body.attachment
  assert.deepEqual(
    [after.linked, after.unlinked, after.links.length],
    [3, 2, 5],
    'original record unchanged',
  )
  assert.deepEqual(
    [
      after.effective.generation,
      after.effective.linked,
      after.effective.unlinked,
      after.effective.baselineRequired,
    ],
    [1, 4, 2, false],
  )
  assert.deepEqual(after.effective.extensionLinks, [
    {
      providerSeason: 1,
      providerEpisode: 4,
      providerName: 'Encore',
      episodeId: s2e2,
      generation: 1,
    },
  ])
  assert.equal(after.effective.generations[0].baselined, true)
  assert.ok(after.effective.usedEpisodeIds.includes(s2e2))

  // Append-only.
  for (const table of [
    'metadata_attachment_generations',
    'metadata_attachment_extension_episodes',
    'metadata_attachment_baselines',
    'metadata_attachment_episode_ids',
  ]) {
    if (!n(f, `SELECT COUNT(*) n FROM ${table}`)) continue // legacy: no recorded ids
    assert.throws(() => f.store.run(`UPDATE ${table} SET title_id=title_id`), /immutable/, table)
    assert.throws(() => f.store.run(`DELETE FROM ${table}`), /immutable/, table)
  }

  // Replays apply at most once and say what is stored now.
  const replay = await confirmExtension(f, p)
  assert.deepEqual(
    [replay.body.replayed, replay.body.changeId, replay.body.current.superseded],
    [true, body.changeId, false],
  )
  const original = await confirm(f, first.preview)
  assert.deepEqual(
    [original.body.replayed, original.body.linked, original.body.unlinked],
    [true, 3, 2],
    'the original receipt is never rewritten',
  )
  assert.deepEqual(
    [original.body.current.extensions, original.body.current.linked],
    [1, 4],
    'with current cumulative state reported separately',
  )

  // Generation 2: the baseline now provides ids, so no recheck is required.
  const second = await facts(f)
  assert.equal(second.body.baselineRequired, false)
  assert.ok(second.body.prior.every((p: Row) => p.recordedId !== null && !p.needsBaseline))
  const r2 = await review(f, [{ season: 3, episode: 1, episodeId: s3e1 }])
  assert.equal(r2.preview.status, 201, r2.preview.text)
  assert.equal(r2.preview.body.baseline.required, false)
  const c2 = await confirmExtension(f, r2.preview.body)
  assert.equal(c2.status, 200, c2.text)
  assert.deepEqual([c2.body.generation, c2.body.baselined], [2, false])
  assert.equal(n(f, 'SELECT COUNT(*) n FROM metadata_attachment_baselines'), 5)

  // A lost reply to generation 1, replayed after generation 2: old totals are not "current".
  const late = await confirmExtension(f, p)
  assert.deepEqual(
    [late.body.replayed, late.body.generation, late.body.linked, late.body.current.generation],
    [true, 1, 1, 2],
  )
  assert.deepEqual([late.body.current.linked, late.body.current.superseded], [5, true])
  assert.equal((await confirm(f, first.preview)).body.current.extensions, 2)

  // Every native episode is now linked: nothing more to extend.
  const done = (await context(f)).body.attachment.effective
  assert.equal(done.extendable, false)
  assert.match(done.reason, /Every Lantern episode/)
  assert.equal((await facts(f)).status, 409)
  assert.equal(nativeIdentity(f.store, f.titleId), before.identity)
  assert.deepEqual(protectedState(f.store, EXTENSION_TABLES), before.state)
})

test('changed, missing, ambiguous, moved and reused provider facts and edits of earlier decisions refuse with no writes', async (t) => {
  const f = await attachmentFixture(t)
  await attach(f)
  const provider = f.provider.catalogue.get(500)!
  const s2e2 = addNative(f, 2, 2, 'Local encore')
  const s3e1 = addNative(f, 3, 1, 'Local third')
  addProvider(f, 1, 4, 'Encore')
  addProvider(f, 1, 5, 'Finale')
  bust(f)
  // No stable provider episode ids: refused honestly.
  const noIds = await facts(f)
  assert.equal(noIds.status, 502)
  assert.match(noIds.body.error, /stable identifier/)
  stamp(f)

  const refusesFacts = async (change: () => () => void, pattern: RegExp) => {
    const restore = change()
    bust(f)
    const result = await facts(f)
    restore()
    assert.equal(result.status, 409, result.text)
    assert.match(result.body.error, pattern)
  }
  // Legacy: changed name, missing coordinate, ambiguous name.
  await refusesFacts(() => {
    const saved = provider.seasons[1][1].name
    provider.seasons[1][1].name = 'Departure (Part 1)'
    return () => (provider.seasons[1][1].name = saved)
  }, /S1 E2 now reads “Departure \(Part 1\)”; the attachment recorded “Departure”/)
  await refusesFacts(() => {
    const saved = provider.seasons[2]
    provider.seasons[2] = saved.slice(0, 1)
    return () => (provider.seasons[2] = saved)
  }, /S2 E2 “Second Dusk” is no longer listed/)
  await refusesFacts(() => {
    provider.seasons[1].push({ episode_number: 6, name: 'Arrival', id: 5001006 } as never)
    return () => provider.seasons[1].pop()
  }, /“Arrival” is listed 2 times .* ambiguous/)
  bust(f)

  // Strict, bounded decisions.
  const post = (body: unknown) =>
    call(f, `metadata-attachment/titles/${f.titleId}/extensions/previews`, 'POST', body)
  const refused = async (decisions: Row[], overrides: Row, status: number, pattern: RegExp) => {
    const r = await review(f, decisions as never, overrides)
    assert.equal(r.preview.status, status, r.preview.text)
    assert.match(r.preview.body.error, pattern)
  }
  await refused([{ season: 1, episode: 4, episodeId: s2e2 }], { providerId: 501 }, 400, /Check/)
  await refused(
    [{ season: 2, episode: 1, episodeId: s2e2 }],
    {},
    409,
    /cannot be changed.*unlinked/,
  )
  await refused(
    [{ season: 1, episode: 4, episodeId: f.native.s1e1 }],
    {},
    409,
    /already linked by an earlier/,
  )
  await refused(
    [
      { season: 1, episode: 4, episodeId: s2e2 },
      { season: 1, episode: 5, episodeId: s2e2 },
    ],
    {},
    409,
    /only one provider episode/,
  )
  await refused(
    [
      { season: 1, episode: 4 },
      { season: 1, episode: 5 },
    ],
    {},
    400,
    /Link at least one/,
  )
  await refused([], {}, 400, /Link at least one/)
  await refused(
    [{ season: 1, episode: 4, episodeId: 'not-a-native-episode' }],
    {},
    400,
    /existing native/,
  )
  const ok = await review(f, [{ season: 1, episode: 4, episodeId: s2e2 }])
  const body = ok.body as Row
  const bad = async (patch: Row, status: number, pattern: RegExp) => {
    const result = await post({ ...body, ...patch })
    assert.equal(result.status, status, result.text)
    assert.match(result.body.error, pattern)
  }
  await bad({ links: [{ ...body.links[0], season: 9, episode: 9 }] }, 400, /new provider episode/)
  await bad({ links: [{ ...body.links[0], providerEpisodeId: 42 }] }, 409, /provider facts changed/)
  await bad(
    { unlinked: [{ season: 1, episode: 4, providerEpisodeId: body.links[0].providerEpisodeId }] },
    400,
    /once/,
  )
  await bad({ revision: 'a'.repeat(32) }, 409, /attachment changed/)
  await bad({ evidence: 'x' }, 400, /Check/)
  const huge = await call(
    f,
    `metadata-attachment/titles/${f.titleId}/extensions/previews`,
    'POST',
    {
      ...body,
      evidence: 'y'.repeat(200000),
    },
  )
  assert.equal(huge.status, 413)
  assert.equal(generationsStored(f), 0)

  // Establish the baseline: S1 E4 → native S2 E2; S1 E5 deliberately unlinked.
  const established = await review(f, [
    { season: 1, episode: 4, episodeId: s2e2 },
    { season: 1, episode: 5 },
  ])
  assert.equal((await confirmExtension(f, established.preview.body)).status, 200)
  addProvider(f, 3, 1, 'Third Dawn')
  stamp(f)
  bust(f)
  assert.equal((await facts(f)).status, 200)

  // Recorded ids: moved, reused coordinate, deliberately unlinked coordinate edit.
  await refusesFacts(() => {
    const first = provider.seasons[1][0] as Row
    const saved = first.id
    first.id = 5009999
    provider.seasons[3].push({ episode_number: 2, name: 'Arrival again', id: saved } as never)
    return () => {
      first.id = saved
      provider.seasons[3].pop()
    }
  }, /S1 E1 now lists a different provider episode; the recorded one is now S3 E2/)
  await refusesFacts(() => {
    const encore = provider.seasons[1][3] as Row
    const saved = encore.id
    encore.id = 5008888
    return () => (encore.id = saved)
  }, /S1 E4 now lists a different provider episode/)
  await refusesFacts(() => {
    const finale = provider.seasons[1].pop()!
    return () => provider.seasons[1].push(finale)
  }, /S1 E5 is no longer listed/)
  bust(f)
  await refused([{ season: 1, episode: 5, episodeId: s3e1 }], {}, 409, /cannot be changed/)
  await refused(
    [{ season: 3, episode: 1, episodeId: s2e2 }],
    {},
    409,
    /already linked by an earlier/,
  )
  // A provider rename of a recorded id is shown, never applied to earlier native names.
  const renamed = provider.seasons[1][0] as Row
  renamed.name = 'Arrival (Remastered)'
  bust(f)
  const shown = await facts(f)
  assert.equal(shown.status, 200, shown.text)
  const row = shown.body.prior.find((p: Row) => p.season === 1 && p.episode === 1)
  assert.deepEqual([row.savedName, row.current.name], ['Arrival', 'Arrival (Remastered)'])
  const names = episodeNames(f)
  const third = await review(f, [{ season: 3, episode: 1, episodeId: s3e1 }])
  assert.equal((await confirmExtension(f, third.preview.body)).status, 200)
  assert.equal(episodeNames(f)[f.native.s1e1], names[f.native.s1e1])
  assert.equal(episodeNames(f)[s3e1], 'Third Dawn')

  // Database guards hold even without the review code.
  const generation = f.store.one(
    'SELECT * FROM metadata_attachment_generations WHERE generation=1',
  )!
  const insert = (season: number, episode: number, pid: number, target: string | null) =>
    f.store.run(
      `INSERT INTO metadata_attachment_extension_episodes (title_id,provider_season,provider_episode,provider_episode_id,
         provider_name,episode_id,generation,change_id) VALUES (?,?,?,?,?,?,1,?)`,
      f.titleId,
      season,
      episode,
      pid,
      'x',
      target,
      generation.change_id,
    )
  assert.throws(() => insert(2, 1, 7000001, null), /earlier decision already uses/, 'coordinate')
  assert.throws(() => insert(8, 1, 5001001, null), /earlier decision already uses/, 'baseline id')
  assert.throws(
    () => insert(8, 2, 7000002, f.native.s1e2),
    /earlier decision already uses/,
    'target',
  )
  assert.throws(() => insert(8, 3, 5001004, null), /UNIQUE/, 'extension id')
  assert.throws(
    () =>
      f.store.run(
        `INSERT INTO metadata_attachment_generations SELECT title_id,1,'dup',attachment_change_id,provider_id,previous_revision,
           revision,actor_id,actor_account_id,'dup-preview',native_revision,provider_digest,baselined,linked,unlinked,renamed,evidence,at
         FROM metadata_attachment_generations WHERE generation=1`,
      ),
    /latest reviewed generation/,
  )
})

test('stale native list, title, sources, configuration, identity, expiry, digest and concurrent generations refuse at confirmation', async (t) => {
  const f = await attachmentFixture(t)
  const { s2e2, s3e1 } = await legacyWithNewEpisodes(f)
  const cases: [string, () => void, () => void, RegExp][] = [
    [
      'native',
      () => f.store.run('UPDATE episodes SET name=? WHERE id=?', 'Locally renamed', f.native.s1e2),
      () => f.store.run('UPDATE episodes SET name=? WHERE id=?', 'Departure', f.native.s1e2),
      /native episode list changed/,
    ],
    [
      'title',
      () => f.store.run("UPDATE titles SET overview='Edited' WHERE id=?", f.titleId),
      () => {},
      /This series changed/,
    ],
    [
      'configuration',
      () => (f.store.options.metadataCountry = 'US'),
      () => (f.store.options.metadataCountry = undefined),
      /configuration changed/,
    ],
    [
      'identity',
      () => f.store.run('UPDATE title_metadata SET provider_id=999 WHERE title_id=?', f.titleId),
      () => f.store.run('UPDATE title_metadata SET provider_id=500 WHERE title_id=?', f.titleId),
      /no longer matches the reviewed attachment/,
    ],
    [
      'seasons',
      () =>
        f.store.run(
          "INSERT INTO title_seasons (title_id,number,name,episode_count) VALUES (?,9,'S9',1)",
          f.titleId,
        ),
      () => f.store.run('DELETE FROM title_seasons WHERE title_id=?', f.titleId),
      /season summaries/,
    ],
    [
      'expiry',
      () => f.store.run('UPDATE metadata_attachment_extension_previews SET expires_at=1'),
      () => {},
      /expired/,
    ],
  ]
  for (const [name, change, restore, pattern] of cases) {
    const r = await review(f, [{ season: 1, episode: 4, episodeId: s2e2 }])
    assert.equal(r.preview.status, 201, `${name}: ${r.preview.text}`)
    change()
    const refused = await confirmExtension(f, r.preview.body)
    restore()
    assert.equal(refused.status, 409, `${name}: ${refused.text}`)
    assert.match(refused.body.error, pattern, name)
    assert.equal(generationsStored(f), 0, name)
  }
  // Source numbering.
  const sources = await review(f, [{ season: 1, episode: 4, episodeId: s2e2 }])
  saveSeriesSource(f.store, titleRow(f.store, f.pedro, f.titleId), f.pedro.id, {
    kind: 'library',
    indexerId: 0,
    group: '',
    name: 'Local files',
    mode: 'native',
    evidence: 'Files use native numbering.',
  })
  const changed = await confirmExtension(f, sources.preview.body)
  assert.equal(changed.status, 409)
  assert.match(changed.body.error, /source numbering changed/)
  // Digest mismatch.
  const digestCase = await review(f, [{ season: 1, episode: 4, episodeId: s2e2 }])
  const wrong = await call(
    f,
    `metadata-attachment/titles/${f.titleId}/extensions/previews/${digestCase.preview.body.id}/confirm`,
    'POST',
    { digest: 'b'.repeat(64), acknowledge: true },
  )
  assert.equal(wrong.status, 409)
  assert.match(wrong.body.error, /does not match/)
  const unacknowledged = await call(
    f,
    `metadata-attachment/titles/${f.titleId}/extensions/previews/${digestCase.preview.body.id}/confirm`,
    'POST',
    { digest: digestCase.preview.body.digest },
  )
  assert.equal(unacknowledged.status, 400)
  assert.equal(generationsStored(f), 0)

  // Two administrators review concurrently from different server connections.
  f.store.run("UPDATE profiles SET is_manager=1 WHERE id='sofia'")
  const raw = id() + id()
  f.store.run(
    'INSERT INTO devices (token,expires_at) VALUES (?,?)',
    digest(raw),
    Date.now() + 86400000,
  )
  attachAccount(f.store, digest(raw), 'demo-household')
  await selectProfile(f.store, digest(raw), 'sofia')
  const other = new Store(f.dbPath, { ...f.store.options })
  t.after(() => other.close())
  const sofia = async (path: string, method = 'GET', body?: unknown) => {
    const response = await handleRequest(
      other,
      new Request(`http://lantern.local/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
        },
        ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
      }),
    )
    const text = await response.text()
    return { status: response.status, body: JSON.parse(text), text }
  }
  // Their link keeps the native name, so only the generation chain differs afterwards.
  f.store.run("UPDATE episodes SET name='Third Dawn' WHERE id=?", s3e1)
  const mine = await review(f, [{ season: 1, episode: 4, episodeId: s2e2 }])
  assert.equal(mine.preview.status, 201)
  const theirs = await sofia(
    `metadata-attachment/titles/${f.titleId}/extensions/previews`,
    'POST',
    {
      ...mine.body,
      links: [{ season: 3, episode: 1, providerEpisodeId: 5003001, episodeId: s3e1 }],
    },
  )
  assert.equal(theirs.status, 201, theirs.text)
  const theirsConfirmed = await sofia(
    `metadata-attachment/titles/${f.titleId}/extensions/previews/${theirs.body.id}/confirm`,
    'POST',
    { digest: theirs.body.digest, acknowledge: true },
  )
  assert.equal(theirsConfirmed.status, 200, theirsConfirmed.text)
  assert.equal(theirsConfirmed.body.renamed, 0)
  const stale = await confirmExtension(f, mine.preview.body)
  assert.equal(stale.status, 409)
  assert.match(stale.body.error, /Another reviewed change was saved/)
  assert.equal(generationsStored(f), 1)
  // Another administrator's review is not confirmable by this profile.
  assert.equal((await confirmExtension(f, theirs.body)).status, 404)
})

test('rights, profile and age are rechecked across provider and body waits and at confirmation', async (t) => {
  const f = await attachmentFixture(t)
  const { s2e2 } = await legacyWithNewEpisodes(f)
  const r = await review(f, [{ season: 1, episode: 4, episodeId: s2e2 }])
  const body = r.body as Row
  const during = async (path: string, method: string, change: () => void, restore: () => void) => {
    let reached!: () => void, release!: () => void
    const atProvider = new Promise<void>((done) => (reached = done))
    f.provider.hold = {
      pattern: /\/season\/2$/,
      wait: new Promise<void>((done) => (release = done)),
      reached: () => reached(),
    }
    bust(f)
    const pending = call(f, path, method, method === 'POST' ? body : undefined)
    await atProvider
    change()
    release()
    const response = await pending
    restore()
    return response
  }
  const factsPath = `metadata-attachment/titles/${f.titleId}/extensions/provider`
  const previewPath = `metadata-attachment/titles/${f.titleId}/extensions/previews`
  for (const [path, method] of [
    [factsPath, 'GET'],
    [previewPath, 'POST'],
  ]) {
    const admin = await during(
      path,
      method,
      () => f.store.run("UPDATE profiles SET is_manager=0 WHERE id='pedro'"),
      () => f.store.run("UPDATE profiles SET is_manager=1 WHERE id='pedro'"),
    )
    assert.equal(admin.status, 403, admin.text)
    const age = await during(
      path,
      method,
      () => f.store.run("UPDATE profiles SET age_limit=10 WHERE id='pedro'"),
      () => f.store.run("UPDATE profiles SET age_limit=NULL WHERE id='pedro'"),
    )
    assert.equal(age.status, 404, age.text)
    const profile = await during(
      path,
      method,
      () => f.store.run("UPDATE devices SET active_profile_id='kids' WHERE token=?", f.device),
      () => f.store.run("UPDATE devices SET active_profile_id='pedro' WHERE token=?", f.device),
    )
    assert.equal(profile.status, 409, profile.text)
    const generation = await during(
      path,
      method,
      () => f.store.run("UPDATE episodes SET name='Mid-wait rename' WHERE id=?", f.native.s1e1),
      () => f.store.run("UPDATE episodes SET name='Arrival' WHERE id=?", f.native.s1e1),
    )
    // Facts only report; the review refuses a native list that changed during the wait.
    if (method === 'POST') assert.equal(generation.status, 409, generation.text)
  }
  // Body wait.
  bust(f)
  const fresh = await review(f, [{ season: 1, episode: 4, episodeId: s2e2 }])
  let push!: (chunk: Uint8Array) => void, end!: () => void
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      push = (c) => controller.enqueue(c)
      end = () => controller.close()
    },
  })
  const bytes = new TextEncoder().encode(JSON.stringify(fresh.body))
  const pending = handleRequest(
    f.store,
    f.req(previewPath, 'POST', undefined, { body: stream, duplex: 'half' } as RequestInit),
  )
  push(bytes.slice(0, 20))
  await new Promise((done) => setTimeout(done, 20))
  f.store.run("UPDATE profiles SET is_manager=0 WHERE id='pedro'")
  push(bytes.slice(20))
  end()
  assert.equal((await pending).status, 403)
  f.store.run("UPDATE profiles SET is_manager=1 WHERE id='pedro'")
  // Confirmation.
  const last = await review(f, [{ season: 1, episode: 4, episodeId: s2e2 }])
  assert.equal(last.preview.status, 201, last.preview.text)
  f.store.run("UPDATE profiles SET is_manager=0 WHERE id='pedro'")
  assert.equal((await confirmExtension(f, last.preview.body)).status, 403)
  f.store.run("UPDATE profiles SET is_manager=1 WHERE id='pedro'")
  f.store.run("UPDATE profiles SET age_limit=10 WHERE id='pedro'")
  assert.equal((await confirmExtension(f, last.preview.body)).status, 404)
  f.store.run("UPDATE profiles SET age_limit=NULL WHERE id='pedro'")
  f.store.run("UPDATE devices SET active_profile_id='kids' WHERE token=?", f.device)
  f.store.run("UPDATE profiles SET is_manager=1 WHERE id='kids'")
  assert.equal((await confirmExtension(f, last.preview.body)).status, 404)
  f.store.run("UPDATE profiles SET is_manager=0 WHERE id='kids'")
  f.store.run("UPDATE devices SET active_profile_id='pedro' WHERE token=?", f.device)
  assert.equal(generationsStored(f), 0)
  assert.equal((await confirmExtension(f, last.preview.body)).status, 200)
})

test('history import stays manual after extension and reorder; earlier imported choices, refresh and season freeze unchanged', async (t) => {
  const f = await attachmentFixture(t)
  const { s2e2 } = await legacyWithNewEpisodes(f)
  const account = await createAccount(
    f.store,
    'history-ext',
    'public-attachment-fixture',
    'History',
  )
  attachAccount(f.store, f.device, account)
  const owner = profiles(f.store, f.device).find((p) => p.accountId === account && p.isManager)!
  const item = (key: string, season: number, episode: number) => ({
    key,
    type: 'episode',
    name: key,
    series: { name: 'Provider Saga', providerIds: { tmdb: '500' }, displayOrder: 'aired' },
    season,
    episode,
    runtimeTicks: 600 * 10000000,
    userData: { played: true, playCount: 1, positionTicks: 0, favorite: false, lastPlayedAt: null },
  })
  const upload = (items: unknown[]) => ({
    sourceUser: 'source-viewer',
    snapshot: {
      format: HISTORY_SNAPSHOT_FORMAT,
      source: {
        kind: 'jellyfin',
        server: 'synthetic',
        user: 'source-viewer',
        exportedAt: new Date().toISOString(),
      },
      items,
    },
  })
  // An explicit history choice before the extension.
  await selectProfile(f.store, f.device, owner.id)
  const p = await call(f, 'history-import/previews', 'POST', upload([item('return-item', 1, 3)]))
  const chosen = await call(f, `history-import/previews/${p.body.id}/decisions`, 'POST', {
    digest: p.body.digest,
    mappings: [{ ref: p.body.entries[0].ref, episodeId: f.native.s2e1 }],
    overrides: [],
  })
  assert.equal(
    (
      await call(f, `history-import/previews/${chosen.body.id}/commit`, 'POST', {
        digest: chosen.body.digest,
        confirmBinding: true,
      })
    ).status,
    200,
  )
  // Extension as the native administrator.
  await selectProfile(f.store, f.device, 'pedro')
  const state = protectedState(f.store, EXTENSION_TABLES)
  const r = await review(f, [{ season: 1, episode: 4, episodeId: s2e2 }])
  assert.equal((await confirmExtension(f, r.preview.body)).status, 200)
  assert.deepEqual(protectedState(f.store, EXTENSION_TABLES), state, 'history/progress unchanged')
  // The provider later reorders season 1.
  const provider = f.provider.catalogue.get(500)!
  provider.seasons[1].reverse().forEach((e, i) => (e.episode_number = i + 1))
  bust(f)
  await selectProfile(f.store, f.device, owner.id)
  const again = await call(
    f,
    'history-import/previews',
    'POST',
    upload([item('return-item', 1, 3), item('encore-item', 1, 4)]),
  )
  assert.equal(again.status, 201, again.text)
  const entry = (key: string) => again.body.entries.find((e: Row) => e.sourceName === key)
  assert.equal(entry('return-item').mapped, true, 'the earlier explicit choice is reused')
  assert.equal(entry('return-item').target.episodeId, f.native.s2e1)
  assert.equal(
    entry('encore-item').status,
    'review',
    'extension coordinates never authorize history',
  )
  assert.equal(entry('encore-item').target, null)
  assert.match(entry('encore-item').reason, /provider order.*changed/)

  // Refresh stays title-only and seasons stay frozen after the extension.
  await selectProfile(f.store, f.device, 'pedro')
  const names = episodeNames(f)
  const refreshed = await call(f, 'metadata/import', 'POST', {
    kind: 'series',
    providerId: 500,
    targetId: f.titleId,
  })
  assert.equal(refreshed.status, 200, refreshed.text)
  assert.deepEqual(episodeNames(f), names)
  assert.equal(n(f, 'SELECT COUNT(*) n FROM title_seasons WHERE title_id=?', f.titleId), 0)
  await assert.rejects(loadSeason(f.store, f.pedro, f.titleId, 1), /reviewed episode attachment/)
  // After the reorder the earlier decisions disagree with the listing: no further extension.
  const blocked = await facts(f)
  assert.equal(blocked.status, 409)
  assert.match(blocked.body.error, /disagrees with/)
})

test('a new attachment records stable ids, so its first extension needs no baseline and a moved id is refused', async (t) => {
  const f = await attachmentFixture(t)
  stamp(f)
  const { receipt } = await attach(f)
  assert.equal(receipt.linked, 3)
  assert.equal(n(f, 'SELECT COUNT(*) n FROM metadata_attachment_episode_ids'), 5)
  assert.throws(
    () => f.store.run('UPDATE metadata_attachment_episode_ids SET provider_episode_id=1'),
    /immutable/,
  )
  assert.throws(() => f.store.run('DELETE FROM metadata_attachment_episode_ids'), /immutable/)
  const ctx = await context(f)
  assert.equal(ctx.body.attachment.effective.baselineRequired, false)
  const s2e2 = addNative(f, 2, 2, 'Local encore')
  addProvider(f, 1, 4, 'Encore', 5001004)
  bust(f)
  const loaded = await facts(f)
  assert.equal(loaded.status, 200, loaded.text)
  assert.equal(loaded.body.baselineRequired, false)
  assert.ok(loaded.body.prior.every((p: Row) => p.recordedId === p.current.providerEpisodeId))
  // A recorded id that moved to the new coordinate is a conflict, not a new episode.
  const provider = f.provider.catalogue.get(500)!
  const departure = provider.seasons[1][1] as Row
  provider.seasons[1][3] = { episode_number: 4, name: 'Encore', id: departure.id } as never
  departure.id = 5007777
  bust(f)
  const moved = await facts(f)
  assert.equal(moved.status, 409)
  assert.match(
    moved.body.error,
    /S1 E2 now lists a different provider episode; the recorded one is now S1 E4/,
  )
  provider.seasons[1][3] = { episode_number: 4, name: 'Encore', id: 5001004 } as never
  departure.id = 5001002
  bust(f)
  const r = await review(f, [{ season: 1, episode: 4, episodeId: s2e2 }], {
    baselineChecked: false,
  })
  assert.equal(r.preview.status, 201, r.preview.text)
  assert.equal(r.preview.body.baseline.count, 0)
  const done = await confirmExtension(f, r.preview.body)
  assert.deepEqual([done.status, done.body.baselined], [200, false])
  assert.equal(
    has(f, 'metadata_attachment_baselines')
      ? n(f, 'SELECT COUNT(*) n FROM metadata_attachment_baselines')
      : 0,
    0,
  )
})

test('restart, backup and restore keep generations; pending extension reviews are discarded; older snapshots still open and extend', async (t) => {
  const f = await attachmentFixture(t)
  const { s2e2, s3e1 } = await legacyWithNewEpisodes(f)
  // A snapshot taken before any extension table existed.
  const old = await createBackup({ database: f.dbPath, destination: join(f.root, 'backup-old') })
  const r = await review(f, [{ season: 1, episode: 4, episodeId: s2e2 }])
  assert.equal((await confirmExtension(f, r.preview.body)).status, 200)
  const pending = await review(f, [{ season: 3, episode: 1, episodeId: s3e1 }])
  assert.equal(pending.preview.status, 201)
  const summary = JSON.stringify((await context(f)).body.attachment.effective)

  // Restart.
  const reopened = new Store(f.dbPath, { ...f.store.options })
  t.after(() => reopened.close())
  const fresh = () => f.pedro
  assert.equal(
    JSON.stringify(
      (await import('../src/server/metadata-attachment.ts')).attachmentContext(
        reopened,
        f.pedro,
        f.titleId,
      ).attachment!.effective,
    ),
    summary,
  )
  // Backup and isolated restore.
  const backup = await createBackup({ database: f.dbPath, destination: join(f.root, 'backup-new') })
  const restored = await restoreBackup({
    source: backup.destination,
    destination: join(f.root, 'restored-new'),
  })
  const store = new Store(restored.database, { ...f.store.options })
  t.after(() => store.close())
  assert.equal(Number(store.one('SELECT COUNT(*) n FROM metadata_attachment_generations')!.n), 1)
  assert.equal(Number(store.one('SELECT COUNT(*) n FROM metadata_attachment_baselines')!.n), 5)
  assert.equal(
    Number(
      store.one(
        'SELECT COUNT(*) n FROM metadata_attachment_extension_previews WHERE confirmed_at IS NULL',
      )!.n,
    ),
    0,
    'restore discards pending extension reviews',
  )
  assert.equal(
    Number(
      store.one(
        'SELECT COUNT(*) n FROM metadata_attachment_extension_previews WHERE confirmed_at IS NOT NULL',
      )!.n,
    ),
    1,
  )
  assert.throws(
    () =>
      confirmDirect(store, fresh, f.titleId, pending.preview.body.id, {
        digest: pending.preview.body.digest,
        acknowledge: true,
      }),
    /unavailable/,
  )
  // The pre-extension snapshot restores and extends through the same reviewed flow.
  const older = await restoreBackup({
    source: old.destination,
    destination: join(f.root, 'restored-old'),
  })
  const legacy = new Store(older.database, { ...f.store.options })
  t.after(() => legacy.close())
  assert.equal(
    legacy.one("SELECT 1 FROM sqlite_master WHERE name='metadata_attachment_generations'"),
    undefined,
  )
  const loaded = await extensionFacts(legacy, fresh, f.titleId)
  assert.equal(loaded.baselineRequired, true)
  const context2 = (await import('../src/server/metadata-attachment.ts')).attachmentContext(
    legacy,
    f.pedro,
    f.titleId,
  )
  const preview = await previewExtension(legacy, fresh, f.titleId, {
    providerDigest: loaded.providerDigest,
    nativeRevision: context2.nativeRevision,
    revision: context2.attachment!.effective!.revision,
    baselineChecked: true,
    links: [{ season: 1, episode: 4, providerEpisodeId: 5001004, episodeId: s2e2 }],
    unlinked: [],
    evidence: EVIDENCE,
  })
  const confirmed = confirmDirect(legacy, fresh, f.titleId, preview.id, {
    digest: preview.digest,
    acknowledge: true,
  })
  assert.deepEqual([confirmed.generation, confirmed.baselined], [1, true])
})

test('roles, demo households and rate limits guard every extension endpoint; responses keep secrets and paths private', async (t) => {
  const f = await attachmentFixture(t)
  const { s2e2 } = await legacyWithNewEpisodes(f)
  const r = await review(f, [{ season: 1, episode: 4, episodeId: s2e2 }])
  const paths: [string, string, unknown][] = [
    [`metadata-attachment/titles/${f.titleId}/extensions/provider`, 'GET', undefined],
    [`metadata-attachment/titles/${f.titleId}/extensions/previews`, 'POST', r.body],
    [
      `metadata-attachment/titles/${f.titleId}/extensions/previews/${r.preview.body.id}/confirm`,
      'POST',
      { digest: r.preview.body.digest, acknowledge: true },
    ],
  ]
  await selectProfile(f.store, f.device, 'sofia')
  for (const [path, method, body] of paths) {
    const result = await call(f, path, method, body)
    assert.equal(result.status, 403, `${path}: ${result.text}`)
    assert.equal(result.text.includes(TOKEN), false)
  }
  await selectProfile(f.store, f.device, 'pedro')
  f.store.options.allowDemoAdministration = false
  for (const [path, method, body] of paths) {
    const result = await call(f, path, method, body)
    assert.equal(result.status, 403, `${path}: ${result.text}`)
    assert.match(result.body.error, /Demo profiles/)
  }
  f.store.options.allowDemoAdministration = true
  assert.equal(
    (await call(f, `metadata-attachment/titles/${f.titleId}/extensions/other`)).status,
    404,
  )
  assert.equal(
    (await call(f, `metadata-attachment/titles/${f.titleId}/extensions/previews`, 'GET')).status,
    404,
  )
  // Provider errors never echo upstream detail or the configured endpoint.
  f.provider.catalogue.delete(500)
  bust(f)
  const gone = await facts(f)
  assert.equal(gone.status, 404)
  assert.equal(gone.text.includes(TOKEN) || gone.text.includes('127.0.0.1'), false)
  // Writes share the attachment's per-device rate limit.
  let limited = 0
  for (let i = 0; i < 35 && !limited; i++) {
    const result = await call(
      f,
      `metadata-attachment/titles/${f.titleId}/extensions/previews/${'c'.repeat(32)}/confirm`,
      'POST',
      { digest: 'c'.repeat(64), acknowledge: true },
    )
    if (result.status === 429) limited = i
  }
  assert.ok(limited > 0, 'rate limited')
  assert.equal(generationsStored(f), 0)
})

test('many generations keep the summary bounded while cumulative counts stay exact', async (t) => {
  const f = await attachmentFixture(t)
  await attach(f)
  const extra = 24
  const natives: string[] = []
  for (let i = 1; i <= extra; i++) {
    addProvider(f, 4, i, `Fourth ${i}`)
    natives.push(addNative(f, 4, i, `Local fourth ${i}`))
  }
  stamp(f)
  bust(f)
  const fresh = () => active(f.store, f.device)
  const { attachmentContext } = await import('../src/server/metadata-attachment.ts')
  for (let i = 1; i <= extra; i++) {
    const ctx = attachmentContext(f.store, fresh(), f.titleId)
    const loaded = await extensionFacts(f.store, fresh, f.titleId)
    const preview = await previewExtension(f.store, fresh, f.titleId, {
      providerDigest: loaded.providerDigest,
      nativeRevision: ctx.nativeRevision,
      revision: ctx.attachment!.effective!.revision,
      baselineChecked: loaded.baselineRequired,
      links: [{ season: 4, episode: i, providerEpisodeId: 5004000 + i, episodeId: natives[i - 1] }],
      unlinked: [],
      evidence: EVIDENCE,
    })
    confirmDirect(f.store, fresh, f.titleId, preview.id, {
      digest: preview.digest,
      acknowledge: true,
    })
  }
  const effective = (await context(f)).body.attachment.effective
  assert.equal(effective.generation, extra)
  assert.equal(effective.generationCount, extra)
  assert.equal(effective.generations.length, 20, 'newest 20 generations listed')
  assert.equal(effective.generations[19].generation, extra)
  assert.deepEqual([effective.linked, effective.unlinked], [3 + extra, 2])
  assert.equal(effective.extensionLinks.length, extra)
})
