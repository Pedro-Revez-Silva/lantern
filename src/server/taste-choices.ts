import type { Store } from './store.ts'

const ensured = new WeakSet<Store>()

const tablePresent = (store: Store, name: string) =>
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)

export function recordNativeTasteChoice(store: Store, profileId: string, titleId: string) {
  if (!ensured.has(store)) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS taste_choice_events (
        profile_id TEXT NOT NULL REFERENCES profiles(id), title_id TEXT NOT NULL,
        first_at INTEGER NOT NULL, PRIMARY KEY(profile_id,title_id)
      );
    `)
    if (!store.db.isTransaction) ensured.add(store)
  }
  store.run(
    'INSERT OR IGNORE INTO taste_choice_events (profile_id,title_id,first_at) VALUES (?,?,?)',
    profileId,
    titleId,
    Date.now(),
  )
  if (tablePresent(store, 'jellyfin_migration_feedback'))
    store.run(
      "UPDATE jellyfin_migration_feedback SET state='released' WHERE profile_id=? AND title_id=? AND state<>'released'",
      profileId,
      titleId,
    )
}

export function nativeTasteChosen(store: Store, profileId: string, titleId: string) {
  if (!tablePresent(store, 'taste_choice_events')) return false
  const aliases = tablePresent(store, 'title_redirects')
    ? ' OR title_id IN (SELECT old_id FROM title_redirects WHERE title_id=?)'
    : ''
  return !!store.one(
    `SELECT 1 FROM taste_choice_events WHERE profile_id=? AND (title_id=?${aliases})`,
    profileId,
    titleId,
    ...(aliases ? [titleId] : []),
  )
}
