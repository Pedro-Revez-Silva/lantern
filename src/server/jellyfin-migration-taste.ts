import type { TasteOutcomes, TastePlan, UserDecision } from '../lib/jellyfin-migration.ts'
import type { Row, Store } from './store.ts'
import type { SourceUserState } from './jellyfin-migration-source.ts'
import { personStateRefusal } from './jellyfin-migration-apply.ts'
import { nativeTasteChosen } from './taste-choices.ts'

type Signal = 'like' | 'dislike'
type Stage = 'review' | 'apply'
type TasteDecision =
  | { outcome: 'skipped' | 'kept' | 'conflict' | 'already'; reason: string }
  | { outcome: 'applied'; reason: string; signal: Signal; owned: Row | undefined }
  | { outcome: 'withdrawn'; reason: string; owned: Row }

export const TASTE_REASONS = {
  episode: 'Lantern keeps likes per title, so episode likes are not imported.',
  grouped: 'Several Jellyfin items match this Lantern item; their likes are not combined.',
  unmatched: 'This item was not matched to a Lantern file.',
  person: 'This person was not imported.',
  contradiction:
    'Jellyfin marks this title as a favourite and as disliked, so neither is brought across.',
  favourite: 'This profile has the title as a favourite, so the dislike is not added.',
  cleared: 'This was removed in Lantern after an earlier move. It stays removed.',
  native: 'Lantern has a different choice for this profile. It is kept.',
  already: 'Lantern already has this.',
  added: 'Added from Jellyfin.',
  updated: 'Updated a like or dislike that an earlier move added.',
  withdrawn:
    'Jellyfin no longer has this like or dislike, so the one an earlier move added is removed.',
  changed:
    'Jellyfin no longer has this like or dislike, but it was changed in Lantern, so it is kept.',
  unknown: 'Jellyfin has no like or dislike for this title.',
}

export function stageFeedback(
  store: Store,
  migration: Row,
  sourceUserId: string,
  entry: SourceUserState,
) {
  const owned =
    entry.likes === null &&
    !!store.one(
      "SELECT 1 FROM jellyfin_migration_feedback WHERE server_id=? AND source_user_id=? AND item_id=? AND state='owned'",
      migration.server_id,
      sourceUserId,
      entry.id,
    )
  if (entry.likesMalformed || (entry.likes === null && !owned)) {
    store.run(
      'DELETE FROM jellyfin_migration_user_feedback WHERE migration_id=? AND source_user_id=? AND item_id=?',
      migration.id,
      sourceUserId,
      entry.id,
    )
    return
  }
  store.run(
    `INSERT INTO jellyfin_migration_user_feedback (migration_id,source_user_id,item_id,type,likes,favorite)
     VALUES (?,?,?,?,?,?)
     ON CONFLICT(migration_id,source_user_id,item_id) DO UPDATE SET type=excluded.type,likes=excluded.likes,
       favorite=excluded.favorite`,
    migration.id,
    sourceUserId,
    entry.id,
    entry.type,
    entry.likes === null ? null : entry.likes ? 1 : 0,
    entry.favorite ? 1 : 0,
  )
}

function decide(
  store: Store,
  migration: Row,
  row: Row,
  profileId: string | null,
  stage: Stage,
): TasteDecision {
  if (row.type === 'Episode' || row.kind === 'episode')
    return { outcome: 'skipped', reason: TASTE_REASONS.episode }
  if (row.match !== 'exact')
    return {
      outcome: 'skipped',
      reason: row.match === 'grouped' ? TASTE_REASONS.grouped : TASTE_REASONS.unmatched,
    }
  if (stage === 'apply') {
    if (row.user_outcome !== 'applied' || !profileId)
      return { outcome: 'skipped', reason: TASTE_REASONS.person }
    if (row.item_outcome !== 'applied')
      return { outcome: 'skipped', reason: TASTE_REASONS.unmatched }
  }
  if (profileId) {
    const refusal = personStateRefusal(store, profileId, row.title_id)
    if (refusal) return { outcome: 'skipped', reason: refusal }
  }
  const signal: Signal | null = row.likes === null ? null : row.likes ? 'like' : 'dislike'
  if (signal === 'dislike' && row.favorite)
    return { outcome: 'conflict', reason: TASTE_REASONS.contradiction }
  const native = profileId
    ? store.one(
        'SELECT signal FROM recommendation_feedback WHERE profile_id=? AND title_id=?',
        profileId,
        row.title_id,
      )
    : undefined
  const favourite =
    !!profileId &&
    !!store.one(
      'SELECT 1 FROM favorites WHERE profile_id=? AND title_id=?',
      profileId,
      row.title_id,
    )
  const owned = profileId
    ? store.one(
        'SELECT * FROM jellyfin_migration_feedback WHERE profile_id=? AND title_id=?',
        profileId,
        row.title_id,
      )
    : undefined
  const live =
    owned?.state === 'owned' &&
    owned.server_id === migration.server_id &&
    owned.source_user_id === row.source_user_id
  const chosen = !!profileId && nativeTasteChosen(store, profileId, row.title_id)
  const blocked = (!!owned && owned.state !== 'withdrawn' && !live) || chosen
  const stillOwned = !!native && live && !chosen && native.signal === owned!.signal
  if (signal === null) {
    if (stillOwned) return { outcome: 'withdrawn', reason: TASTE_REASONS.withdrawn, owned: owned! }
    if (live || blocked) return { outcome: 'kept', reason: TASTE_REASONS.changed }
    return { outcome: 'skipped', reason: TASTE_REASONS.unknown }
  }
  if (!native) {
    if (live || blocked) return { outcome: 'kept', reason: TASTE_REASONS.cleared }
    if (signal === 'dislike' && favourite)
      return { outcome: 'kept', reason: TASTE_REASONS.favourite }
    return { outcome: 'applied', reason: TASTE_REASONS.added, signal, owned: undefined }
  }
  if (native.signal === signal) return { outcome: 'already', reason: TASTE_REASONS.already }
  if (!stillOwned) return { outcome: 'kept', reason: TASTE_REASONS.native }
  if (signal === 'dislike' && favourite) return { outcome: 'kept', reason: TASTE_REASONS.favourite }
  return { outcome: 'applied', reason: TASTE_REASONS.updated, signal, owned: owned! }
}

const ROWS = `SELECT f.rowid,f.*,i.kind,i.title_id,i.match,i.outcome item_outcome,
    m.native_profile_id,m.outcome user_outcome
  FROM jellyfin_migration_user_feedback f
  JOIN jellyfin_migration_items i ON i.migration_id=f.migration_id AND i.item_id=f.item_id
  JOIN jellyfin_migration_users m ON m.migration_id=f.migration_id AND m.source_user_id=f.source_user_id`

export function plannedTaste(
  store: Store,
  migration: Row,
  users: { row: Row; decision: UserDecision }[],
): TastePlan {
  const plan: TastePlan = {
    like: 0,
    dislike: 0,
    withdraw: 0,
    kept: 0,
    contradictions: 0,
    unsupported: 0,
  }
  for (const user of users) {
    if (user.decision.kind === 'skip') continue
    const profileId = user.decision.kind === 'profile' ? user.decision.profileId : null
    for (const row of store.all(
      `${ROWS} WHERE f.migration_id=? AND f.source_user_id=? ORDER BY f.rowid`,
      migration.id,
      user.row.source_user_id,
    )) {
      const decision = decide(store, migration, row, profileId, 'review')
      if (decision.outcome === 'applied') plan[decision.signal]++
      else if (decision.outcome === 'withdrawn') plan.withdraw++
      else if (decision.outcome === 'conflict') plan.contradictions++
      else if (decision.outcome === 'skipped') plan.unsupported++
      else plan.kept++
    }
  }
  return plan
}

function write(store: Store, migration: Row, row: Row, decision: TasteDecision, now: number) {
  const profileId = row.native_profile_id as string
  if (decision.outcome === 'withdrawn') {
    store.run(
      'DELETE FROM recommendation_feedback WHERE profile_id=? AND title_id=? AND signal=?',
      profileId,
      row.title_id,
      decision.owned.signal,
    )
    store.run(
      "UPDATE jellyfin_migration_feedback SET state='withdrawn',migration_id=?,applied_at=? WHERE profile_id=? AND title_id=? AND state='owned'",
      migration.id,
      now,
      profileId,
      row.title_id,
    )
    return
  }
  if (decision.outcome !== 'applied') return
  if (decision.owned)
    store.run(
      'UPDATE recommendation_feedback SET signal=?,updated_at=? WHERE profile_id=? AND title_id=? AND signal=?',
      decision.signal,
      now,
      profileId,
      row.title_id,
      decision.owned.signal,
    )
  else
    store.run(
      'INSERT INTO recommendation_feedback (profile_id,title_id,signal,updated_at) VALUES (?,?,?,?)',
      profileId,
      row.title_id,
      decision.signal,
      now,
    )
  store.run(
    `INSERT INTO jellyfin_migration_feedback (profile_id,title_id,server_id,source_user_id,item_id,signal,migration_id,applied_at)
     VALUES (?,?,?,?,?,?,?,?)
     ON CONFLICT(profile_id,title_id) DO UPDATE SET server_id=excluded.server_id,source_user_id=excluded.source_user_id,
       item_id=excluded.item_id,signal=excluded.signal,migration_id=excluded.migration_id,applied_at=excluded.applied_at,
       state='owned'
     WHERE jellyfin_migration_feedback.state<>'released'`,
    profileId,
    row.title_id,
    migration.server_id,
    row.source_user_id,
    row.item_id,
    decision.signal,
    migration.id,
    now,
  )
}

export function tasteStep(store: Store, migration: Row, after: number, limit: number, now: number) {
  const rows = store.all(
    `${ROWS} WHERE f.migration_id=? AND f.outcome='pending' AND f.rowid>? ORDER BY f.rowid LIMIT ?`,
    migration.id,
    after,
    limit,
  )
  return {
    done: rows.length === 0,
    after: rows.length ? (rows[rows.length - 1].rowid as number) : after,
    write: () => {
      const counts: Record<string, number> = {}
      for (const row of rows) {
        const decision = decide(store, migration, row, row.native_profile_id ?? null, 'apply')
        write(store, migration, row, decision, now)
        store.run(
          'UPDATE jellyfin_migration_user_feedback SET outcome=?,outcome_reason=? WHERE migration_id=? AND source_user_id=? AND item_id=?',
          decision.outcome,
          decision.reason,
          migration.id,
          row.source_user_id,
          row.item_id,
        )
        counts[decision.outcome] = (counts[decision.outcome] ?? 0) + 1
      }
      return counts
    },
  }
}

export function tasteOutcomes(store: Store, migrationId: string): TasteOutcomes {
  const outcomes: TasteOutcomes = {
    pending: 0,
    applied: 0,
    already: 0,
    kept: 0,
    conflict: 0,
    skipped: 0,
    withdrawn: 0,
  }
  for (const row of store.all(
    'SELECT outcome,COUNT(*) n FROM jellyfin_migration_user_feedback WHERE migration_id=? GROUP BY outcome',
    migrationId,
  ))
    outcomes[row.outcome as keyof TasteOutcomes] = Number(row.n)
  return outcomes
}

export function discardStagedFeedback(store: Store, migrationId: string, sourceUserId: string) {
  store.run(
    'DELETE FROM jellyfin_migration_user_feedback WHERE migration_id=? AND source_user_id=?',
    migrationId,
    sourceUserId,
  )
}

export function favouriteContradicted(
  store: Store,
  migrationId: string,
  sourceUserId: string,
  itemId: string,
) {
  return !!store.one(
    'SELECT 1 FROM jellyfin_migration_user_feedback WHERE migration_id=? AND source_user_id=? AND item_id=? AND likes=0 AND favorite=1',
    migrationId,
    sourceUserId,
    itemId,
  )
}
