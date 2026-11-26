import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import type { ArrApp, ArrTargetProblem } from '../lib/arr.ts'
import { digest, fail, type Store } from './store.ts'

export type ArrOptions = { targets?: string; pathMaps?: string }

export type ArrAddress = { scheme: 'http' | 'https'; host: string; port: number; basePath: string }

export type ArrTargetConfig = {
  id: string
  app: ArrApp
  base: URL
  apiKeyFile: string
  revision: string
  seerrAddresses: ArrAddress[]
  aliasRevision: string
}

export type ArrConfiguration = { targets: ArrTargetConfig[]; problems: ArrTargetProblem[] }

const MAX_TARGETS = 8
const MAX_ALIASES = 8
const KEY = /^[A-Za-z0-9_-]{16,128}$/

const entrySchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{1,32}$/),
    app: z.enum(['radarr', 'sonarr']),
    url: z.string().max(400),
    apiKeyFile: z.string().max(400),
    seerrAddresses: z.array(z.string().max(400)).max(MAX_ALIASES).optional(),
  })
  .strict()

export function arrOptionsFromEnv(env: Record<string, string | undefined>): ArrOptions | undefined {
  const targets = env.LANTERN_ARR_TARGETS?.trim()
  const pathMaps = env.LANTERN_ARR_PATH_MAPS?.trim()
  if (!targets) return undefined
  return pathMaps ? { targets, pathMaps } : { targets }
}

export const arrOptions = (store: Store): ArrOptions | undefined =>
  (store.options as { arr?: ArrOptions }).arr

function arrBase(value: string) {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
  if (url.search || url.hash) return null
  url.pathname = url.pathname.replace(/\/?$/, '/')
  return url
}

export function addressOf(url: URL): ArrAddress {
  const scheme = url.protocol === 'https:' ? 'https' : 'http'
  return {
    scheme,
    host: url.hostname.toLowerCase(),
    port: url.port ? Number(url.port) : scheme === 'https' ? 443 : 80,
    basePath: url.pathname.replace(/\/+$/, ''),
  }
}

export const addressKey = (address: ArrAddress) =>
  `${address.scheme}://${address.host}:${address.port}${address.basePath}`

export function canonicalAddress(value: string): ArrAddress | null {
  const base = arrBase(value)
  return base ? addressOf(base) : null
}

export function arrConfiguration(store: Store): ArrConfiguration {
  const raw = arrOptions(store)?.targets
  if (!raw) return { targets: [], problems: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {
      targets: [],
      problems: [{ id: '', problem: 'LANTERN_ARR_TARGETS is not valid JSON.' }],
    }
  }
  if (!Array.isArray(parsed) || parsed.length > MAX_TARGETS)
    return {
      targets: [],
      problems: [
        { id: '', problem: `LANTERN_ARR_TARGETS must list at most ${MAX_TARGETS} targets.` },
      ],
    }
  const targets: ArrTargetConfig[] = []
  const problems: ArrTargetProblem[] = []
  const seen = new Set<string>()
  parsed.forEach((entry, index) => {
    const result = entrySchema.safeParse(entry)
    const label = result.success ? result.data.id : `#${index + 1}`
    if (!result.success) {
      problems.push({
        id: label,
        problem:
          'Each target needs an id (a-z, 0-9, -), app "radarr" or "sonarr", an http(s) url and an absolute apiKeyFile.',
      })
      return
    }
    const base = arrBase(result.data.url)
    if (!base) {
      problems.push({
        id: label,
        problem: 'The target address must be plain http(s) without credentials, query or fragment.',
      })
      return
    }
    if (!isAbsolute(result.data.apiKeyFile)) {
      problems.push({ id: label, problem: 'The API key file must be an absolute path.' })
      return
    }
    if (seen.has(result.data.id)) {
      problems.push({ id: label, problem: 'Target ids must be unique.' })
      return
    }
    const aliases = (result.data.seerrAddresses ?? []).map(canonicalAddress)
    if (aliases.some((a) => !a)) {
      problems.push({
        id: label,
        problem:
          'Each Seerr address for a target must be a plain http(s) address without credentials, query or fragment.',
      })
      return
    }
    seen.add(result.data.id)
    const seerrAddresses = [
      ...new Map((aliases as ArrAddress[]).map((a) => [addressKey(a), a])).values(),
    ].sort((a, b) => addressKey(a).localeCompare(addressKey(b)))
    targets.push({
      id: result.data.id,
      app: result.data.app,
      base,
      apiKeyFile: result.data.apiKeyFile,
      revision: digest(
        JSON.stringify(['lantern-arr-target', result.data.id, result.data.app, base.href]),
      ).slice(0, 32),
      seerrAddresses,
      aliasRevision: digest(
        JSON.stringify([
          'lantern-arr-seerr-aliases',
          result.data.id,
          seerrAddresses.map(addressKey),
        ]),
      ).slice(0, 32),
    })
  })
  return { targets, problems }
}

export function arrTarget(store: Store, targetId: string): ArrTargetConfig {
  const config = arrConfiguration(store)
  const problem = config.problems.find((p) => p.id === targetId)
  if (problem) fail(409, problem.problem)
  return (
    config.targets.find((t) => t.id === targetId) ??
    fail(
      409,
      'This acquisition target is not configured. Check LANTERN_ARR_TARGETS and restart Lantern.',
    )
  )
}

export function arrKey(target: ArrTargetConfig) {
  let value: string
  try {
    value = readFileSync(target.apiKeyFile, 'utf8').trim()
  } catch {
    return fail(503, 'The acquisition target API key file cannot be read.')
  }
  if (!KEY.test(value)) fail(503, 'The acquisition target API key file is not valid.')
  return value
}
