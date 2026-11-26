import { digest, fail, type Store } from './store.ts'
import { getJson, type JellyfinConfig } from './jellyfin-source.ts'
import { UNREADABLE, guid } from './jellyfin-migration-source.ts'
import {
  JELLYFIN_ORGANISATION_LIMITS as LIMITS,
  type GroupKind,
} from '../lib/jellyfin-organisation.ts'

export type SourceGroup = { id: string; kind: GroupKind; name: string; mediaType: string }

export type SourceMember = {
  key: string
  id: string
  type: string
  name: string
  seriesName: string
  season: number | null
  episode: number | null
}

export type MemberPage = { total: number; members: SourceMember[] }

const text = (value: unknown, max: number) =>
  typeof value === 'string'
    ? value
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .trim()
        .slice(0, max)
    : ''
const index = (value: unknown) =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 100000
    ? (value as number)
    : null
const TYPE = /^[A-Za-z]{1,40}$/

function page(value: Record<string, unknown>, limit: number) {
  const total = value.TotalRecordCount
  if (!Array.isArray(value.Items) || !Number.isSafeInteger(total) || (total as number) < 0)
    fail(502, UNREADABLE)
  if ((value.Items as unknown[]).length > limit) fail(502, UNREADABLE)
  return { total: total as number, items: value.Items as Record<string, unknown>[] }
}

const userId = (value: string) => (/^[a-f0-9]{32}$/.test(value) ? value : fail(500, UNREADABLE))

export async function sourceGroupsPage(
  store: Store,
  config: JellyfinConfig,
  user: string,
  start: number,
) {
  const reply = page(
    await getJson(store, config, 'Items', {
      userId: userId(user),
      Recursive: 'true',
      IncludeItemTypes: 'BoxSet,Playlist',
      SortBy: 'SortName',
      SortOrder: 'Ascending',
      StartIndex: String(start),
      Limit: String(LIMITS.groupPage),
      EnableImages: 'false',
      EnableUserData: 'false',
      EnableTotalRecordCount: 'true',
    }),
    LIMITS.groupPage,
  )
  const groups: SourceGroup[] = []
  for (const raw of reply.items) {
    const id = guid(raw?.Id)
    const kind =
      raw?.Type === 'BoxSet' ? 'collection' : raw?.Type === 'Playlist' ? 'playlist' : null
    if (!id || !kind) fail(502, UNREADABLE)
    const mediaType = text(raw.MediaType, 20)
    groups.push({
      id: id!,
      kind: kind!,
      name: text(raw.Name, 200) || 'Untitled',
      mediaType: TYPE.test(mediaType) ? mediaType : 'Unknown',
    })
  }
  return { total: reply.total, groups }
}

function member(
  raw: Record<string, unknown>,
  kind: GroupKind,
): Omit<SourceMember, 'key'> & {
  entry: string | null
} {
  const id = guid(raw?.Id)
  const type = text(raw?.Type, 40)
  if (!id || !TYPE.test(type)) return fail(502, UNREADABLE)
  return {
    id,
    type,
    name: text(raw.Name, 200),
    seriesName: text(raw.SeriesName, 200),
    season: index(raw.ParentIndexNumber),
    episode: index(raw.IndexNumber),
    entry: kind === 'playlist' ? guid(raw.PlaylistItemId) : null,
  }
}

export async function sourceMembersPage(
  store: Store,
  config: JellyfinConfig,
  group: { id: string; kind: GroupKind },
  user: string,
  start: number,
) {
  const common = {
    userId: userId(user),
    StartIndex: String(start),
    Limit: String(LIMITS.memberPage),
    EnableImages: 'false',
    EnableUserData: 'false',
  }
  const groupId = /^[a-f0-9]{32}$/.test(group.id) ? group.id : fail(500, UNREADABLE)
  const reply = page(
    group.kind === 'playlist'
      ? await getJson(store, config, `Playlists/${groupId}/Items`, common)
      : await getJson(store, config, 'Items', {
          ...common,
          ParentId: groupId,
          EnableTotalRecordCount: 'true',
        }),
    LIMITS.memberPage,
  )
  return { total: reply.total, items: reply.items.map((raw) => member(raw, group.kind)) }
}

export function keyMembers(
  kind: GroupKind,
  items: (Omit<SourceMember, 'key'> & { entry: string | null })[],
): SourceMember[] {
  const seen = new Map<string, number>()
  return items.map(({ entry, ...item }) => {
    const base = kind === 'playlist' ? (entry ?? item.id) : item.id
    const occurrence = (seen.get(base) ?? 0) + 1
    seen.set(base, occurrence)
    return { ...item, key: `${base}:${occurrence}` }
  })
}

export const membersDigest = (members: SourceMember[]) =>
  digest(JSON.stringify(members.map((m) => [m.key, m.id, m.type])))

export async function readAllMembers(
  store: Store,
  config: JellyfinConfig,
  group: { id: string; kind: GroupKind },
  user: string,
): Promise<
  { state: 'read'; members: SourceMember[] } | { state: 'too-large' | 'unstable' | 'gone' }
> {
  const items: (Omit<SourceMember, 'key'> & { entry: string | null })[] = []
  let total: number | null = null
  for (let start = 0; ; start += LIMITS.memberPage) {
    let reply
    try {
      reply = await sourceMembersPage(store, config, group, user, start)
    } catch (error) {
      if ((error as { status?: number }).status === 404) return { state: 'gone' }
      throw error
    }
    if (reply.total > LIMITS.membersPerGroup) return { state: 'too-large' }
    if (total !== null && reply.total !== total) return { state: 'unstable' }
    total = reply.total
    items.push(...reply.items)
    if (items.length >= total || reply.items.length === 0) break
  }
  if (items.length !== total) return { state: 'unstable' }
  return { state: 'read', members: keyMembers(group.kind, items) }
}
