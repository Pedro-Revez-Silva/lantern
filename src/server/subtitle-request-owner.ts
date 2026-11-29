import { fail, type Store } from './store.ts'

const setting = 'LANTERN_SUBTITLE_REQUEST_OWNER'
const group = 'subtitle-owner'
const unavailable = 'Subtitle requests are owned by lanternd.'

export function subtitleRequestOwner(env: NodeJS.ProcessEnv) {
  const owner = env[setting] || 'node'
  if (owner !== 'node' && owner !== 'lanternd')
    throw new Error(`${setting} must be node or lanternd.`)
  const groups = new Set((env.LANTERN_NATIVE_ROUTES ?? '').split(',').map((v) => v.trim()))
  if (groups.has(group) !== (owner === 'lanternd'))
    throw new Error(`${group} and ${setting}=lanternd must be selected together.`)
  return owner
}

export function requireNodeSubtitleRequests(store: Store) {
  if (store.options.subtitleRequestOwner === 'lanternd') fail(503, unavailable)
}

export function protectSubtitleRequests(store: Store) {
  if (store.options.subtitleRequestOwner !== 'lanternd') return
  for (const table of [
    'subtitle_owner_requests',
    'subtitle_owner_events',
    'subtitle_owner_policy',
    'subtitle_owner_policy_events',
  ]) {
    for (const operation of ['INSERT', 'UPDATE', 'DELETE'])
      store.db
        .exec(`CREATE TEMP TRIGGER native_${table}_${operation} BEFORE ${operation} ON main.${table}
        BEGIN SELECT RAISE(ABORT, '${unavailable}'); END`)
  }
}
