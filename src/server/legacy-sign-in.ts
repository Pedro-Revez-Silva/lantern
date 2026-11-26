import { fail, type Row, type Store } from './store.ts'
import { guid } from './jellyfin-migration-source.ts'
import { bindExternalIdentity } from './external-identities.ts'

export const ALREADY_MOVED =
  'This Jellyfin account already moved to Lantern. Sign in with your Lantern username, or ask your Lantern administrator for a setup link.'
export const ALREADY_MIGRATED =
  'This Jellyfin account was already migrated. Use its Lantern username.'
export const UNCONFIRMED_SERVER =
  'Lantern cannot confirm which Jellyfin server this account belongs to. Ask your Lantern administrator.'

type Canonical = { serverId: string; userId: string }

const tablePresent = (store: Store, name: string) =>
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)

function canonicalOf(result: Row): Canonical | null {
  const user = result.User ?? {}
  const userId = guid(user.Id)
  const top = guid(result.ServerId)
  const nested = guid(user.ServerId)
  const conflicting = result.ServerId !== undefined && user.ServerId !== undefined && top !== nested
  const serverId = top ?? nested
  return userId && serverId && !conflicting ? { serverId, userId } : null
}

function reviewedEvidence(store: Store) {
  return (
    (tablePresent(store, 'jellyfin_migration_activations') &&
      !!store.one('SELECT 1 FROM jellyfin_migration_activations LIMIT 1')) ||
    (tablePresent(store, 'external_identities') &&
      !!store.one(
        "SELECT 1 FROM external_identities WHERE source='jellyfin' AND kind='user' LIMIT 1",
      ))
  )
}

function alreadyMoved(store: Store, canonical: Canonical) {
  return (
    (tablePresent(store, 'external_identities') &&
      !!store.one(
        "SELECT 1 FROM external_identities WHERE source='jellyfin' AND kind='user' AND server_id=? AND external_id=?",
        canonical.serverId,
        canonical.userId,
      )) ||
    (tablePresent(store, 'jellyfin_migration_activations') &&
      !!store.one(
        'SELECT 1 FROM jellyfin_migration_activations WHERE server_id=? AND source_user_id=?',
        canonical.serverId,
        canonical.userId,
      ))
  )
}

function refuse(store: Store, canonical: Canonical | null) {
  if (canonical) {
    if (alreadyMoved(store, canonical)) fail(409, ALREADY_MOVED)
  } else if (reviewedEvidence(store)) fail(409, UNCONFIRMED_SERVER)
}

export function legacySourceIdentity(store: Store, result: Row, marker: string) {
  const canonical = canonicalOf(result)
  refuse(store, canonical)
  return {
    check: () => {
      refuse(store, canonical)
      if (store.one('SELECT 1 FROM accounts WHERE external_id=?', marker))
        fail(409, ALREADY_MIGRATED)
    },
    bind: (ownerProfileId: string) => {
      if (canonical)
        bindExternalIdentity(store, {
          source: 'jellyfin',
          serverId: canonical.serverId,
          kind: 'user',
          externalId: canonical.userId,
          nativeId: ownerProfileId,
        })
    },
  }
}
