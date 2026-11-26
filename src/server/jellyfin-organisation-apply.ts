import { id, type Row, type Store } from './store.ts'
import { lookupExternalIdentity } from './external-identities.ts'
import {
  appendEntryRows,
  entryVisibility,
  insertPlaylistRow,
  playlistCount,
  playlistEntryCount,
  type EntryTarget,
} from './playlists.ts'
import {
  boundProfile,
  boundSourceUser,
  collectionNameFor,
  decisionOf,
  liveTarget,
  titleVisibleTo,
  type Reviewed,
} from './jellyfin-organisation-plan.ts'
import { PLAYLIST_LIMITS } from '../lib/playlists.ts'
import {
  JELLYFIN_ORGANISATION_LIMITS as LIMITS,
  PLAN_OUTCOME_TEXT,
  type AppliedOutcome,
  type GroupKind,
} from '../lib/jellyfin-organisation.ts'

export type Applied = {
  applied: AppliedOutcome
  reason: string | null
  nativeId: string | null
  added?: number
}

const refused = (reason: string): Applied => ({ applied: 'refused', reason, nativeId: null })

function stillProven(store: Store, serverId: string, sourceId: string, native: EntryTarget) {
  const kind = native.episodeId
    ? 'episode'
    : (store.one('SELECT kind FROM titles WHERE id=?', native.titleId)?.kind as
        'movie' | 'series' | undefined)
  if (!kind) return false
  const bound = lookupExternalIdentity(store, {
    source: 'jellyfin',
    serverId,
    kind,
    externalId: sourceId,
  })
  return bound?.nativeId === (native.episodeId ?? native.titleId)
}

function record(
  store: Store,
  run: Row,
  kind: GroupKind,
  sourceId: string,
  profileId: string,
  entries: { key: string; sourceId: string; nativeEntry: string }[],
  now: number,
) {
  for (const entry of entries)
    store.run(
      `INSERT INTO jellyfin_organisation_entries (server_id,kind,source_id,profile_id,entry_key,source_item_id,native_entry,run_id,at)
       VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
      run.server_id,
      kind,
      sourceId,
      profileId,
      entry.key,
      entry.sourceId,
      entry.nativeEntry,
      run.id,
      now,
    )
}

function link(
  store: Store,
  run: Row,
  access: Row,
  kind: GroupKind,
  profileId: string,
  nativeId: string,
  now: number,
) {
  store.run(
    `INSERT INTO jellyfin_organisation_links (server_id,kind,source_id,profile_id,native_id,source_user_id,run_id,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?)
     ON CONFLICT(server_id,kind,source_id,profile_id) DO UPDATE SET run_id=excluded.run_id,updated_at=excluded.updated_at`,
    run.server_id,
    kind,
    access.source_id,
    profileId,
    nativeId,
    access.source_user_id,
    run.id,
    now,
    now,
  )
}

function stillTheirs(store: Store, run: Row, sourceUserId: string, profileId: string) {
  const owner = boundSourceUser(store, run.server_id, profileId)
  if (owner && owner !== sourceUserId) return false
  const person = store.one(
    'SELECT decision FROM jellyfin_organisation_people WHERE run_id=? AND source_user_id=?',
    run.id,
    sourceUserId,
  )
  if (!person) return false
  const decision = decisionOf(person)
  if (decision.kind === 'binding')
    return boundProfile(store, run.server_id, sourceUserId) === profileId
  return decision.kind === 'profile' && decision.profileId === profileId
}

export function applyReviewed(
  store: Store,
  run: Row,
  access: Row,
  group: Row,
  reviewed: Reviewed,
  now: number,
): Applied {
  const kind = group.kind as GroupKind
  const target = reviewed.targetProfileId ? liveTarget(store, reviewed.targetProfileId) : null
  if (!target || !stillTheirs(store, run, access.source_user_id, target.profile.id))
    return { applied: 'target-changed', reason: null, nativeId: null }
  const profile = target.profile
  const existing = store.one(
    'SELECT native_id FROM jellyfin_organisation_links WHERE server_id=? AND kind=? AND source_id=? AND profile_id=?',
    run.server_id,
    kind,
    access.source_id,
    profile.id,
  )?.native_id as string | undefined
  if ((existing ?? null) !== reviewed.linkNativeId)
    return { applied: 'target-changed', reason: null, nativeId: null }
  const attach = reviewed.attach.filter(
    (member) =>
      stillProven(store, run.server_id, member.sourceId, member.native) &&
      (kind === 'collection'
        ? titleVisibleTo(store, profile, member.native.titleId)
        : entryVisibility(store, profile, member.native) === 'visible'),
  )
  if (!existing && !attach.length) return refused(PLAN_OUTCOME_TEXT['nothing-to-attach'])
  if (kind === 'collection') {
    let collectionId = existing ?? null
    if (collectionId) {
      const native = store.one(
        'SELECT archived_at FROM collections WHERE id=? AND profile_id=?',
        collectionId,
        profile.id,
      )
      if (!native) return { applied: 'removed-in-lantern', reason: null, nativeId: null }
      if (native.archived_at != null) return refused(PLAN_OUTCOME_TEXT['archived-in-lantern'])
    } else {
      if (
        Number(store.one('SELECT COUNT(*) n FROM collections WHERE profile_id=?', profile.id)!.n) >=
        LIMITS.collectionsPerProfile
      )
        return refused(PLAN_OUTCOME_TEXT['profile-limit'])
      const name = collectionNameFor(store, profile.id, reviewed.nativeName ?? '', new Set())
      if (name !== reviewed.nativeName) return refused(PLAN_OUTCOME_TEXT['name-taken'])
      collectionId = id()
      store.run(
        'INSERT INTO collections (id,profile_id,name,description,created_at,updated_at) VALUES (?,?,?,?,?,?)',
        collectionId,
        profile.id,
        name,
        '',
        now,
        now,
      )
      link(store, run, access, kind, profile.id, collectionId, now)
    }
    const present = (titleId: string) =>
      !!store.one(
        'SELECT 1 FROM collection_titles WHERE collection_id=? AND title_id=?',
        collectionId,
        titleId,
      )
    const added = attach.filter((member) => !present(member.native.titleId))
    const count = Number(
      store.one('SELECT COUNT(*) n FROM collection_titles WHERE collection_id=?', collectionId)!.n,
    )
    if (count + added.length > LIMITS.titlesPerCollection)
      return refused(PLAN_OUTCOME_TEXT['too-large-for-lantern'])
    for (const member of added)
      store.run(
        'INSERT INTO collection_titles VALUES (?,?,(SELECT COALESCE(MAX(position),0)+1 FROM collection_titles WHERE collection_id=?))',
        collectionId,
        member.native.titleId,
        collectionId,
      )
    const represented = [
      ...attach.filter((member) => present(member.native.titleId)),
      ...reviewed.represent,
    ]
    record(
      store,
      run,
      kind,
      access.source_id,
      profile.id,
      represented.map((m) => ({ key: m.key, sourceId: m.sourceId, nativeEntry: m.native.titleId })),
      now,
    )
    if (added.length) store.run('UPDATE collections SET updated_at=? WHERE id=?', now, collectionId)
    return {
      applied: existing ? (added.length ? 'updated' : 'unchanged') : 'created',
      reason: null,
      nativeId: collectionId,
      added: added.length,
    }
  }
  let playlistId = existing ?? null
  if (playlistId) {
    if (!store.one('SELECT 1 FROM playlists WHERE id=? AND profile_id=?', playlistId, profile.id))
      return { applied: 'removed-in-lantern', reason: null, nativeId: null }
    if (playlistEntryCount(store, playlistId) + attach.length > PLAYLIST_LIMITS.entriesPerPlaylist)
      return refused(PLAN_OUTCOME_TEXT['too-large-for-lantern'])
  } else {
    if (playlistCount(store, profile.id) >= PLAYLIST_LIMITS.playlistsPerProfile)
      return refused(PLAN_OUTCOME_TEXT['profile-limit'])
    playlistId = insertPlaylistRow(
      store,
      profile,
      { name: reviewed.nativeName ?? 'Untitled', description: '' },
      now,
    )
    link(store, run, access, kind, profile.id, playlistId, now)
  }
  const ids = appendEntryRows(
    store,
    playlistId,
    attach.map((member) => member.native),
    now,
  )
  record(
    store,
    run,
    kind,
    access.source_id,
    profile.id,
    attach.map((m, i) => ({ key: m.key, sourceId: m.sourceId, nativeEntry: ids[i] })),
    now,
  )
  return {
    applied: existing ? (ids.length ? 'updated' : 'unchanged') : 'created',
    reason: null,
    nativeId: playlistId,
    added: ids.length,
  }
}
