import { Store, id, fail, type Row } from './store.ts'
import { personalTaste, titleRow, titleDto } from './domain.ts'
import { titleScopeSql } from './library-access.ts'
import { recordNativeTasteChoice } from './taste-choices.ts'
import type { Profile } from '../lib/types.ts'
import type { Collection, CollectionSummary, RecommendationSignal } from '../lib/collections.ts'
import { recordNativeWatchLater } from './watch-later-ledger.ts'

const owned = (store: Store, profile: Profile, collection: string) =>
  store.one('SELECT * FROM collections WHERE id=? AND profile_id=?', collection, profile.id) ??
  fail(404, 'Collection unavailable.')
const summary = (store: Store, profile: Profile, row: Row): CollectionSummary => ({
  id: row.id,
  name: row.name,
  description: row.description,
  archived: row.archived_at != null,
  count: store.one(
    `SELECT COUNT(*) n FROM collection_titles c JOIN titles t ON t.id=c.title_id WHERE c.collection_id=? AND (? IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?)) AND ${titleScopeSql(store, profile).sql}`,
    row.id,
    profile.ageLimit,
    profile.ageLimit,
    ...titleScopeSql(store, profile).params,
  )!.n,
  updatedAt: row.updated_at,
})
const metadata = (name: string, description: string) => {
  name = name.trim()
  description = description.trim()
  if (!name || name.length > 100 || description.length > 1000)
    fail(400, 'Use a collection name up to 100 characters and description up to 1000 characters.')
  return { name, description }
}
export function collections(store: Store, profile: Profile, archived = false, title?: string) {
  if (title) titleRow(store, profile, title)
  return store
    .all(
      'SELECT * FROM collections WHERE profile_id=? AND (archived_at IS NOT NULL)=? ORDER BY updated_at DESC,id DESC LIMIT 100',
      profile.id,
      archived ? 1 : 0,
    )
    .map((row) => ({
      ...summary(store, profile, row),
      ...(title
        ? {
            included: !!store.one(
              'SELECT title_id FROM collection_titles WHERE collection_id=? AND title_id=?',
              row.id,
              title,
            ),
          }
        : {}),
    }))
}
export function collectionDetails(store: Store, profile: Profile, collection: string): Collection {
  const row = owned(store, profile, collection)
  const titles = store
    .all(
      `SELECT t.* FROM collection_titles c JOIN titles t ON t.id=c.title_id WHERE c.collection_id=? AND (? IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?)) AND ${titleScopeSql(store, profile).sql} ORDER BY c.position,t.id LIMIT 500`,
      row.id,
      profile.ageLimit,
      profile.ageLimit,
      ...titleScopeSql(store, profile).params,
    )
    .map((title) => titleDto(store, profile, title))
  return { ...summary(store, profile, row), titles }
}
export function createCollection(store: Store, profile: Profile, name: string, description = '') {
  const data = metadata(name, description)
  const collection = store.transaction(() => {
    if (store.one('SELECT COUNT(*) n FROM collections WHERE profile_id=?', profile.id)!.n >= 100)
      fail(409, 'This profile has reached its 100 collection limit.')
    if (
      store.one(
        'SELECT id FROM collections WHERE profile_id=? AND name=? COLLATE NOCASE AND archived_at IS NULL',
        profile.id,
        data.name,
      )
    )
      fail(409, 'Choose a different collection name.')
    const created = id(),
      now = Date.now()
    store.run(
      'INSERT INTO collections (id,profile_id,name,description,created_at,updated_at) VALUES (?,?,?,?,?,?)',
      created,
      profile.id,
      data.name,
      data.description,
      now,
      now,
    )
    return created
  })
  return collectionDetails(store, profile, collection)
}
export function editCollection(
  store: Store,
  profile: Profile,
  collection: string,
  input: { name: string; description: string; archived: boolean },
) {
  const data = metadata(input.name, input.description)
  store.transaction(() => {
    const row = owned(store, profile, collection)
    if (
      !input.archived &&
      store.one(
        'SELECT id FROM collections WHERE profile_id=? AND name=? COLLATE NOCASE AND archived_at IS NULL AND id<>?',
        profile.id,
        data.name,
        collection,
      )
    )
      fail(409, 'Choose a different collection name.')
    store.run(
      'UPDATE collections SET name=?,description=?,archived_at=?,updated_at=? WHERE id=?',
      data.name,
      data.description,
      input.archived ? (row.archived_at ?? Date.now()) : null,
      Date.now(),
      collection,
    )
  })
  return collectionDetails(store, profile, collection)
}
export function collectTitle(
  store: Store,
  profile: Profile,
  collection: string,
  title: string,
  included: boolean,
) {
  store.transaction(() => {
    const row = owned(store, profile, collection)
    if (row.archived_at != null) fail(409, 'Restore this collection before changing its titles.')
    if (included) {
      titleRow(store, profile, title)
      if (
        !store.one(
          'SELECT title_id FROM collection_titles WHERE collection_id=? AND title_id=?',
          collection,
          title,
        )
      ) {
        if (
          store.one('SELECT COUNT(*) n FROM collection_titles WHERE collection_id=?', collection)!
            .n >= 500
        )
          fail(409, 'This collection has reached its 500 title limit.')
        store.run(
          'INSERT INTO collection_titles VALUES (?,?,(SELECT COALESCE(MAX(position),0)+1 FROM collection_titles WHERE collection_id=?))',
          collection,
          title,
          collection,
        )
      }
    } else
      store.run(
        'DELETE FROM collection_titles WHERE collection_id=? AND title_id=?',
        collection,
        title,
      )
    store.run('UPDATE collections SET updated_at=? WHERE id=?', Date.now(), collection)
  })
  return collectionDetails(store, profile, collection)
}
export function recommendationFeedback(store: Store, profile: Profile, title: string) {
  titleRow(store, profile, title)
  return {
    signal: (store.one(
      'SELECT signal FROM recommendation_feedback WHERE profile_id=? AND title_id=?',
      profile.id,
      title,
    )?.signal ?? null) as RecommendationSignal,
  }
}
export function saveRecommendationFeedback(
  store: Store,
  profile: Profile,
  title: string,
  signal: RecommendationSignal,
) {
  titleRow(store, profile, title)
  if (signal !== null && !['like', 'dislike', 'hide'].includes(signal))
    fail(400, 'Choose valid recommendation feedback.')
  recordNativeTasteChoice(store, profile.id, title)
  if (signal === null)
    store.run(
      'DELETE FROM recommendation_feedback WHERE profile_id=? AND title_id=?',
      profile.id,
      title,
    )
  else
    store.run(
      'INSERT INTO recommendation_feedback VALUES (?,?,?,?) ON CONFLICT(profile_id,title_id) DO UPDATE SET signal=excluded.signal,updated_at=excluded.updated_at',
      profile.id,
      title,
      signal,
      Date.now(),
    )
  return { signal }
}

export type Taste = 'like' | 'dislike' | 'hide' | 'none'

export function setTaste(
  store: Store,
  profile: Profile,
  titleId: string,
  choice: Taste | ((current: ReturnType<typeof personalTaste>) => Taste | null),
) {
  store.transaction(() => {
    titleRow(store, profile, titleId)
    const current = personalTaste(store, profile.id, titleId)
    const taste = typeof choice === 'function' ? choice(current) : choice
    if (taste === null) return
    recordNativeTasteChoice(store, profile.id, titleId)
    const favorite = !!store.one(
      'SELECT 1 FROM favorites WHERE profile_id=? AND title_id=?',
      profile.id,
      titleId,
    )
    if (taste === 'like' && !favorite)
      store.run('INSERT INTO favorites VALUES (?,?)', profile.id, titleId)
    if (taste !== 'like' && favorite)
      store.run('DELETE FROM favorites WHERE profile_id=? AND title_id=?', profile.id, titleId)
    const signal = taste === 'none' ? null : taste
    if (current.recommendationSignal === signal) return
    if (signal === null)
      store.run(
        'DELETE FROM recommendation_feedback WHERE profile_id=? AND title_id=?',
        profile.id,
        titleId,
      )
    else
      store.run(
        'INSERT INTO recommendation_feedback VALUES (?,?,?,?) ON CONFLICT(profile_id,title_id) DO UPDATE SET signal=excluded.signal,updated_at=excluded.updated_at',
        profile.id,
        titleId,
        signal,
        Date.now(),
      )
  })
  return personalTaste(store, profile.id, titleId)
}

export function setWatchLater(store: Store, profile: Profile, titleId: string, saved: boolean) {
  store.transaction(() => {
    titleRow(store, profile, titleId)
    if (saved) store.run('INSERT OR IGNORE INTO watchlist VALUES (?,?)', profile.id, titleId)
    else store.run('DELETE FROM watchlist WHERE profile_id=? AND title_id=?', profile.id, titleId)
    recordNativeWatchLater(store, profile.id, titleId, saved)
  })
  return {
    saved: !!store.one(
      'SELECT 1 FROM watchlist WHERE profile_id=? AND title_id=?',
      profile.id,
      titleId,
    ),
  }
}
