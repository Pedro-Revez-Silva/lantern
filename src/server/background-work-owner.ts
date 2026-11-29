import { lockNodeDatabaseOwner } from './file-record-owner.ts'

const setting = 'LANTERN_BACKGROUND_WORK_OWNER'
const group = 'background-work'

export function requireNodeBackgroundWork(env: NodeJS.ProcessEnv) {
  const owner = env[setting] || 'node'
  if (owner !== 'node' && owner !== 'lanternd')
    throw new Error(`${setting} must be node or lanternd.`)
  const selected = (env.LANTERN_NATIVE_ROUTES ?? '')
    .split(',')
    .some((name) => name.trim() === group)
  if (selected !== (owner === 'lanternd'))
    throw new Error(`${group} and ${setting}=lanternd must be selected together.`)
  if (owner === 'lanternd')
    throw new Error('Node cannot start with lanternd ownership until background work is ported.')
}

export function lockNodeBackgroundWork(database: string) {
  return lockNodeDatabaseOwner(database, '.background-work-lock', 'background work')
}
