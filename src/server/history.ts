import type { Profile, ViewingSession } from '../lib/types.ts'
import { Store, id, fail, type Row } from './store.ts'
import { titleScopeSql } from './library-access.ts'

export function recordViewing(
  store: Store,
  profileId: string,
  titleId: string,
  itemId: string,
  position: number,
  duration: number,
  completed: boolean,
  key?: string,
  source: 'playback' | 'manual' = 'playback',
) {
  if (source === 'playback' && position === 0 && !completed) return
  const existing = key
    ? store.one(
        'SELECT * FROM viewing_sessions WHERE profile_id=? AND session_key=?',
        profileId,
        key,
      )
    : source === 'playback'
      ? store.one(
          "SELECT * FROM viewing_sessions WHERE profile_id=? AND item_id=? AND source='playback' AND session_key LIKE 'legacy-%' AND updated_at>datetime('now','-30 minutes') ORDER BY updated_at DESC,rowid DESC LIMIT 1",
          profileId,
          itemId,
        )
      : null
  if (existing && (existing.title_id !== titleId || existing.item_id !== itemId))
    fail(409, 'This viewing session belongs to another media item.')
  store.run(
    `INSERT INTO viewing_sessions (id,profile_id,title_id,item_id,session_key,source,position,duration,completed) VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(profile_id,session_key) DO UPDATE SET position=excluded.position,duration=excluded.duration,completed=MAX(viewing_sessions.completed,excluded.completed),updated_at=CURRENT_TIMESTAMP`,
    id(),
    profileId,
    titleId,
    itemId,
    key || existing?.session_key || `${source === 'playback' ? 'legacy-' : 'manual-'}${id()}`,
    source,
    position,
    duration,
    completed ? 1 : 0,
  )
}
export function viewingHistory(store: Store, profile: Profile): ViewingSession[] {
  return store
    .all(
      `SELECT v.*,t.name title_name,e.name episode_name,e.season,e.number FROM viewing_sessions v JOIN titles t ON t.id=v.title_id LEFT JOIN episodes e ON e.id=v.item_id
    WHERE v.profile_id=? AND (? IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?)) AND ${titleScopeSql(store, profile).sql} ORDER BY v.updated_at DESC,v.rowid DESC LIMIT 100`,
      profile.id,
      profile.ageLimit,
      profile.ageLimit,
      ...titleScopeSql(store, profile).params,
    )
    .map(viewingSession)
}
/** Maps a viewing-session row joined with title/episode names to the API contract. */
export function viewingSession(r: Row): ViewingSession {
  return {
    id: r.id,
    titleId: r.title_id,
    titleName: r.title_name,
    episodeName: r.episode_name,
    season: r.season ?? null,
    episode: r.number ?? null,
    source: r.source,
    position: r.position,
    duration: r.duration,
    completed: !!r.completed,
    startedAt: r.started_at,
    updatedAt: r.updated_at,
  }
}
