import { digest, type Row, type Store } from './store.ts'
import { profileDto, visible } from './domain.ts'
import { allowedLibraryIds, titleLibraryHidden, withLibraryScope } from './library-access.ts'
import { lookupExternalIdentity } from './external-identities.ts'
import { entryVisibility, type EntryTarget } from './playlists.ts'
import type { SourceMember } from './jellyfin-organisation-source.ts'
import type { Profile } from '../lib/types.ts'
import { PLAYLIST_LIMITS } from '../lib/playlists.ts'
import {
  JELLYFIN_ORGANISATION_LIMITS as LIMITS,
  type GroupKind,
  type MemberCounts,
  type MemberOutcome,
  type PersonDecision,
  type PlanOutcome,
} from '../lib/jellyfin-organisation.ts'

export type Target = { profile: Profile; householdName: string }
export type PersonTarget = { target: Target | null; problem: string | null; bound: string | null }

export type EvaluatedMember = SourceMember & {
  outcome: MemberOutcome
  native: EntryTarget | null
}

export type Evaluated = {
  access: Row
  group: Row
  person: Row
  decision: 'import' | 'skip'
  outcome: PlanOutcome
  nativeName: string | null
  linkNativeId: string | null
  targetProfileId: string | null
  members: EvaluatedMember[]
  counts: MemberCounts
  shared: boolean
}

export type Reviewed = {
  outcome: PlanOutcome
  nativeName: string | null
  linkNativeId: string | null
  targetProfileId: string | null
  attach: { key: string; sourceId: string; native: EntryTarget }[]
  represent: { key: string; sourceId: string; native: EntryTarget }[]
}

const UNSUPPORTED_MEDIA = new Set(['Audio', 'Photo', 'Book'])

export function liveTarget(store: Store, profileId: string): Target | null {
  const row = store.one(
    `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,
       a.can_record account_can_record,a.disabled account_disabled
     FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?`,
    profileId,
  )
  if (!row || row.disabled || row.account_disabled || row.account_id === 'demo-household')
    return null
  return { profile: withLibraryScope(store, profileDto(row)), householdName: row.account_name }
}

export const decisionOf = (person: Row): PersonDecision => JSON.parse(person.decision)

export function boundProfile(store: Store, serverId: string, sourceUserId: string) {
  return (
    lookupExternalIdentity(store, {
      source: 'jellyfin',
      serverId,
      kind: 'user',
      externalId: sourceUserId,
    })?.nativeId ?? null
  )
}

export function boundSourceUser(store: Store, serverId: string, profileId: string) {
  return (
    store.one(
      "SELECT external_id FROM external_identities WHERE source='jellyfin' AND server_id=? AND kind='user' AND native_id=?",
      serverId,
      profileId,
    )?.external_id ?? null
  )
}

export function personTargets(store: Store, run: Row, people: Row[]) {
  const result = new Map<string, PersonTarget>()
  const claimed = new Map<string, string>()
  for (const person of people) {
    const bound = boundProfile(store, run.server_id, person.source_user_id)
    const decision = decisionOf(person)
    const profileId =
      decision.kind === 'binding' ? bound : decision.kind === 'profile' ? decision.profileId : null
    if (!profileId) {
      result.set(person.source_user_id, { target: null, problem: null, bound })
      continue
    }
    const target = liveTarget(store, profileId)
    const otherSource = boundSourceUser(store, run.server_id, profileId)
    const problem = !target
      ? 'This profile is disabled or no longer available.'
      : otherSource && otherSource !== person.source_user_id
        ? 'This profile belongs to another Jellyfin person.'
        : claimed.has(profileId)
          ? 'Another Jellyfin person already moves into this profile.'
          : null
    if (!problem) claimed.set(profileId, person.source_user_id)
    result.set(person.source_user_id, {
      target: problem ? null : target,
      problem,
      bound,
    })
  }
  return result
}

export const titleVisibleTo = (store: Store, profile: Profile, titleId: string) => {
  const row = store.one('SELECT * FROM titles WHERE id=?', titleId)
  return !!row && visible(profile, row) && !titleLibraryHidden(store, profile, row.id)
}

function nativeFor(
  store: Store,
  serverId: string,
  member: SourceMember,
): EntryTarget | 'unproven' | 'unsupported' {
  const kind =
    member.type === 'Movie'
      ? 'movie'
      : member.type === 'Series'
        ? 'series'
        : member.type === 'Episode'
          ? 'episode'
          : null
  if (!kind) return 'unsupported'
  const bound = lookupExternalIdentity(store, {
    source: 'jellyfin',
    serverId,
    kind,
    externalId: member.id,
  })
  if (!bound) return 'unproven'
  if (kind === 'episode') {
    const episode = store.one('SELECT id,title_id FROM episodes WHERE id=?', bound.nativeId)
    return episode ? { titleId: episode.title_id, episodeId: episode.id } : 'unproven'
  }
  const title = store.one('SELECT id FROM titles WHERE id=? AND kind=?', bound.nativeId, kind)
  return title ? { titleId: title.id, episodeId: null } : 'unproven'
}

type Link = { native_id: string; state: 'present' | 'missing' | 'archived'; name: string | null }

function linkOf(
  store: Store,
  serverId: string,
  kind: GroupKind,
  sourceId: string,
  profileId: string,
): Link | null {
  const link = store.one(
    'SELECT native_id FROM jellyfin_organisation_links WHERE server_id=? AND kind=? AND source_id=? AND profile_id=?',
    serverId,
    kind,
    sourceId,
    profileId,
  )
  if (!link) return null
  const native =
    kind === 'collection'
      ? store.one(
          'SELECT name,archived_at FROM collections WHERE id=? AND profile_id=?',
          link.native_id,
          profileId,
        )
      : store.one(
          'SELECT name FROM playlists WHERE id=? AND profile_id=?',
          link.native_id,
          profileId,
        )
  return {
    native_id: link.native_id,
    state: !native ? 'missing' : native.archived_at != null ? 'archived' : 'present',
    name: native?.name ?? null,
  }
}

function provenance(
  store: Store,
  serverId: string,
  kind: GroupKind,
  sourceId: string,
  profileId: string,
) {
  return new Map(
    store
      .all(
        'SELECT entry_key,native_entry FROM jellyfin_organisation_entries WHERE server_id=? AND kind=? AND source_id=? AND profile_id=?',
        serverId,
        kind,
        sourceId,
        profileId,
      )
      .map((row) => [row.entry_key as string, row.native_entry as string]),
  )
}

function nativePresent(store: Store, kind: GroupKind, nativeId: string, entry: string) {
  return kind === 'collection'
    ? !!store.one(
        'SELECT 1 FROM collection_titles WHERE collection_id=? AND title_id=?',
        nativeId,
        entry,
      )
    : !!store.one('SELECT 1 FROM playlist_entries WHERE id=? AND playlist_id=?', entry, nativeId)
}

export const defaultPlanDecision = (kind: GroupKind, audience: number): 'import' | 'skip' =>
  kind === 'collection' || audience === 1 ? 'import' : 'skip'

const emptyCounts = (): MemberCounts => ({
  total: 0,
  attach: 0,
  kept: 0,
  refused: 0,
  hidden: 0,
  removedInLantern: 0,
})

export function collectionNameFor(
  store: Store,
  profileId: string,
  name: string,
  reserved: Set<string>,
) {
  const taken = (value: string) =>
    reserved.has(`${profileId}:${value.toLowerCase()}`) ||
    !!store.one(
      'SELECT 1 FROM collections WHERE profile_id=? AND name=? COLLATE NOCASE AND archived_at IS NULL',
      profileId,
      value,
    )
  const base = name.trim().slice(0, 100) || 'Untitled'
  if (!taken(base)) return base
  const variant = `${base.slice(0, 100 - ' (Jellyfin)'.length)} (Jellyfin)`
  return taken(variant) ? null : variant
}

export function evaluate(store: Store, run: Row) {
  const people = store.all(
    'SELECT * FROM jellyfin_organisation_people WHERE run_id=? ORDER BY name,source_user_id',
    run.id,
  )
  const targets = personTargets(store, run, people)
  const personBy = new Map(people.map((p) => [p.source_user_id as string, p]))
  const groups = store.all(
    'SELECT * FROM jellyfin_organisation_groups WHERE run_id=? ORDER BY kind,name,source_id',
    run.id,
  )
  const access = store.all(
    'SELECT * FROM jellyfin_organisation_access WHERE run_id=? ORDER BY source_id,source_user_id',
    run.id,
  )
  const accessBy = new Map<string, Row[]>()
  for (const row of access) {
    const list = accessBy.get(row.source_id) ?? []
    list.push(row)
    accessBy.set(row.source_id, list)
  }
  const reserved = new Set<string>()
  const creates = new Map<string, number>()
  const evaluated: Evaluated[] = []
  for (const group of groups) {
    const rows = (accessBy.get(group.source_id) ?? []).sort((a, b) => {
      const pa = personBy.get(a.source_user_id)!,
        pb = personBy.get(b.source_user_id)!
      return pa.name < pb.name
        ? -1
        : pa.name > pb.name
          ? 1
          : a.source_user_id < b.source_user_id
            ? -1
            : 1
    })
    const audience = rows.length
    for (const row of rows) {
      const person = personBy.get(row.source_user_id)!
      const decision = (row.decision ?? defaultPlanDecision(group.kind, audience)) as
        'import' | 'skip'
      const resolved = targets.get(row.source_user_id)!
      const target = resolved.target
      const kind = group.kind as GroupKind
      const base = {
        access: row,
        group,
        person,
        decision,
        shared: audience > 1,
        targetProfileId: target?.profile.id ?? null,
      }
      const refuse = (outcome: PlanOutcome, members: EvaluatedMember[] = []) =>
        evaluated.push({
          ...base,
          outcome,
          nativeName: null,
          linkNativeId: null,
          members,
          counts: { ...emptyCounts(), total: members.length, refused: members.length },
        })
      const snapshot = JSON.parse(row.members) as SourceMember[]
      if (row.state === 'too-large') {
        refuse('too-large-in-jellyfin')
        continue
      }
      if (row.state !== 'read') {
        refuse('changed-while-reading')
        continue
      }
      if (kind === 'playlist' && UNSUPPORTED_MEDIA.has(group.media_type)) {
        refuse(
          'unsupported-media',
          snapshot.map((m) => ({ ...m, outcome: 'unsupported-kind', native: null })),
        )
        continue
      }
      if (!target) {
        refuse(resolved.problem ? 'profile-unavailable' : 'no-target')
        continue
      }
      const profile = target.profile
      const link = linkOf(store, run.server_id, kind, group.source_id, profile.id)
      if (link && row.decision == null) base.decision = 'import'
      const known = provenance(store, run.server_id, kind, group.source_id, profile.id)
      const seen = new Set<string>()
      const counts = emptyCounts()
      const members: EvaluatedMember[] = snapshot.map((member) => {
        counts.total++
        const mark = (outcome: MemberOutcome, native: EntryTarget | null = null) => {
          if (outcome === 'attach') counts.attach++
          else if (outcome === 'kept' || outcome === 'already-in-lantern') counts.kept++
          else if (outcome === 'hidden-for-profile') counts.hidden++
          else if (outcome === 'removed-in-lantern') counts.removedInLantern++
          else counts.refused++
          return { ...member, outcome, native }
        }
        const previous = known.get(member.key)
        if (previous !== undefined)
          return mark(
            link?.state === 'present' && nativePresent(store, kind, link.native_id, previous)
              ? 'kept'
              : 'removed-in-lantern',
          )
        if (kind === 'collection' && member.type === 'Episode') return mark('episode-in-collection')
        if (kind === 'collection' && member.type === 'Season') return mark('season-in-collection')
        const native = nativeFor(store, run.server_id, member)
        if (native === 'unsupported') return mark('unsupported-kind')
        if (native === 'unproven') return mark('unproven')
        if (kind === 'collection') {
          if (seen.has(native.titleId)) return mark('repeated-in-collection')
          seen.add(native.titleId)
          if (!titleVisibleTo(store, profile, native.titleId))
            return mark('hidden-for-profile', native)
          if (
            link?.state === 'present' &&
            nativePresent(store, kind, link.native_id, native.titleId)
          )
            return mark('already-in-lantern', native)
          return mark('attach', native)
        }
        if (entryVisibility(store, profile, native) !== 'visible')
          return mark('hidden-for-profile', native)
        return mark('attach', native)
      })
      const plan = (outcome: PlanOutcome, nativeName: string | null) =>
        evaluated.push({
          ...base,
          outcome,
          nativeName,
          linkNativeId: link?.native_id ?? null,
          members,
          counts,
        })
      if (link?.state === 'missing') {
        plan('removed-in-lantern', null)
        continue
      }
      if (link?.state === 'archived') {
        plan('archived-in-lantern', link.name)
        continue
      }
      if (base.decision === 'skip') {
        plan('skip', link?.name ?? null)
        continue
      }
      if (link) {
        const existing = Number(
          store.one(
            kind === 'collection'
              ? 'SELECT COUNT(*) n FROM collection_titles WHERE collection_id=?'
              : 'SELECT COUNT(*) n FROM playlist_entries WHERE playlist_id=?',
            link.native_id,
          )!.n,
        )
        const room =
          kind === 'collection' ? LIMITS.titlesPerCollection : PLAYLIST_LIMITS.entriesPerPlaylist
        if (!counts.attach) plan('unchanged', link.name)
        else if (existing + counts.attach > room) plan('too-large-for-lantern', link.name)
        else plan('update', link.name)
        continue
      }
      if (!counts.attach) {
        plan('nothing-to-attach', null)
        continue
      }
      if (
        counts.attach >
        (kind === 'collection' ? LIMITS.titlesPerCollection : PLAYLIST_LIMITS.entriesPerPlaylist)
      ) {
        plan('too-large-for-lantern', null)
        continue
      }
      const slot = `${kind}:${profile.id}`
      const planned = creates.get(slot) ?? 0
      const owned = Number(
        store.one(
          kind === 'collection'
            ? 'SELECT COUNT(*) n FROM collections WHERE profile_id=?'
            : 'SELECT COUNT(*) n FROM playlists WHERE profile_id=?',
          profile.id,
        )!.n,
      )
      if (
        owned + planned >=
        (kind === 'collection' ? LIMITS.collectionsPerProfile : PLAYLIST_LIMITS.playlistsPerProfile)
      ) {
        plan('profile-limit', null)
        continue
      }
      const name =
        kind === 'collection'
          ? collectionNameFor(store, profile.id, group.name, reserved)
          : group.name.trim().slice(0, PLAYLIST_LIMITS.name) || 'Untitled'
      if (name === null) {
        plan('name-taken', null)
        continue
      }
      if (kind === 'collection') reserved.add(`${profile.id}:${name.toLowerCase()}`)
      creates.set(slot, planned + 1)
      plan('create', name)
    }
  }
  return { people, targets, groups, evaluated }
}

export const reviewedOf = (plan: Evaluated): Reviewed => ({
  outcome: plan.outcome,
  nativeName: plan.nativeName,
  linkNativeId: plan.linkNativeId,
  targetProfileId: plan.targetProfileId,
  attach: plan.members
    .filter((m) => m.outcome === 'attach')
    .map((m) => ({ key: m.key, sourceId: m.id, native: m.native! })),
  represent: plan.members
    .filter((m) => m.outcome === 'already-in-lantern')
    .map((m) => ({ key: m.key, sourceId: m.id, native: m.native! })),
})

export function planDigest(store: Store, run: Row, evaluation: ReturnType<typeof evaluate>) {
  return digest(
    JSON.stringify({
      run: [run.id, run.server_id, run.config_revision],
      people: evaluation.people.map((person) => {
        const resolved = evaluation.targets.get(person.source_user_id)!
        const profile = resolved.target?.profile ?? null
        const allowed = profile ? allowedLibraryIds(store, profile) : null
        return [
          person.source_user_id,
          person.decision,
          profile?.id ?? null,
          profile?.ageLimit ?? null,
          allowed ? [...allowed].sort() : null,
          resolved.problem,
        ]
      }),
      plans: evaluation.evaluated.map((plan) => [
        plan.group.source_id,
        plan.access.source_user_id,
        plan.access.members_digest,
        plan.decision,
        plan.outcome,
        plan.nativeName,
        plan.linkNativeId,
        plan.members.map((m) => [
          m.key,
          m.outcome,
          m.native?.titleId ?? null,
          m.native?.episodeId ?? null,
        ]),
      ]),
    }),
  )
}
