/**
 * Reviewed, additive extension of a series attached through the reviewed
 * local-series attachment (metadata-attachment.ts). A native administrator
 * loads the CURRENT provider listing of the attached TMDB identity (fixed,
 * never editable here), sees every earlier decision read-only next to the
 * provider's current identity, and explicitly decides previously unseen
 * provider coordinates: link one to an exact already-existing native episode,
 * or leave it unlinked. Undecided coordinates stay unreviewed for later.
 *
 * Never: native episode/season creation, renumbering, provider identity
 * replacement or removal, changing any earlier decision (linked OR
 * deliberately unlinked), reusing a native target or provider episode id of
 * an earlier decision, title fact changes, file/personal-state changes or
 * history authorization. Only the names of newly linked native episodes
 * change, to their reviewed provider names.
 *
 * Identity: decisions of an attachment made before stable ids were recorded
 * carry only coordinate and name. The first extension of such an attachment
 * therefore includes an explicit operator recheck of EVERY original decision:
 * the current provider episode at each original coordinate must exist, carry
 * exactly the recorded name and be unambiguous; the operator's reviewed
 * baseline then records its current stable id. That baseline is evidence of
 * what was rechecked, not proof of continuity. Any missing, renamed,
 * ambiguous, moved or reused coordinate/id refuses the whole review.
 *
 * Writes nothing until the same administrator confirms one exact, unexpired,
 * digest-bound review; confirmation makes no provider call and writes one
 * append-only generation atomically. See docs/metadata-attachment-extensions.md.
 */
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  METADATA_ATTACHMENT_LIMITS as LIMITS,
  providerEpisodeLabel,
  type ExtensionCandidateFact,
  type ExtensionFacts,
  type ExtensionPreview,
  type ExtensionPriorFact,
  type ExtensionReceipt,
  type ProviderSeriesFacts,
} from '../lib/metadata-attachment.ts'
import { Store, digest, fail, id, type Row } from './store.ts'
import { matchingSignature } from './series-matching.ts'
import {
  attachmentConfirmSchema,
  boundedJson,
  configuration,
  coordinate,
  ensureAttachmentSchema,
  extensionIneligible,
  gather,
  nativeEpisodes,
  nativeRevision,
  ownership,
  requireAdmin,
  seriesTitle,
  titleState,
  valid,
  type Payload,
} from './metadata-attachment.ts'
import {
  effectiveCounts,
  effectiveDecisions,
  effectiveRevision,
  ensureExtensionSchema,
  latestGeneration,
  revisionOf,
  type EffectiveDecision,
} from './metadata-attachment-effective.ts'

const PREVIEW_MS = LIMITS.previewMinutes * 60000
const REPLAY_MS = LIMITS.replayHours * 3600000
const previewIdPattern = /^[a-f0-9]{32}$/
const UNAVAILABLE = 'This review is unavailable. Review the new provider episodes again.'

// ------------------------------------------------------------------ authority

/** Rights, profile, age access, extension eligibility and identity ownership, as stored now. */
function current(store: Store, fresh: () => Profile, titleId: string) {
  const profile = fresh()
  requireAdmin(store, profile)
  const title = seriesTitle(store, profile, titleId)
  const episodes = nativeEpisodes(store, title.id)
  const reason = extensionIneligible(store, title, episodes)
  if (reason) fail(reason.includes('not configured') ? 503 : 409, reason)
  const attachment = store.one('SELECT * FROM metadata_attachments WHERE title_id=?', title.id)!
  ownership(store, title.id, attachment.provider_id, title.external_ids)
  return { profile, title, episodes, attachment }
}

// ------------------------------------------------------------- classification

type Listed = ExtensionCandidateFact
/** The current provider listing with a stable id for every episode, or a refusal. */
function listing(facts: ProviderSeriesFacts, payload: Payload): Listed[] {
  const ids =
    payload.ids ??
    fail(
      502,
      'The provider did not list a unique stable identifier for every episode, so new episodes cannot be reviewed safely.',
    )
  return facts.seasons.flatMap((s) =>
    s.episodes.map((e) => ({
      season: s.number,
      episode: e.number,
      providerEpisodeId: ids[coordinate(s.number, e.number)],
      name: e.name,
      airDate: e.airDate,
    })),
  )
}

/**
 * Compares every earlier decision with the current listing. Conflicts are
 * never resolved automatically: they refuse the whole review.
 */
function classify(decisions: EffectiveDecision[], list: Listed[]) {
  const at = new Map(list.map((l) => [coordinate(l.season, l.episode), l]))
  const byId = new Map(list.map((l) => [l.providerEpisodeId, l]))
  const conflicts: string[] = []
  const prior: ExtensionPriorFact[] = []
  const decided = new Set<string>()
  const recorded = new Set<number>()
  const where = (l: Listed) => providerEpisodeLabel(l.season, l.episode)
  for (const d of decisions) {
    const k = coordinate(d.season, d.episode)
    decided.add(k)
    const now = at.get(k)
    const label = providerEpisodeLabel(d.season, d.episode)
    if (d.providerEpisodeId !== null) {
      recorded.add(d.providerEpisodeId)
      const moved = byId.get(d.providerEpisodeId)
      if (!now || now.providerEpisodeId !== d.providerEpisodeId) {
        conflicts.push(
          !now
            ? `${label} is no longer listed${moved ? ` (its recorded provider episode is now ${where(moved)})` : ''}`
            : `${label} now lists a different provider episode${moved ? `; the recorded one is now ${where(moved)}` : ''}`,
        )
        continue
      }
    } else {
      // Original decision without a recorded id: only an exact, unambiguous
      // listing can be offered for the operator's baseline recheck.
      if (!now) {
        conflicts.push(`${label} “${d.savedName}” is no longer listed`)
        continue
      }
      if (now.name !== d.savedName) {
        conflicts.push(`${label} now reads “${now.name}”; the attachment recorded “${d.savedName}”`)
        continue
      }
      const same = list.filter((l) => l.name === d.savedName)
      if (same.length > 1) {
        conflicts.push(
          `“${d.savedName}” is listed ${same.length} times (${same.slice(0, 3).map(where).join(', ')}), so ${label} is ambiguous`,
        )
        continue
      }
    }
    prior.push({
      season: d.season,
      episode: d.episode,
      generation: d.generation,
      savedName: d.savedName,
      episodeId: d.episodeId,
      recordedId: d.providerEpisodeId,
      current: { providerEpisodeId: now.providerEpisodeId, name: now.name, airDate: now.airDate },
      needsBaseline: d.providerEpisodeId === null,
    })
  }
  const candidates = list.filter((l) => !decided.has(coordinate(l.season, l.episode)))
  for (const c of candidates)
    if (recorded.has(c.providerEpisodeId))
      conflicts.push(`${where(c)} lists a provider episode an earlier decision already recorded`)
  return {
    conflicts,
    prior,
    candidates,
    baselineRequired: prior.some((p) => p.needsBaseline),
  }
}
function refuseConflicts(conflicts: string[]) {
  if (!conflicts.length) return
  fail(
    409,
    `The provider’s current listing disagrees with ${conflicts.length === 1 ? 'an earlier decision' : `${conflicts.length} earlier decisions`}: ${conflicts.slice(0, 3).join('; ')}${conflicts.length > 3 ? '; …' : ''}. Earlier decisions cannot be changed, so new provider episodes cannot be reviewed while the listing disagrees.`,
  )
}

// ---------------------------------------------------------------------- facts

/**
 * Current provider facts for the attached identity, compared with every
 * earlier decision. Checked before and after the provider waits. Writes nothing.
 */
export async function extensionFacts(
  store: Store,
  fresh: () => Profile,
  titleId: string,
): Promise<ExtensionFacts> {
  const first = current(store, fresh, titleId)
  const revision = effectiveRevision(store, first.title.id)
  const { facts, payload } = await gather(store, first.attachment.provider_id)
  const { title } = current(store, fresh, titleId)
  if (effectiveRevision(store, title.id) !== revision)
    fail(409, 'This attachment changed while the provider episodes were loading. Load them again.')
  const c = classify(effectiveDecisions(store, title.id), listing(facts, payload))
  refuseConflicts(c.conflicts)
  return {
    providerId: first.attachment.provider_id,
    providerDigest: facts.providerDigest,
    revision,
    name: facts.name,
    episodeCount: facts.episodeCount,
    baselineRequired: c.baselineRequired,
    prior: c.prior,
    candidates: c.candidates,
  }
}

// -------------------------------------------------------------------- preview

const key = z.string().min(1).max(100)
const season = z.number().int().min(0).max(999)
const episode = z.number().int().min(1).max(100000)
const providerEpisodeId = z.number().int().min(1).max(2147483647)
export const extensionPreviewSchema = z
  .object({
    providerDigest: z.string().regex(/^[a-f0-9]{64}$/),
    nativeRevision: z.string().regex(/^[a-f0-9]{32}$/),
    revision: z.string().regex(/^[a-f0-9]{32}$/),
    baselineChecked: z.boolean(),
    links: z
      .array(z.object({ season, episode, providerEpisodeId, episodeId: key }).strict())
      .max(LIMITS.providerEpisodes),
    unlinked: z
      .array(z.object({ season, episode, providerEpisodeId }).strict())
      .max(LIMITS.providerEpisodes),
    evidence: z.string().trim().min(LIMITS.evidenceMin).max(LIMITS.evidenceMax),
  })
  .strict()

type Stored = {
  attachmentChangeId: string
  generation: number
  providerName: string
  baseline: {
    season: number
    episode: number
    providerEpisodeId: number
    name: string
    airDate: string | null
  }[]
  links: (ExtensionPreview['links'][number] & { airDate: string | null })[]
  unlinked: (ExtensionPreview['unlinked'][number] & { airDate: string | null })[]
}

/**
 * Reviews one extension. Writes only an expiring review row; nothing else
 * changes until the same administrator confirms this exact review.
 */
export async function previewExtension(
  store: Store,
  fresh: () => Profile,
  titleId: string,
  input: unknown,
  now = Date.now,
): Promise<ExtensionPreview> {
  const proposal = valid(
    extensionPreviewSchema,
    input,
    'Check the new provider episode decisions and try again.',
  )
  const check = () => {
    const state = current(store, fresh, titleId)
    if (nativeRevision(state.title.id, state.episodes) !== proposal.nativeRevision)
      fail(409, 'The native episode list changed. Reload it and review again.')
    if (effectiveRevision(store, state.title.id) !== proposal.revision)
      fail(
        409,
        'This attachment changed since the provider episodes were loaded. Load them again and review again.',
      )
    return state
  }
  const first = check()
  const gathered = await gather(store, first.attachment.provider_id)
  const { profile, title, episodes, attachment } = check()
  if (attachment.change_id !== first.attachment.change_id)
    fail(409, 'This attachment changed. Load the provider episodes again.')
  if (gathered.facts.providerDigest !== proposal.providerDigest)
    fail(409, 'The provider facts changed. Load them again and review again.')
  const decisions = effectiveDecisions(store, title.id)
  const c = classify(decisions, listing(gathered.facts, gathered.payload))
  refuseConflicts(c.conflicts)
  if (c.baselineRequired && !proposal.baselineChecked)
    fail(400, 'Recheck every earlier decision against the current provider listing first.')
  const candidates = new Map(c.candidates.map((x) => [coordinate(x.season, x.episode), x]))
  const earlier = new Set(decisions.map((d) => coordinate(d.season, d.episode)))
  const used = new Set(decisions.map((d) => d.episodeId).filter(Boolean))
  const byId = new Map(episodes.map((e) => [e.id, e]))
  const seen = new Set<string>()
  const targets = new Set<string>()
  for (const d of [...proposal.links, ...proposal.unlinked]) {
    const k = coordinate(d.season, d.episode)
    if (seen.has(k)) fail(400, 'Decide each provider episode once.')
    seen.add(k)
    if (earlier.has(k))
      fail(409, 'Earlier decisions cannot be changed, including provider episodes left unlinked.')
    const candidate =
      candidates.get(k) ??
      fail(400, 'Every decision must name a new provider episode of this series.')
    if (candidate.providerEpisodeId !== d.providerEpisodeId)
      fail(409, 'The provider facts changed. Load them again and review again.')
  }
  for (const link of proposal.links) {
    if (!byId.has(link.episodeId)) fail(400, 'Choose existing native episodes of this series.')
    if (used.has(link.episodeId))
      fail(
        409,
        'This Lantern episode is already linked by an earlier decision, which cannot be changed.',
      )
    if (targets.has(link.episodeId))
      fail(
        409,
        'One native episode can be linked to only one provider episode. Combined or split episodes need segment review.',
      )
    targets.add(link.episodeId)
  }
  if (!proposal.links.length)
    fail(400, 'Link at least one new provider episode to an existing Lantern episode.')

  const at = now(),
    previewId = id(),
    expiresAt = at + PREVIEW_MS,
    evidence = proposal.evidence.trim(),
    generation = latestGeneration(store, title.id) + 1
  const sort = <T extends { season: number; episode: number }>(list: T[]) =>
    [...list].sort((a, b) => a.season - b.season || a.episode - b.episode)
  const links = sort(proposal.links),
    unlinked = sort(proposal.unlinked)
  const baseline = c.prior
    .filter((p) => p.needsBaseline)
    .map((p) => ({
      season: p.season,
      episode: p.episode,
      providerEpisodeId: p.current.providerEpisodeId,
      name: p.current.name,
      airDate: p.current.airDate,
    }))
  const state = titleState(store, title),
    sources = matchingSignature(store, title.id),
    config = configuration(store)
  const previewDigest = digest(
    JSON.stringify([
      'metadata-attachment-extension-v1',
      previewId,
      profile.id,
      profile.accountId,
      title.id,
      attachment.provider_id,
      attachment.change_id,
      gathered.facts.providerDigest,
      proposal.nativeRevision,
      proposal.revision,
      generation,
      state,
      sources,
      config,
      baseline.map((b) => [b.season, b.episode, b.providerEpisodeId]),
      links.map((l) => [l.season, l.episode, l.providerEpisodeId, l.episodeId]),
      unlinked.map((l) => [l.season, l.episode, l.providerEpisodeId]),
      evidence,
      expiresAt,
    ]),
  )
  const stored: Stored = {
    attachmentChangeId: attachment.change_id,
    generation,
    providerName: gathered.facts.name,
    baseline,
    links: links.map((l) => {
      const native = byId.get(l.episodeId)!
      const listed = candidates.get(coordinate(l.season, l.episode))!
      return {
        providerSeason: l.season,
        providerEpisode: l.episode,
        providerEpisodeId: l.providerEpisodeId,
        providerName: listed.name,
        airDate: listed.airDate,
        episode: {
          id: native.id,
          season: native.season,
          number: native.number,
          nameBefore: native.name,
          nameAfter: listed.name,
        },
      }
    }),
    unlinked: unlinked.map((l) => {
      const listed = candidates.get(coordinate(l.season, l.episode))!
      return {
        providerSeason: l.season,
        providerEpisode: l.episode,
        providerEpisodeId: l.providerEpisodeId,
        providerName: listed.name,
        airDate: listed.airDate,
      }
    }),
  }
  const keptLinked = decisions.filter((d) => d.episodeId).length
  const count = (sql: string) => Number(store.one(sql, title.id)!.n)
  const preview: ExtensionPreview = {
    id: previewId,
    digest: previewDigest,
    createdAt: at,
    expiresAt,
    titleId: title.id,
    generation,
    revision: proposal.revision,
    provider: { id: attachment.provider_id, name: gathered.facts.name },
    baseline: {
      required: c.baselineRequired,
      count: baseline.length,
      linked: c.prior.filter((p) => p.needsBaseline && p.episodeId).length,
      unlinked: c.prior.filter((p) => p.needsBaseline && !p.episodeId).length,
    },
    links: stored.links.map(({ airDate: _a, ...l }) => l),
    unlinked: stored.unlinked.map(({ airDate: _a, ...l }) => l),
    deferred: c.candidates.length - links.length - unlinked.length,
    kept: { linked: keptLinked, unlinked: decisions.length - keptLinked },
    cumulative: {
      linked: keptLinked + links.length,
      unlinked: decisions.length - keptLinked + unlinked.length,
    },
    effects: {
      filesKept: count('SELECT COUNT(*) n FROM files WHERE title_id=? AND present=1'),
      activeRequests: count('SELECT COUNT(*) n FROM interests WHERE title_id=? AND withdrawn=0'),
    },
    evidence,
  }
  ensureAttachmentSchema(store)
  ensureExtensionSchema(store)
  store.transaction(() => {
    // One pending review per profile and title; confirmed ones answer repeats
    // for the replay window; at most 20 pending overall.
    store.run(
      'DELETE FROM metadata_attachment_extension_previews WHERE expires_at<? AND (confirmed_at IS NULL OR confirmed_at<?)',
      at,
      at - REPLAY_MS,
    )
    store.run(
      'DELETE FROM metadata_attachment_extension_previews WHERE profile_id=? AND title_id=? AND confirmed_at IS NULL',
      profile.id,
      title.id,
    )
    store.run(
      'DELETE FROM metadata_attachment_extension_previews WHERE confirmed_at IS NULL AND id NOT IN (SELECT id FROM metadata_attachment_extension_previews WHERE confirmed_at IS NULL ORDER BY created_at DESC LIMIT 19)',
    )
    store.run(
      `INSERT INTO metadata_attachment_extension_previews (id,digest,profile_id,account_id,title_id,provider_id,provider_digest,
         native_revision,revision,title_state,source_signature,configuration,payload,evidence,created_at,expires_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      previewId,
      previewDigest,
      profile.id,
      profile.accountId,
      title.id,
      attachment.provider_id,
      gathered.facts.providerDigest,
      proposal.nativeRevision,
      proposal.revision,
      state,
      sources,
      config,
      JSON.stringify(stored),
      evidence,
      at,
      expiresAt,
    )
  })
  return preview
}

// -------------------------------------------------------------------- confirm

/** The original receipt plus the state stored NOW, never presenting old totals as current. */
function receipt(store: Store, change: Row, replayed: boolean): ExtensionReceipt {
  const attachment = store.one(
    'SELECT change_id,provider_id FROM metadata_attachments WHERE title_id=?',
    change.title_id,
  )
  const metadata = store.one(
    'SELECT provider_id FROM title_metadata WHERE title_id=?',
    change.title_id,
  )
  const counts = effectiveCounts(store, change.title_id)
  return {
    changeId: change.change_id,
    replayed,
    at: change.at,
    titleId: change.title_id,
    providerId: change.provider_id,
    generation: change.generation,
    linked: change.linked,
    unlinked: change.unlinked,
    renamed: change.renamed,
    baselined: !!change.baselined,
    current: {
      revision: effectiveRevision(store, change.title_id),
      generation: counts.generation,
      linked: counts.linked,
      unlinked: counts.unlinked,
      attached: !!attachment,
      superseded:
        counts.generation !== change.generation ||
        attachment?.change_id !== change.attachment_change_id ||
        metadata?.provider_id !== change.provider_id,
    },
  }
}

/**
 * Confirms one reviewed extension in a single transaction, with no provider
 * call: rights, profile, age access, configuration, eligibility, title state,
 * native list, source numbering, the effective generation revision and
 * identity ownership must all still match. Any difference refuses with no
 * writes. A repeated confirmation returns the original receipt with the state
 * stored now.
 */
export function confirmExtension(
  store: Store,
  fresh: () => Profile,
  titleId: string,
  previewId: string,
  input: unknown,
  now = Date.now(),
): ExtensionReceipt {
  if (typeof previewId !== 'string' || !previewIdPattern.test(previewId)) fail(404, UNAVAILABLE)
  const confirmation = valid(
    attachmentConfirmSchema,
    input,
    'Confirm that you checked every new provider episode decision.',
  )
  ensureAttachmentSchema(store)
  ensureExtensionSchema(store)
  return store.transaction(() => {
    const profile = fresh()
    requireAdmin(store, profile)
    const row =
      store.one(
        'SELECT * FROM metadata_attachment_extension_previews WHERE id=? AND profile_id=? AND account_id=? AND title_id=?',
        previewId,
        profile.id,
        profile.accountId,
        titleId,
      ) ?? fail(404, UNAVAILABLE)
    if (row.digest !== confirmation.digest)
      fail(409, 'This review does not match. Review the new provider episodes again.')
    const title = seriesTitle(store, profile, row.title_id)
    if (row.confirmed_at !== null) {
      const change = store.one(
        'SELECT * FROM metadata_attachment_generations WHERE change_id=?',
        row.change_id,
      )
      return change ? receipt(store, change, true) : fail(404, UNAVAILABLE)
    }
    if (row.expires_at <= now)
      fail(409, 'This review expired. Review the new provider episodes again.')
    if (row.configuration !== configuration(store))
      fail(409, 'The metadata configuration changed since this review. Review it again.')
    const episodes = nativeEpisodes(store, title.id)
    const reason = extensionIneligible(store, title, episodes)
    if (reason) fail(409, reason)
    if (titleState(store, title) !== row.title_state)
      fail(409, 'This series changed since this review. Review it again.')
    if (nativeRevision(title.id, episodes) !== row.native_revision)
      fail(409, 'The native episode list changed since this review. Review it again.')
    if (matchingSignature(store, title.id) !== row.source_signature)
      fail(409, 'This series’ source numbering changed since this review. Review it again.')
    if (effectiveRevision(store, title.id) !== row.revision)
      fail(
        409,
        'Another reviewed change was saved for this attachment since this review. Review the new provider episodes again.',
      )
    const stored = JSON.parse(row.payload) as Stored
    const attachment = store.one('SELECT * FROM metadata_attachments WHERE title_id=?', title.id)!
    if (
      attachment.change_id !== stored.attachmentChangeId ||
      attachment.provider_id !== row.provider_id ||
      latestGeneration(store, title.id) + 1 !== stored.generation
    )
      fail(409, 'This attachment changed since this review. Review it again.')
    ownership(store, title.id, row.provider_id, title.external_ids)

    const changeId = id()
    const chain = store
      .all(
        'SELECT change_id FROM metadata_attachment_generations WHERE title_id=? ORDER BY generation',
        title.id,
      )
      .map((g) => g.change_id as string)
    const renamed = stored.links.filter((l) => l.episode.nameBefore !== l.episode.nameAfter).length
    store.run(
      `INSERT INTO metadata_attachment_generations (title_id,generation,change_id,attachment_change_id,provider_id,
         previous_revision,revision,actor_id,actor_account_id,preview_id,native_revision,provider_digest,
         baselined,linked,unlinked,renamed,evidence,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      title.id,
      stored.generation,
      changeId,
      attachment.change_id,
      row.provider_id,
      row.revision,
      revisionOf(title.id, attachment.change_id, [...chain, changeId]),
      profile.id,
      profile.accountId,
      row.id,
      row.native_revision,
      row.provider_digest,
      stored.baseline.length ? 1 : 0,
      stored.links.length,
      stored.unlinked.length,
      renamed,
      row.evidence,
      now,
    )
    for (const b of stored.baseline)
      store.run(
        `INSERT INTO metadata_attachment_baselines (title_id,provider_season,provider_episode,provider_episode_id,
           current_name,air_date,generation,change_id) VALUES (?,?,?,?,?,?,?,?)`,
        title.id,
        b.season,
        b.episode,
        b.providerEpisodeId,
        b.name,
        b.airDate,
        stored.generation,
        changeId,
      )
    for (const link of stored.links) {
      // Only the name; the id, season and number are part of the checked revision.
      const updated = store.run(
        'UPDATE episodes SET name=? WHERE id=? AND title_id=? AND season=? AND number=?',
        link.episode.nameAfter,
        link.episode.id,
        title.id,
        link.episode.season,
        link.episode.number,
      )
      if (Number(updated.changes) !== 1)
        fail(409, 'The native episode list changed since this review. Review it again.')
      store.run(
        `INSERT INTO metadata_attachment_extension_episodes (title_id,provider_season,provider_episode,provider_episode_id,
           provider_name,air_date,episode_id,native_season,native_number,name_before,name_after,generation,change_id)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        title.id,
        link.providerSeason,
        link.providerEpisode,
        link.providerEpisodeId,
        link.providerName,
        link.airDate,
        link.episode.id,
        link.episode.season,
        link.episode.number,
        link.episode.nameBefore,
        link.episode.nameAfter,
        stored.generation,
        changeId,
      )
    }
    for (const left of stored.unlinked)
      store.run(
        `INSERT INTO metadata_attachment_extension_episodes (title_id,provider_season,provider_episode,provider_episode_id,
           provider_name,air_date,episode_id,generation,change_id) VALUES (?,?,?,?,?,?,NULL,?,?)`,
        title.id,
        left.providerSeason,
        left.providerEpisode,
        left.providerEpisodeId,
        left.providerName,
        left.airDate,
        stored.generation,
        changeId,
      )
    store.run(
      'UPDATE metadata_attachment_extension_previews SET confirmed_at=?,change_id=? WHERE id=?',
      now,
      changeId,
      row.id,
    )
    return receipt(
      store,
      store.one('SELECT * FROM metadata_attachment_generations WHERE change_id=?', changeId)!,
      false,
    )
  })
}

// --------------------------------------------------------------------- routes

/** `metadata-attachment/titles/:titleId/extensions/(provider|previews[/:id/confirm])`. */
export async function routeAttachmentExtension(context: {
  store: Store
  fresh: () => Profile
  method: string
  path: string
  request: Request
}): Promise<{ status: number; body: unknown } | null> {
  const { store, fresh, method, path, request } = context
  const base = /^metadata-attachment\/titles\/([^/]{1,100})\/extensions(?:\/(.*))?$/.exec(path)
  if (!base) return null
  const [, titleId, rest = ''] = base
  if (rest === 'provider') {
    if (method !== 'GET') fail(404, 'Unknown attachment endpoint.')
    return { status: 200, body: await extensionFacts(store, fresh, titleId) }
  }
  if (rest === 'previews') {
    if (method !== 'POST') fail(404, 'Unknown attachment endpoint.')
    // Checked before the body arrives and again (inside the review) after it.
    current(store, fresh, titleId)
    const input = await boundedJson(request, LIMITS.bodyBytes)
    return { status: 201, body: await previewExtension(store, fresh, titleId, input) }
  }
  const confirm = /^previews\/([^/]{1,100})\/confirm$/.exec(rest)
  if (!confirm || method !== 'POST') return fail(404, 'Unknown attachment endpoint.')
  const previewId = confirm[1]
  if (!previewIdPattern.test(previewId)) fail(404, UNAVAILABLE)
  const input = await boundedJson(request, 4096)
  return { status: 200, body: confirmExtension(store, fresh, titleId, previewId, input) }
}
