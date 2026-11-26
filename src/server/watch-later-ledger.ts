import type { Store } from './store.ts'

const tablePresent = (store: Store, name: string) =>
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)

export function ensureWatchLaterLedger(store: Store) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS watch_later_native_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id TEXT NOT NULL,
      title_id TEXT NOT NULL,
      saved INTEGER NOT NULL CHECK(saved IN (0,1)),
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS watch_later_native_events_title ON watch_later_native_events(profile_id,title_id,seq);
  `)
}

export function watchLaterAliases(store: Store, titleId: string): string[] {
  if (!tablePresent(store, 'title_redirects')) return [titleId]
  return [
    titleId,
    ...store
      .all('SELECT old_id FROM title_redirects WHERE title_id=? ORDER BY old_id', titleId)
      .map((row) => String(row.old_id)),
  ]
}

const marks = (values: unknown[]) => values.map(() => '?').join(',')

export function recordNativeWatchLater(
  store: Store,
  profileId: string,
  titleId: string,
  saved: boolean,
) {
  ensureWatchLaterLedger(store)
  const now = Date.now()
  store.run(
    'INSERT INTO watch_later_native_events (profile_id,title_id,saved,at) VALUES (?,?,?,?)',
    profileId,
    titleId,
    saved ? 1 : 0,
    now,
  )
  if (!tablePresent(store, 'seerr_watch_later_ownership')) return
  const aliases = watchLaterAliases(store, titleId)
  store.run(
    `UPDATE seerr_watch_later_ownership SET state='released',updated_at=?
     WHERE profile_id=? AND title_id IN (${marks(aliases)}) AND state='owned'`,
    now,
    profileId,
    ...aliases,
  )
}

export function nativeWatchLaterChanged(
  store: Store,
  profileId: string,
  titleId: string,
  afterSeq = 0,
) {
  if (!tablePresent(store, 'watch_later_native_events')) return false
  const aliases = watchLaterAliases(store, titleId)
  return !!store.one(
    `SELECT 1 FROM watch_later_native_events WHERE profile_id=? AND title_id IN (${marks(aliases)}) AND seq>?`,
    profileId,
    ...aliases,
    afterSeq,
  )
}

export function latestWatchLaterSeq(store: Store) {
  if (!tablePresent(store, 'watch_later_native_events')) return 0
  return Number(store.one('SELECT COALESCE(MAX(seq),0) n FROM watch_later_native_events')!.n)
}
